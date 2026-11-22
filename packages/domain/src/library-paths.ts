import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type { SongRecord } from '@yimsta/db';
import { normalizeArtistList } from './mp3-tagging.js';

const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

const dirMutexQueues = new Map<string, Promise<unknown>>();

async function withDirectoryMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = dirMutexQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.catch(() => {}).then(() => gate);
  dirMutexQueues.set(key, chained);

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (dirMutexQueues.get(key) === chained) {
      dirMutexQueues.delete(key);
    }
  }
}

function clampUtf16Safe(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  let sliced = input.slice(0, maxLen);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    sliced = sliced.slice(0, -1);
  }
  return sliced;
}

/**
 * Sanitizes a single path segment (artist folder name or filename stem) so it is safe
 * across POSIX Linux containers and Windows NTFS/SMB bind mounts.
 */
export function sanitizePathComponent(raw: string | undefined | null, fallback = 'Unknown'): string {
  let clean = (raw ?? '')
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!clean || clean === '.' || clean === '..') {
    clean = fallback;
  }
  if (WINDOWS_RESERVED_NAME_RE.test(clean)) {
    clean = `${clean}_`;
  }
  clean = clampUtf16Safe(clean, 140).replace(/[.\s]+$/g, '');
  if (!clean || clean === '.' || clean === '..') {
    return fallback;
  }
  return clean;
}

export function sanitizeDirectorySegment(name: string | undefined | null): string {
  return sanitizePathComponent(name, 'Unknown Artist');
}

export function sanitizeSafeFilename(name: string | undefined | null): string {
  return sanitizePathComponent(name, 'unknown');
}

/**
 * Picks the canonical primary artist name for folder placement.
 */
export function resolvePrimaryArtistName(
  rawArtist?: string | null,
  artists?: Array<string | null | undefined> | null,
  albumArtist?: string | null,
): string {
  const normalized = normalizeArtistList(rawArtist, artists);
  const first = normalized[0]?.trim();
  if (first && first.toLowerCase() !== 'unknown artist') {
    return first;
  }
  if (albumArtist && albumArtist.trim()) {
    const albumNormalized = normalizeArtistList(albumArtist);
    if (albumNormalized[0]) return albumNormalized[0];
  }
  return first || 'Unknown Artist';
}

