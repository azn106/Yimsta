import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import crypto from 'crypto';
import { db } from '../db/index.js';
import { libraries, artists, albums, songs, lyrics, songArtists, playlistSongs, favorites, queueItems } from '../db/schema.js';
import { eq, and, or, isNull, isNotNull, inArray, sql } from 'drizzle-orm';
import * as mm from 'music-metadata';
import { parseArtists, getOrCreateArtist, syncSongArtists, normalizeMultiArtistsInDatabase, cleanupOrphanedRecords } from './artist-utils.js';
export { parseArtists, getOrCreateArtist, syncSongArtists, normalizeMultiArtistsInDatabase, cleanupOrphanedRecords };
import { isLrcContentValid } from './lyrics.js';

// Setup artwork cache directory
export function getArtworkDir(): string {
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(process.cwd(), 'data');
  return path.join(dataDir, 'artwork');
}

/**
 * Selects the best front-cover image from embedded ID3/metadata pictures.
 */
export function selectFrontCover(pictures?: mm.IPicture[]): mm.IPicture | null {
  if (!pictures || pictures.length === 0) return null;

  // 1. Look for explicit Cover (front)
  const frontCover = pictures.find(p => {
    const typeStr = (p.type || '').toLowerCase();
    return typeStr.includes('front') || typeStr.includes('cover (front)') || typeStr === 'cover';
  });
  if (frontCover) return frontCover;

  // 2. If no explicit front cover, avoid known back cover, leaflet, or icon if others exist
  const nonBackCover = pictures.find(p => {
    const typeStr = (p.type || '').toLowerCase();
    return !typeStr.includes('back') && !typeStr.includes('leaflet') && !typeStr.includes('icon');
  });
  if (nonBackCover) return nonBackCover;

  // 3. Fallback to first available picture
  return pictures[0];
}

/**
 * Saves picture buffer to cached artwork directory using content-based SHA-256 hash.
 * Returns the cached filename (e.g. hash.jpg or hash.png).
 */
export async function saveArtworkBuffer(data: Buffer | Uint8Array, format?: string): Promise<string> {
  const artworkDir = getArtworkDir();
  if (!fsSync.existsSync(artworkDir)) {
    await fs.mkdir(artworkDir, { recursive: true });
  }

  let ext = 'jpg';
  const fmt = (format || '').toLowerCase();
  if (fmt.includes('png')) {
    ext = 'png';
  } else if (fmt.includes('webp')) {
    ext = 'webp';
  } else if (fmt.includes('gif')) {
    ext = 'gif';
  } else if (data && data.length >= 4) {
    if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47) {
      ext = 'png';
    } else if (data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF) {
      ext = 'jpg';
    } else if (
      data.length >= 12 &&
      data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
      data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
    ) {
      ext = 'webp';
    }
  }

  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const filename = `${hash}.${ext}`;
  const filePath = path.join(artworkDir, filename);

  if (!fsSync.existsSync(filePath)) {
    await fs.writeFile(filePath, Buffer.from(data));
  }

  return filename;
}

/**
 * Saves embedded picture buffer to cached artwork directory using content-based SHA-256 hash.
 * Returns the cached filename (e.g. hash.jpg or hash.png).
 */
export async function saveEmbeddedArtwork(picture: mm.IPicture): Promise<string> {
  return await saveArtworkBuffer(picture.data, picture.format);
}

export interface ScannedMediaMetadata {
  artists: string[];
  albumArtist?: string;
  album: string;
  title: string;
  duration: number;
  trackNumber?: number;
  discNumber?: number;
  genre?: string;
  year?: number;
  variant: 'original' | 'instrumental' | 'vocal';
  fileSize: number;
  format: string;
  artworkPath?: string;
}

