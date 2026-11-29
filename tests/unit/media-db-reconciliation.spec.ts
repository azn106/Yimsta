import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryYimstaStore } from '@yimsta/db';
import { CatalogService } from '../../packages/domain/src/catalog-service.js';
import { InMemoryPipelineRepository } from '../../packages/domain/src/in-memory-repositories.js';

describe('external media deletion reconciliation', () => {
  let tempRoot: string | null = null;

  afterEach(async () => {
    if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  });

  it('clears only missing variants and hides songs whose media is entirely gone', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-media-reconcile-'));
    const libraryPath = path.join(tempRoot, 'library');
    await fs.mkdir(libraryPath, { recursive: true });
    const survivingInstrumental = path.join(tempRoot, 'surviving-instrumental.mp3');
    await fs.writeFile(survivingInstrumental, 'instrumental');

    const songs = [
      {
        id: 1, libraryId: 1, artistId: 1, albumId: null, title: 'Partial',
        normalizedTitle: 'partial', mainAudioPath: path.join(tempRoot, 'deleted-original.mp3'),
        instrumentalAudioPath: survivingInstrumental, duration: 10, trackNumber: null,
        discNumber: null, genre: null, year: null, variant: 'original', fileSize: 10,
        format: 'mp3', artworkPath: null, lyricOffsetMs: 0, lrcOffsetMs: 0,
        elrcOffsetMs: 0, activeAssetVersion: 1, createdAt: new Date(), updatedAt: new Date(),
      },
      {
        id: 2, libraryId: 1, artistId: 1, albumId: null, title: 'Deleted',
        normalizedTitle: 'deleted', mainAudioPath: path.join(tempRoot, 'deleted.mp3'),
        instrumentalAudioPath: null, duration: 10, trackNumber: null, discNumber: null,
        genre: null, year: null, variant: 'original', fileSize: 10, format: 'mp3',
        artworkPath: null, lyricOffsetMs: 0, lrcOffsetMs: 0, elrcOffsetMs: 0,
        activeAssetVersion: 1, createdAt: new Date(), updatedAt: new Date(),
      },
    ] as any[];

    const repo = {
      findLibraryById: async () => ({ id: 1, name: 'Library', path: libraryPath }),
      findSongsByLibrary: async () => songs,
      updateSongPathsAndVersion: async (id: number, patch: Record<string, unknown>) => {
        const song = songs.find((item) => item.id === id);
        Object.assign(song, patch);
        return song;
      },
      updateLibraryScanTimestamp: async () => {},
      listLyricAssets: async () => [],
      deactivateMissingLocalLyricAssets: async () => 0,
      listSongs: async () => songs,
      getSongArtists: async () => [{ id: 1, name: 'Test Artist', artworkPath: null }],
      getAlbumById: async () => null,
      getLyricsBySongId: async () => null,
    };

    const catalog = new CatalogService(repo as any, path.join(tempRoot, 'artwork'));
    const result = await catalog.scanLibrary(1);
    const library = await catalog.querySongs({ offset: 0, limit: 20 } as any);

    expect(result.reconciledSongs).toBe(2);
    expect(result.unavailableSongs).toBe(1);
    expect(songs[0].mainAudioPath).toBeNull();
    expect(songs[0].instrumentalAudioPath).toBe(survivingInstrumental);
    expect(songs[1].mainAudioPath).toBeNull();
    expect(library.items.map((song) => song.title)).toEqual(['Partial']);
  });

  it('does not reconcile a library when its root path is unavailable', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-missing-library-'));
    const missingLibraryPath = path.join(tempRoot, 'not-mounted');
    const catalog = new CatalogService({
      findLibraryById: async () => ({ id: 1, name: 'Missing', path: missingLibraryPath }),
    } as any, tempRoot);

    await expect(catalog.scanLibrary(1)).rejects.toThrow('Library path is unavailable');
  });
});

describe('download history clearing', () => {
  it('removes terminal jobs and their tracks but preserves queued and processing jobs', async () => {
    const store = new InMemoryYimstaStore();
    const now = new Date();
    const statuses = ['ready', 'failed', 'cancelled', 'queued', 'processing'];
    store.data.downloadJobs = statuses.map((status, index) => ({
      id: `job-${index}`, userId: 1, libraryId: 1, sourceUrlOrQuery: `song-${index}`,
      status, totalTracks: 1, completedTracks: 0, failedTracks: 0, error: null,
      createdAt: now, updatedAt: now,
    })) as any;
    store.data.downloadTrackJobs = statuses.map((status, index) => ({
      id: `track-${index}`, downloadJobId: `job-${index}`, title: `song-${index}`,
      artist: 'Artist', album: null, duration: 0, spotifyUrl: null, youtubeUrl: null,
      artworkUrl: null, status, songId: null, sessionId: null, queueItemId: null,
      error: null, aggregateVersion: 0, createdAt: now, updatedAt: now,
    })) as any;

    const repo = new InMemoryPipelineRepository(store);
    const deleted = await repo.clearTerminalDownloadHistory();

    expect(deleted).toBe(3);
    expect(store.data.downloadJobs.map((job) => job.id)).toEqual(['job-3', 'job-4']);
    expect(store.data.downloadTrackJobs.map((track) => track.id)).toEqual(['track-3', 'track-4']);
  });
});
