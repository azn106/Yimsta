import path from 'node:path';
import type { ArtistRecord } from '@yimsta/db';
import type { CatalogRepositoryPort } from '@yimsta/domain';
import { isPathWithinRoot, saveArtistArtworkAtomic } from '@yimsta/domain';
import { fetchArtworkSafely } from './safe-artwork-fetch.js';
import { ArtistArtworkProviders } from './artist-artwork-providers.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ArtistArtworkJobResult {
  artistId: number;
  status: 'saved' | 'no-match' | 'no-image' | 'no-library' | 'missing-artist';
  source?: string;
  artworkPath?: string;
}

export async function processArtistArtworkJob(params: {
  artistId: number;
  catalogRepo: CatalogRepositoryPort;
  providers: ArtistArtworkProviders;
  fetchImage?: typeof fetchArtworkSafely;
  now?: () => Date;
}): Promise<ArtistArtworkJobResult> {
  const now = params.now ?? (() => new Date());
  const artist = (await params.catalogRepo.listArtists()).find((item) => item.id === params.artistId);
  if (!artist) return { artistId: params.artistId, status: 'missing-artist' };

  const musicbrainzId = await params.providers.resolveMusicBrainzArtist(
    artist.name,
    artist.musicbrainzId,
  );
  if (!musicbrainzId) {
    await params.catalogRepo.updateArtistMetadata(artist.id, {
      artworkRefreshAfter: new Date(now().getTime() + DAY_MS),
    });
    return { artistId: artist.id, status: 'no-match' };
  }

  const candidate = await params.providers.findPortrait(musicbrainzId);
  if (!candidate) {
    await params.catalogRepo.updateArtistMetadata(artist.id, {
      musicbrainzId,
      artworkRefreshAfter: new Date(now().getTime() + 7 * DAY_MS),
    });
    return { artistId: artist.id, status: 'no-image' };
  }

  const fetchImage = params.fetchImage ?? fetchArtworkSafely;
  const fetched = await fetchImage(candidate.imageUrl);
  if (!fetched) {
    throw new Error(`Unable to safely fetch artist artwork from ${candidate.source}`);
  }

  const songs = await params.catalogRepo.listSongs({ artistId: artist.id });
  const song = songs.find((item) => item.mainAudioPath || item.instrumentalAudioPath);
  if (!song) {
    await params.catalogRepo.updateArtistMetadata(artist.id, {
      musicbrainzId,
      artworkRefreshAfter: new Date(now().getTime() + 7 * DAY_MS),
    });
    return { artistId: artist.id, status: 'no-library' };
  }

  const library = await params.catalogRepo.findLibraryById(song.libraryId);
  if (!library || !(await isPathWithinRoot(song.mainAudioPath || song.instrumentalAudioPath!, library.path))) {
    await params.catalogRepo.updateArtistMetadata(artist.id, {
      musicbrainzId,
      artworkRefreshAfter: new Date(now().getTime() + 7 * DAY_MS),
    });
    return { artistId: artist.id, status: 'no-library' };
  }

  const saved = await saveArtistArtworkAtomic({
    libraryRoot: path.resolve(library.path),
    artistName: artist.name,
    data: fetched.buffer,
  });
  const fetchedAt = now();
  await params.catalogRepo.updateArtistMetadata(artist.id, {
    artworkPath: saved.relativePath,
    artworkSource: candidate.source,
    artworkSourceUrl: candidate.imageUrl,
    artworkVerified: true,
    artworkFetchedAt: fetchedAt,
    artworkRefreshAfter: new Date(fetchedAt.getTime() + 30 * DAY_MS),
    artworkLibraryId: library.id,
    musicbrainzId,
  });

  return {
    artistId: artist.id,
    status: 'saved',
    source: candidate.source,
    artworkPath: saved.relativePath,
  };
}

export function shouldRefreshArtistArtwork(artist: ArtistRecord, now = new Date()): boolean {
  if (!artist.artworkRefreshAfter) return true;
  return artist.artworkRefreshAfter.getTime() <= now.getTime();
}

export function shouldEnqueueArtistArtwork(
  artist: ArtistRecord,
  artworkFileExists: boolean,
  now = new Date(),
): boolean {
  if (artworkFileExists) return shouldRefreshArtistArtwork(artist, now);
  // Honor the negative-result cooldown only when no artwork has ever been saved.
  // If metadata points to a missing file, enqueue immediately to repair it.
  if (!artist.artworkPath && artist.artworkRefreshAfter) {
    return shouldRefreshArtistArtwork(artist, now);
  }
  return true;
}
