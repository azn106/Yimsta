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

export const DEFAULT_MEDIA_LIBRARY_ROOT = '/media';

export type MediaPathPolicyErrorCode =
  | 'INVALID_MEDIA_PATH'
  | 'PATH_TRAVERSAL_REJECTED'
  | 'MEDIA_PATH_FORBIDDEN'
  | 'MEDIA_PATH_OUTSIDE_ROOT'
  | 'SYMLINK_ESCAPE_REJECTED'
  | 'MEDIA_ROOT_UNAVAILABLE'
  | 'MEDIA_PATH_UNAVAILABLE'
  | 'NOT_A_DIRECTORY';

export class MediaPathPolicyError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: MediaPathPolicyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MediaPathPolicyError';
  }
}

export interface MediaPathPolicyOptions {
  allowedRoot?: string;
  dataDir?: string | null;
}

export interface ValidatedMediaPathResult {
  allowedRoot: string;
  validPath: string;
  realRoot: string;
  realPath: string;
}

export interface MediaFolderEntry {
  name: string;
  path: string;
  accessible: boolean;
  isMount: boolean;
  reason?: string;
}

export interface MediaFolderBrowseResult {
  rootPath: string;
  currentPath: string;
  parentPath: string | null;
  canGoUp: boolean;
  directories: MediaFolderEntry[];
}

