import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import * as mm from 'music-metadata';
import {
  formatArtistDisplay,
  matchSong,
  parseArtists,
  isLrcContentValid,
} from '@yimsta/shared';
import { isPathWithinRoot, matchesSidecarLyricStem, resolveArtistDirectory } from './library-paths.js';
import type {
  SongDto,
  SongFilterQuery,
} from '@yimsta/contracts';
import type {
  AlbumRecord,
  ArtistRecord,
  LibraryRecord,
  LyricRecord,
  PlaylistRecord,
  SongRecord,
} from '@yimsta/db';

export const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.flac',
  '.m4a',
  '.mp4',
  '.aac',
  '.ogg',
  '.oga',
  '.opus',
  '.wav',
  '.wave',
  '.wma',
  '.aiff',
  '.aif',
  '.webm',
]);

export function cleanSongTitle(rawTitle: string): string {
  if (!rawTitle) return '';
  let title = rawTitle.trim();
  title = title.replace(
    /\s*[\(\[\{]\s*(?:official\s+)?(?:instrumental|inst\.?|karaoke|backing\s+version|backing\s+track|backing|vocals?|vocal|acapella|acappella)\s*(?:version|track)?\s*[\)\]\}]\s*$/gi,
    '',
  );
  title = title.replace(
    /\s*-\s*(?:official\s+)?(?:instrumental|inst\.?|karaoke|backing\s+version|backing\s+track|backing|vocals?|vocal|acapella|acappella)\s*(?:version|track)?\s*$/gi,
    '',
  );
  title = title.replace(/\s*\((instrumental|karaoke|vocals|backing version|backing)\)\s*/gi, '');
  return title.trim() || rawTitle.trim();
}

export function normalizeSongTitle(title: string): string {
  return cleanSongTitle(title).toLowerCase().replace(/\s+/g, ' ').trim();
}

