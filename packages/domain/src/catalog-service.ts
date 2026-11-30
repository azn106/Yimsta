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
import { isPathWithinRoot, matchesSidecarLyricStem } from './library-paths.js';
import type {
  SongDto,
  SongFilterQuery,
} from '@yimsta/contracts';
import type {
  AlbumRecord,
  ArtistRecord,
  LibraryRecord,
  LyricAssetRecord,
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
  updateArtistMetadata(
    id: number,
    patch: Partial<Pick<ArtistRecord, 'artworkPath' | 'artworkSource' | 'artworkSourceUrl' | 'artworkVerified' | 'artworkFetchedAt' | 'artworkRefreshAfter' | 'artworkLibraryId' | 'musicbrainzId'>>,
  ): Promise<ArtistRecord | null>;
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
    lrcPath?: string | null;
    elrcPath?: string | null;
    source?: string | null;
  }): Promise<LyricRecord>;
  listLyricAssets(songId: number): Promise<LyricAssetRecord[]>;
  reconcileLocalLyricAsset(params: {
    songId: number;
    format: 'lrc' | 'elrc' | 'txt';
    language?: string;
    filePath: string;
    checksum: string;
    source?: string | null;
  }): Promise<LyricAssetRecord>;
  deactivateMissingLocalLyricAssets(songId: number, presentPaths: string[]): Promise<number>;

  listPlaylistsForUser(userId: number): Promise<Array<PlaylistRecord & { songCount: number; shared: boolean }>>;
  getPlaylistWithSongs(playlistId: number, userId: number): Promise<{ playlist: PlaylistRecord; songIds: number[]; sharedUserIds: number[] } | null>;
  createPlaylist(userId: number, name: string, description?: string | null, options?: { isPublic?: boolean; coverPath?: string | null; sourceType?: string | null; sourceId?: string | null }): Promise<PlaylistRecord>;
  updatePlaylist(playlistId: number, userId: number, patch: { name?: string; description?: string | null; isPublic?: boolean }): Promise<PlaylistRecord | null>;
  deletePlaylist(playlistId: number, userId: number): Promise<boolean>;
  addSongsToPlaylist(playlistId: number, userId: number, songIds: number[], positions?: number[]): Promise<void>;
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

export class CatalogService {
  constructor(
    private readonly repo: CatalogRepositoryPort,
    private readonly artworkDir: string,
  ) {}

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