export const SUPPORTED_AUDIO_EXTS = new Set([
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

/**
 * Normalizes a base filename for matching (trims whitespace and lowercases).
 */
export function normalizeBaseName(base: string): string {
  return base.trim().toLowerCase();
}

/**
 * Strips variant suffixes/tags like (Instrumental), [Instrumental], - Instrumental, (Inst), [Inst.], (Karaoke), (Vocals), (Backing Track), etc.
 */
export function cleanSongTitle(rawTitle: string): string {
  if (!rawTitle) return '';
  let title = rawTitle.trim();

  // Strip bracketed/parenthesized variant markers:
  // Matches: (Instrumental), [Instrumental], {Instrumental}, (Inst), [Inst.], (Instrumental Version), (Official Instrumental), (Karaoke Version), (Backing Track), (Vocals), (Acapella), etc.
  title = title.replace(
    /\s*[\(\[\{]\s*(?:official\s+)?(?:instrumental|inst\.?|karaoke|backing\s+version|backing\s+track|backing|vocals?|vocal|acapella|acappella)\s*(?:version|track)?\s*[\)\]\}]\s*$/gi,
    ''
  );

  // Strip trailing dashed variant markers:
  // Matches: " - Instrumental", " - Official Instrumental", " - Karaoke", " - Backing Track", " - Inst"
  title = title.replace(
    /\s*-\s*(?:official\s+)?(?:instrumental|inst\.?|karaoke|backing\s+version|backing\s+track|backing|vocals?|vocal|acapella|acappella)\s*(?:version|track)?\s*$/gi,
    ''
  );

  // Strip any leftover explicit variant in parentheses anywhere
  title = title.replace(
    /\s*\((instrumental|karaoke|vocals|backing version|backing)\)\s*/gi,
    ''
  );

  return title.trim() || rawTitle.trim();
}

/**
 * Normalizes a song title for consistent identity comparison (cleaned, lowercase, single spaces).
 */
export function normalizeSongTitle(title: string): string {
  return cleanSongTitle(title)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detects whether an audio file represents an instrumental variant, vocal variant, or original track.
 */
export function detectAudioVariant(baseName: string, title?: string): 'original' | 'instrumental' | 'vocal' {
  const lowerBase = baseName.toLowerCase();
  const lowerTitle = (title || '').toLowerCase();

  const isInst = (text: string) =>
    /\b(instrumental|karaoke|backing)\b/i.test(text) ||
    /[\(\[\{_\-\s](inst|inst\.)[\)\]\}_\-\s]/i.test(text) ||
    /[\(\[\{_\-\s](inst|inst\.)\s*$/i.test(text) ||
    /^inst[\-_\s]/i.test(text) ||
    text.endsWith('(inst)') ||
    text.endsWith('[inst]') ||
    text.endsWith('_inst') ||
    text.endsWith('-inst');

  const isVoc = (text: string) =>
    /\b(vocals?|acapella|acappella)\b/i.test(text);

  if (isInst(lowerBase) || isInst(lowerTitle)) {
    return 'instrumental';
  }
  if (isVoc(lowerBase) || isVoc(lowerTitle)) {
    return 'vocal';
  }
  return 'original';
}

/**
 * Normalizes title/filename by removing variant tags like (Instrumental), (Karaoke), etc.
 */
export function cleanVariantFromBaseName(base: string): string {
  return normalizeSongTitle(base);
}

/**
 * Extracts metadata, artwork, and variant information from an audio file.
 */
export async function extractSongMetadata(fullPath: string, filename?: string): Promise<ScannedMediaMetadata> {
  const safeFilename = filename || path.basename(fullPath);
  const ext = path.extname(safeFilename).toLowerCase();
  const baseName = path.basename(safeFilename, ext);

  let title = baseName;
  let parsedArtists: string[] = [];
  let albumArtist: string | undefined = undefined;
  let album = 'Unknown Album';
  let duration = 0;
  let trackNumber: number | undefined = undefined;
  let discNumber: number | undefined = undefined;
  let genre: string | undefined = undefined;
  let year: number | undefined = undefined;
  let fileSize = 0;
  let format = ext.replace('.', '');
  let artworkFilename: string | undefined = undefined;

  try {
    const stats = await fs.stat(fullPath);
    fileSize = stats.size;

    const metadata = await mm.parseFile(fullPath, { duration: true });
    if (metadata.format.duration) {
      duration = Math.round(metadata.format.duration);
    }
    if (metadata.format.container) {
      format = metadata.format.container;
    }

    const common = metadata.common;
    if (common.title) {
      title = common.title.trim();
    }

    if (common.artists && common.artists.length > 0) {
      parsedArtists = parseArtists(common.artist, common.artists);
    } else if (common.artist) {
      parsedArtists = parseArtists(common.artist);
    } else if (common.albumartist) {
      parsedArtists = parseArtists(common.albumartist);
    }

    if (common.albumartist) {
      albumArtist = common.albumartist.trim();
    }

    if (common.album) {
      album = common.album.trim();
    }
    if (common.track && common.track.no) {
      trackNumber = common.track.no;
    }
    if (common.disk && common.disk.no) {
      discNumber = common.disk.no;
    }
    if (common.genre && common.genre.length > 0) {
      genre = common.genre.join(', ');
    }
    if (common.year) {
      year = common.year;
    }

    if (common.picture && common.picture.length > 0) {
      const selectedPic = selectFrontCover(common.picture);
      if (selectedPic) {
        artworkFilename = await saveEmbeddedArtwork(selectedPic);
      }
    }
  } catch (err) {
    console.warn(`[Scanner] Failed to read audio metadata for ${safeFilename}, using filename fallbacks:`, err);
  }

  // Detect variant
  const variant = detectAudioVariant(baseName, title);

  // Filename pattern fallback: "Artist - Title"
  const match = baseName.match(/^(.*?)\s*-\s*(.*?)(?:\s*[\(\[\{](?:Instrumental|Karaoke|Vocals|Backing|Inst|Inst\.)[^\)\]\}]*[\)\]\}])?$/i);
  if (match) {
    if (parsedArtists.length === 0 || (parsedArtists.length === 1 && parsedArtists[0] === 'Unknown Artist')) {
      if (match[1]) {
        parsedArtists = parseArtists(match[1]);
      }
    }
    if (title === baseName && match[2]) {
      title = match[2].trim();
    }
  }

  if (parsedArtists.length === 0) {
    parsedArtists = ['Unknown Artist'];
  }

  const cleanTitle = cleanSongTitle(title);

  return {
    artists: parsedArtists,
    albumArtist,
    album,
    title: cleanTitle,
    duration,
    trackNumber,
    discNumber,
    genre,
    year,
    variant,
    fileSize,
    format,
    artworkPath: artworkFilename,
  };
}

/**
 * Searches for matching .elrc.lrc and .lrc sidecar files in the directory of an audio file.
 * Returns separate paths for standard LRC and ELRC files.
 */
export async function findLyricsForAudio(audioFullPath: string, songTitle: string): Promise<{ lrc: string | null; elrc: string | null }> {
  const dir = path.dirname(audioFullPath);
  if (!fsSync.existsSync(dir)) return { lrc: null, elrc: null };

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const audioExt = path.extname(audioFullPath);
    const audioBase = path.basename(audioFullPath, audioExt);
    const normAudioBase = normalizeBaseName(audioBase);
    const cleanAudioBase = cleanVariantFromBaseName(audioBase);
    const songTitleNorm = normalizeBaseName(songTitle);

    const elrcCandidates: string[] = [];
    const stdLrcCandidates: string[] = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.elrc.lrc')) {
        elrcCandidates.push(path.join(dir, entry.name));
      } else if (lower.endsWith('.lrc')) {
        stdLrcCandidates.push(path.join(dir, entry.name));
      }
    }

    const rankCandidates = async (candidates: string[]): Promise<string | null> => {
      // 1. Exact base match
      for (const p of candidates) {
        const name = path.basename(p);
        const isElrc = name.toLowerCase().endsWith('.elrc.lrc');
        const extLen = isElrc ? 9 : 4;
        const lrcBase = name.slice(0, -extLen);
        if (normalizeBaseName(lrcBase) === normAudioBase) {
          if (await validateLrcFile(p)) return p;
        }
      }
      // 2. Clean base match
      for (const p of candidates) {
        const name = path.basename(p);
        const isElrc = name.toLowerCase().endsWith('.elrc.lrc');
        const extLen = isElrc ? 9 : 4;
        const lrcBase = name.slice(0, -extLen);
        if (cleanVariantFromBaseName(lrcBase) === cleanAudioBase) {
          if (await validateLrcFile(p)) return p;
        }
      }
      // 3. Title match
      for (const p of candidates) {
        const name = path.basename(p);
        const isElrc = name.toLowerCase().endsWith('.elrc.lrc');
        const extLen = isElrc ? 9 : 4;
        const lrcBase = name.slice(0, -extLen);
        const lrcNorm = normalizeBaseName(lrcBase);
        const lrcClean = cleanVariantFromBaseName(lrcBase);
        if (lrcNorm === songTitleNorm || lrcClean === songTitleNorm) {
          if (await validateLrcFile(p)) return p;
        }
      }
      return null;
    };

    const elrcMatch = await rankCandidates(elrcCandidates);
    const stdLrcMatch = await rankCandidates(stdLrcCandidates);

    return { lrc: stdLrcMatch, elrc: elrcMatch };
  } catch (err) {
    console.warn(`[Scanner] Error searching lyrics for ${audioFullPath}:`, err);
    return { lrc: null, elrc: null };
  }
}

async function validateLrcFile(filePath: string): Promise<boolean> {
  try {
    if (!fsSync.existsSync(filePath)) return false;
    const content = await fs.readFile(filePath, 'utf-8');
    return isLrcContentValid(content);
  } catch {
    return false;
  }
}

/**
 * Locates an existing song record in the database for a given library, title, and artist set.
 * Matches by:
 * 1. Exact audio path (mainAudioPath or instrumentalAudioPath)
 * 2. Library ID + normalized title + exact logical artist set match
 */