export function detectAudioVariant(
  baseName: string,
  title?: string,
): 'original' | 'instrumental' | 'vocal' {
  const lowerBase = baseName.toLowerCase();
  const lowerTitle = (title || '').toLowerCase();
  const isInst = (t: string) =>
    /\b(instrumental|karaoke|backing)\b/i.test(t) ||
    /[\(\[\{_\-\s](inst|inst\.)[\)\]\}_\-\s]/i.test(t) ||
    /[\(\[\{_\-\s](inst|inst\.)\s*$/i.test(t) ||
    /^inst[\-_\s]/i.test(t) ||
    t.endsWith('(inst)') ||
    t.endsWith('[inst]') ||
    t.endsWith('_inst') ||
    t.endsWith('-inst');
  const isVoc = (t: string) => /\b(vocals?|acapella|acappella)\b/i.test(t);
  if (isInst(lowerBase) || isInst(lowerTitle)) return 'instrumental';
  if (isVoc(lowerBase) || isVoc(lowerTitle)) return 'vocal';
  return 'original';
}

export interface CatalogRepositoryPort {
  listLibraries(): Promise<LibraryRecord[]>;
  findLibraryById(id: number): Promise<LibraryRecord | null>;
  findLibraryByPath(libPath: string): Promise<LibraryRecord | null>;
  createLibrary(name: string, libPath: string): Promise<LibraryRecord>;
  deleteLibrary(id: number): Promise<boolean>;
  updateLibraryScanTimestamp(id: number, at: Date): Promise<void>;

  getOrCreateArtist(name: string): Promise<ArtistRecord>;
  findArtistById(id: number): Promise<ArtistRecord | null>;
  updateArtistArtwork(
    id: number,
    patch: Partial<Pick<ArtistRecord, 'artworkPath' | 'artworkSource' | 'artworkSourceUrl' | 'artworkVerified' | 'musicbrainzId'>>,
  ): Promise<ArtistRecord | null>;
  updateAlbumArtwork(id: number, artworkPath: string | null): Promise<AlbumRecord | null>;
  getOrCreateAlbum(params: {
    artistId: number;
    title: string;
    year?: number | null;
    artworkPath?: string | null;
  }): Promise<AlbumRecord>;
  listArtists(): Promise<Array<ArtistRecord & { songCount: number }>>;
  listAlbums(): Promise<Array<AlbumRecord & { artistName: string; songCount: number }>>;

  listSongs(filter?: {
    playlistId?: number;
    artistId?: number;
    albumId?: number;
    favoritesForUserId?: number;
  }): Promise<SongRecord[]>;
  findSongById(id: number): Promise<SongRecord | null>;
  findSongsByLibrary(libraryId: number): Promise<SongRecord[]>;
  upsertSongFromScan(params: {
    libraryId: number;
    primaryArtistId: number;
    artistIds: number[];
    albumId: number | null;
    title: string;
    normalizedTitle: string;
    audioPath: string;
    isInstrumental: boolean;
    duration: number;
    fileSize: number;
    format: string;
    year?: number | null;
    trackNumber?: number | null;
    discNumber?: number | null;
    genre?: string | null;
    albumArtist?: string | null;
    releaseDate?: string | null;
    isrc?: string | null;
    metadataProvenance?: string | null;
    artworkPath?: string | null;
  }): Promise<SongRecord>;
  updateSongPathsAndVersion(
    songId: number,
    patch: Partial<SongRecord>,
  ): Promise<SongRecord | null>;
  getSongArtists(songId: number): Promise<ArtistRecord[]>;
  getAlbumById(albumId: number): Promise<AlbumRecord | null>;
  getLyricsBySongId(songId: number): Promise<LyricRecord | null>;
  upsertLyricsPaths(params: {
    songId: number;
    lrcPath?: string;
    elrcPath?: string | null;
    source?: string | null;
  }): Promise<LyricRecord>;

  listPlaylistsForUser(userId: number): Promise<Array<PlaylistRecord & { songCount: number; shared: boolean }>>;
  getPlaylistWithSongs(playlistId: number, userId: number): Promise<{ playlist: PlaylistRecord; songIds: number[]; sharedUserIds: number[] } | null>;
  createPlaylist(userId: number, name: string, description?: string | null): Promise<PlaylistRecord>;
  updatePlaylist(playlistId: number, userId: number, patch: { name?: string; description?: string | null }): Promise<PlaylistRecord | null>;
  deletePlaylist(playlistId: number, userId: number): Promise<boolean>;
  addSongsToPlaylist(playlistId: number, userId: number, songIds: number[]): Promise<void>;
  removeSongFromPlaylist(playlistId: number, userId: number, songId: number): Promise<void>;
  sharePlaylist(playlistId: number, userId: number, targetUserIds: number[]): Promise<void>;

  addFavorite(userId: number, songId: number): Promise<void>;
  removeFavorite(userId: number, songId: number): Promise<void>;
  listFavoriteSongIds(userId: number): Promise<number[]>;
}

export interface CanonicalImportMetadata {
  title?: string;
  artist?: string;
  artists?: string[];
  album?: string;
  albumArtist?: string | null;
  duration?: number;
  trackNumber?: number | null;
  discNumber?: number | null;
  genre?: string | null;
  year?: number | null;
  releaseDate?: string | null;
  isrc?: string | null;
  provenance?: string | null;
  artworkBuffer?: Buffer;
  artworkMime?: string;
}

export interface ArtistArtworkRefreshResult {
  status: 'updated' | 'existing' | 'not_found' | 'skipped' | 'failed';
  artistId: number;
  artworkUrl: string | null;
  musicbrainzId?: string | null;
  reason?: string;
}

export class CatalogService {
  private static musicBrainzRequestAt = 0;
  private readonly fetchFn: typeof fetch;
  private readonly fanartApiKey: string;

  constructor(
    private readonly repo: CatalogRepositoryPort,
    private readonly artworkDir: string,
    options: { fetchFn?: typeof fetch; fanartApiKey?: string } = {},
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.fanartApiKey = options.fanartApiKey ?? process.env.FANART_TV_API_KEY ?? '';
  }

  async saveArtworkBuffer(data: Buffer, mime?: string): Promise<string> {
    await fs.mkdir(this.artworkDir, { recursive: true });
    let ext = 'jpg';
    const fmt = (mime || '').toLowerCase();
    if (fmt.includes('png')) ext = 'png';
    else if (fmt.includes('webp')) ext = 'webp';
    else if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50) ext = 'png';

    const sha = crypto.createHash('sha256').update(data).digest('hex');
    const filename = `${sha}.${ext}`;
    const target = path.join(this.artworkDir, filename);
    if (!fsSync.existsSync(target)) {
      await fs.writeFile(target, data);
    }
    return filename;
  }

  async resolveArtworkFile(artworkPath: string): Promise<string | null> {
    const safeBase = path.basename(artworkPath);
    const full = path.resolve(this.artworkDir, safeBase);
    if (!full.startsWith(path.resolve(this.artworkDir))) return null;
    return fsSync.existsSync(full) ? full : null;
  }

  async resolveArtistArtworkPath(artistId: number): Promise<string | null> {
    const artist = await this.repo.findArtistById(artistId);
    if (!artist) return null;

    if (artist.artworkPath) {
      const cached = await this.resolveArtworkFile(artist.artworkPath);
      if (cached) return cached;
    }

    const localPath = await this.findLocalArtistArtwork(artist);
    if (!localPath) return null;
    try {
      const buffer = await fs.readFile(localPath);
      const artworkPath = await this.saveArtworkBuffer(buffer, this.imageMimeFromPath(localPath));
      await this.repo.updateArtistArtwork(artistId, {
        artworkPath,
        artworkSource: 'local',
        artworkSourceUrl: null,
        artworkVerified: true,
      });
      return this.resolveArtworkFile(artworkPath);
    } catch {
      return null;
    }
  }

  async resolveAlbumArtworkPath(albumId: number): Promise<string | null> {
    const album = await this.repo.getAlbumById(albumId);
    if (!album?.artworkPath) return null;
    return this.resolveArtworkFile(album.artworkPath);
  }

  async refreshArtistArtwork(artistId: number): Promise<ArtistArtworkRefreshResult> {
    const artist = await this.repo.findArtistById(artistId);
    if (!artist) {
      return { status: 'not_found', artistId, artworkUrl: null, reason: 'Artist not found' };
    }

    const localPath = await this.findLocalArtistArtwork(artist);
    if (localPath) {
      try {
        const buffer = await fs.readFile(localPath);
        const artworkPath = await this.saveArtworkBuffer(buffer, this.imageMimeFromPath(localPath));
        await this.repo.updateArtistArtwork(artistId, {
          artworkPath,
          artworkSource: 'local',
          artworkSourceUrl: null,
          artworkVerified: true,
        });
        return {
          status: 'updated',
          artistId,
          artworkUrl: '/api/artists/' + artistId + '/artwork',
          musicbrainzId: artist.musicbrainzId ?? null,
        };
      } catch (error) {
        return {
          status: 'failed',
          artistId,
          artworkUrl: null,
          reason: error instanceof Error ? error.message : 'Local artist artwork could not be read',
        };
      }
    }

    let musicbrainzId = artist.musicbrainzId ?? null;
    try {
      if (!musicbrainzId) {
        musicbrainzId = await this.lookupMusicBrainzArtist(artist.name);
        if (!musicbrainzId) {
          return {
            status: 'not_found',
            artistId,
            artworkUrl: null,
            reason: 'No exact MusicBrainz artist match was found',
          };
        }
        await this.repo.updateArtistArtwork(artistId, { musicbrainzId });
      }

      if (!this.fanartApiKey) {
        return {
          status: artist.artworkPath ? 'existing' : 'skipped',
          artistId,
          artworkUrl: artist.artworkPath ? '/api/artists/' + artistId + '/artwork' : null,
          musicbrainzId,
          reason: 'FANART_TV_API_KEY is not configured; local artwork remains available',
        };
      }

      const fanartApiUrl = new URL('https://webservice.fanart.tv/v3/music/' + encodeURIComponent(musicbrainzId));
      fanartApiUrl.searchParams.set('api-key', this.fanartApiKey);
      const fanartResponse = await this.fetchFn(fanartApiUrl.toString(), {
        headers: { 'User-Agent': 'Yimsta/1.0' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!fanartResponse.ok) {
        return {
          status: 'failed',
          artistId,
          artworkUrl: null,
          musicbrainzId,
          reason: 'Fanart.tv request failed with HTTP ' + fanartResponse.status,
        };
      }

      const fanartPayload = (await fanartResponse.json()) as {
        artistthumb?: Array<{ url?: string }>;
        artistbackground?: Array<{ url?: string }>;
      };
      const imageUrl =
        fanartPayload.artistthumb?.find((item) => typeof item.url === 'string')?.url ??
        fanartPayload.artistbackground?.find((item) => typeof item.url === 'string')?.url;
      if (!imageUrl) {
        return {
          status: 'not_found',
          artistId,
          artworkUrl: null,
          musicbrainzId,
          reason: 'Fanart.tv has no artist thumbnail or background for this artist',
        };
      }

      let parsedImageUrl: URL;
      try {
        parsedImageUrl = new URL(imageUrl);
      } catch {
        return { status: 'failed', artistId, artworkUrl: null, musicbrainzId, reason: 'Fanart.tv returned an invalid image URL' };
      }
      if (parsedImageUrl.protocol !== 'https:' || parsedImageUrl.hostname !== 'assets.fanart.tv') {
        return { status: 'failed', artistId, artworkUrl: null, musicbrainzId, reason: 'Fanart.tv image host was rejected' };
      }

      const imageResponse = await this.fetchFn(parsedImageUrl.toString(), {
        headers: { 'User-Agent': 'Yimsta/1.0' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!imageResponse.ok) {
        return {
          status: 'failed',
          artistId,
          artworkUrl: null,
          musicbrainzId,
          reason: 'Artist artwork download failed with HTTP ' + imageResponse.status,
        };
      }
      const mime = (imageResponse.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
        return {
          status: 'failed',
          artistId,
          artworkUrl: null,
          musicbrainzId,
          reason: 'Fanart.tv returned an unsupported image content type',
        };
      }
      const buffer = Buffer.from(await imageResponse.arrayBuffer());
      if (buffer.length === 0 || buffer.length > 10 * 1024 * 1024) {
        return {
          status: 'failed',
          artistId,
          artworkUrl: null,
          musicbrainzId,
          reason: 'Artist artwork size is invalid',
        };
      }

      const artworkPath = await this.saveArtworkBuffer(buffer, mime);
      await this.repo.updateArtistArtwork(artistId, {
        artworkPath,
        artworkSource: 'fanart.tv',
        artworkSourceUrl: parsedImageUrl.toString(),
        artworkVerified: true,
        musicbrainzId,
      });
      return {
        status: 'updated',
        artistId,
        artworkUrl: '/api/artists/' + artistId + '/artwork',
        musicbrainzId,
      };
    } catch (error) {
      return {
        status: 'failed',
        artistId,
        artworkUrl: null,
        musicbrainzId,
        reason: error instanceof Error ? error.message : 'Artist artwork refresh failed',
      };
    }
  }

  private async findLocalArtistArtwork(artist: ArtistRecord): Promise<string | null> {
    const libraries = await this.repo.listLibraries();
    const names = ['artist.jpg', 'artist.jpeg', 'artist.png', 'artist.webp', 'folder.jpg'];
    for (const library of libraries) {
      const artistDir = await resolveArtistDirectory(library.path, artist.name, {
        createIfMissing: false,
      });
      if (!fsSync.existsSync(artistDir)) continue;
      for (const name of names) {
        const candidate = path.join(artistDir, name);
        if (!fsSync.existsSync(candidate)) continue;
        if (await isPathWithinRoot(candidate, library.path)) return candidate;
      }
    }
    return null;
  }

  private imageMimeFromPath(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.png') return 'image/png';
    if (ext === '.webp') return 'image/webp';
    return 'image/jpeg';
  }

  private async lookupMusicBrainzArtist(artistName: string): Promise<string | null> {
    const waitMs = Math.max(0, 1100 - (Date.now() - CatalogService.musicBrainzRequestAt));
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    CatalogService.musicBrainzRequestAt = Date.now();

    const query = 'artist:"' + artistName.replace(/"/g, '') + '"';
    const url =
      'https://musicbrainz.org/ws/2/artist/?query=' +
      encodeURIComponent(query) +
      '&fmt=json&limit=10';
    const response = await this.fetchFn(url, {
      headers: { 'User-Agent': 'Yimsta/1.0' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      artists?: Array<{ id?: string; name?: string; aliases?: Array<{ name?: string }> }>;
    };
    const normalize = (value: string) =>
      value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const target = normalize(artistName);
    const exact = payload.artists?.find((candidate) => {
      if (!candidate.id) return false;
      if (candidate.name && normalize(candidate.name) === target) return true;
      return Boolean(candidate.aliases?.some((alias) => alias.name && normalize(alias.name) === target));
    });
    return exact?.id ?? null;
  }

  async toSongDto(song: SongRecord): Promise<SongDto> {
    const artistRows = await this.repo.getSongArtists(song.id);
    const album = song.albumId ? await this.repo.getAlbumById(song.albumId) : null;
    const lyric = await this.repo.getLyricsBySongId(song.id);

    const hasLrc = Boolean(
      (lyric?.lrcPath && fsSync.existsSync(lyric.lrcPath)) ||
        (lyric?.elrcPath && fsSync.existsSync(lyric.elrcPath)),
    );
    const hasElrc = Boolean(lyric?.elrcPath && fsSync.existsSync(lyric.elrcPath));

    return {
      id: song.id,
      libraryId: song.libraryId,
      artistId: song.artistId,
      artist: formatArtistDisplay(artistRows),
      artists: artistRows.map((a) => ({ id: a.id, name: a.name })),
      albumId: song.albumId,
      album: album?.title ?? null,
      title: song.title,
      duration: song.duration,
      variant: song.variant,
      hasOriginal: Boolean(song.mainAudioPath),
      hasInstrumental: Boolean(song.instrumentalAudioPath),
      hasLrc,
      hasElrc,
      lrcOffsetMs: song.lrcOffsetMs,
      elrcOffsetMs: song.elrcOffsetMs,
      artworkUrl: song.artworkPath ? `/api/songs/${song.id}/artwork` : null,
      artistArtworkUrl: artistRows[0] ? `/api/artists/${artistRows[0].id}/artwork` : null,
      albumArtworkUrl: album ? `/api/albums/${album.id}/artwork` : null,
      year: song.year ?? null,
      trackNumber: song.trackNumber ?? null,
      discNumber: song.discNumber ?? null,
      genre: song.genre ?? null,
      isrc: song.isrc ?? null,
      albumArtist: song.albumArtist ?? null,
      activeAssetVersion: song.activeAssetVersion,
      createdAt: song.createdAt.toISOString(),
    };
  }

  async querySongs(filter: SongFilterQuery, userId?: number): Promise<{ items: SongDto[]; total: number }> {
    const rows = await this.repo.listSongs({
      playlistId: filter.playlistId,
      artistId: filter.artistId,
      albumId: filter.albumId,
      favoritesForUserId: filter.favoritesOnly ? userId : undefined,
    });

    // Keep metadata-only tombstones out of the active library while retaining their
    // database identity for download history and future re-download matching.
    const availableRows = rows.filter((song) =>
      Boolean(song.mainAudioPath || song.instrumentalAudioPath),
    );
    let dtos = await Promise.all(availableRows.map((s) => this.toSongDto(s)));

    if (filter.audioMode === 'instrumental') {
      dtos = dtos.filter((d) => d.hasInstrumental);
    } else if (filter.audioMode === 'original') {
      dtos = dtos.filter((d) => d.hasOriginal);
    }

    if (filter.query?.trim()) {
      dtos = dtos.filter((d) => matchSong(d, filter.query!));
    }

    const dir = filter.order === 'desc' ? -1 : 1;
    dtos.sort((a, b) => {
      switch (filter.sort) {
        case 'artist':
          return a.artist.localeCompare(b.artist) * dir;
        case 'album':
          return (a.album ?? '').localeCompare(b.album ?? '') * dir;
        case 'duration':
          return (a.duration - b.duration) * dir;
        case 'recent':
          return a.createdAt.localeCompare(b.createdAt) * dir;
        case 'title':
        default:
          return a.title.localeCompare(b.title) * dir;
      }
    });

    const total = dtos.length;
    const items = dtos.slice(filter.offset, filter.offset + filter.limit);
    return { items, total };
  }

  async scanLibrary(libraryId: number): Promise<{
    scannedFiles: number;
    importedSongs: number;
    reconciledSongs: number;
    unavailableSongs: number;
  }> {
    const lib = await this.repo.findLibraryById(libraryId);
    if (!lib) throw new Error(`Library ${libraryId} not found`);
    if (!fsSync.existsSync(lib.path)) {
      throw new Error(`Library path is unavailable: ${lib.path}`);
    }

    const audioFiles: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (SUPPORTED_AUDIO_EXTENSIONS.has(ext)) {
            audioFiles.push(full);
          }
        }
      }
    };

    await walk(lib.path);
    let importedSongs = 0;

    for (const filePath of audioFiles) {
      await this.importAudioFile(libraryId, filePath);
      importedSongs++;
    }

    // Reconcile persisted paths against disk after imports. A song can have an
    // original and an instrumental independently; only clear the missing variant.
    // Keep the song row as a metadata tombstone when both files are gone so
    // download history and a future re-download can still reference it.
    let reconciledSongs = 0;
    let unavailableSongs = 0;
    const knownSongs = await this.repo.findSongsByLibrary(libraryId);
    for (const song of knownSongs) {
      const hasOriginal = Boolean(
        song.mainAudioPath && fsSync.existsSync(song.mainAudioPath),
      );
      const hasInstrumental = Boolean(
        song.instrumentalAudioPath && fsSync.existsSync(song.instrumentalAudioPath),
      );

      const patch: Partial<SongRecord> = {};
      if (song.mainAudioPath && !hasOriginal) patch.mainAudioPath = null;
      if (song.instrumentalAudioPath && !hasInstrumental) {
        patch.instrumentalAudioPath = null;
      }

      if (Object.keys(patch).length > 0) {
        await this.repo.updateSongPathsAndVersion(song.id, patch);
        reconciledSongs++;
      }
      if (!hasOriginal && !hasInstrumental) unavailableSongs++;
    }

    await this.repo.updateLibraryScanTimestamp(libraryId, new Date());
    return {
      scannedFiles: audioFiles.length,
      importedSongs,
      reconciledSongs,
      unavailableSongs,
    };
  }

  async importAudioFile(
    libraryId: number,
    audioFullPath: string,
    canonical?: CanonicalImportMetadata,
  ): Promise<SongRecord> {
    const stat = await fs.stat(audioFullPath);
    const baseName = path.basename(audioFullPath, path.extname(audioFullPath));
    const library = await this.repo.findLibraryById(libraryId);
    if (!library) throw new Error(`Library ${libraryId} not found`);
    const libraryRoot = path.resolve(library.path);
    const parentDir = path.resolve(path.dirname(audioFullPath));
    const parentRelative = path.relative(libraryRoot, parentDir);
    const isArtistFolder =
      Boolean(parentRelative) &&
      !parentRelative.startsWith('..') &&
      !path.isAbsolute(parentRelative) &&
      !parentRelative.includes(path.sep);
    const folderArtist = isArtistFolder ? path.basename(parentDir) : null;
    let fallbackTitle = baseName;
    if (folderArtist) {
      const legacyPrefix = folderArtist + ' - ';
      if (fallbackTitle.toLocaleLowerCase().startsWith(legacyPrefix.toLocaleLowerCase())) {
        fallbackTitle = fallbackTitle.slice(legacyPrefix.length);
      }
      fallbackTitle = cleanSongTitle(fallbackTitle);
    }
    let rawTitle = fallbackTitle;
    let parsedArtists: string[] = [];
    let albumTitle = 'Unknown Album';
    let duration = 0;
    let year: number | null = null;
    let trackNumber: number | null = null;
    let discNumber: number | null = null;
    let genre: string | null = null;
    let albumArtist: string | null = null;
    let releaseDate: string | null = null;
    let isrc: string | null = null;
    let metadataProvenance: string | null = null;
    let artworkPath: string | null = null;

    try {
      const parsed = await mm.parseFile(audioFullPath, { duration: true });
      if (parsed.format.duration) duration = Math.round(parsed.format.duration);
      if (parsed.common.title) rawTitle = parsed.common.title.trim();
      if (parsed.common.artists?.length) {
        parsedArtists = parseArtists(parsed.common.artist, parsed.common.artists);
      } else if (parsed.common.artist) {
        parsedArtists = parseArtists(parsed.common.artist);
      } else if (parsed.common.albumartist) {
        parsedArtists = parseArtists(parsed.common.albumartist);
      }
      if (parsed.common.album) albumTitle = parsed.common.album.trim();
      if (parsed.common.albumartist) albumArtist = parsed.common.albumartist.trim();
      if (parsed.common.track?.no) trackNumber = parsed.common.track.no;
      if (parsed.common.disk?.no) discNumber = parsed.common.disk.no;
      if (parsed.common.genre?.[0]) genre = parsed.common.genre[0].trim();
      if (parsed.common.year) year = parsed.common.year;
      if (typeof parsed.common.date === 'string' && parsed.common.date.trim()) {
        releaseDate = parsed.common.date.trim();
      }
      if (Array.isArray(parsed.common.isrc) && parsed.common.isrc[0]) {
        isrc = parsed.common.isrc[0].trim();
      }
      if (parsed.common.picture?.length) {
        const pic =
          parsed.common.picture.find((p) => (p.type || '').toLowerCase() === 'cover (front)') ??
          parsed.common.picture[0];
        artworkPath = await this.saveArtworkBuffer(Buffer.from(pic.data), pic.format);
      }
    } catch {
      // Fallback to filename pattern "Artist - Title"
    }

    const variant = detectAudioVariant(baseName, rawTitle);
    if (parsedArtists.length === 0 && folderArtist) {
      parsedArtists = [folderArtist];
    } else if (parsedArtists.length === 0 && !folderArtist) {
      const dashMatch = baseName.match(
        /^(.*?)\s*-\s*(.*?)(?:\s*[\(\[\{](?:Instrumental|Karaoke|Vocals|Backing|Inst|Inst\.)[^\)\]\}]*[\)\]\}])?$/i,
      );
      if (dashMatch) {
        if (dashMatch[1]) parsedArtists = parseArtists(dashMatch[1]);
        if (rawTitle === baseName && dashMatch[2]) rawTitle = dashMatch[2].trim();
      }
    }

    if (canonical) {
      if (canonical.title) rawTitle = canonical.title;
      if (canonical.artists?.length) parsedArtists = parseArtists(undefined, canonical.artists);
      else if (canonical.artist) parsedArtists = parseArtists(canonical.artist);
      if (canonical.album) albumTitle = canonical.album;
      if (canonical.albumArtist) albumArtist = canonical.albumArtist;
      if (canonical.duration && canonical.duration > 0) duration = canonical.duration;
      if (canonical.trackNumber) trackNumber = canonical.trackNumber;
      if (canonical.discNumber) discNumber = canonical.discNumber;
      if (canonical.genre) genre = canonical.genre;
      if (canonical.year) year = canonical.year;
      if (canonical.releaseDate) releaseDate = canonical.releaseDate;
      if (canonical.isrc) isrc = canonical.isrc;
      if (canonical.provenance) metadataProvenance = canonical.provenance;
      if (!artworkPath && canonical.artworkBuffer) {
        artworkPath = await this.saveArtworkBuffer(canonical.artworkBuffer, canonical.artworkMime);
      }
    }

    if (!artworkPath) {
      const artworkDir = path.dirname(audioFullPath);
      const artworkStems = [...new Set([cleanSongTitle(rawTitle), cleanSongTitle(baseName), baseName])].filter(Boolean);
      const artworkExtensions = ['.jpg', '.jpeg', '.png', '.webp'];
      for (const stem of artworkStems) {
        let found = false;
        for (const ext of artworkExtensions) {
          const candidate = path.join(artworkDir, stem + ext);
          if (!fsSync.existsSync(candidate)) continue;
          if (!(await isPathWithinRoot(candidate, libraryRoot))) continue;
          try {
            const imageStat = await fs.stat(candidate);
            if (!imageStat.isFile() || imageStat.size <= 0 || imageStat.size > 10 * 1024 * 1024) continue;
            const imageBuffer = await fs.readFile(candidate);
            const mime =
              ext === '.png'
                ? 'image/png'
                : ext === '.webp'
                  ? 'image/webp'
                  : 'image/jpeg';
            artworkPath = await this.saveArtworkBuffer(imageBuffer, mime);
            found = true;
            break;
          } catch {
            // Ignore unreadable sidecar artwork and continue to the next candidate.
          }
        }
        if (found) break;
      }
    }

    if (
      folderArtist &&
      (parsedArtists.length === 0 ||
        parsedArtists.every((name) => name.trim().toLocaleLowerCase() === 'unknown artist'))
    ) {
      parsedArtists = [folderArtist];
    }
    if (parsedArtists.length === 0) parsedArtists = ['Unknown Artist'];
    const title = cleanSongTitle(rawTitle);
    const normalizedTitle = normalizeSongTitle(title);

    const artistRows: ArtistRecord[] = [];
    for (const name of parsedArtists) {
      artistRows.push(await this.repo.getOrCreateArtist(name));
    }
    const primaryArtistId = artistRows[0].id;
    const album = await this.repo.getOrCreateAlbum({
      artistId: primaryArtistId,
      title: albumTitle,
      year,
      artworkPath,
    });

    const song = await this.repo.upsertSongFromScan({
      libraryId,
      primaryArtistId,
      artistIds: artistRows.map((a) => a.id),
      albumId: album.id,
      title,
      normalizedTitle,
      audioPath: audioFullPath,
      isInstrumental: variant === 'instrumental',
      duration,
      fileSize: stat.size,
      format: path.extname(audioFullPath).replace(/^\./, '') || 'mp3',
      year,
      trackNumber,
      discNumber,
      genre,
      albumArtist: albumArtist ?? parsedArtists[0],
      releaseDate,
      isrc,
      metadataProvenance,
      artworkPath,
    });

    // Sidecar LRC / eLRC discovery in directory. Prefer the canonical .elrc
    // extension, but continue reading legacy .elrc.lrc files without migration.
    const dir = path.dirname(audioFullPath);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    let lrcPath: string | undefined;
    let elrcPath: string | null | undefined;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      const isLegacyElrc = lower.endsWith('.elrc.lrc');
      const isElrc = lower.endsWith('.elrc') || isLegacyElrc;
      const isLrc = lower.endsWith('.lrc') && !isLegacyElrc;
      if (!isElrc && !isLrc) continue;
      const sideBase = isLegacyElrc
        ? entry.name.slice(0, -9)
        : isElrc
          ? entry.name.slice(0, -5)
          : entry.name.slice(0, -4);
      if (matchesSidecarLyricStem(sideBase, baseName, normalizedTitle)) {
        const candidate = path.join(dir, entry.name);
        try {
          const content = await fs.readFile(candidate, 'utf8');
          if (isLrcContentValid(content)) {
            if (isElrc) {
              if (!elrcPath || lower.endsWith('.elrc')) elrcPath = candidate;
            } else {
              lrcPath = candidate;
            }
          }
        } catch {}
      }
    }

    if (lrcPath || elrcPath) {
      await this.repo.upsertLyricsPaths({ songId: song.id, lrcPath, elrcPath, source: 'local' });
    }

    return song;
  }
}
