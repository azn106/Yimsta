import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogRepositoryPort } from '@yimsta/domain';
import { processArtistArtworkJob, shouldEnqueueArtistArtwork, shouldRefreshArtistArtwork } from '../../apps/worker/src/artist-artwork-worker.js';
import type { ArtistArtworkProviders } from '../../apps/worker/src/artist-artwork-providers.js';

const MBID = '01234567-89ab-cdef-0123-456789abcdef';
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

describe('processArtistArtworkJob', () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it('saves a verified provider portrait into the artist library folder and records provenance', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-artist-art-'));
    const trackPath = path.join(root, 'Artist Name - Song.flac');
    await fs.writeFile(trackPath, 'audio');

    const artist = {
      id: 7,
      name: 'Artist Name',
      artworkPath: null,
      artworkSource: null,
      artworkSourceUrl: null,
      artworkVerified: false,
      musicbrainzId: null,
      songCount: 1,
    };
    const repo = {
      listArtists: vi.fn(async () => [artist]),
      listSongs: vi.fn(async () => [{ id: 9, libraryId: 3, mainAudioPath: trackPath, instrumentalAudioPath: null }]),
      findLibraryById: vi.fn(async () => ({ id: 3, name: 'Music', path: root! })),
      updateArtistMetadata: vi.fn(async (_id: number, patch: Record<string, unknown>) => ({ ...artist, ...patch })),
    } as unknown as CatalogRepositoryPort;
    const providers = {
      resolveMusicBrainzArtist: vi.fn(async () => MBID),
      findPortrait: vi.fn(async () => ({
        musicbrainzId: MBID,
        imageUrl: 'https://images.example/artist.jpg',
        source: 'fanart.tv' as const,
      })),
    } as unknown as ArtistArtworkProviders;

    const result = await processArtistArtworkJob({
      artistId: 7,
      catalogRepo: repo,
      providers,
      fetchImage: vi.fn(async () => ({ buffer: jpeg, mime: 'image/jpeg' })),
      now: () => new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(result.status).toBe('saved');
    expect(result.artworkPath).toBe('Artist Name/artist.jpg');
    expect(await fs.readFile(path.join(root, 'Artist Name', 'artist.jpg'))).toEqual(jpeg);
    expect(repo.updateArtistMetadata).toHaveBeenCalledWith(7, expect.objectContaining({
      artworkPath: 'Artist Name/artist.jpg',
      artworkSource: 'fanart.tv',
      artworkVerified: true,
      musicbrainzId: MBID,
      artworkLibraryId: 3,
      artworkFetchedAt: new Date('2026-11-30T00:00:00.000Z'),
      artworkRefreshAfter: new Date('2026-12-30T00:00:00.000Z'),
    }));
  });

  it('keeps existing metadata untouched when safe image fetching fails', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-artist-art-'));
    const artist = {
      id: 7,
      name: 'Artist Name',
      artworkPath: 'Artist Name/artist.jpg',
      artworkSource: 'fanart.tv',
      artworkSourceUrl: 'https://images.example/old.jpg',
      artworkVerified: true,
      musicbrainzId: MBID,
      songCount: 1,
    };
    const repo = {
      listArtists: vi.fn(async () => [artist]),
      updateArtistMetadata: vi.fn(),
    } as unknown as CatalogRepositoryPort;
    const providers = {
      resolveMusicBrainzArtist: vi.fn(async () => MBID),
      findPortrait: vi.fn(async () => ({
        musicbrainzId: MBID,
        imageUrl: 'https://images.example/new.jpg',
        source: 'fanart.tv' as const,
      })),
    } as unknown as ArtistArtworkProviders;

    await expect(processArtistArtworkJob({
      artistId: 7,
      catalogRepo: repo,
      providers,
      fetchImage: vi.fn(async () => null),
    })).rejects.toThrow('Unable to safely fetch artist artwork');
    expect(repo.updateArtistMetadata).not.toHaveBeenCalled();
  });

  it('honors the recorded retry time when no artwork has been found yet', () => {
    const retryAfter = new Date('2026-12-07T00:00:00.000Z');
    const artist = {
      id: 8,
      name: 'No Artwork Artist',
      artworkPath: null,
      artworkRefreshAfter: retryAfter,
    };

    expect(shouldRefreshArtistArtwork(artist, new Date('2026-12-01T00:00:00.000Z'))).toBe(false);
    expect(shouldRefreshArtistArtwork(artist, retryAfter)).toBe(true);
  });

  it('allows immediate repair when a previously saved artwork file is missing', () => {
    const artist = {
      id: 9,
      name: 'Missing Artwork File',
      artworkPath: 'Artist/artist.jpg',
      artworkRefreshAfter: new Date('2026-12-30T00:00:00.000Z'),
    };

    expect(shouldRefreshArtistArtwork(artist, new Date('2026-12-01T00:00:00.000Z'))).toBe(false);
  });


  it('does not requeue a negative artwork lookup before its retry date', () => {
    const artist = {
      id: 10,
      name: 'No Portrait Yet',
      artworkPath: null,
      artworkRefreshAfter: new Date('2026-12-07T00:00:00.000Z'),
    };

    expect(shouldEnqueueArtistArtwork(artist, false, new Date('2026-12-01T00:00:00.000Z'))).toBe(false);
    expect(shouldEnqueueArtistArtwork(artist, false, new Date('2026-12-07T00:00:00.000Z'))).toBe(true);
  });

  it('immediately requeues when saved artwork metadata points to a missing file', () => {
    const artist = {
      id: 11,
      name: 'Artwork File Missing',
      artworkPath: 'Artist/artist.jpg',
      artworkRefreshAfter: new Date('2026-12-30T00:00:00.000Z'),
    };

    expect(shouldEnqueueArtistArtwork(artist, false, new Date('2026-12-01T00:00:00.000Z'))).toBe(true);
  });

});