export async function findExistingSongRecord(
  libraryId: number,
  cleanTitle: string,
  artistIds: number[],
  audioFullPath?: string
): Promise<any | null> {
  // 1. Direct path lookup
  if (audioFullPath) {
    const byPath = await db.select().from(songs).where(
      and(
        eq(songs.libraryId, libraryId),
        or(
          eq(songs.mainAudioPath, audioFullPath),
          eq(songs.instrumentalAudioPath, audioFullPath)
        )
      )
    ).limit(1);
    if (byPath.length > 0) {
      return byPath[0];
    }
  }

  // Fetch all candidates for library
  const candidates = await db.select().from(songs).where(
    eq(songs.libraryId, libraryId)
  );

  // 2. Standard title + artist match
  const normTargetTitle = normalizeSongTitle(cleanTitle);
  const titleMatches = candidates.filter(s => normalizeSongTitle(s.title) === normTargetTitle);
  if (titleMatches.length > 0) {
    const targetArtistIdSet = new Set(artistIds);
    for (const candidate of titleMatches) {
      const candSongArtists = await db.select().from(songArtists).where(eq(songArtists.songId, candidate.id));
      const candArtistIdSet = new Set(candSongArtists.length > 0 ? candSongArtists.map(sa => sa.artistId) : [candidate.artistId]);
      if (candArtistIdSet.size === targetArtistIdSet.size) {
        let allMatch = true;
        for (const id of targetArtistIdSet) {
          if (!candArtistIdSet.has(id)) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          return candidate;
        }
      }
    }
  }

  // 3. Stale / Missing Path Lookup (Rename / Move detection) with strict evidence and variant safety
  if (audioFullPath) {
    const missingPathSongs = candidates.filter(s => {
      const mainMissing = s.mainAudioPath && !fsSync.existsSync(s.mainAudioPath);
      const instMissing = s.instrumentalAudioPath && !fsSync.existsSync(s.instrumentalAudioPath);
      return mainMissing || instMissing;
    });

    if (missingPathSongs.length > 0) {
      const targetArtistIdSet = new Set(artistIds);
      const newDir = path.dirname(audioFullPath);
      const newBase = path.basename(audioFullPath).toLowerCase();
      const newVariant = detectAudioVariant(newBase, cleanTitle);

      let bestCandidate: any = null;
      let bestScore = -1;

      for (const candidate of missingPathSongs) {
        const candidateIsInst = candidate.instrumentalAudioPath && !candidate.mainAudioPath;
        const incomingIsInst = newVariant === 'instrumental';
        if (candidateIsInst !== incomingIsInst && candidate.mainAudioPath && candidate.instrumentalAudioPath) {
          // Song has both, can fit either
        } else if (candidateIsInst && !incomingIsInst) {
          continue; // Don't let main audio claim an instrumental-only missing path
        } else if (!candidateIsInst && incomingIsInst) {
          continue; // Don't let instrumental audio claim a main-only missing path
        }

        let score = 0;
        const candSongArtists = await db.select().from(songArtists).where(eq(songArtists.songId, candidate.id));
        const candArtistIdSet = new Set(candSongArtists.length > 0 ? candSongArtists.map(sa => sa.artistId) : [candidate.artistId]);

        let artistMatch = (candArtistIdSet.size === targetArtistIdSet.size);
        if (artistMatch) {
          for (const id of targetArtistIdSet) {
            if (!candArtistIdSet.has(id)) {
              artistMatch = false;
              break;
            }
          }
        }

        if (!artistMatch) continue;
        score += 10; // Artist match base score

        const oldPath = candidate.mainAudioPath && !fsSync.existsSync(candidate.mainAudioPath) 
          ? candidate.mainAudioPath 
          : candidate.instrumentalAudioPath;

        if (oldPath) {
          const oldDir = path.dirname(oldPath);
          const oldBase = path.basename(oldPath).toLowerCase();
          const oldTitleNorm = normalizeSongTitle(candidate.title);

          if (oldDir === newDir) {
            score += 20; // Same directory (rename or move within same dir)
          }

          if (candidate.fileSize && candidate.fileSize > 0) {
            score += 15; // Has recorded file size
          }

          if (oldBase === newBase) {
            score += 30; // Same filename
          }

          const newTitleNorm = normTargetTitle;
          const tokenizeWords = (text: string) =>
            text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
          const oldWords = tokenizeWords(oldTitleNorm);
          const newWords = tokenizeWords(newTitleNorm);
          const oldWordSet = new Set(oldWords);
          const newWordSet = new Set(newWords);
          const allOldInNew = oldWords.length > 0 && oldWords.every(w => newWordSet.has(w));
          const allNewInOld = newWords.length > 0 && newWords.every(w => oldWordSet.has(w));

          if (oldTitleNorm === newTitleNorm || allOldInNew || allNewInOld) {
            score += 25;
          } else if (oldBase !== newBase) {
            continue; // Insufficient title correlation / evidence
          }
        }

        // Deterministic tie-breaking: prefer lower candidate.id if scores are equal
        if (score > bestScore || (score === bestScore && bestCandidate && candidate.id < bestCandidate.id)) {
          bestScore = score;
          bestCandidate = candidate;
        }
      }

      if (bestCandidate && bestScore >= 45) {
        return bestCandidate;
      }
    }
  }

  return null;
}

// Per-key promise chain queue for serializing concurrent imports/mutations on the same logical song
const songLockQueues = new Map<string, Promise<unknown>>();

export async function withSongLock<T>(
  libraryId: number,
  normalizedTitle: string,
  fn: () => Promise<T>
): Promise<T> {
  const lockKey = `${libraryId}:${normalizedTitle}`;

  const previous = songLockQueues.get(lockKey) ?? Promise.resolve();

  const current = previous
    .catch(() => {})
    .then(() => fn());

  songLockQueues.set(lockKey, current);

  try {
    return await current;
  } finally {
    if (songLockQueues.get(lockKey) === current) {
      songLockQueues.delete(lockKey);
    }
  }
}

/**
 * Reconciles and consolidates duplicate song rows in the database for the given library.
 * Preserves all audio paths, metadata, artwork, lyrics, playlist items, queue items, and favorites.
 * NEVER deletes files from disk!
 */