function normalizePosixAbsolute(input: string): string {
  const normalized = path.posix.normalize(input);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function isPosixSameOrChild(candidate: string, base: string): boolean {
  const normCandidate = normalizePosixAbsolute(candidate);
  const normBase = normalizePosixAbsolute(base);
  if (normCandidate === normBase) return true;
  return normBase === '/'
    ? normCandidate.startsWith('/')
    : normCandidate.startsWith(`${normBase}/`);
}

function isRealPathSameOrChild(candidate: string, base: string): boolean {
  const rel = path.relative(base, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertLexicalPathInput(rawPath: string): string {
  if (typeof rawPath !== 'string') {
    throw new MediaPathPolicyError(400, 'INVALID_MEDIA_PATH', 'Library path must be a string');
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new MediaPathPolicyError(400, 'INVALID_MEDIA_PATH', 'Library path cannot be empty');
  }
  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    throw new MediaPathPolicyError(
      400,
      'INVALID_MEDIA_PATH',
      'Library path contains unsupported characters',
    );
  }
  const rawSegments = trimmed.split('/');
  if (rawSegments.includes('..')) {
    throw new MediaPathPolicyError(
      400,
      'PATH_TRAVERSAL_REJECTED',
      'Path traversal ("..") is not permitted in library paths',
    );
  }
  if (!trimmed.startsWith('/')) {
    throw new MediaPathPolicyError(
      400,
      'MEDIA_PATH_OUTSIDE_ROOT',
      'Library path must be an absolute path beneath "/media"',
    );
  }
  return normalizePosixAbsolute(trimmed);
}

async function resolveForbiddenDataPaths(dataDir?: string | null): Promise<{
  lexicalRoots: string[];
  realRoots: string[];
}> {
  const lexicalRoots = ['/data'];
  if (dataDir && dataDir.trim()) {
    const absData = path.resolve(dataDir.trim());
    if (!lexicalRoots.includes(absData)) {
      lexicalRoots.push(absData);
    }
  }
  const realRoots: string[] = [];
  for (const candidate of lexicalRoots) {
    try {
      realRoots.push(await fs.realpath(candidate));
    } catch {
      realRoots.push(candidate);
    }
  }
  return { lexicalRoots, realRoots };
}

function assertNotForbiddenDataPath(
  candidatePath: string,
  forbiddenRoots: string[],
  isReal = false,
): void {
  for (const root of forbiddenRoots) {
    const matched = isReal
      ? isRealPathSameOrChild(candidatePath, root)
      : isPosixSameOrChild(candidatePath, root);
    if (matched) {
      throw new MediaPathPolicyError(
        403,
        'MEDIA_PATH_FORBIDDEN',
        '"/data" and its subdirectories are reserved for Yimsta application data and cannot be used as a music library',
      );
    }
  }
}

async function verifyReadableDirectory(dirPath: string): Promise<fsSync.Stats> {
  let stat: fsSync.Stats;
  try {
    stat = await fs.stat(dirPath);
  } catch {
    throw new MediaPathPolicyError(
      400,
      'MEDIA_PATH_UNAVAILABLE',
      `Library folder "${dirPath}" does not exist or is not mounted`,
    );
  }
  if (!stat.isDirectory()) {
    throw new MediaPathPolicyError(
      400,
      'NOT_A_DIRECTORY',
      `Library path "${dirPath}" is not a directory`,
    );
  }
  if ((stat.mode & 0o444) === 0) {
    throw new MediaPathPolicyError(
      400,
      'MEDIA_PATH_UNAVAILABLE',
      `Library folder "${dirPath}" is unreadable or unavailable`,
    );
  }
  try {
    await fs.access(dirPath, fsSync.constants.R_OK);
    await fs.readdir(dirPath);
  } catch {
    throw new MediaPathPolicyError(
      400,
      'MEDIA_PATH_UNAVAILABLE',
      `Library folder "${dirPath}" is unavailable or cannot be read`,
    );
  }
  return stat;
}

export async function validateMediaLibraryPath(
  rawPath: string,
  options: MediaPathPolicyOptions = {},
): Promise<ValidatedMediaPathResult> {
  const allowedRoot = normalizePosixAbsolute(options.allowedRoot ?? DEFAULT_MEDIA_LIBRARY_ROOT);
  const forbidden = await resolveForbiddenDataPaths(options.dataDir);
  const normalizedTarget = assertLexicalPathInput(rawPath);

  assertNotForbiddenDataPath(normalizedTarget, forbidden.lexicalRoots, false);

  if (!isPosixSameOrChild(normalizedTarget, allowedRoot)) {
    throw new MediaPathPolicyError(
      403,
      'MEDIA_PATH_OUTSIDE_ROOT',
      `Library path must be "${allowedRoot}" or a subdirectory beneath "${allowedRoot}"`,
    );
  }

  let realRoot: string;
  try {
    const rootStat = await fs.stat(allowedRoot);
    if (!rootStat.isDirectory()) {
      throw new Error('Not a directory');
    }
    realRoot = await fs.realpath(allowedRoot);
  } catch {
    throw new MediaPathPolicyError(
      400,
      'MEDIA_ROOT_UNAVAILABLE',
      `Media root "${allowedRoot}" is not available inside the container`,
    );
  }

  // Reject dangling symlinks explicitly before stat() for clearer diagnostics
  try {
    await fs.lstat(normalizedTarget);
  } catch {
    throw new MediaPathPolicyError(
      400,
      'MEDIA_PATH_UNAVAILABLE',
      `Library folder "${normalizedTarget}" does not exist or is not mounted`,
    );
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(normalizedTarget);
  } catch {
    throw new MediaPathPolicyError(
      400,
      'MEDIA_PATH_UNAVAILABLE',
      `Library folder "${normalizedTarget}" is unavailable or has a broken link`,
    );
  }

  assertNotForbiddenDataPath(realTarget, forbidden.realRoots, true);

  if (!isRealPathSameOrChild(realTarget, realRoot)) {
    throw new MediaPathPolicyError(
      403,
      'SYMLINK_ESCAPE_REJECTED',
      `Symlink target resolves outside permitted media root "${allowedRoot}"`,
    );
  }

  await verifyReadableDirectory(normalizedTarget);

  return {
    allowedRoot,
    validPath: normalizedTarget,
    realRoot,
    realPath: realTarget,
  };
}

function unescapeMountInfoPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  );
}

async function readActiveMountTargets(): Promise<Set<string>> {
  const mounts = new Set<string>();
  try {
    const content = await fs.readFile('/proc/self/mountinfo', 'utf8');
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split(' ');
      if (parts.length >= 5) {
        mounts.add(normalizePosixAbsolute(unescapeMountInfoPath(parts[4])));
      }
    }
  } catch {
    // Ignore when /proc/self/mountinfo is unavailable (non-Linux hosts).
  }
  return mounts;
}