async function resolveRealWithAncestors(targetPath: string): Promise<string> {
  const abs = path.resolve(targetPath);
  const missingTail: string[] = [];
  let cursor = abs;

  while (true) {
    try {
      const realExisting = await fs.realpath(cursor);
      return missingTail.length > 0 ? path.join(realExisting, ...missingTail) : realExisting;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      missingTail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Verifies via realpath resolution (preventing symlink escapes) that candidatePath resides
 * strictly inside rootDir (or equals rootDir if allowEqual).
 */
export async function isPathWithinRoot(
  candidatePath: string,
  rootDir: string,
  allowEqual = false,
): Promise<boolean> {
  if (!candidatePath || !rootDir) return false;
  try {
    const realRoot = await resolveRealWithAncestors(rootDir);
    const realCandidate = await resolveRealWithAncestors(candidatePath);
    const rel = path.relative(realRoot, realCandidate);
    if (!rel) return allowEqual;
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

export function stripAudioVariantSuffix(stem: string): string {
  return (stem || '')
    .replace(
      /\s*[\(\[\{]\s*(?:official\s+)?(?:instrumental|inst\.?|karaoke|backing\s+version|backing\s+track|backing|vocals?|vocal|acapella|acappella)\s*(?:version|track)?\s*[\)\]\}]\s*$/gi,
      '',
    )
    .trim();
}

/**
 * Computes the canonical sidecar base path (without extension) for .lrc / .elrc.lrc files.
 * Ensures instrumental paths write `<Artist> - <Song>.lrc` rather than `<Artist> - <Song> (Instrumental).lrc`.
 */
export function resolveSidecarStemPath(audioFilePath: string): string {
  const dir = path.dirname(audioFilePath);
  const rawBase = path.basename(audioFilePath, path.extname(audioFilePath));
  const cleanBase = stripAudioVariantSuffix(rawBase) || rawBase;
  return path.join(dir, cleanBase);
}

/**
 * Matches a candidate lyric sidecar filename stem against an audio file stem or normalized title.
 */
export function matchesSidecarLyricStem(
  sidecarStem: string,
  audioStem: string,
  cleanNormalizedTitle: string,
): boolean {
  const cleanSide = stripAudioVariantSuffix(sidecarStem).toLowerCase().replace(/\s+/g, ' ').trim();
  const cleanAudio = stripAudioVariantSuffix(audioStem).toLowerCase().replace(/\s+/g, ' ').trim();
  if (cleanSide && cleanAudio && cleanSide === cleanAudio) {
    return true;
  }
  const dashIdx = cleanSide.indexOf(' - ');
  if (dashIdx > 0) {
    const afterDash = cleanSide.slice(dashIdx + 3).trim();
    if (afterDash === cleanNormalizedTitle) {
      return true;
    }
  }
  return cleanSide === cleanNormalizedTitle;
}

/**
 * Resolves (and optionally creates) `<libraryRoot>/<Primary Artist>/` safely:
 * - Sanitizes artist folder name for Windows & POSIX
 * - Reuses case-insensitively matching existing artist folders (never duplicating `SZA/` vs `sza/`)
 * - Prevents symlink escapes outside `libraryRoot`
 * - Serializes resolution per `(libraryRoot, artistLower)` to prevent concurrent creation races
 */
export async function resolveArtistDirectory(
  libraryRoot: string,
  primaryArtist: string,
  options?: { createIfMissing?: boolean },
): Promise<string> {
  const createIfMissing = options?.createIfMissing !== false;
  const safeFolderName = sanitizeDirectorySegment(primaryArtist);
  const absRoot = path.resolve(libraryRoot);
  const realRoot = await resolveRealWithAncestors(absRoot);
  const mutexKey = `${realRoot}::${safeFolderName.toLocaleLowerCase()}`;

  return withDirectoryMutex(mutexKey, async () => {
    if (createIfMissing) {
      await fs.mkdir(absRoot, { recursive: true });
    }

    if (fsSync.existsSync(absRoot)) {
      const entries = await fs.readdir(absRoot, { withFileTypes: true }).catch(() => []);
      const targetLower = safeFolderName.toLocaleLowerCase();
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (entry.name.toLocaleLowerCase() === targetLower) {
          const matchedPath = path.join(absRoot, entry.name);
          const stat = await fs.lstat(matchedPath).catch(() => null);
          if (stat && stat.isSymbolicLink()) {
            const confined = await isPathWithinRoot(matchedPath, absRoot);
            if (!confined) {
              throw new Error(
                `Refusing to use artist symlink outside library root: ${matchedPath}`,
              );
            }
          }
          const dirStat = await fs.stat(matchedPath).catch(() => null);
          if (dirStat?.isDirectory()) {
            const confined = await isPathWithinRoot(matchedPath, absRoot);
            if (!confined) {
              throw new Error(
                `Resolved artist directory escapes library root: ${matchedPath}`,
              );
            }
            return matchedPath;
          }
        }
      }
    }

    const candidateDir = path.join(absRoot, safeFolderName);
    const confined = await isPathWithinRoot(candidateDir, absRoot);
    if (!confined) {
      throw new Error(`Resolved artist directory escapes library root: ${candidateDir}`);
    }
    if (createIfMissing) {
      await fs.mkdir(candidateDir, { recursive: true });
      const postConfined = await isPathWithinRoot(candidateDir, absRoot);
      if (!postConfined) {
        throw new Error(`Created artist directory escapes library root: ${candidateDir}`);
      }
    }
    return candidateDir;
  });
}

export interface ResolvedTrackLibraryPaths {
  artistDir: string;
  primaryArtist: string;
  trackStem: string;
  originalPath: string;
  instrumentalPath: string;
  reusedLegacyFlat: boolean;
}

/**
 * Resolves authoritative library file destinations for a track download:
 * - Reuses existing valid legacy flat files (`<libraryRoot>/<Artist> - <Title>.mp3`) in place without moving them
 * - Otherwise targets `<libraryRoot>/<Primary Artist>/<Artist> - <Title>.mp3` & `(Instrumental).mp3`
 */
export async function resolveTrackLibraryPaths(params: {
  libraryRoot: string;
  title: string;
  artist: string;
  artists?: Array<string | null | undefined>;
  albumArtist?: string | null;
  existingSong?: SongRecord | null;
  extension?: string;
}): Promise<ResolvedTrackLibraryPaths> {
  const ext = (params.extension || 'mp3').replace(/^\./, '') || 'mp3';
  const primaryArtist = resolvePrimaryArtistName(
    params.artist,
    params.artists,
    params.albumArtist,
  );
  const displayArtist = (params.artist || '').trim() || primaryArtist;
  const trackStem = sanitizeSafeFilename(`${displayArtist} - ${params.title}`);
  const absRoot = path.resolve(params.libraryRoot);

  // 1. Check if catalog already points to a valid path inside this library root
  if (params.existingSong) {
    const existingCandidates = [
      params.existingSong.mainAudioPath,
      params.existingSong.instrumentalAudioPath,
    ];
    for (const candidate of existingCandidates) {
      if (!candidate || !fsSync.existsSync(candidate)) continue;
      if (!(await isPathWithinRoot(candidate, absRoot))) continue;
      const existingDir = path.dirname(candidate);
      const isFlat = path.resolve(existingDir) === absRoot;
      const existingBase = stripAudioVariantSuffix(
        path.basename(candidate, path.extname(candidate)),
      );
      const origExt =
        candidate === params.existingSong.mainAudioPath
          ? path.extname(candidate).replace(/^\./, '') || ext
          : ext;
      return {
        artistDir: existingDir,
        primaryArtist,
        trackStem: existingBase || trackStem,
        originalPath:
          params.existingSong.mainAudioPath &&
          (await isPathWithinRoot(params.existingSong.mainAudioPath, absRoot))
            ? params.existingSong.mainAudioPath
            : path.join(existingDir, `${existingBase || trackStem}.${origExt}`),
        instrumentalPath:
          params.existingSong.instrumentalAudioPath &&
          (await isPathWithinRoot(params.existingSong.instrumentalAudioPath, absRoot))
            ? params.existingSong.instrumentalAudioPath
            : path.join(existingDir, `${existingBase || trackStem} (Instrumental).mp3`),
        reusedLegacyFlat: isFlat,
      };
    }
  }

  // 2. Check existing artist subfolder match first
  const artistDirCandidate = await resolveArtistDirectory(absRoot, primaryArtist, {
    createIfMissing: false,
  });
  const nestedOriginal = path.join(artistDirCandidate, `${trackStem}.${ext}`);
  const nestedInstrumental = path.join(artistDirCandidate, `${trackStem} (Instrumental).mp3`);
  if (fsSync.existsSync(nestedOriginal) || fsSync.existsSync(nestedInstrumental)) {
    const ensuredDir = await resolveArtistDirectory(absRoot, primaryArtist, {
      createIfMissing: true,
    });
    return {
      artistDir: ensuredDir,
      primaryArtist,
      trackStem,
      originalPath: path.join(ensuredDir, `${trackStem}.${ext}`),
      instrumentalPath: path.join(ensuredDir, `${trackStem} (Instrumental).mp3`),
      reusedLegacyFlat: false,
    };
  }

  // 3. Check legacy flat files in library root (preserve in place without moving!)
  const flatOriginal = path.join(absRoot, `${trackStem}.${ext}`);
  const flatInstrumental = path.join(absRoot, `${trackStem} (Instrumental).mp3`);
  if (
    (fsSync.existsSync(flatOriginal) && (await isPathWithinRoot(flatOriginal, absRoot))) ||
    (fsSync.existsSync(flatInstrumental) && (await isPathWithinRoot(flatInstrumental, absRoot)))
  ) {
    return {
      artistDir: absRoot,
      primaryArtist,
      trackStem,
      originalPath: flatOriginal,
      instrumentalPath: flatInstrumental,
      reusedLegacyFlat: true,
    };
  }

  // 4. New track: place into `<libraryRoot>/<Primary Artist>/`
  const ensuredDir = await resolveArtistDirectory(absRoot, primaryArtist, {
    createIfMissing: true,
  });
  return {
    artistDir: ensuredDir,
    primaryArtist,
    trackStem,
    originalPath: path.join(ensuredDir, `${trackStem}.${ext}`),
    instrumentalPath: path.join(ensuredDir, `${trackStem} (Instrumental).mp3`),
    reusedLegacyFlat: false,
  };
}

/**
 * Resolves the authoritative library target directory for replacement / regeneration jobs.
 * Never returns `MEDIA_ROOT/songs/...` immutable asset directories.
 */
export async function resolveReplacementTargetDir(params: {
  libraryRoot: string;
  primaryArtist: string;
  existingMainPath?: string | null;
  existingInstrumentalPath?: string | null;
}): Promise<string> {
  const absRoot = path.resolve(params.libraryRoot);

  if (
    params.existingMainPath &&
    fsSync.existsSync(params.existingMainPath) &&
    (await isPathWithinRoot(params.existingMainPath, absRoot))
  ) {
    return path.dirname(params.existingMainPath);
  }

  if (
    params.existingInstrumentalPath &&
    fsSync.existsSync(params.existingInstrumentalPath) &&
    (await isPathWithinRoot(params.existingInstrumentalPath, absRoot))
  ) {
    return path.dirname(params.existingInstrumentalPath);
  }

  return resolveArtistDirectory(absRoot, params.primaryArtist, {
    createIfMissing: true,
  });
}