export async function reconcileDuplicateSongs(libraryId: number, filterTitle?: string): Promise<number> {
  const libSongs = await db.select().from(songs).where(eq(songs.libraryId, libraryId));
  if (libSongs.length <= 1) return 0;

  // Group songs by (artistKey, normalizedTitle)
  const groups = new Map<string, typeof libSongs>();

  for (const song of libSongs) {
    if (filterTitle && normalizeSongTitle(song.title) !== normalizeSongTitle(filterTitle)) {
      continue;
    }

    const normTitle = normalizeSongTitle(song.title);
    
    // Get all artist IDs for this song
    const songArtistRows = await db.select().from(songArtists).where(eq(songArtists.songId, song.id));
    const artistIdList = songArtistRows.length > 0 ? songArtistRows.map(sa => sa.artistId) : [song.artistId];
    
    // Fetch artist names for normalized comparison
    const artistNames: string[] = [];
    for (const aId of Array.from(new Set(artistIdList))) {
      const a = await db.select().from(artists).where(eq(artists.id, aId)).limit(1);
      if (a.length > 0) {
        artistNames.push(a[0].name.toLowerCase().trim());
      }
    }
    const artistKey = artistNames.sort().join(';') || `id_${song.artistId}`;
    const groupKey = `${artistKey}|${normTitle}`;

    if (!groups.has(groupKey)) {
      groups.set(groupKey, []);
    }
    groups.get(groupKey)!.push(song);
  }

  let mergedCount = 0;

  for (const [, candidates] of groups) {
    if (candidates.length <= 1) continue;

    const groupNormTitle = normalizeSongTitle(candidates[0].title);
    await withSongLock(libraryId, groupNormTitle, async () => {
      // Re-fetch current candidate records from DB to ensure they still exist
      const candidateIds = candidates.map(c => c.id);
      const currentCandidates = await db.select().from(songs).where(
        inArray(songs.id, candidateIds)
      );
      if (currentCandidates.length <= 1) return;

      // Helper to determine if a file path is truly an instrumental variant
      const isInstFile = (filePath: string | null | undefined, title?: string) => {
        if (!filePath) return false;
        const base = path.basename(filePath);
        return detectAudioVariant(base, title) === 'instrumental';
      };

      // Find real main audio (non-instrumental file)
      let realMainAudioPath: string | null = null;
      // Find real instrumental audio
      let realInstrumentalAudioPath: string | null = null;

      for (const c of currentCandidates) {
        if (c.mainAudioPath) {
          if (isInstFile(c.mainAudioPath, c.title) || c.variant === 'instrumental') {
            if (!realInstrumentalAudioPath) {
              realInstrumentalAudioPath = c.mainAudioPath;
            } else if (realInstrumentalAudioPath !== c.mainAudioPath) {
              console.warn(`[Scanner] Duplicate reconciliation: multiple distinct instrumental files found for "${c.title}" (${realInstrumentalAudioPath} vs ${c.mainAudioPath})`);
            }
          } else {
            if (!realMainAudioPath && fsSync.existsSync(c.mainAudioPath)) {
              realMainAudioPath = c.mainAudioPath;
            } else if (!realMainAudioPath) {
              realMainAudioPath = c.mainAudioPath;
            } else if (realMainAudioPath !== c.mainAudioPath) {
              console.warn(`[Scanner] Duplicate reconciliation: multiple distinct normal audio files found for "${c.title}" (${realMainAudioPath} vs ${c.mainAudioPath})`);
            }
          }
        }

        if (c.instrumentalAudioPath) {
          if (!realInstrumentalAudioPath) {
            realInstrumentalAudioPath = c.instrumentalAudioPath;
          } else if (realInstrumentalAudioPath !== c.instrumentalAudioPath) {
            console.warn(`[Scanner] Duplicate reconciliation: multiple distinct instrumental audio paths found for "${c.title}" (${realInstrumentalAudioPath} vs ${c.instrumentalAudioPath})`);
          }
        }
      }

      // Sort candidates to pick the best primary record
      currentCandidates.sort((a, b) => {
        // 1. Record whose mainAudioPath is equal to realMainAudioPath (if realMainAudioPath exists)
        const aHasMain = realMainAudioPath && a.mainAudioPath === realMainAudioPath ? 1 : 0;
        const bHasMain = realMainAudioPath && b.mainAudioPath === realMainAudioPath ? 1 : 0;
        if (aHasMain !== bHasMain) return bHasMain - aHasMain;

        // 2. Record with variant === 'original'
        const aIsOrig = a.variant === 'original' ? 1 : 0;
        const bIsOrig = b.variant === 'original' ? 1 : 0;
        if (aIsOrig !== bIsOrig) return bIsOrig - aIsOrig;

        // 3. Lowest ID
        return a.id - b.id;
      });

      const primary = currentCandidates[0];
      const duplicates = currentCandidates.slice(1);

      let albumId = primary.albumId;
      let duration = primary.duration;
      let artworkPath = primary.artworkPath;
      let lyricOffset = primary.lyricOffset;
      let lrcOffset = primary.lrcOffset;
      let elrcOffset = primary.elrcOffset;

      for (const dup of duplicates) {
        if (!albumId && dup.albumId) albumId = dup.albumId;
        if ((!duration || duration === 0) && dup.duration) duration = dup.duration;
        if (!artworkPath && dup.artworkPath) artworkPath = dup.artworkPath;
        if (lyricOffset === 0 && dup.lyricOffset !== 0) lyricOffset = dup.lyricOffset;
        if (lrcOffset === 0 && dup.lrcOffset !== 0) lrcOffset = dup.lrcOffset;
        if (elrcOffset === 0 && dup.elrcOffset !== 0) elrcOffset = dup.elrcOffset;

        // Move playlist entries safely
        const dupPlaylistSongs = await db.select().from(playlistSongs).where(eq(playlistSongs.songId, dup.id));
        for (const ps of dupPlaylistSongs) {
          const existingPrimaryPs = await db.select().from(playlistSongs).where(
            and(eq(playlistSongs.playlistId, ps.playlistId), eq(playlistSongs.songId, primary.id))
          ).limit(1);
          if (existingPrimaryPs.length === 0) {
            await db.update(playlistSongs).set({ songId: primary.id }).where(eq(playlistSongs.id, ps.id));
          } else {
            await db.delete(playlistSongs).where(eq(playlistSongs.id, ps.id));
          }
        }

        // Move queue items
        await db.update(queueItems).set({ songId: primary.id }).where(eq(queueItems.songId, dup.id));

        // Move favorites safely (prevent unique constraint collision on favorites(userId, songId))
        const dupFavs = await db.select().from(favorites).where(eq(favorites.songId, dup.id));
        for (const fav of dupFavs) {
          const existingPrimaryFav = await db.select().from(favorites).where(
            and(eq(favorites.userId, fav.userId), eq(favorites.songId, primary.id))
          ).limit(1);
          if (existingPrimaryFav.length === 0) {
            await db.update(favorites).set({ songId: primary.id }).where(eq(favorites.id, fav.id));
          } else {
            await db.delete(favorites).where(eq(favorites.id, fav.id));
          }
        }

        // Merge lyrics records (migrate all valid lyric rows / paths safely)
        const dupLyrics = await db.select().from(lyrics).where(eq(lyrics.songId, dup.id));
        const primaryLyrics = await db.select().from(lyrics).where(eq(lyrics.songId, primary.id));

        let primaryLrcRecord = primaryLyrics.length > 0 ? primaryLyrics[0] : null;

        for (const dupL of dupLyrics) {
          if (!primaryLrcRecord) {
            await db.update(lyrics).set({ songId: primary.id }).where(eq(lyrics.id, dupL.id));
            primaryLrcRecord = dupL;
          } else {
            const updates: any = {};
            if ((!primaryLrcRecord.lrcPath || primaryLrcRecord.lrcPath.trim().length === 0) && dupL.lrcPath && dupL.lrcPath.trim().length > 0) {
              updates.lrcPath = dupL.lrcPath;
              primaryLrcRecord.lrcPath = dupL.lrcPath;
            }
            if ((!primaryLrcRecord.elrcPath || primaryLrcRecord.elrcPath.trim().length === 0) && dupL.elrcPath && dupL.elrcPath.trim().length > 0) {
              updates.elrcPath = dupL.elrcPath;
              primaryLrcRecord.elrcPath = dupL.elrcPath;
            }
            if (Object.keys(updates).length > 0) {
              await db.update(lyrics).set(updates).where(eq(lyrics.id, primaryLrcRecord.id));
            }
            await db.delete(lyrics).where(eq(lyrics.id, dupL.id));
          }
        }

        // Preserve UNION of all artist relationships
        const dupSongArtists = await db.select().from(songArtists).where(eq(songArtists.songId, dup.id));
        const dupArtistIds = dupSongArtists.length > 0 ? dupSongArtists.map(sa => sa.artistId) : [dup.artistId];

        const primarySongArtists = await db.select().from(songArtists).where(eq(songArtists.songId, primary.id));
        const primaryArtistIds = new Set(primarySongArtists.map(sa => sa.artistId));
        if (primarySongArtists.length === 0 && primary.artistId) {
          primaryArtistIds.add(primary.artistId);
          await db.insert(songArtists).values({ songId: primary.id, artistId: primary.artistId, position: 0 });
        }

        let nextPos = primarySongArtists.length;
        for (const aId of dupArtistIds) {
          if (!primaryArtistIds.has(aId)) {
            await db.insert(songArtists).values({
              songId: primary.id,
              artistId: aId,
              position: nextPos++,
            });
            primaryArtistIds.add(aId);
          }
        }

        // Remove duplicate's songArtists entries
        await db.delete(songArtists).where(eq(songArtists.songId, dup.id));

        // Delete the duplicate song record from database ONLY (do NOT delete audio files on disk!)
        await db.delete(songs).where(eq(songs.id, dup.id));
        mergedCount++;
      }

      // Update primary song with reconciled data
      await db.update(songs).set({
        mainAudioPath: realMainAudioPath || null,
        instrumentalAudioPath: realInstrumentalAudioPath || null,
        albumId,
        duration,
        artworkPath,
        variant: realMainAudioPath ? 'original' : 'instrumental',
        lyricOffset,
        lrcOffset,
        elrcOffset,
      }).where(eq(songs.id, primary.id));
    });
  }

  return mergedCount;
}

export interface CanonicalImportMetadata {
  title?: string;
  artist?: string;
  artists?: string[];
  album?: string;
  duration?: number;
  trackNumber?: number;
  discNumber?: number;
  year?: number;
  artworkUrl?: string;
}

/**
 * Incrementally imports or updates a single audio file into the database.
 */