export async function browseMediaFolders(
  requestedPath?: string | null,
  options: MediaPathPolicyOptions = {},
): Promise<MediaFolderBrowseResult> {
  const allowedRoot = normalizePosixAbsolute(options.allowedRoot ?? DEFAULT_MEDIA_LIBRARY_ROOT);
  const targetInput =
    typeof requestedPath === 'string' && requestedPath.trim().length > 0
      ? requestedPath
      : allowedRoot;

  const validated = await validateMediaLibraryPath(targetInput, options);
  const currentStat = await fs.stat(validated.validPath);
  const forbidden = await resolveForbiddenDataPaths(options.dataDir);
  const activeMounts = await readActiveMountTargets();

  const rawEntries = await fs.readdir(validated.validPath, { withFileTypes: true });
  const directories: MediaFolderEntry[] = [];

  for (const entry of rawEntries) {
    if (!entry.name || entry.name === '.' || entry.name === '..') continue;
    const childPath = normalizePosixAbsolute(path.posix.join(validated.validPath, entry.name));

    let lstat: fsSync.Stats;
    try {
      lstat = await fs.lstat(childPath);
    } catch {
      continue;
    }

    if (!lstat.isDirectory() && !lstat.isSymbolicLink()) {
      continue;
    }

    if (lstat.isSymbolicLink()) {
      // Never reveal symlinks pointing outside the media root or into /data.
      try {
        const realChild = await fs.realpath(childPath);
        if (!isRealPathSameOrChild(realChild, validated.realRoot)) {
          continue;
        }
        let hitsData = false;
        for (const forbiddenReal of forbidden.realRoots) {
          if (isRealPathSameOrChild(realChild, forbiddenReal)) {
            hitsData = true;
            break;
          }
        }
        if (hitsData) {
          continue;
        }
      } catch {
        // Dangling symlink: hide if its raw target points outside allowedRoot or into /data.
        try {
          const linkTarget = await fs.readlink(childPath);
          const resolvedLink = linkTarget.startsWith('/')
            ? normalizePosixAbsolute(linkTarget)
            : normalizePosixAbsolute(path.posix.resolve(validated.validPath, linkTarget));
          if (
            !isPosixSameOrChild(resolvedLink, allowedRoot) ||
            forbidden.lexicalRoots.some((r) => isPosixSameOrChild(resolvedLink, r))
          ) {
            continue;
          }
        } catch {
          continue;
        }
        directories.push({
          name: entry.name,
          path: childPath,
          accessible: false,
          isMount: false,
          reason: 'Unavailable or disconnected mount',
        });
        continue;
      }
    }

    let childStat: fsSync.Stats;
    try {
      childStat = await fs.stat(childPath);
    } catch {
      directories.push({
        name: entry.name,
        path: childPath,
        accessible: false,
        isMount: false,
        reason: 'Unavailable or disconnected mount',
      });
      continue;
    }

    if (!childStat.isDirectory()) {
      continue;
    }

    const isMount =
      childStat.dev !== currentStat.dev ||
      activeMounts.has(childPath) ||
      activeMounts.has(await fs.realpath(childPath).catch(() => childPath));

    try {
      await verifyReadableDirectory(childPath);
      directories.push({
        name: entry.name,
        path: childPath,
        accessible: true,
        isMount,
      });
    } catch {
      directories.push({
        name: entry.name,
        path: childPath,
        accessible: false,
        isMount,
        reason: 'Directory is unreadable or unavailable',
      });
    }
  }

  directories.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
  );

  const canGoUp = validated.validPath !== validated.allowedRoot;
  const parentPath = canGoUp ? normalizePosixAbsolute(path.posix.dirname(validated.validPath)) : null;

  return {
    rootPath: validated.allowedRoot,
    currentPath: validated.validPath,
    parentPath,
    canGoUp,
    directories,
  };
}