  async resolveArtistArtworkFile(artist: ArtistRecord): Promise<string | null> {
    if (!artist.artworkPath) return null;
    if (!artist.artworkLibraryId) {
      // Only old hash-based filenames belong to the shared artwork cache. A relative
      // artist-folder path must never fall back to a same-named cache file.
      if (artist.artworkPath.includes('/') || artist.artworkPath.includes('\\')) return null;
      return this.resolveArtworkFile(artist.artworkPath);
    }
    const library = await this.repo.findLibraryById(artist.artworkLibraryId);
    if (!library || path.isAbsolute(artist.artworkPath)) return null;
    const resolved = path.resolve(library.path, artist.artworkPath);
    if (!(await isPathWithinRoot(resolved, library.path))) return null;
    try {
      const stat = await fs.stat(resolved);
      return stat.isFile() ? resolved : null;
    } catch {
      return null;
    }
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
      artistArtworkUrl: artistRows[0]?.artworkPath ? `/api/artists/${artistRows[0].id}/artwork` : null,
      albumArtworkUrl: album?.artworkPath ? `/api/albums/${album.id}/artwork` : null,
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
    const sidecarFiles: string[] = [];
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
          } else if (ext === '.lrc' || ext === '.txt') {
            // Only valid sidecars count as present. Empty, malformed, or unreadable
            // files must retire an older active asset rather than leave stale lyrics.
            try {
              const sidecar = await fs.readFile(full, 'utf8');
              const isPlainText = ext === '.txt';
              if (isPlainText ? sidecar.trim().length > 0 : isLrcContentValid(sidecar)) {
                sidecarFiles.push(full);
              }
            } catch {
              // Unreadable sidecars are treated as unavailable during reconciliation.
            }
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

    // Reconcile missing local lyric sidecars only after every original/instrumental
    // file has been imported. Both variants can point to the same logical song.
    let reconciledSongs = 0;
    let unavailableSongs = 0;
    const knownSongs = await this.repo.findSongsByLibrary(libraryId);
    for (const song of knownSongs) {
      const hasOriginal = Boolean(song.mainAudioPath && fsSync.existsSync(song.mainAudioPath));
      const hasInstrumental = Boolean(song.instrumentalAudioPath && fsSync.existsSync(song.instrumentalAudioPath));
      const patch: Partial<SongRecord> = {};
      if (song.mainAudioPath && !hasOriginal) patch.mainAudioPath = null;
      if (song.instrumentalAudioPath && !hasInstrumental) patch.instrumentalAudioPath = null;
      if (Object.keys(patch).length > 0) {
        await this.repo.updateSongPathsAndVersion(song.id, patch);
        reconciledSongs++;
      }
      await this.repo.deactivateMissingLocalLyricAssets(song.id, sidecarFiles);

      // Keep the legacy playback table aligned with the active revisioned assets.
      // Empty paths clear deleted local sidecars instead of leaving stale references.
      const reconciledAssets = await this.repo.listLyricAssets(song.id);
      const activeLrc = reconciledAssets.find((asset) => asset.format === 'lrc' && asset.isActive);
      const activeElrc = reconciledAssets.find((asset) => asset.format === 'elrc' && asset.isActive);
      const legacyLyrics = await this.repo.getLyricsBySongId(song.id);
      if (legacyLyrics || activeLrc || activeElrc) {
        await this.repo.upsertLyricsPaths({
          songId: song.id,
          lrcPath: activeLrc?.filePath ?? null,
          elrcPath: activeElrc?.filePath ?? null,
          source: activeLrc?.source ?? activeElrc?.source ?? undefined,
        });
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
    let rawTitle = baseName;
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
    const dashMatch = baseName.match(
      /^(.*?)\s*-\s*(.*?)(?:\s*[\(\[\{](?:Instrumental|Karaoke|Vocals|Backing|Inst|Inst\.)[^\)\]\}]*[\)\]\}])?$/i,
    );
    if (dashMatch) {
      if (parsedArtists.length === 0 && dashMatch[1]) parsedArtists = parseArtists(dashMatch[1]);
      if (rawTitle === baseName && dashMatch[2]) rawTitle = dashMatch[2].trim();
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

    // Discover sidecars once per logical song/format. If multiple files match the
    // same format, leave them untouched rather than attaching an ambiguous lyric.
    const dir = path.dirname(audioFullPath);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const candidates = new Map<'lrc' | 'elrc' | 'txt', string[]>();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      const format: 'lrc' | 'elrc' | 'txt' | null = lower.endsWith('.elrc.lrc')
        ? 'elrc'
        : lower.endsWith('.lrc') ? 'lrc' : lower.endsWith('.txt') ? 'txt' : null;
      if (!format) continue;
      const suffixLength = format === 'elrc' ? 9 : 4;
      const sideBase = entry.name.slice(0, -suffixLength);
      if (!matchesSidecarLyricStem(sideBase, baseName, normalizedTitle)) continue;
      const candidate = path.join(dir, entry.name);
      try {
        const content = await fs.readFile(candidate, 'utf8');
        const valid = format === 'txt' ? content.trim().length > 0 : isLrcContentValid(content);
        if (!valid) continue;
        const found = candidates.get(format) ?? [];
        found.push(candidate);
        candidates.set(format, found);
      } catch {
        // An unreadable sidecar is not imported or used to deactivate another asset.
      }
    }

    const legacyPaths: { lrcPath?: string; elrcPath?: string } = {};
    for (const format of ['lrc', 'elrc', 'txt'] as const) {
      const matches = candidates.get(format) ?? [];
      if (matches.length !== 1) continue;
      const filePath = matches[0];
      const content = await fs.readFile(filePath);
      const checksum = crypto.createHash('sha256').update(content).digest('hex');
      await this.repo.reconcileLocalLyricAsset({
        songId: song.id, format, language: 'und', filePath, checksum, source: 'local',
      });
      if (format === 'lrc') legacyPaths.lrcPath = filePath;
      if (format === 'elrc') legacyPaths.elrcPath = filePath;
    }

    if (legacyPaths.lrcPath || legacyPaths.elrcPath) {
      await this.repo.upsertLyricsPaths({
        songId: song.id, ...legacyPaths, source: 'local',
      });
    }

    return song;
  }
}