export async function importSingleAudioFile(
  libraryId: number,
  audioFullPath: string,
  canonicalMeta?: CanonicalImportMetadata
): Promise<any> {
  if (!fsSync.existsSync(audioFullPath)) {
    return null;
  }

  const metadata = await extractSongMetadata(audioFullPath);

  // If canonical metadata is supplied from the authoritative download pipeline,
  // apply it so file-tag omissions or filename-guessing never degrade metadata.
  if (canonicalMeta) {
    if (canonicalMeta.title) {
      metadata.title = cleanSongTitle(canonicalMeta.title);
    }
    if (canonicalMeta.artists?.length) {
      metadata.artists = parseArtists(undefined, canonicalMeta.artists);
    } else if (canonicalMeta.artist) {
      metadata.artists = parseArtists(canonicalMeta.artist);
    }
    if (canonicalMeta.album && !['spotify playlist', 'youtube playlist', 'unknown album', 'single'].includes(canonicalMeta.album.toLowerCase())) {
      metadata.album = canonicalMeta.album;
    }
    if (canonicalMeta.duration && canonicalMeta.duration > 0 && (!metadata.duration || metadata.duration <= 0)) {
      metadata.duration = canonicalMeta.duration;
    }
    if (canonicalMeta.trackNumber && !metadata.trackNumber) {
      metadata.trackNumber = canonicalMeta.trackNumber;
    }
    if (canonicalMeta.discNumber && !metadata.discNumber) {
      metadata.discNumber = canonicalMeta.discNumber;
    }
    if (canonicalMeta.year && !metadata.year) {
      metadata.year = canonicalMeta.year;
    }

    // If artwork is not yet extracted from audio file, download and cache canonical artwork
    if (!metadata.artworkPath && canonicalMeta.artworkUrl) {
      try {
        const artRes = await fetch(canonicalMeta.artworkUrl);
        if (artRes.ok) {
          const artBuf = Buffer.from(await artRes.arrayBuffer());
          const fmt = artRes.headers.get('content-type') || 'image/jpeg';
          metadata.artworkPath = await saveArtworkBuffer(artBuf, fmt);
        }
      } catch (artErr) {
        console.warn('[Scanner] Failed downloading canonical artwork notice:', artErr);
      }
    }
  }

  const matchedLyrics = await findLyricsForAudio(audioFullPath, metadata.title);
  const normTitle = normalizeSongTitle(metadata.title);

  const imported = await withSongLock(libraryId, normTitle, async () => {
    // 1. Upsert all Artists
    const artistIds: number[] = [];
    for (const artistName of metadata.artists) {
      const aId = await getOrCreateArtist(artistName);
      artistIds.push(aId);
    }
    const primaryArtistId = artistIds[0] || (await getOrCreateArtist('Unknown Artist'));

    // 2. Upsert Album
    let albumId: number | null = null;
    if (metadata.album) {
      let albumArtistId = primaryArtistId;
      if (metadata.albumArtist) {
        albumArtistId = await getOrCreateArtist(metadata.albumArtist);
      }

      const albumRec = await db.select().from(albums).where(
        and(eq(albums.artistId, albumArtistId), eq(albums.title, metadata.album))
      ).limit(1);

      if (albumRec.length === 0) {
        const inserted = await db.insert(albums).values({
          artistId: albumArtistId,
          title: metadata.album,
          year: metadata.year,
          artworkPath: metadata.artworkPath || null,
        }).returning();
        albumId = inserted[0].id;
      } else {
        albumId = albumRec[0].id;
        const updates: any = {};
        if (metadata.year && !albumRec[0].year) updates.year = metadata.year;
        if (metadata.artworkPath && !albumRec[0].artworkPath) updates.artworkPath = metadata.artworkPath;
        if (Object.keys(updates).length > 0) {
          await db.update(albums).set(updates).where(eq(albums.id, albumId));
        }
      }
    }

    // 3. Find existing song match using unified logical identity
    const existingSong = await findExistingSongRecord(libraryId, metadata.title, artistIds, audioFullPath);
    const isInst = metadata.variant === 'instrumental';
    let songId: number;

    if (!existingSong) {
      const inserted = await db.insert(songs).values({
        libraryId,
        artistId: primaryArtistId,
        albumId,
        title: metadata.title,
        mainAudioPath: isInst ? null : audioFullPath,
        instrumentalAudioPath: isInst ? audioFullPath : null,
        duration: metadata.duration || 0,
        trackNumber: metadata.trackNumber,
        discNumber: metadata.discNumber,
        genre: metadata.genre,
        year: metadata.year,
        variant: isInst ? 'instrumental' : 'original',
        fileSize: metadata.fileSize,
        format: metadata.format,
        artworkPath: metadata.artworkPath || null,
      }).returning();
      songId = inserted[0].id;
    } else {
      songId = existingSong.id;
      const current = existingSong;
      const updates: any = {
        artistId: isInst ? current.artistId : primaryArtistId,
        albumId: isInst ? (current.albumId || albumId) : (albumId || current.albumId),
        duration: isInst ? (current.duration || metadata.duration) : (metadata.duration || current.duration),
        trackNumber: isInst ? (current.trackNumber || metadata.trackNumber) : (metadata.trackNumber || current.trackNumber),
        discNumber: isInst ? (current.discNumber || metadata.discNumber) : (metadata.discNumber || current.discNumber),
        genre: isInst ? (current.genre || metadata.genre) : (metadata.genre || current.genre),
        year: isInst ? (current.year || metadata.year) : (metadata.year || current.year),
        fileSize: isInst ? (current.fileSize || metadata.fileSize) : (metadata.fileSize || current.fileSize),
        format: isInst ? (current.format || metadata.format) : (metadata.format || current.format),
        artworkPath: isInst ? (current.artworkPath || metadata.artworkPath) : (metadata.artworkPath || current.artworkPath),
      };

      if (isInst) {
        updates.instrumentalAudioPath = audioFullPath;
        // Do not put instrumental file into mainAudioPath
      } else {
        updates.mainAudioPath = audioFullPath;
        updates.variant = 'original';
      }

      await db.update(songs).set(updates).where(eq(songs.id, songId));
    }

    // 4. Sync song_artists
    await syncSongArtists(songId, artistIds);

    // 5. Upsert Lyrics if matched
    if (matchedLyrics.lrc || matchedLyrics.elrc) {
      const existingLrc = await db.select().from(lyrics).where(eq(lyrics.songId, songId)).limit(1);
      if (existingLrc.length === 0) {
        await db.insert(lyrics).values({
          songId,
          lrcPath: matchedLyrics.lrc || '',
          elrcPath: matchedLyrics.elrc || null,
        });
      } else {
        const updates: any = {};
        if (matchedLyrics.lrc) updates.lrcPath = matchedLyrics.lrc;
        if (matchedLyrics.elrc) updates.elrcPath = matchedLyrics.elrc;
        if (Object.keys(updates).length > 0) {
          await db.update(lyrics).set(updates).where(eq(lyrics.id, existingLrc[0].id));
        }
      }
    }

    // 6. Backfill artwork for album if newly acquired (never populate artist portrait with track artwork)
    if (metadata.artworkPath && albumId) {
      await db.update(albums).set({ artworkPath: metadata.artworkPath }).where(and(eq(albums.id, albumId), isNull(albums.artworkPath)));
    }

    return await db.select().from(songs).where(eq(songs.id, songId)).limit(1);
  });

  // Reconciliation also acquires per-song locks. Run it only after releasing
  // this import's lock; calling it from inside the lock can deadlock whenever
  // duplicate rows for this title need to be merged.
  await reconcileDuplicateSongs(libraryId, metadata.title);

  // Reconciliation may consolidate duplicate rows and change the surviving ID.
  // Resolve the imported song again by its audio path so callers receive the
  // canonical row that now owns this file.
  const canonical = await db.select().from(songs).where(
    or(eq(songs.mainAudioPath, audioFullPath), eq(songs.instrumentalAudioPath, audioFullPath))
  ).limit(1);

  return canonical.length > 0 ? canonical : imported;
}

/**
 * Incrementally processes a new or modified .lrc / .elrc.lrc file.
 */
export async function importSingleLrcFile(libraryId: number, lrcFullPath: string): Promise<boolean> {
  if (!fsSync.existsSync(lrcFullPath)) return false;

  let content: string;
  try {
    content = await fs.readFile(lrcFullPath, 'utf-8');
  } catch {
    return false;
  }

  if (!isLrcContentValid(content)) {
    return false;
  }

  const dir = path.dirname(lrcFullPath);
  const name = path.basename(lrcFullPath);
  const isElrc = name.toLowerCase().endsWith('.elrc.lrc');
  const extLen = isElrc ? 9 : 4;
  const lrcBase = name.slice(0, -extLen);
  const normLrcBase = normalizeBaseName(lrcBase);
  const cleanLrcBase = cleanVariantFromBaseName(lrcBase);

  // Find candidate songs in the library
  const libSongs = await db.select().from(songs).where(eq(songs.libraryId, libraryId));
  let bestMatchSongId: number | null = null;

  for (const s of libSongs) {
    const audioPath = s.mainAudioPath || s.instrumentalAudioPath;
    if (!audioPath) continue;

    const audioDir = path.dirname(audioPath);
    if (path.resolve(audioDir) !== path.resolve(dir)) continue;

    const audioExt = path.extname(audioPath);
    const audioBase = path.basename(audioPath, audioExt);
    const normAudioBase = normalizeBaseName(audioBase);
    const cleanAudioBase = cleanVariantFromBaseName(audioBase);
    const songTitleNorm = normalizeBaseName(s.title);

    if (normAudioBase === normLrcBase || cleanAudioBase === cleanLrcBase || songTitleNorm === normLrcBase || songTitleNorm === cleanLrcBase) {
      bestMatchSongId = s.id;
      break;
    }
  }

  // Fallback match by title if directory match wasn't direct
  if (!bestMatchSongId) {
    for (const s of libSongs) {
      const songTitleNorm = normalizeBaseName(s.title);
      if (songTitleNorm === normLrcBase || songTitleNorm === cleanLrcBase) {
        bestMatchSongId = s.id;
        break;
      }
    }
  }

  if (!bestMatchSongId) return false;

  const existingLrc = await db.select().from(lyrics).where(eq(lyrics.songId, bestMatchSongId)).limit(1);
  if (existingLrc.length === 0) {
    await db.insert(lyrics).values({ 
      songId: bestMatchSongId, 
      lrcPath: isElrc ? '' : lrcFullPath,
      elrcPath: isElrc ? lrcFullPath : null
    });
    return true;
  } else {
    const updates: any = {};
    if (isElrc) {
      updates.elrcPath = lrcFullPath;
    } else {
      updates.lrcPath = lrcFullPath;
    }
    await db.update(lyrics).set(updates).where(eq(lyrics.id, existingLrc[0].id));
    return true;
  }
}

/**
 * Handles deletion or removal of an audio or lyrics file from disk.
 */
export async function removeSingleFile(libraryId: number, filePath: string): Promise<void> {
  const libraryRows = await db.select().from(libraries).where(eq(libraries.id, libraryId)).limit(1);
  const libraryRoot = libraryRows[0]?.path;
  if (!libraryRoot || !fsSync.existsSync(libraryRoot) || !fsSync.statSync(libraryRoot).isDirectory()) return;

  const ext = path.extname(filePath).toLowerCase();
  const lower = filePath.toLowerCase();
  const isLrc = lower.endsWith('.elrc.lrc') || ext === '.lrc';

  if (isLrc) {
    // Check if any lyrics record pointed to this file
    const matchedLyrics = await db.select().from(lyrics).where(or(eq(lyrics.lrcPath, filePath), eq(lyrics.elrcPath, filePath)));
    for (const l of matchedLyrics) {
      const isElrcRemove = l.elrcPath === filePath;
      const isLrcRemove = l.lrcPath === filePath;
      
      const updates: any = {};
      if (isElrcRemove) updates.elrcPath = null;
      if (isLrcRemove) updates.lrcPath = '';
      
      const newElrc = updates.elrcPath === null ? null : l.elrcPath;
      const newLrc = updates.lrcPath === '' ? '' : l.lrcPath;
      
      if ((newElrc === null || newElrc === '') && (newLrc === null || newLrc === '')) {
        await db.delete(lyrics).where(eq(lyrics.id, l.id));
      } else {
        await db.update(lyrics).set(updates).where(eq(lyrics.id, l.id));
      }
    }
    return;
  }

  // Audio file removal
  const matchingSongs = await db.select().from(songs).where(
    and(
      eq(songs.libraryId, libraryId),
      or(eq(songs.mainAudioPath, filePath), eq(songs.instrumentalAudioPath, filePath))
    )
  );

  for (const s of matchingSongs) {
    const sNormTitle = normalizeSongTitle(s.title);
    await withSongLock(libraryId, sNormTitle, async () => {
      const currentSong = await db.select().from(songs).where(eq(songs.id, s.id)).limit(1);
      if (currentSong.length === 0) return;
      const curr = currentSong[0];

      const mainStillExists = curr.mainAudioPath && curr.mainAudioPath !== filePath && fsSync.existsSync(curr.mainAudioPath);
      const instStillExists = curr.instrumentalAudioPath && curr.instrumentalAudioPath !== filePath && fsSync.existsSync(curr.instrumentalAudioPath);

      if (!mainStillExists && !instStillExists) {
        // Data-loss safeguard: preserve song metadata, playlists, favorites, and lyrics when files are unlinked or temporarily unavailable.
        console.log(`[Scanner] Preserving song ID ${curr.id} ("${curr.title}") even though no audio variants remain accessible on disk.`);
      } else if (!mainStillExists && instStillExists) {
        // Main removed, instrumental remains (never promote instrumental to mainAudioPath)
        await db.update(songs).set({
          mainAudioPath: null,
          instrumentalAudioPath: curr.instrumentalAudioPath,
          variant: 'instrumental',
        }).where(eq(songs.id, curr.id));
      } else if (mainStillExists && !instStillExists && curr.instrumentalAudioPath === filePath) {
        // Instrumental removed
        await db.update(songs).set({
          instrumentalAudioPath: null,
        }).where(eq(songs.id, curr.id));
      }
    });
  }

  await cleanupOrphanedRecords();
}

/**
 * Full library rescan and reconciliation.
 */
export async function scanLibrary(libraryId: number, dirPath: string) {
  // Validate library root path before scanning or reconciliation.
  // An unmounted, inaccessible, or non-directory root must never trigger destructive reconciliation.
  if (!dirPath || typeof dirPath !== 'string' || !fsSync.existsSync(dirPath)) {
    console.warn(`[Scanner] Library path does not exist or is unavailable: ${dirPath}. Preserving existing database records and playlists.`);
    return;
  }
  let dirStat: fsSync.Stats;
  try {
    dirStat = fsSync.statSync(dirPath);
  } catch (err) {
    console.warn(`[Scanner] Failed to stat library path ${dirPath}:`, err);
    return;
  }
  if (!dirStat.isDirectory()) {
    console.warn(`[Scanner] Library path is not a directory: ${dirPath}. Preserving existing database records and playlists.`);
    return;
  }

  const songsMap = new Map<string, {
    artists: string[];
    albumArtist?: string;
    album: string;
    title: string;
    mainAudio?: string;
    instrumentalAudio?: string;
    lrc?: string;
    elrc?: string;
    duration?: number;
    trackNumber?: number;
    discNumber?: number;
    genre?: string;
    year?: number;
    variant: string;
    fileSize?: number;
    format?: string;
    artworkPath?: string;
  }>();

  interface DiscoveredAudio {
    fullPath: string;
    filename: string;
    ext: string;
    baseName: string;
    cleanBaseName: string;
    dir: string;
    songKey: string;
  }

  interface DiscoveredLrc {
    fullPath: string;
    filename: string;
    baseName: string;
    cleanBaseName: string;
    dir: string;
    isElrc: boolean;
  }

  const audioList: DiscoveredAudio[] = [];
  const dirLrcMap = new Map<string, DiscoveredLrc[]>();

  async function walk(currentPath: string) {
    if (!fsSync.existsSync(currentPath)) return;
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        await processFile(fullPath, entry.name, currentPath);
      }
    }
  }

  async function processFile(fullPath: string, filename: string, dir: string) {
    const ext = path.extname(filename).toLowerCase();
    const baseName = path.basename(filename, ext);

    if (SUPPORTED_AUDIO_EXTS.has(ext)) {
      const metadata = await extractSongMetadata(fullPath, filename);
      const cleanTitle = metadata.title;
      const normalizedArtistsKey = metadata.artists.map(a => a.toLowerCase().trim()).filter(Boolean).sort().join(';');
      const key = `${normalizedArtistsKey}|${normalizeSongTitle(cleanTitle)}`;

      if (!songsMap.has(key)) {
        songsMap.set(key, {
          artists: metadata.artists,
          albumArtist: metadata.albumArtist,
          album: metadata.album,
          title: cleanTitle,
          variant: metadata.variant,
          duration: metadata.duration,
          trackNumber: metadata.trackNumber,
          discNumber: metadata.discNumber,
          genre: metadata.genre,
          year: metadata.year,
          fileSize: metadata.fileSize,
          format: metadata.format,
          artworkPath: metadata.artworkPath,
        });
      }

      const songInfo = songsMap.get(key)!;
      if (metadata.artworkPath && (!songInfo.artworkPath || metadata.variant !== 'instrumental')) {
        songInfo.artworkPath = metadata.artworkPath;
      }

      if (metadata.variant === 'instrumental') {
        songInfo.instrumentalAudio = fullPath;
      } else {
        songInfo.mainAudio = fullPath;
        if (metadata.duration) songInfo.duration = metadata.duration;
        if (metadata.trackNumber) songInfo.trackNumber = metadata.trackNumber;
        if (metadata.discNumber) songInfo.discNumber = metadata.discNumber;
        if (metadata.genre) songInfo.genre = metadata.genre;
        if (metadata.year) songInfo.year = metadata.year;
        if (metadata.fileSize) songInfo.fileSize = metadata.fileSize;
        if (metadata.format) songInfo.format = metadata.format;
      }

      audioList.push({
        fullPath,
        filename,
        ext,
        baseName,
        cleanBaseName: cleanVariantFromBaseName(baseName),
        dir,
        songKey: key,
      });
    } else if (filename.toLowerCase().endsWith('.elrc.lrc')) {
      const elrcBase = filename.slice(0, -9);
      const lrcItem: DiscoveredLrc = {
        fullPath,
        filename,
        baseName: elrcBase,
        cleanBaseName: cleanVariantFromBaseName(elrcBase),
        dir,
        isElrc: true,
      };
      if (!dirLrcMap.has(dir)) {
        dirLrcMap.set(dir, []);
      }
      dirLrcMap.get(dir)!.push(lrcItem);
    } else if (ext === '.lrc') {
      const lrcItem: DiscoveredLrc = {
        fullPath,
        filename,
        baseName,
        cleanBaseName: cleanVariantFromBaseName(baseName),
        dir,
        isElrc: false,
      };
      if (!dirLrcMap.has(dir)) {
        dirLrcMap.set(dir, []);
      }
      dirLrcMap.get(dir)!.push(lrcItem);
    }
  }

  await walk(dirPath);

  // Match LRC files to songs using filesystem path and base filename (.elrc.lrc prioritized over .lrc)
  for (const audio of audioList) {
    const songInfo = songsMap.get(audio.songKey);
    if (!songInfo) continue;

    const dirLrcs = dirLrcMap.get(audio.dir);
    if (!dirLrcs || dirLrcs.length === 0) continue;

    const normAudioBase = normalizeBaseName(audio.baseName);
    const cleanAudioBase = audio.cleanBaseName;

    const elrcs = dirLrcs.filter(l => l.isElrc);
    const stdLrcs = dirLrcs.filter(l => !l.isElrc);

    const checkPool = (pool: typeof elrcs) => {
      if (pool.length === 0) return null;
      const validCandidates = pool.filter(lrc => {
        try {
          if (!fsSync.existsSync(lrc.fullPath)) return false;
          const content = fsSync.readFileSync(lrc.fullPath, 'utf-8');
          return isLrcContentValid(content);
        } catch { return false; }
      });
      if (validCandidates.length === 0) return null;
      
      const exactMatch = validCandidates.find(lrc => normalizeBaseName(lrc.baseName) === normAudioBase);
      if (exactMatch) return exactMatch.fullPath;
      
      const cleanMatch = validCandidates.find(lrc => lrc.cleanBaseName === cleanAudioBase);
      if (cleanMatch) return cleanMatch.fullPath;
      
      const songTitleNorm = normalizeBaseName(songInfo.title);
      const titleMatch = validCandidates.find(lrc => normalizeBaseName(lrc.baseName) === songTitleNorm || lrc.cleanBaseName === songTitleNorm);
      if (titleMatch) return titleMatch.fullPath;
      
      return null;
    };

    if (!songInfo.elrc) {
      const match = checkPool(elrcs);
      if (match) songInfo.elrc = match;
    }
    if (!songInfo.lrc) {
      const match = checkPool(stdLrcs);
      if (match) songInfo.lrc = match;
    }
  }

  // Fallback matching for remaining unmatched songs
  const allElrcs: DiscoveredLrc[] = [];
  const allStdLrcs: DiscoveredLrc[] = [];
  for (const dirLrcs of dirLrcMap.values()) {
    for (const lrc of dirLrcs) {
      if (lrc.isElrc) allElrcs.push(lrc);
      else allStdLrcs.push(lrc);
    }
  }

  for (const lrcPool of [allElrcs, allStdLrcs]) {
    for (const lrc of lrcPool) {
      try {
        if (!fsSync.existsSync(lrc.fullPath)) continue;
        const content = fsSync.readFileSync(lrc.fullPath, 'utf-8');
        if (!isLrcContentValid(content)) continue;
      } catch {
        continue;
      }

      const lrcBaseNorm = normalizeBaseName(lrc.baseName);
      const lrcClean = lrc.cleanBaseName;

      for (const songInfo of songsMap.values()) {
        if (lrc.isElrc) {
          if (songInfo.elrc) continue;
        } else {
          if (songInfo.lrc) continue;
        }
        const songTitleNorm = normalizeBaseName(songInfo.title);

        if (lrcBaseNorm === songTitleNorm || lrcClean === songTitleNorm || (songTitleNorm.length > 3 && lrcClean.includes(songTitleNorm))) {
          if (lrc.isElrc) {
            songInfo.elrc = lrc.fullPath;
          } else {
            songInfo.lrc = lrc.fullPath;
          }
          break;
        }
      }
    }
  }

  // Sync with Database
  for (const song of songsMap.values()) {
    if (!song.mainAudio && !song.instrumentalAudio) continue;

    const normTitle = normalizeSongTitle(song.title);
    await withSongLock(libraryId, normTitle, async () => {
      const artistIds: number[] = [];
      for (const artistName of song.artists) {
        const aId = await getOrCreateArtist(artistName);
        artistIds.push(aId);
      }
      const primaryArtistId = artistIds[0] || (await getOrCreateArtist('Unknown Artist'));

      let albumId: number | null = null;
      if (song.album) {
        let albumArtistId = primaryArtistId;
        if (song.albumArtist) {
          albumArtistId = await getOrCreateArtist(song.albumArtist);
        }

        const albumRec = await db.select().from(albums).where(
          and(eq(albums.artistId, albumArtistId), eq(albums.title, song.album))
        ).limit(1);
        if (albumRec.length === 0) {
          const inserted = await db.insert(albums).values({
            artistId: albumArtistId,
            title: song.album,
            year: song.year,
            artworkPath: song.artworkPath || null,
          }).returning();
          albumId = inserted[0].id;
        } else {
          albumId = albumRec[0].id;
          const updates: any = {};
          if (song.year && !albumRec[0].year) updates.year = song.year;
          if (song.artworkPath && !albumRec[0].artworkPath) updates.artworkPath = song.artworkPath;
          if (Object.keys(updates).length > 0) {
            await db.update(albums).set(updates).where(eq(albums.id, albumId));
          }
        }
      }

      let existingSong = await findExistingSongRecord(
        libraryId,
        song.title,
        artistIds,
        song.mainAudio || song.instrumentalAudio
      );

      let songId: number;
      if (!existingSong) {
        const inserted = await db.insert(songs).values({
          libraryId,
          artistId: primaryArtistId,
          albumId,
          title: song.title,
          mainAudioPath: song.mainAudio || null,
          instrumentalAudioPath: song.instrumentalAudio || null,
          duration: song.duration || 0,
          trackNumber: song.trackNumber,
          discNumber: song.discNumber,
          genre: song.genre,
          year: song.year,
          variant: song.mainAudio ? 'original' : 'instrumental',
          fileSize: song.fileSize,
          format: song.format,
          artworkPath: song.artworkPath || null,
        }).returning();
        songId = inserted[0].id;
      } else {
        songId = existingSong.id;
        const updates: any = {
          artistId: primaryArtistId,
          albumId: albumId || existingSong.albumId,
          duration: song.duration || existingSong.duration,
          trackNumber: song.trackNumber || existingSong.trackNumber,
          discNumber: song.discNumber || existingSong.discNumber,
          genre: song.genre || existingSong.genre,
          year: song.year || existingSong.year,
          fileSize: song.fileSize || existingSong.fileSize,
          format: song.format || existingSong.format,
          artworkPath: song.artworkPath || existingSong.artworkPath,
        };

        if (song.mainAudio) {
          updates.mainAudioPath = song.mainAudio;
          updates.variant = 'original';
        }
        if (song.instrumentalAudio) {
          updates.instrumentalAudioPath = song.instrumentalAudio;
        }

        await db.update(songs).set(updates).where(eq(songs.id, songId));
      }

      await syncSongArtists(songId, artistIds);

      if (song.lrc || song.elrc) {
        const existingLrc = await db.select().from(lyrics).where(eq(lyrics.songId, songId)).limit(1);
        if (existingLrc.length === 0) {
          await db.insert(lyrics).values({
            songId,
            lrcPath: song.lrc || '',
            elrcPath: song.elrc || null,
          });
        } else {
          const updates: any = {};
          if (song.lrc) updates.lrcPath = song.lrc;
          if (song.elrc) updates.elrcPath = song.elrc;
          if (Object.keys(updates).length > 0) {
            await db.update(lyrics).set(updates).where(eq(lyrics.id, existingLrc[0].id));
          }
        }
      }
    });
  }

  // Reconcile deleted files: validate scan results first to prevent accidental mass deletion
  const dbSongs = await db.select().from(songs).where(eq(songs.libraryId, libraryId));
  if (songsMap.size === 0 && dbSongs.length > 0) {
    console.warn(`[Scanner] Library scan discovered 0 audio files at ${dirPath}, but ${dbSongs.length} songs exist in database. Volume may be unmounted or unreadable. Preserving all existing song records and playlists.`);
    return;
  }

  for (const dbSong of dbSongs) {
    const mainExists = dbSong.mainAudioPath ? fsSync.existsSync(dbSong.mainAudioPath) : false;
    const instExists = dbSong.instrumentalAudioPath ? fsSync.existsSync(dbSong.instrumentalAudioPath) : false;

    if (!mainExists && !instExists) {
      console.log(`[Scanner] Marking song ID ${dbSong.id} ("${dbSong.title}") as unavailable (preserving song record, playlists, favorites, lyrics, and relationships) because no audio variants remain on disk.`);
      await db.update(songs).set({
        mainAudioPath: null,
        instrumentalAudioPath: null,
        variant: 'original',
        fileSize: null,
      }).where(eq(songs.id, dbSong.id));
      continue;
    } else if (!mainExists && instExists) {
      // Main removed, instrumental remains
      await db.update(songs).set({
        mainAudioPath: null,
        instrumentalAudioPath: dbSong.instrumentalAudioPath,
        variant: 'instrumental',
      }).where(eq(songs.id, dbSong.id));
    } else if (mainExists && !instExists && dbSong.instrumentalAudioPath) {
      // Instrumental removed, main remains
      await db.update(songs).set({
        instrumentalAudioPath: null,
      }).where(eq(songs.id, dbSong.id));
    }

    if (mainExists || instExists) {
      const songLyrics = await db.select().from(lyrics).where(eq(lyrics.songId, dbSong.id));
      for (const lyr of songLyrics) {
        const lrcExists = lyr.lrcPath && lyr.lrcPath.trim().length > 0 ? fsSync.existsSync(lyr.lrcPath) : false;
        const elrcExists = lyr.elrcPath && lyr.elrcPath.trim().length > 0 ? fsSync.existsSync(lyr.elrcPath) : false;

        if (!lrcExists && !elrcExists) {
          await db.delete(lyrics).where(eq(lyrics.id, lyr.id));
        } else if (!lrcExists && elrcExists && lyr.lrcPath) {
          await db.update(lyrics).set({ lrcPath: '' }).where(eq(lyrics.id, lyr.id));
        } else if (lrcExists && !elrcExists && lyr.elrcPath) {
          await db.update(lyrics).set({ elrcPath: null }).where(eq(lyrics.id, lyr.id));
        }
      }
    }
  }

  await normalizeMultiArtistsInDatabase();
  await reconcileDuplicateSongs(libraryId);
  await cleanupOrphanedRecords();

  // Backfill albums without artwork
  const albumsWithoutArtwork = await db.select().from(albums).where(isNull(albums.artworkPath));
  for (const alb of albumsWithoutArtwork) {
    const songWithArtwork = await db.select({ artworkPath: songs.artworkPath })
      .from(songs)
      .where(and(eq(songs.albumId, alb.id), isNotNull(songs.artworkPath)))
      .limit(1);
    if (songWithArtwork.length > 0 && songWithArtwork[0].artworkPath) {
      await db.update(albums).set({ artworkPath: songWithArtwork[0].artworkPath }).where(eq(albums.id, alb.id));
    }
  }

  // Detect genuine local artist portraits (e.g. artist.jpg, artist.png) in the artist's library folder
  try {
    const { resolveArtistDirectory, findLocalArtistArtwork } = await import('./artist-image-refresher.js');
    const artistsForLocalScan = await db.select().from(artists).where(or(isNull(artists.artworkPath), eq(artists.artworkSource, 'local')));
    for (const art of artistsForLocalScan) {
      const dirInfo = await resolveArtistDirectory(art.id);
      if (dirInfo) {
        const localArt = findLocalArtistArtwork(dirInfo.artistDir);
        if (localArt) {
          await db.update(artists).set({
            artworkPath: localArt,
            artworkSource: 'local',
            artworkVerified: 1,
          }).where(eq(artists.id, art.id));
        }
      }
    }
  } catch (scanErr) {
    console.warn('[Scanner] Local artist artwork detection notice:', scanErr);
  }

  await db.update(libraries).set({ lastScan: new Date() }).where(eq(libraries.id, libraryId));
}
