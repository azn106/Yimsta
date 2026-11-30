import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { YimstaLogger } from '@yimsta/config';
import {
  DownloadTrackFailedPayload,
  DownloadTrackProcessingPayload,
  MediaTrackReadyPayload,
  OUTBOX_REDIS_CHANNEL,
} from '@yimsta/contracts';
import {
  DownloadTrackJobRecord,
  ReplacementJobRecord,
  createOutboxEnvelope,
} from '@yimsta/db';
import {
  type ActivatedMediaResult,
  CatalogRepositoryPort,
  CatalogService,
  LyricsService,
  MediaAssetStorage,
  type Mp3TagPayload,
  PipelineRepositoryPort,
  StaleReplacementError,
  extractPlainLyricsText,
  formatArtistsForTag,
  matchSpotifyTrackToYouTube,
  normalizeArtistList,
  normalizeSongTitle,
  resolvePrimaryArtistName,
  resolveReplacementDownloadFormat,
  resolveReplacementTargetDir,
  resolveTrackLibraryPaths,
  sanitizeMediaFilename,
  validateOriginalRecordingFile,
  verifyValidMp3File,
  writeMp3Tags,
} from '@yimsta/domain';
import {
  isValidArtworkUrl,
  validateAndCanonicalizeYouTubeUrl,
} from '@yimsta/shared';
import { fetchArtworkSafely } from './safe-artwork-fetch.js';
import { AudioEngineClient, CancellationNotConfirmedError } from './audio-engine-client.js';

function terminateSpawnedProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        detached: false,
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore already-exited process
      }
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Ignore already-exited process
    }
  }
}

function forceKillSpawnedProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    terminateSpawnedProcessGroup(pid);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore already-exited process
    }
  }
}

function execProcessGroupCommand(
  bin: string,
  args: string[],
  opts: {
    timeoutMs: number;
    signal?: AbortSignal;
    sigtermGraceMs?: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  if (opts.signal?.aborted) {
    return Promise.reject(new Error('Download aborted'));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 256_000) {
        stdout += String(chunk);
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 256_000) {
        stderr += String(chunk);
      }
    });

    const initiateStop = () => {
      if (settled) return;
      terminateSpawnedProcessGroup(child.pid);
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          forceKillSpawnedProcessGroup(child.pid);
        }, opts.sigtermGraceMs ?? 1500);
      }
    };

    const onAbort = () => {
      aborted = true;
      initiateStop();
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      initiateStop();
    }, opts.timeoutMs);

    const cleanupListeners = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(err);
    });

    child.once('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (aborted || opts.signal?.aborted) {
        reject(new Error('Download aborted'));
        return;
      }
      if (timedOut) {
        reject(new Error(`yt-dlp timed out after ${opts.timeoutMs}ms`));
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const tail = stderr.trim() || stdout.trim() || `exit code ${code ?? 'null'} signal ${sig ?? 'none'}`;
      reject(new Error(`yt-dlp exited with ${code ?? sig ?? 'error'}: ${tail}`));
    });
  });
}

export interface InstrumentalSeparationParams {
  trackJobId?: string;
  replacementJobId?: string;
  inputPath: string;
  outputInstrumentalPath: string;
  requestId?: string;
  title: string;
  artist: string;
  album?: string;
  albumArtist?: string;
  track?: string;
  disc?: string;
  date?: string;
  genre?: string;
  isrc?: string;
  artworkPath?: string;
  bitrate?: string;
  signal?: AbortSignal;
}

export interface SeparationQueuePort {
  separate(params: InstrumentalSeparationParams): Promise<string | null>;
}

export interface TrackDownloadExecutor {
  downloadAudio(params: {
    track: DownloadTrackJobRecord;
    targetAudioPath: string;
    signal?: AbortSignal;
    format?: string;
    bitrateKbps?: number;
    youtubeUrl?: string;
  }): Promise<void>;
}

function findMp3Recursive(dir: string, depth = 0): string[] {
  if (depth > 3) return [];
  const found: string[] = [];
  try {
    if (!fsSync.existsSync(dir)) return found;
    const entries = fsSync.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        found.push(...findMp3Recursive(fullPath, depth + 1));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.mp3')) {
        found.push(fullPath);
      }
    }
  } catch {
    // Ignore unreadable directory
  }
  return found;
}

function findSampleAudioFile(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'sample'),
    path.resolve(process.cwd(), '../sample'),
    path.resolve(process.cwd(), '../../sample'),
    path.resolve(process.cwd(), '../../../sample'),
  ];
  for (const dir of candidates) {
    const mp3s = findMp3Recursive(dir);
    if (mp3s.length > 0) {
      const nonInstrumental = mp3s.find((p) => !/\(instrumental\)/i.test(path.basename(p)));
      return nonInstrumental ?? mp3s[0] ?? null;
    }
  }
  return null;
}

function bitrateToYtDlpQuality(kbps?: number): string {
  if (!kbps) return '0';
  if (kbps <= 128) return '5';
  if (kbps <= 192) return '2';
  return '0';
}

function sanitizeYtDlpError(err: unknown, url?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const compact = raw
    .replace(/Command failed:[^\n]*/i, 'yt-dlp download failed')
    .replace(/\s+/g, ' ')
    .trim();
  if (url && !compact.includes(url)) {
    return `${compact} (${url})`;
  }
  return compact || 'yt-dlp execution failed';
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Aborted'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class YtDlpTrackExecutor implements TrackDownloadExecutor {
  constructor(
    private readonly ytdlpBinPath: string,
    private readonly previewMode = false,
    private readonly maxAttempts = 3,
    private readonly retryBaseDelayMs = 1200,
    private readonly executablePrefixArgs: string[] = [],
    private readonly sigtermGraceMs = 1500,
  ) {}

  async downloadAudio(params: {
    track: DownloadTrackJobRecord;
    targetAudioPath: string;
    signal?: AbortSignal;
    format?: string;
    bitrateKbps?: number;
    youtubeUrl?: string;
  }): Promise<void> {
    await fs.mkdir(path.dirname(params.targetAudioPath), { recursive: true });

    if (this.previewMode) {
      const sampleFile = findSampleAudioFile();
      if (!sampleFile) {
        throw new Error('Preview mode sample audio file not found');
      }
      await fs.copyFile(sampleFile, params.targetAudioPath);
      return;
    }

    const effectiveUrl = params.youtubeUrl || params.track.youtubeUrl;
    let sourceArg: string;
    if (effectiveUrl) {
      const check = validateAndCanonicalizeYouTubeUrl(effectiveUrl, { allowPlaylist: false });
      if (!check.valid || !check.canonicalUrl) {
        throw new Error(check.error ?? 'Blocked YouTube URL');
      }
      sourceArg = check.canonicalUrl;
    } else {
      sourceArg = `ytsearch1:${params.track.artist} ${params.track.title} audio`;
    }

    const bin = fsSync.existsSync(this.ytdlpBinPath) ? this.ytdlpBinPath : 'yt-dlp';
    const format = (params.format || 'mp3').replace(/^\./, '').toLowerCase() || 'mp3';
    const quality = bitrateToYtDlpQuality(params.bitrateKbps);
    const parsedTarget = path.parse(params.targetAudioPath);
    const outputTemplate = path.join(parsedTarget.dir, `${parsedTarget.name}.%(ext)s`);
    const expectedConvertedPath = path.join(parsedTarget.dir, `${parsedTarget.name}.${format}`);

    let lastError: unknown = null;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      if (params.signal?.aborted) {
        throw new Error('Download aborted');
      }
      try {
        await execProcessGroupCommand(
          bin,
          [
            ...this.executablePrefixArgs,
            '--no-playlist',
            '--max-filesize',
            '100M',
            '--js-runtimes',
            'node',
            '--extractor-args',
            'youtube:player_client=android,web',
            '--extract-audio',
            '--audio-format',
            format,
            '--audio-quality',
            quality,
            '-o',
            outputTemplate,
            sourceArg,
          ],
          {
            timeoutMs: 180_000,
            signal: params.signal,
            sigtermGraceMs: this.sigtermGraceMs,
          },
        );

        if (!fsSync.existsSync(params.targetAudioPath)) {
          if (fsSync.existsSync(expectedConvertedPath)) {
            await fs.rename(expectedConvertedPath, params.targetAudioPath);
          } else {
            const dirFiles = await fs.readdir(parsedTarget.dir);
            const produced = dirFiles.find((f) => f.startsWith(`${parsedTarget.name}.`));
            if (produced) {
              await fs.rename(path.join(parsedTarget.dir, produced), params.targetAudioPath);
            }
          }
        }

        if (!fsSync.existsSync(params.targetAudioPath)) {
          throw new Error(`yt-dlp did not produce expected audio file at ${params.targetAudioPath}`);
        }
        return;
      } catch (err) {
        lastError = err;
        if (params.signal?.aborted) {
          throw new Error('Download aborted');
        }
        if (attempt + 1 < this.maxAttempts) {
          await sleepAbortable(this.retryBaseDelayMs * (attempt + 1), params.signal);
        }
      }
    }

    throw new Error(sanitizeYtDlpError(lastError, effectiveUrl ?? undefined));
  }
}

export class JobCancelledError extends Error {
  constructor(id: string) {
    super(`Job ${id} was cancelled`);
    this.name = 'JobCancelledError';
  }
}

class TrackTransitionConflictError extends Error {
  constructor(
    public readonly trackJobId: string,
    public readonly requestedStatus: DownloadTrackJobRecord['status'],
    public readonly rejectionReason: 'missing' | 'conflict',
    public readonly persistedJobStatus: string | null,
    public readonly persistedTrackStatus: string | null,
  ) {
    super(
      `Track ${trackJobId} transition to '${requestedStatus}' rejected (${rejectionReason}): persisted job=${persistedJobStatus ?? 'null'}, track=${persistedTrackStatus ?? 'null'}`,
    );
    this.name = 'TrackTransitionConflictError';
  }
}

type TrackEventEmitResult =
  | { emitted: true }
  | {
      emitted: false;
      reason: 'cancelled' | 'missing' | 'conflict';
      persistedJobStatus: string | null;
      persistedTrackStatus: string | null;
    };

interface FileBackupEntry {
  originalPath: string;
  backupPath: string | null;
  existed: boolean;
}

async function createFileBackups(
  paths: Array<string | null | undefined>,
  backupDir: string,
): Promise<FileBackupEntry[]> {
  const uniquePaths = Array.from(new Set(paths.filter((p): p is string => Boolean(p))));
  await fs.mkdir(backupDir, { recursive: true });
  const backups: FileBackupEntry[] = [];

  for (let i = 0; i < uniquePaths.length; i++) {
    const originalPath = uniquePaths[i];
    if (fsSync.existsSync(originalPath)) {
      const backupPath = path.join(backupDir, `bak_${i}_${path.basename(originalPath)}`);
      await fs.copyFile(originalPath, backupPath);
      backups.push({ originalPath, backupPath, existed: true });
    } else {
      backups.push({ originalPath, backupPath: null, existed: false });
    }
  }
  return backups;
}

async function restoreFileBackups(backups: FileBackupEntry[]): Promise<string[]> {
  const errors: string[] = [];
  for (const entry of backups) {
    try {
      if (entry.existed && entry.backupPath && fsSync.existsSync(entry.backupPath)) {
        await fs.mkdir(path.dirname(entry.originalPath), { recursive: true });
        const tmpRestore = `${entry.originalPath}.restore.${Date.now()}`;
        await fs.copyFile(entry.backupPath, tmpRestore);
        await fs.rename(tmpRestore, entry.originalPath);
      } else if (!entry.existed && fsSync.existsSync(entry.originalPath)) {
        await fs.rm(entry.originalPath, { force: true });
      }
    } catch (err) {
      errors.push(
        `Failed to restore ${entry.originalPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return errors;
}

async function applyReplacementMp3Tags(params: {
  audioPath: string;
  title: string;
  artist: string;
  artists: string[];
  album?: string | null;
  albumArtist?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  year?: number | null;
  releaseDate?: string | null;
  genre?: string | null;
  isrc?: string | null;
  provenance?: string | null;
  artworkPath?: string | null;
  artworkResolver: (artworkPath: string) => Promise<string | null>;
  variant: 'original' | 'instrumental';
}): Promise<void> {
  if (path.extname(params.audioPath).toLowerCase() !== '.mp3') return;

  let artworkBuffer: Buffer | undefined;
  let artworkMime: string | undefined;
  if (params.artworkPath) {
    const resolvedArtworkPath = await params.artworkResolver(params.artworkPath);
    if (resolvedArtworkPath) {
      artworkBuffer = await fs.readFile(resolvedArtworkPath);
      const ext = path.extname(resolvedArtworkPath).toLowerCase();
      artworkMime =
        ext === '.png' ? 'image/png' :
        ext === '.webp' ? 'image/webp' :
        ext === '.gif' ? 'image/gif' : 'image/jpeg';
    }
  }

  await writeMp3Tags(params.audioPath, {
    title: params.title,
    artist: params.artist,
    artists: params.artists,
    album: params.album,
    albumArtist: params.albumArtist,
    trackNumber: params.trackNumber,
    discNumber: params.discNumber,
    year: params.year,
    releaseDate: params.releaseDate,
    genre: params.genre,
    isrc: params.isrc,
    provenance: params.provenance,
    artworkBuffer,
    artworkMime,
    variant: params.variant,
    lyricsText: null,
  });
}

async function atomicInstallFile(stagedPath: string, destinationPath: string): Promise<void> {
  const destDir = path.dirname(destinationPath);
  await fs.mkdir(destDir, { recursive: true });
  const tmpDest = path.join(
    destDir,
    `.${path.basename(destinationPath)}.tmp.${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
  );
  try {
    await fs.copyFile(stagedPath, tmpDest);
    await fs.rename(tmpDest, destinationPath);
  } catch (err) {
    await fs.rm(tmpDest, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Worker track and replacement pipeline processor:
 * Downloads audio, invokes audio-engine stem separation, runs dual-format lyrics cascade,
 * stores immutable versioned assets, and emits transactional outbox events ONLY.
 * NEVER directly mutates room queue or session tables.
 */
export class TrackPipelineProcessor {
  private readonly activeAbortControllers = new Set<AbortController>();

  constructor(
    private readonly deps: {
      pipelineRepo: PipelineRepositoryPort;
      catalogRepo: CatalogRepositoryPort;
      catalogService: CatalogService;
      mediaStorage: MediaAssetStorage;
      lyricsService: LyricsService;
      audioEngine: AudioEngineClient;
      executor: TrackDownloadExecutor;
      downloadsDir: string;
      defaultLibraryId: number;
      logger: YimstaLogger;
      notifyOutbox?: (channel: string, eventId: string) => Promise<void>;
      notifyReplacement?: (job: ReplacementJobRecord) => Promise<void> | void;
      withGpuLock?: <T>(fn: (signal: AbortSignal) => Promise<T>, options?: { signal?: AbortSignal }) => Promise<T>;
      separationQueue?: SeparationQueuePort;
      previewMode?: boolean;
      fetchFn?: typeof fetch;
      /** Explicit artwork transport override for isolated tests; production defaults to the SSRF-safe transport. */
      fetchArtworkFn?: (url: string) => Promise<{ buffer: Buffer; mime?: string } | null>;
      sampleAudioPath?: string;
    },
  ) {}

  abortAllActiveJobs(): void {
    for (const ctrl of this.activeAbortControllers) {
      try {
        ctrl.abort();
      } catch {
        // Ignore individual abort errors
      }
    }
  }

  private linkExternalAbort(controller: AbortController, external?: AbortSignal): () => void {
    this.activeAbortControllers.add(controller);
    if (!external) {
      return () => {
        this.activeAbortControllers.delete(controller);
      };
    }
    if (external.aborted) {
      controller.abort();
    }
    const onExternalAbort = () => controller.abort();
    external.addEventListener('abort', onExternalAbort, { once: true });
    return () => {
      external.removeEventListener('abort', onExternalAbort);
      this.activeAbortControllers.delete(controller);
    };
  }

  private async findTrackWithJob(trackJobId: string): Promise<{
    track: DownloadTrackJobRecord;
    jobStatus: string;
    libraryId: number;
  } | null> {
    if (typeof this.deps.pipelineRepo.findDownloadTrackJob === 'function') {
      const direct = await this.deps.pipelineRepo.findDownloadTrackJob(trackJobId);
      if (!direct) return null;
      return {
        track: direct.track,
        jobStatus: direct.job.status,
        libraryId: direct.job.libraryId ?? this.deps.defaultLibraryId,
      };
    }

    const jobs = await this.deps.pipelineRepo.listDownloadJobs();
    for (const entry of jobs) {
      const found = entry.tracks.find((t) => t.id === trackJobId);
      if (found) {
        return {
          track: found,
          jobStatus: entry.job.status,
          libraryId: entry.job.libraryId ?? this.deps.defaultLibraryId,
        };
      }
    }
    return null;
  }

  private async isTrackCancelled(trackJobId: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return true;
    const found = await this.findTrackWithJob(trackJobId);
    return (
      !found ||
      found.track.status === 'cancelled' ||
      found.track.status === 'cancelling' ||
      found.jobStatus === 'cancelled' ||
      found.jobStatus === 'cancelling'
    );
  }

  private async assertNotCancelled(trackJobId: string, signal?: AbortSignal): Promise<void> {
    if (await this.isTrackCancelled(trackJobId, signal)) {
      throw new JobCancelledError(trackJobId);
    }
  }

  private async isReplacementCancelled(replacementJobId: string): Promise<boolean> {
    const found = await this.deps.pipelineRepo.findReplacementJob(replacementJobId);
    return !found || found.status === 'cancelled' || found.status === 'cancelling';
  }

  private async assertReplacementNotCancelled(
    replacementJobId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new JobCancelledError(replacementJobId);
    }
    if (await this.isReplacementCancelled(replacementJobId)) {
      throw new JobCancelledError(replacementJobId);
    }
  }

  private async fetchValidArtworkBuffer(
    artworkUrl?: string | null,
  ): Promise<{ buffer: Buffer; mime?: string } | null> {
    if (!artworkUrl || !isValidArtworkUrl(artworkUrl)) return null;
    if (this.deps.fetchArtworkFn) return this.deps.fetchArtworkFn(artworkUrl);
    return fetchArtworkSafely(artworkUrl);
  }

  /**
   * Resolve and fetch the artwork for this track only. Prefer the resolver's
   * canonical artwork URL, then the exact YouTube recording thumbnail, then
   * an exact title/artist iTunes match. Every image download still uses the
   * SSRF-safe artwork transport.
   */
  private async fetchSongArtworkBuffer(params: {
    artworkUrl?: string | null;
    youtubeUrl?: string | null;
    title: string;
    artist: string;
  }): Promise<{ buffer: Buffer; mime?: string } | null> {
    const supplied = await this.fetchValidArtworkBuffer(params.artworkUrl);
    if (supplied?.buffer?.length) return supplied;

    const fetchFn = this.deps.fetchFn ?? fetch;

    if (params.youtubeUrl) {
      const youtube = validateAndCanonicalizeYouTubeUrl(params.youtubeUrl, {
        allowPlaylist: false,
      });
      if (youtube.valid && youtube.videoId && youtube.canonicalUrl) {
        try {
          const oembed = await fetchFn(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(youtube.canonicalUrl)}&format=json`,
            { signal: AbortSignal.timeout(8000) },
          );
          if (oembed.ok) {
            const metadata = (await oembed.json()) as { thumbnail_url?: unknown };
            if (typeof metadata.thumbnail_url === 'string') {
              const image = await this.fetchValidArtworkBuffer(metadata.thumbnail_url);
              if (image?.buffer?.length) return image;
            }
          }
        } catch {
          // Try the canonical thumbnail endpoints for this same video below.
        }

        for (const quality of ['maxresdefault', 'sddefault', 'hqdefault']) {
          const image = await this.fetchValidArtworkBuffer(
            `https://i.ytimg.com/vi/${youtube.videoId}/${quality}.jpg`,
          );
          if (image?.buffer?.length) return image;
        }
      }
    }

    // iTunes is a fallback only: accept an exact title + artist match so a
    // similarly named recording can never supply another song's cover.
    try {
      const query = encodeURIComponent(`${params.artist} ${params.title}`);
      const response = await fetchFn(
        `https://itunes.apple.com/search?term=${query}&entity=song&limit=10`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (response.ok) {
        const payload = (await response.json()) as {
          results?: Array<{
            trackName?: string;
            artistName?: string;
            artworkUrl100?: string;
          }>;
        };
        const expectedTitle = normalizeSongTitle(params.title);
        const expectedArtist = params.artist.trim().toLocaleLowerCase();
        const exactMatch = (payload.results ?? []).find((item) =>
          typeof item.trackName === 'string' &&
          typeof item.artistName === 'string' &&
          normalizeSongTitle(item.trackName) === expectedTitle &&
          item.artistName.trim().toLocaleLowerCase() === expectedArtist &&
          typeof item.artworkUrl100 === 'string',
        );
        if (exactMatch?.artworkUrl100) {
          const highResolutionUrl = exactMatch.artworkUrl100.replace(
            /\\d+x\\d+bb(?=\\.)/i,
            '600x600bb',
          );
          const image = await this.fetchValidArtworkBuffer(highResolutionUrl);
          if (image?.buffer?.length) return image;
        }
      }
    } catch {
      // Artwork is optional; never fail an otherwise valid audio download.
    }

    return null;
  }

  private async runInstrumentalSeparation(params: InstrumentalSeparationParams): Promise<string | null> {
    if (params.signal?.aborted) {
      throw new JobCancelledError(params.requestId ?? 'separation');
    }

    if (this.deps.previewMode) {
      const sampleSrc = this.deps.sampleAudioPath ?? findSampleAudioFile();
      if (!sampleSrc || !fsSync.existsSync(sampleSrc)) {
        throw new Error('Preview mode sample audio not available for instrumental simulation');
      }
      await fs.mkdir(path.dirname(params.outputInstrumentalPath), { recursive: true });
      await fs.copyFile(sampleSrc, params.outputInstrumentalPath);
      if (params.signal?.aborted) {
        throw new JobCancelledError(params.requestId ?? 'separation');
      }
      await verifyValidMp3File(params.outputInstrumentalPath);
      return params.outputInstrumentalPath;
    }

    if (this.deps.separationQueue) {
      const separatedPath = await this.deps.separationQueue.separate(params);
      if (params.signal?.aborted || !separatedPath) {
        throw new JobCancelledError(params.requestId ?? 'separation');
      }
      await verifyValidMp3File(separatedPath);
      return separatedPath;
    }

    // Inline execution is retained only for isolated unit tests. Production must use the dedicated BullMQ worker.
    if (process.env.NODE_ENV !== 'test') {
      throw new Error('Dedicated separation queue is not configured; refusing inline production separation');
    }

    const engineHealth = await this.deps.audioEngine.health();
    if (params.signal?.aborted) {
      throw new JobCancelledError(params.requestId ?? 'separation');
    }
    if (!engineHealth.ok || !engineHealth.cudaAvailable) {
      throw new Error(
        'Audio engine GPU separation unavailable; CPU fallback is disabled by policy',
      );
    }

    const runGpu = this.deps.withGpuLock ?? ((fn) => fn(new AbortController().signal));
    const sep = await runGpu((lockSignal) =>
      this.deps.audioEngine.separateInstrumental({
        inputPath: params.inputPath,
        outputInstrumentalPath: params.outputInstrumentalPath,
        requestId: params.requestId,
        title: params.title,
        artist: params.artist,
        album: params.album,
        albumArtist: params.albumArtist,
        track: params.track,
        disc: params.disc,
        date: params.date,
        genre: params.genre,
        isrc: params.isrc,
        artworkPath: params.artworkPath,
        bitrate: params.bitrate,
        signal: params.signal ? AbortSignal.any([params.signal, lockSignal]) : lockSignal,
      }),
      { signal: params.signal },
    );

    if (sep.cancelled || sep.code === 'OPERATION_CANCELLED' || params.signal?.aborted) {
      throw new JobCancelledError(params.requestId ?? 'separation');
    }

    if (!sep.ok || !sep.instrumental_mp3_path) {
      throw new Error(sep.error || sep.code || 'Audio engine rejected instrumental separation');
    }

    await verifyValidMp3File(sep.instrumental_mp3_path);
    return sep.instrumental_mp3_path;
  }

  private async fetchDualLyrics(params: {
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    providers?: Array<'netease' | 'qqmusic' | 'kugou' | 'musixmatch' | 'lrclib'>;
    leadInMs?: number;
  }): Promise<Awaited<ReturnType<LyricsService['runProviderCascade']>>> {
    return this.deps.lyricsService.runProviderCascade(
      {
        title: params.title,
        artist: params.artist,
        album: params.album,
        durationSec: params.durationSec || undefined,
      },
      params.providers,
      { leadInMs: params.leadInMs },
    );
  }

  private async saveDualLyrics(params: {
    songId: number;
    audioFilePath: string;
    result: Awaited<ReturnType<LyricsService['runProviderCascade']>>;
  }): Promise<void> {
    const lrcResult = params.result;
    if (!lrcResult.success) return;

    let savedLrcPath: string | undefined;
    let savedElrcPath: string | undefined;

    if (lrcResult.elrcContent) {
      savedElrcPath = await this.deps.lyricsService.writeSidecarLyric({
        audioFilePath: params.audioFilePath,
        format: 'elrc',
        content: lrcResult.elrcContent,
      });
    }
    if (lrcResult.lrcContent) {
      savedLrcPath = await this.deps.lyricsService.writeSidecarLyric({
        audioFilePath: params.audioFilePath,
        format: 'lrc',
        content: lrcResult.lrcContent,
      });
    } else if (!lrcResult.elrcContent && lrcResult.content && lrcResult.format) {
      const saved = await this.deps.lyricsService.writeSidecarLyric({
        audioFilePath: params.audioFilePath,
        format: lrcResult.format,
        content: lrcResult.content,
      });
      if (lrcResult.format === 'elrc') savedElrcPath = saved;
      else savedLrcPath = saved;
    }

    if (savedLrcPath || savedElrcPath) {
      await this.deps.catalogRepo.upsertLyricsPaths({
        songId: params.songId,
        lrcPath: savedLrcPath,
        elrcPath: savedElrcPath ?? null,
        source: lrcResult.elrcProvider ?? lrcResult.lrcProvider ?? lrcResult.provider ?? null,
      });
    }
  }

  private async fetchAndSaveDualLyrics(params: {
    songId: number;
    audioFilePath: string;
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    providers?: Array<'netease' | 'qqmusic' | 'kugou' | 'musixmatch' | 'lrclib'>;
    leadInMs?: number;
  }): Promise<void> {
    const lrcResult = await this.deps.lyricsService.runProviderCascade(
      {
        title: params.title,
        artist: params.artist,
        album: params.album,
        durationSec: params.durationSec || undefined,
      },
      params.providers,
      { leadInMs: params.leadInMs },
    );

    if (!lrcResult.success) return;

    let savedLrcPath: string | undefined;
    let savedElrcPath: string | undefined;

    if (lrcResult.elrcContent) {
      savedElrcPath = await this.deps.lyricsService.writeSidecarLyric({
        audioFilePath: params.audioFilePath,
        format: 'elrc',
        content: lrcResult.elrcContent,
      });
    }
    if (lrcResult.lrcContent) {
      savedLrcPath = await this.deps.lyricsService.writeSidecarLyric({
        audioFilePath: params.audioFilePath,
        format: 'lrc',
        content: lrcResult.lrcContent,
      });
    } else if (!lrcResult.elrcContent && lrcResult.content && lrcResult.format) {
      const saved = await this.deps.lyricsService.writeSidecarLyric({
        audioFilePath: params.audioFilePath,
        format: lrcResult.format,
        content: lrcResult.content,
      });
      if (lrcResult.format === 'elrc') savedElrcPath = saved;
      else savedLrcPath = saved;
    }

    if (savedLrcPath || savedElrcPath) {
      await this.deps.catalogRepo.upsertLyricsPaths({
        songId: params.songId,
        lrcPath: savedLrcPath,
        elrcPath: savedElrcPath ?? null,
        source: lrcResult.elrcProvider ?? lrcResult.lrcProvider ?? lrcResult.provider ?? null,
      });
    }
  }

  async reconcileInterruptedJobsOnStartup(): Promise<{
    reconciledTracks: number;
    cleanedTempFiles: number;
    reconciledReplacements: number;
  }> {
    let reconciledTracks = 0;
    let cleanedTempFiles = 0;
    let reconciledReplacements = 0;

    // Reconcile media activation journals, active.json pointers, and stranded assets FIRST
    await this.deps.mediaStorage.reconcileOnStartup();

    const jobs = await this.deps.pipelineRepo.listDownloadJobs();
    for (const entry of jobs) {
      if (entry.job.status === 'cancelled') continue;
      for (const track of entry.tracks) {
        if (entry.job.status === 'cancelling' || track.status === 'cancelling') {
          await this.deps.pipelineRepo.finalizeCancelledDownloadTrack(track.id);
          continue;
        }
        if (track.status === 'downloading' || track.status === 'processing') {
          const reason = 'Worker restarted while track pipeline was in progress';
          const emitted = await this.emitTrackEvent(
            track,
            'download.track.failed',
            'failed',
            track.aggregateVersion + 1,
            {
              downloadJobId: track.downloadJobId,
              trackJobId: track.id,
              reason,
              sessionId: track.sessionId,
              queueItemId: track.queueItemId,
            } satisfies DownloadTrackFailedPayload,
            null,
            reason,
          );
          if (emitted.emitted) {
            reconciledTracks++;
          } else if (emitted.reason === 'cancelled') {
            await this.deps.pipelineRepo.finalizeCancelledDownloadTrack(track.id);
          }
        }
      }
    }

    const interruptedReplacements =
      await this.deps.pipelineRepo.listInterruptedReplacementJobs();
    for (const rep of interruptedReplacements) {
      const recovery = await this.deps.mediaStorage.getReplacementJobRecoveryState(rep.id);
      if (recovery.hasJournals && recovery.allPgCommitted) {
        await this.deps.pipelineRepo.updateReplacementJob(rep.id, {
          status: 'completed',
          progress: 100,
          message: 'Replacement completed prior to worker restart.',
          error: null,
          postCommitError: 'Worker restarted before replacement job status was finalised',
        });
      } else if (rep.status === 'cancelling') {
        const rbErr = recovery.anyRollbackFailed
          ? recovery.unresolvedErrors.join('; ') || 'Unresolved activation recovery'
          : rep.rollbackError ?? null;
        await this.deps.pipelineRepo.updateReplacementJob(rep.id, {
          status: recovery.anyRollbackFailed ? 'failed' : 'cancelled',
          progress: 0,
          message: recovery.anyRollbackFailed
            ? 'Replacement cancellation rollback failed during restart recovery'
            : 'Replacement cancelled prior to worker restart.',
          error: recovery.anyRollbackFailed ? rbErr : null,
          rollbackError: rbErr,
        });
      } else {
        const reason = 'Worker restarted while replacement job was in progress';
        await this.deps.pipelineRepo.updateReplacementJob(rep.id, {
          status: 'failed',
          progress: 0,
          message: reason,
          error: reason,
          rollbackError: recovery.anyRollbackFailed
            ? recovery.unresolvedErrors.join('; ') || 'Unresolved activation recovery'
            : rep.rollbackError ?? null,
        });
      }
      reconciledReplacements++;
    }

    const hasUnresolvedRecovery = await this.deps.mediaStorage
      .hasUnresolvedJournals()
      .catch(() => false);

    try {
      const entries = await fs.readdir(this.deps.downloadsDir, { withFileTypes: true });
      for (const entry of entries) {
        const target = path.join(this.deps.downloadsDir, entry.name);
        if (entry.isFile()) {
          await fs.rm(target, { force: true });
          cleanedTempFiles++;
        } else if (entry.isDirectory() && entry.name.startsWith('tmp_')) {
          if (
            hasUnresolvedRecovery &&
            (entry.name.startsWith('tmp_bak_') || entry.name.startsWith('tmp_inst_bak_'))
          ) {
            continue;
          }
          await fs.rm(target, { recursive: true, force: true });
          cleanedTempFiles++;
        }
      }
    } catch {
      // downloadsDir may not exist yet
    }

    return { reconciledTracks, cleanedTempFiles, reconciledReplacements };
  }

  async processTrackJob(
    trackJobId: string,
    opts?: { signal?: AbortSignal; attemptNumber?: number },
  ): Promise<void> {
    const initial = await this.findTrackWithJob(trackJobId);
    if (!initial) return;
    if (initial.jobStatus === 'cancelling' || initial.track.status === 'cancelling') {
      await this.deps.pipelineRepo.finalizeCancelledDownloadTrack(initial.track.id);
      return;
    }
    if (initial.jobStatus === 'cancelled' || initial.track.status !== 'queued') {
      return;
    }

    const { track, libraryId } = initial;
    const lib = await this.deps.catalogRepo.findLibraryById(libraryId);
    const libraryRoot = lib?.path ?? this.deps.downloadsDir;
    let nextVersion = track.aggregateVersion + 1;

    const targetNormTitle = normalizeSongTitle(track.title);
    const targetPrimaryArtist = resolvePrimaryArtistName(
      track.artist,
      track.metadata?.artists,
      track.metadata?.albumArtist,
    );
    const titleMatches = (await this.deps.catalogRepo.findSongsByLibrary(libraryId)).filter(
      (s) => s.normalizedTitle === targetNormTitle,
    );
    let existingSong = null;
    for (const cand of titleMatches) {
      const candArtists = await this.deps.catalogRepo.getSongArtists(cand.id);
      const candPrimary = candArtists[0]?.name?.trim().toLocaleLowerCase();
      if (candPrimary === targetPrimaryArtist.toLocaleLowerCase()) {
        existingSong = cand;
        break;
      }
    }

    const resolvedPaths = await resolveTrackLibraryPaths({
      libraryRoot,
      title: track.title,
      artist: track.artist,
      artists: track.metadata?.artists,
      albumArtist: track.metadata?.albumArtist,
      existingSong,
      extension: 'mp3',
    });

    const safeTitle = resolvedPaths.trackStem;
    const rawDownloadPath = path.join(this.deps.downloadsDir, `${track.id}-${safeTitle}.mp3`);
    const finalOriginalPath = resolvedPaths.originalPath;
    const instOut = resolvedPaths.instrumentalPath;
    const stagedInstPath = path.join(
      this.deps.downloadsDir,
      `tmp_inst_${track.id}_${safeTitle} (Instrumental).mp3`,
    );
    const abortController = new AbortController();
    const unlinkAbort = this.linkExternalAbort(abortController, opts?.signal);
    const cancelWatch = setInterval(() => {
      void this.findTrackWithJob(track.id)
        .then((res) => {
          if (
            !res ||
            res.track.status === 'cancelled' ||
            res.track.status === 'cancelling' ||
            res.jobStatus === 'cancelled' ||
            res.jobStatus === 'cancelling'
          ) {
            abortController.abort();
          }
        })
        .catch(() => {});
    }, 500);

    const attemptNum = opts?.attemptNumber ?? 1;
    let separationSeq = 0;
    const nextSeparationRequestId = () => `dl-${track.id}-att-${attemptNum}-${++separationSeq}`;

    let cleanupSeparatedPath: string | null = null;
    let tempArtworkFile: string | null = null;
    let instrumentalInstalled = false;
    let terminalEventEmitted = false;
    let finalizeCancelledOnExit = false;

    try {
      const runtimeSettings = await this.deps.pipelineRepo.getRuntimePipelineSettings();

      // Fetch lyrics alongside the original download so instrumental failures cannot skip them.
      const lyricsPromise = runtimeSettings.downloader.autoFetchLyrics
        ? this.fetchDualLyrics({
            title: track.title,
            artist: track.artist,
            album: track.album ?? undefined,
            durationSec: track.duration || undefined,
            providers: runtimeSettings.lyricProviders.providers,
            leadInMs: runtimeSettings.lyricProviders.leadInMs,
          }).catch((lrcErr) => {
            this.deps.logger.warn({ trackJobId, err: lrcErr }, 'Lyrics fetch failed cleanly');
            return null;
          })
        : null;

      // 1. Downloading state -> Outbox
      const downloadingRes = await this.emitTrackEvent(
        track,
        'download.track.downloading',
        'downloading',
        nextVersion,
        {
          downloadJobId: track.downloadJobId,
          trackJobId: track.id,
          sessionId: track.sessionId,
          queueItemId: track.queueItemId,
          status: 'downloading',
        } satisfies DownloadTrackProcessingPayload,
      );
      if (!downloadingRes.emitted) {
        if (downloadingRes.reason === 'cancelled') {
          throw new JobCancelledError(track.id);
        }
        throw new TrackTransitionConflictError(
          track.id,
          'downloading',
          downloadingRes.reason,
          downloadingRes.persistedJobStatus,
          downloadingRes.persistedTrackStatus,
        );
      }
      nextVersion++;

      await this.assertNotCancelled(track.id, abortController.signal);

      // Resolve YouTube URL via scored matcher when only Spotify/search metadata exists
      let effectiveYoutubeUrl = track.youtubeUrl ?? null;
      if (!effectiveYoutubeUrl) {
        try {
          const matched = await matchSpotifyTrackToYouTube(
            {
              title: track.title,
              artist: track.artist,
              album: track.album ?? undefined,
              duration: track.duration || undefined,
            },
            { fetchFn: this.deps.fetchFn },
          );
          if (matched?.candidate?.url) {
            effectiveYoutubeUrl = matched.candidate.url;
          }
        } catch (matchErr) {
          this.deps.logger.warn(
            { trackJobId, err: matchErr },
            'YouTube scorer fallback; delegating search to executor',
          );
        }
      }

      // Duplicate download guard: reuse already validated library file if intact
      let reuseExistingOriginal = false;
      if (fsSync.existsSync(finalOriginalPath)) {
        try {
          await validateOriginalRecordingFile(finalOriginalPath);
          reuseExistingOriginal = true;
        } catch {
          reuseExistingOriginal = false;
        }
      }

      if (!reuseExistingOriginal) {
        const trackForExec: DownloadTrackJobRecord = {
          ...track,
          youtubeUrl: effectiveYoutubeUrl,
        };
        await this.deps.executor.downloadAudio({
          track: trackForExec,
          targetAudioPath: rawDownloadPath,
          signal: abortController.signal,
          format: 'mp3',
          bitrateKbps: runtimeSettings.downloader.audioBitrateKbps,
          youtubeUrl: effectiveYoutubeUrl ?? undefined,
        });
        await this.assertNotCancelled(track.id, abortController.signal);
        await validateOriginalRecordingFile(rawDownloadPath);
      } else {
        await this.assertNotCancelled(track.id, abortController.signal);
      }

      // 2. Processing state -> Outbox
      const processingRes = await this.emitTrackEvent(
        track,
        'download.track.processing',
        'processing',
        nextVersion,
        {
          downloadJobId: track.downloadJobId,
          trackJobId: track.id,
          sessionId: track.sessionId,
          queueItemId: track.queueItemId,
          status: 'processing',
        } satisfies DownloadTrackProcessingPayload,
      );
      if (!processingRes.emitted) {
        if (processingRes.reason === 'cancelled') {
          throw new JobCancelledError(track.id);
        }
        throw new TrackTransitionConflictError(
          track.id,
          'processing',
          processingRes.reason,
          processingRes.persistedJobStatus,
          processingRes.persistedTrackStatus,
        );
      }
      nextVersion++;

      await this.assertNotCancelled(track.id, abortController.signal);

      const artworkData = await this.fetchSongArtworkBuffer({
        artworkUrl: track.artworkUrl,
        youtubeUrl: effectiveYoutubeUrl,
        title: track.title,
        artist: track.artist,
      });
      if (artworkData?.buffer) {
        const isPng = artworkData.buffer.length >= 4 && artworkData.buffer[0] === 0x89 && artworkData.buffer[1] === 0x50;
        const isWebp =
          artworkData.buffer.length >= 12 &&
          artworkData.buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
          artworkData.buffer.subarray(8, 12).toString('ascii') === 'WEBP';
        const artExt = isPng ? 'png' : isWebp ? 'webp' : 'jpg';
        tempArtworkFile = path.join(this.deps.downloadsDir, `tmp_art_${track.id}.${artExt}`);
        await fs.mkdir(this.deps.downloadsDir, { recursive: true });
        await fs.writeFile(tempArtworkFile, artworkData.buffer);
      }

      const artistsList = normalizeArtistList(track.artist, track.metadata?.artists);
      const displayArtists = formatArtistsForTag(track.artist, artistsList);
      const trackYear =
        track.metadata?.releaseYear ??
        (track.metadata?.releaseDate
          ? Number.parseInt(track.metadata.releaseDate.slice(0, 4), 10) || undefined
          : undefined);

      const baseTagPayload: Omit<Mp3TagPayload, 'variant' | 'lyricsText'> = {
        title: track.title,
        artist: displayArtists,
        artists: artistsList,
        album: track.album ?? undefined,
        albumArtist: track.metadata?.albumArtist ?? artistsList[0],
        trackNumber: track.metadata?.trackNumber ?? undefined,
        totalTracks: track.metadata?.totalTracks ?? undefined,
        discNumber: track.metadata?.discNumber ?? undefined,
        year: trackYear,
        releaseDate: track.metadata?.releaseDate ?? undefined,
        genre: track.metadata?.genre ?? undefined,
        isrc: track.metadata?.isrc ?? undefined,
        spotifyId: track.metadata?.spotifyId ?? undefined,
        provenance: track.metadata?.provenance ?? undefined,
        sourceUrl: effectiveYoutubeUrl ?? track.spotifyUrl ?? undefined,
      };

      const lyricsResult = lyricsPromise ? await lyricsPromise : null;
      await this.assertNotCancelled(track.id, abortController.signal);
      const plainLyrics = lyricsResult?.success
        ? extractPlainLyricsText(
            lyricsResult.lrcContent ?? lyricsResult.elrcContent ?? lyricsResult.content,
          )
        : null;

      const originalTagTarget = reuseExistingOriginal ? finalOriginalPath : rawDownloadPath;
      if (path.extname(originalTagTarget).toLowerCase() === '.mp3') {
        await writeMp3Tags(originalTagTarget, {
          ...baseTagPayload,
          variant: 'original',
          artworkBuffer: artworkData?.buffer,
          artworkMime: artworkData?.mime,
          lyricsText: plainLyrics,
        });
      }
      if (!reuseExistingOriginal) {
        await atomicInstallFile(rawDownloadPath, finalOriginalPath);
      }

      const song = await this.deps.catalogService.importAudioFile(libraryId, finalOriginalPath, {
        title: track.title,
        artist: displayArtists,
        artists: artistsList,
        album: track.album ?? undefined,
        albumArtist: baseTagPayload.albumArtist,
        duration: track.duration,
        trackNumber: baseTagPayload.trackNumber,
        discNumber: baseTagPayload.discNumber,
        genre: baseTagPayload.genre,
        year: trackYear,
        releaseDate: baseTagPayload.releaseDate,
        isrc: baseTagPayload.isrc,
        provenance: baseTagPayload.provenance,
        artworkBuffer: artworkData?.buffer,
        artworkMime: artworkData?.mime,
      });

      const activatedOrig = await this.deps.mediaStorage.stageAndActivate({
        songId: song.id,
        variant: 'original',
        sourceFilePath: finalOriginalPath,
      });

      if (effectiveYoutubeUrl) {
        const ytCheck = validateAndCanonicalizeYouTubeUrl(effectiveYoutubeUrl, {
          allowPlaylist: false,
        });
        await this.deps.pipelineRepo
          .upsertSongVerifiedSource({
            songId: song.id,
            youtubeUrl: ytCheck.canonicalUrl ?? effectiveYoutubeUrl,
            videoId: ytCheck.videoId ?? null,
            sourceTitle: track.title,
            sourceArtist: track.artist,
          })
          .catch(() => {});
      }

      await this.assertNotCancelled(track.id, abortController.signal);

      // Persist lyrics after the original is installed and catalogued, before instrumental work.
      if (lyricsResult) {
        try {
          await this.saveDualLyrics({
            songId: song.id,
            audioFilePath: finalOriginalPath,
            result: lyricsResult,
          });
        } catch (lrcErr) {
          this.deps.logger.warn({ trackJobId, err: lrcErr }, 'Lyrics save failed cleanly');
        }
      }

      // Instrumental stem separation (honors autoSeparateInstrumental setting strictly)
      if (runtimeSettings.downloader.autoSeparateInstrumental) {
        let reuseExistingInst = false;
        if (fsSync.existsSync(instOut)) {
          try {
            await verifyValidMp3File(instOut);
            reuseExistingInst = true;
          } catch {
            reuseExistingInst = false;
            // Remove invalid/corrupt pre-existing instrumental before regenerating
            await fs.rm(instOut, { force: true }).catch(() => {});
          }
        }

        await this.assertNotCancelled(track.id, abortController.signal);

        const preInstSong = await this.deps.catalogRepo.findSongById(song.id);
        const previousSongActiveVersion =
          preInstSong?.activeAssetVersion ?? activatedOrig.asset.version;

        if (reuseExistingInst) {
          if (path.extname(instOut).toLowerCase() === '.mp3') {
            await writeMp3Tags(instOut, {
              ...baseTagPayload,
              variant: 'instrumental',
              artworkBuffer: artworkData?.buffer,
              artworkMime: artworkData?.mime,
              lyricsText: null,
            });
          }
          const activatedInst = await this.deps.mediaStorage.stageAndActivate({
            songId: song.id,
            variant: 'instrumental',
            sourceFilePath: instOut,
          });
          try {
            if (
              !activatedInst?.activePath ||
              !this.deps.mediaStorage.resolveActivePath(song.id, 'instrumental')
            ) {
              throw new Error(`Instrumental asset activation failed for song ${song.id}`);
            }
            const updatedSong = await this.deps.catalogRepo.updateSongPathsAndVersion(song.id, {
              instrumentalAudioPath: instOut,
            });
            if (!updatedSong) {
              throw new Error(`Song ${song.id} not found during instrumental catalogue update`);
            }
            instrumentalInstalled = true;
          } catch (instErr) {
            await this.deps.mediaStorage
              .rollbackActivation(activatedInst, {
                previousSongActiveVersion,
                allowCatalogPreCommitRevert: true,
              })
              .catch((rbErr) => {
                this.deps.logger.error(
                  { trackJobId: track.id, songId: song.id, err: rbErr },
                  'Failed to roll back reused instrumental activation',
                );
              });
            throw instErr;
          }
        } else {
          const trackStr =
            baseTagPayload.trackNumber && baseTagPayload.trackNumber > 0
              ? baseTagPayload.totalTracks && baseTagPayload.totalTracks >= baseTagPayload.trackNumber
                ? `${baseTagPayload.trackNumber}/${baseTagPayload.totalTracks}`
                : String(baseTagPayload.trackNumber)
              : undefined;
          const dateStr =
            baseTagPayload.releaseDate?.trim() ||
            (trackYear ? String(trackYear) : undefined);

          const separatedPath = await this.runInstrumentalSeparation({
            trackJobId: track.id,
            inputPath: activatedOrig.activePath,
            outputInstrumentalPath: stagedInstPath,
            requestId: nextSeparationRequestId(),
            title: track.title,
            artist: displayArtists,
            album: track.album ?? undefined,
            albumArtist: baseTagPayload.albumArtist ?? undefined,
            track: trackStr,
            disc: baseTagPayload.discNumber ? String(baseTagPayload.discNumber) : undefined,
            date: dateStr,
            genre: baseTagPayload.genre ?? undefined,
            isrc: baseTagPayload.isrc ?? undefined,
            artworkPath: tempArtworkFile ?? undefined,
            bitrate: `${runtimeSettings.downloader.audioBitrateKbps || 320}k`,
            signal: abortController.signal,
          });
          if (separatedPath) {
            cleanupSeparatedPath = separatedPath;
          }

          await this.assertNotCancelled(track.id, abortController.signal);

          if (!separatedPath) {
            throw new Error('Audio engine did not produce an instrumental output file');
          }

          await writeMp3Tags(separatedPath, {
            ...baseTagPayload,
            variant: 'instrumental',
            artworkBuffer: artworkData?.buffer,
            artworkMime: artworkData?.mime,
            lyricsText: null,
          });
          await verifyValidMp3File(separatedPath);

          await this.assertNotCancelled(track.id, abortController.signal);

          const activatedInst = await this.deps.mediaStorage.stageAndActivate({
            songId: song.id,
            variant: 'instrumental',
            sourceFilePath: separatedPath,
          });
          let instOutInstalledThisAttempt = false;
          try {
            if (
              !activatedInst?.activePath ||
              !this.deps.mediaStorage.resolveActivePath(song.id, 'instrumental')
            ) {
              throw new Error(`Instrumental asset activation failed for song ${song.id}`);
            }

            await atomicInstallFile(separatedPath, instOut);
            instOutInstalledThisAttempt = true;

            const updatedSong = await this.deps.catalogRepo.updateSongPathsAndVersion(song.id, {
              instrumentalAudioPath: instOut,
            });
            if (!updatedSong) {
              throw new Error(`Song ${song.id} not found during instrumental catalogue update`);
            }
            instrumentalInstalled = true;
          } catch (instErr) {
            if (instOutInstalledThisAttempt) {
              await fs.rm(instOut, { force: true }).catch(() => {});
            }
            await this.deps.mediaStorage
              .rollbackActivation(activatedInst, {
                previousSongActiveVersion,
                allowCatalogPreCommitRevert: true,
              })
              .catch((rbErr) => {
                this.deps.logger.error(
                  { trackJobId: track.id, songId: song.id, err: rbErr },
                  'Failed to roll back generated instrumental activation',
                );
              });
            throw instErr;
          }
        }
      }

      await this.assertNotCancelled(track.id, abortController.signal);

      // 3. Emit ready outbox event atomically with track ready status
      const readyRes = await this.emitTrackEvent(
        track,
        'media.track.ready',
        'ready',
        nextVersion,
        {
          downloadJobId: track.downloadJobId,
          trackJobId: track.id,
          songId: song.id,
          assetId: activatedOrig.asset.id,
          assetVersion: activatedOrig.asset.version,
          sha256: activatedOrig.asset.sha256,
          byteSize: activatedOrig.asset.byteSize,
          sessionId: track.sessionId,
          queueItemId: track.queueItemId,
        } satisfies MediaTrackReadyPayload,
        song.id,
      );
      if (!readyRes.emitted) {
        if (readyRes.reason === 'cancelled') {
          throw new JobCancelledError(track.id);
        }
        throw new TrackTransitionConflictError(
          track.id,
          'ready',
          readyRes.reason,
          readyRes.persistedJobStatus,
          readyRes.persistedTrackStatus,
        );
      }
      nextVersion++;
      terminalEventEmitted = true;
    } catch (err) {
      if (err instanceof CancellationNotConfirmedError) {
        this.deps.logger.error(
          { trackJobId: track.id, err },
          'Audio engine cancellation not confirmed; leaving track in cancelling state',
        );
        throw err;
      }
      if (err instanceof TrackTransitionConflictError) {
        throw err;
      }
      if (
        err instanceof JobCancelledError ||
        (await this.isTrackCancelled(track.id, abortController.signal).catch(() => false))
      ) {
        finalizeCancelledOnExit = true;
        this.deps.logger.info({ trackJobId: track.id }, 'Cancelled track pipeline stopped cleanly');
        return;
      }
      if (!terminalEventEmitted) {
        const reason = err instanceof Error ? err.message : String(err);
        const failedRes = await this.emitTrackEvent(
          track,
          'download.track.failed',
          'failed',
          nextVersion,
          {
            downloadJobId: track.downloadJobId,
            trackJobId: track.id,
            reason,
            sessionId: track.sessionId,
            queueItemId: track.queueItemId,
          } satisfies DownloadTrackFailedPayload,
          null,
          reason,
        );
        if (failedRes.emitted) {
          nextVersion++;
          terminalEventEmitted = true;
        } else if (failedRes.reason === 'cancelled') {
          finalizeCancelledOnExit = true;
          this.deps.logger.info({ trackJobId: track.id }, 'Cancelled track pipeline stopped cleanly');
          return;
        } else {
          throw new TrackTransitionConflictError(
            track.id,
            'failed',
            failedRes.reason,
            failedRes.persistedJobStatus,
            failedRes.persistedTrackStatus,
          );
        }
      }
    } finally {
      clearInterval(cancelWatch);
      unlinkAbort();
      await fs.rm(rawDownloadPath, { force: true }).catch(() => {});
      await fs.rm(stagedInstPath, { force: true }).catch(() => {});
      if (tempArtworkFile) {
        await fs.rm(tempArtworkFile, { force: true }).catch(() => {});
      }
      if (!instrumentalInstalled && cleanupSeparatedPath && cleanupSeparatedPath !== instOut) {
        await fs.rm(cleanupSeparatedPath, { force: true }).catch(() => {});
      }
      if (finalizeCancelledOnExit) {
        await this.deps.pipelineRepo.finalizeCancelledDownloadTrack(track.id).catch((finErr) => {
          this.deps.logger.warn(
            { trackJobId: track.id, err: finErr },
            'Failed to finalise cancelled download track status',
          );
        });
      }
    }
  }

  /**
   * Stage 4: Replace song recording source from verified YouTube URL with atomic rollback.
   */
  async processReplaceAudioJob(
    replacementJobId: string,
    opts?: { signal?: AbortSignal; attemptNumber?: number },
  ): Promise<void> {
    const job = await this.deps.pipelineRepo.findReplacementJob(replacementJobId);
    if (!job) return;
    if (job.status === 'cancelling') {
      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'cancelled',
        progress: 0,
        message: 'Replacement cancelled',
        error: null,
      });
      return;
    }
    if (job.status === 'cancelled') return;

    const song = await this.deps.catalogRepo.findSongById(job.songId);
    if (!song) {
      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'failed',
        progress: 0,
        message: `Song ${job.songId} not found`,
        error: `Song ${job.songId} not found`,
      });
      return;
    }

    // A PostgreSQL session advisory lock fences this song across every worker
    // process. A duplicate BullMQ delivery is a no-op, not a failed replacement.
    const lockSignal = await this.deps.pipelineRepo.acquireReplacementSongLock(song.id);
    if (!lockSignal) return;
    let latestJob: ReplacementJobRecord | null;
    try {
      latestJob = await this.deps.pipelineRepo.findReplacementJob(job.id);
    } catch (error) {
      await this.deps.pipelineRepo.releaseReplacementSongLock(song.id);
      throw error;
    }
    if (!latestJob || ['ready', 'completed', 'failed', 'cancelled'].includes(latestJob.status)) {
      await this.deps.pipelineRepo.releaseReplacementSongLock(song.id);
      return;
    }
    if (latestJob.status === 'cancelling') {
      try {
        await this.deps.pipelineRepo.updateReplacementJob(job.id, {
          status: 'cancelled',
          progress: 0,
          message: 'Replacement cancelled',
          error: null,
        });
      } finally {
        await this.deps.pipelineRepo.releaseReplacementSongLock(song.id);
      }
      return;
    }

    const stagingDir = path.join(
      this.deps.downloadsDir,
      `tmp_replace_${song.id}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`,
    );
    const backupDir = path.join(
      this.deps.downloadsDir,
      `tmp_bak_${song.id}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`,
    );

    const abortController = new AbortController();
    const unlinkAbort = this.linkExternalAbort(abortController, opts?.signal);
    // Losing the PostgreSQL session lock aborts this worker before media activation.
    const unlinkLockAbort = this.linkExternalAbort(abortController, lockSignal);
    const attemptNum = opts?.attemptNumber ?? 1;
    let separationSeq = 0;
    const cancelWatch = setInterval(() => {
      void this.deps.pipelineRepo
        .findReplacementJob(job.id)
        .then((res) => {
          if (!res || res.status === 'cancelled' || res.status === 'cancelling') {
            abortController.abort();
          }
        })
        .catch(() => {});
    }, 500);

    let backups: FileBackupEntry[] = [];
    let catalogPreUpdated = false;
    let pgCommitted = false;
    let rollbackFailed = false;
    let activatedOrig: ActivatedMediaResult | null = null;
    let activatedInst: ActivatedMediaResult | null = null;
    const previousSongActiveVersion = song.activeAssetVersion;

    try {
      await fs.mkdir(stagingDir, { recursive: true });
      const runtimeSettings = await this.deps.pipelineRepo.getRuntimePipelineSettings();

      const ytCheck = validateAndCanonicalizeYouTubeUrl(job.youtubeUrl || '', {
        allowPlaylist: false,
      });
      if (!ytCheck.valid || !ytCheck.canonicalUrl) {
        throw new Error(ytCheck.error || 'Missing or invalid YouTube URL for audio replacement');
      }

      const artists = await this.deps.catalogRepo.getSongArtists(song.id);
      const primaryArtist = artists[0]?.name || 'Unknown Artist';
      const album = song.albumId ? await this.deps.catalogRepo.getAlbumById(song.albumId) : null;
      const lib = await this.deps.catalogRepo.findLibraryById(song.libraryId);

      const safeArtist = sanitizeMediaFilename(primaryArtist);
      const safeTitle = sanitizeMediaFilename(song.title || 'Unknown Title');
      const baseFilename = `${safeArtist} - ${safeTitle}`;
      const formatExt = resolveReplacementDownloadFormat(song.format, song.mainAudioPath);

      const dlUpdated = await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'downloading',
        progress: 25,
        message: `Downloading replacement audio for "${song.title}"...`,
      });
      if (!dlUpdated) {
        throw new JobCancelledError(job.id);
      }
      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      const stagedMainPath = path.join(stagingDir, `${baseFilename}.${formatExt}`);
      const syntheticTrack: DownloadTrackJobRecord = {
        id: job.id,
        downloadJobId: job.id,
        title: song.title,
        artist: primaryArtist,
        album: album?.title ?? null,
        duration: song.duration,
        spotifyUrl: null,
        youtubeUrl: ytCheck.canonicalUrl,
        artworkUrl: null,
        status: 'downloading',
        songId: song.id,
        sessionId: null,
        queueItemId: null,
        error: null,
        aggregateVersion: 1,
        createdAt: job.createdAt,
        updatedAt: new Date(),
      };

      await this.deps.executor.downloadAudio({
        track: syntheticTrack,
        targetAudioPath: stagedMainPath,
        signal: abortController.signal,
        format: formatExt,
        bitrateKbps: runtimeSettings.downloader.audioBitrateKbps,
        youtubeUrl: ytCheck.canonicalUrl,
      });

      await this.assertReplacementNotCancelled(job.id, abortController.signal);
      const audioMeta = await validateOriginalRecordingFile(stagedMainPath);
      await applyReplacementMp3Tags({
        audioPath: stagedMainPath,
        title: song.title,
        artist: formatArtistsForTag(primaryArtist, artists.map((a) => a.name)),
        artists: artists.map((a) => a.name),
        album: album?.title,
        albumArtist: song.albumArtist ?? primaryArtist,
        trackNumber: song.trackNumber,
        discNumber: song.discNumber,
        year: song.year,
        releaseDate: song.releaseDate,
        genre: song.genre,
        isrc: song.isrc,
        provenance: song.metadataProvenance,
        artworkPath: song.artworkPath ?? album?.artworkPath,
        artworkResolver: (p) => this.deps.catalogService.resolveArtworkFile(p),
        variant: 'original',
      });

      const targetDir = await resolveReplacementTargetDir({
        libraryRoot: lib?.path ?? this.deps.downloadsDir,
        primaryArtist,
        existingMainPath: song.mainAudioPath,
        existingInstrumentalPath: song.instrumentalAudioPath,
      });
      const finalMainPath = path.join(targetDir, `${baseFilename}.${formatExt}`);
      const finalInstrumentalPath = path.join(targetDir, `${baseFilename} (Instrumental).mp3`);

      let stagedInstrumentalPath: string | null = null;
      if (job.reSeparateInstrumental) {
        const sepUpdated = await this.deps.pipelineRepo.updateReplacementJob(job.id, {
          status: 'separating',
          progress: 55,
          message: `Separating instrumental for "${song.title}"...`,
        });
        if (!sepUpdated) {
          throw new JobCancelledError(job.id);
        }
        await this.assertReplacementNotCancelled(job.id, abortController.signal);

        stagedInstrumentalPath = path.join(stagingDir, `${baseFilename} (Instrumental).mp3`);
        await this.runInstrumentalSeparation({
          replacementJobId: job.id,
          inputPath: stagedMainPath,
          outputInstrumentalPath: stagedInstrumentalPath,
          requestId: `rep-audio-${job.id}-att-${attemptNum}-${++separationSeq}`,
          title: song.title,
          artist: primaryArtist,
          album: album?.title,
          signal: abortController.signal,
        });
        await applyReplacementMp3Tags({
          audioPath: stagedInstrumentalPath,
          title: song.title,
          artist: formatArtistsForTag(primaryArtist, artists.map((a) => a.name)),
          artists: artists.map((a) => a.name),
          album: album?.title,
          albumArtist: song.albumArtist ?? primaryArtist,
          trackNumber: song.trackNumber,
          discNumber: song.discNumber,
          year: song.year,
          releaseDate: song.releaseDate,
          genre: song.genre,
          isrc: song.isrc,
          provenance: song.metadataProvenance,
          artworkPath: song.artworkPath ?? album?.artworkPath,
          artworkResolver: (p) => this.deps.catalogService.resolveArtworkFile(p),
          variant: 'instrumental',
        });
        await verifyValidMp3File(stagedInstrumentalPath);
      }

      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      const finUpdated = await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'finalising',
        progress: 85,
        message: `Finalising replacement assets for "${song.title}"...`,
      });
      if (!finUpdated) {
        throw new JobCancelledError(job.id);
      }
      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      backups = await createFileBackups(
        [
          finalMainPath,
          song.mainAudioPath,
          stagedInstrumentalPath ? finalInstrumentalPath : null,
          stagedInstrumentalPath ? song.instrumentalAudioPath : null,
        ],
        backupDir,
      );

      await atomicInstallFile(stagedMainPath, finalMainPath);
      await validateOriginalRecordingFile(finalMainPath);

      if (stagedInstrumentalPath) {
        await atomicInstallFile(stagedInstrumentalPath, finalInstrumentalPath);
        await verifyValidMp3File(finalInstrumentalPath);
      }

      activatedOrig = await this.deps.mediaStorage.stageAndActivate({
        songId: song.id,
        variant: 'original',
        sourceFilePath: finalMainPath,
        replacementJobId: job.id,
        previousAudioPath: song.mainAudioPath ?? null,
        deferPgCommit: true,
      });

      if (stagedInstrumentalPath) {
        activatedInst = await this.deps.mediaStorage.stageAndActivate({
          songId: song.id,
          variant: 'instrumental',
          sourceFilePath: finalInstrumentalPath,
          replacementJobId: job.id,
          previousAudioPath: song.instrumentalAudioPath ?? null,
          deferPgCommit: true,
        });
      }

      const latestSong = await this.deps.catalogRepo.findSongById(song.id);
      if (latestSong && latestSong.activeAssetVersion > previousSongActiveVersion) {
        throw new StaleReplacementError(
          'Stale replacement: a newer version has already been committed',
        );
      }

      const mainStat = await fs.stat(finalMainPath);
      const updatedDuration =
        audioMeta.format.duration && audioMeta.format.duration > 0
          ? Math.round(audioMeta.format.duration)
          : song.duration;

      const updatedInstPath = stagedInstrumentalPath
        ? finalInstrumentalPath
        : song.instrumentalAudioPath;

      const preCommitCatalogResult = await this.deps.catalogRepo.updateSongPathsAndVersion(
        song.id,
        {
          mainAudioPath: finalMainPath,
          instrumentalAudioPath: updatedInstPath,
          duration: updatedDuration,
          fileSize: mainStat.size,
          format: formatExt,
          variant: 'original',
        },
      );
      if (!preCommitCatalogResult) {
        throw new Error(`Song ${song.id} not found during replacement catalogue update`);
      }
      catalogPreUpdated = true;

      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      const activationsToCommit = activatedInst
        ? [activatedOrig, activatedInst]
        : [activatedOrig];
      await this.deps.mediaStorage.commitActivation({
        songId: song.id,
        activations: activationsToCommit,
        expectedPreviousVersion: previousSongActiveVersion,
        songUpdate: {
          mainAudioPath: finalMainPath,
          instrumentalAudioPath: updatedInstPath,
          duration: updatedDuration,
          fileSize: mainStat.size,
          format: formatExt,
          variant: 'original',
          activeAssetVersion: activatedOrig.asset.version,
        },
      });
      pgCommitted = true;

      // POST-COMMIT BOUNDARY: Any failure below must NEVER roll back committed media.
      const postCommitErrors: string[] = [];

      try {
        await this.deps.pipelineRepo.upsertSongVerifiedSource({
          songId: song.id,
          youtubeUrl: ytCheck.canonicalUrl,
          videoId: ytCheck.videoId ?? null,
          sourceTitle: song.title,
          sourceArtist: primaryArtist,
        });
      } catch (vsErr) {
        postCommitErrors.push(
          `verified-source: ${vsErr instanceof Error ? vsErr.message : String(vsErr)}`,
        );
      }

      if (job.refetchLyrics) {
        try {
          await this.fetchAndSaveDualLyrics({
            songId: song.id,
            audioFilePath: finalMainPath,
            title: song.title,
            artist: primaryArtist,
            album: album?.title,
            durationSec: updatedDuration || undefined,
            providers: runtimeSettings.lyricProviders.providers,
            leadInMs: runtimeSettings.lyricProviders.leadInMs,
          });
        } catch (lrcErr) {
          postCommitErrors.push(
            `lyrics: ${lrcErr instanceof Error ? lrcErr.message : String(lrcErr)}`,
          );
        }
      }

      if (
        song.mainAudioPath &&
        song.mainAudioPath !== finalMainPath &&
        fsSync.existsSync(song.mainAudioPath)
      ) {
        await fs.rm(song.mainAudioPath, { force: true }).catch((clErr) => {
          postCommitErrors.push(
            `cleanup-main: ${clErr instanceof Error ? clErr.message : String(clErr)}`,
          );
        });
      }
      if (
        stagedInstrumentalPath &&
        song.instrumentalAudioPath &&
        song.instrumentalAudioPath !== finalInstrumentalPath &&
        fsSync.existsSync(song.instrumentalAudioPath)
      ) {
        await fs.rm(song.instrumentalAudioPath, { force: true }).catch((clErr) => {
          postCommitErrors.push(
            `cleanup-inst: ${clErr instanceof Error ? clErr.message : String(clErr)}`,
          );
        });
      }

      if (this.deps.notifyReplacement) {
        try {
          const snapshot = (await this.deps.pipelineRepo.findReplacementJob(job.id)) ?? job;
          await this.deps.notifyReplacement(snapshot);
        } catch (notifyErr) {
          postCommitErrors.push(
            `notify: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`,
          );
        }
      }

      const initialPostCommitText =
        postCommitErrors.length > 0 ? postCommitErrors.join('; ') : null;

      try {
        await this.deps.pipelineRepo.updateReplacementJob(job.id, {
          status: 'completed',
          progress: 100,
          message: initialPostCommitText
            ? 'Replacement committed with non-fatal post-commit warnings.'
            : 'Replacement completed successfully.',
          error: null,
          postCommitError: initialPostCommitText,
        });
      } catch (jobUpdErr) {
        postCommitErrors.push(
          `job-completion: ${jobUpdErr instanceof Error ? jobUpdErr.message : String(jobUpdErr)}`,
        );
        this.deps.logger.error(
          { songId: song.id, jobId: job.id, err: jobUpdErr },
          'Post-commit job completion update failed; committed media preserved',
        );
      }

      if (postCommitErrors.length > 0) {
        const combinedPostErr = postCommitErrors.join('; ');
        this.deps.logger.warn(
          { songId: song.id, jobId: job.id, postCommitError: combinedPostErr },
          'Post-commit operation encountered error (media remains committed)',
        );
        await this.deps.mediaStorage
          .markJournalsPostCommitError(job.id, combinedPostErr)
          .catch(() => {});
      }
    } catch (err) {
      if (pgCommitted) {
        const postErr = err instanceof Error ? err.message : String(err);
        this.deps.logger.error(
          { songId: song.id, jobId: job.id, err },
          'Unexpected post-commit error; committed media preserved',
        );
        await this.deps.mediaStorage.markJournalsPostCommitError(job.id, postErr).catch(() => {});
        return;
      }

      const originalMessage = err instanceof Error ? err.message : String(err);
      const rollbackErrors: string[] = [];

      if (catalogPreUpdated) {
        try {
          await this.deps.catalogRepo.updateSongPathsAndVersion(song.id, {
            mainAudioPath: song.mainAudioPath,
            instrumentalAudioPath: song.instrumentalAudioPath,
            duration: song.duration,
            fileSize: song.fileSize,
            format: song.format,
            variant: song.variant,
            activeAssetVersion: song.activeAssetVersion,
          });
        } catch (catErr) {
          rollbackErrors.push(
            `catalog-restore: ${catErr instanceof Error ? catErr.message : String(catErr)}`,
          );
        }
      }

      if (activatedOrig) {
        try {
          await this.deps.mediaStorage.rollbackActivation(activatedOrig, {
            previousSongActiveVersion,
            failureReason: originalMessage,
          });
        } catch (rbErr) {
          const msg = rbErr instanceof Error ? rbErr.message : String(rbErr);
          rollbackErrors.push(`orig-rollback: ${msg}`);
          this.deps.logger.error(
            { songId: song.id, err: rbErr },
            'Failed to roll back replacement original activation',
          );
        }
      }

      if (activatedInst) {
        try {
          await this.deps.mediaStorage.rollbackActivation(activatedInst, {
            previousSongActiveVersion,
            failureReason: originalMessage,
          });
        } catch (rbErr) {
          const msg = rbErr instanceof Error ? rbErr.message : String(rbErr);
          rollbackErrors.push(`inst-rollback: ${msg}`);
          this.deps.logger.error(
            { songId: song.id, err: rbErr },
            'Failed to roll back replacement instrumental activation',
          );
        }
      }

      if (backups.length > 0 && rollbackErrors.length === 0) {
        const restoreErrs = await restoreFileBackups(backups);
        if (restoreErrs.length > 0) {
          rollbackErrors.push(...restoreErrs);
        }
      }

      rollbackFailed = rollbackErrors.length > 0;
      const rollbackErrorText = rollbackFailed ? rollbackErrors.join('; ') : null;

      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (!rollbackFailed) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }

      if (err instanceof CancellationNotConfirmedError) {
        this.deps.logger.error(
          { songId: song.id, jobId: job.id, err },
          'Audio engine cancellation not confirmed during audio replacement; keeping cancelling status',
        );
        throw err;
      }

      const cancelledNow =
        err instanceof JobCancelledError ||
        abortController.signal.aborted ||
        (await this.isReplacementCancelled(job.id).catch(() => false));

      if (cancelledNow) {
        await this.deps.pipelineRepo
          .updateReplacementJob(job.id, {
            status: rollbackFailed ? 'failed' : 'cancelled',
            progress: 0,
            message: rollbackFailed ? originalMessage : 'Replacement cancelled',
            error: rollbackFailed ? originalMessage : null,
            rollbackError: rollbackErrorText,
          })
          .catch(() => {});
      } else {
        await this.deps.pipelineRepo
          .updateReplacementJob(job.id, {
            status: 'failed',
            progress: 0,
            message: originalMessage,
            error: originalMessage,
            rollbackError: rollbackErrorText,
          })
          .catch(() => {});
      }
    } finally {
      clearInterval(cancelWatch);
      unlinkAbort();
      unlinkLockAbort();
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (!rollbackFailed) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }
      await this.deps.pipelineRepo.releaseReplacementSongLock(song.id);
    }
  }

  /**
   * Stage 5: Regenerate instrumental stem from the existing original recording ONLY.
   * Never downloads from YouTube and never modifies the original audio file or path.
   */
  async processReplaceInstrumentalJob(
    replacementJobId: string,
    opts?: { signal?: AbortSignal; attemptNumber?: number },
  ): Promise<void> {
    const job = await this.deps.pipelineRepo.findReplacementJob(replacementJobId);
    if (!job) return;
    if (job.status === 'cancelling') {
      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'cancelled',
        progress: 0,
        message: 'Instrumental regeneration cancelled',
        error: null,
      });
      return;
    }
    if (job.status === 'cancelled') return;

    const song = await this.deps.catalogRepo.findSongById(job.songId);
    if (!song) {
      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'failed',
        progress: 0,
        message: `Song ${job.songId} not found`,
        error: `Song ${job.songId} not found`,
      });
      return;
    }

    // A PostgreSQL session advisory lock fences this song across every worker
    // process. A duplicate BullMQ delivery is a no-op, not a failed replacement.
    const lockSignal = await this.deps.pipelineRepo.acquireReplacementSongLock(song.id);
    if (!lockSignal) return;
    let latestJob: ReplacementJobRecord | null;
    try {
      latestJob = await this.deps.pipelineRepo.findReplacementJob(job.id);
    } catch (error) {
      await this.deps.pipelineRepo.releaseReplacementSongLock(song.id);
      throw error;
    }
    if (!latestJob || ['ready', 'completed', 'failed', 'cancelled'].includes(latestJob.status)) {
      await this.deps.pipelineRepo.releaseReplacementSongLock(song.id);
      return;
    }
    if (latestJob.status === 'cancelling') {
      try {
        await this.deps.pipelineRepo.updateReplacementJob(job.id, {
          status: 'cancelled',
          progress: 0,
          message: 'Instrumental regeneration cancelled',
          error: null,
        });
      } finally {
        await this.deps.pipelineRepo.releaseReplacementSongLock(song.id);
      }
      return;
    }

    const stagingDir = path.join(
      this.deps.downloadsDir,
      `tmp_inst_${song.id}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`,
    );
    const backupDir = path.join(
      this.deps.downloadsDir,
      `tmp_inst_bak_${song.id}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`,
    );

    const abortController = new AbortController();
    const unlinkAbort = this.linkExternalAbort(abortController, opts?.signal);
    // Losing the PostgreSQL session lock aborts this worker before media activation.
    const unlinkLockAbort = this.linkExternalAbort(abortController, lockSignal);
    const attemptNum = opts?.attemptNumber ?? 1;
    let separationSeq = 0;
    const cancelWatch = setInterval(() => {
      void this.deps.pipelineRepo
        .findReplacementJob(job.id)
        .then((res) => {
          if (!res || res.status === 'cancelled' || res.status === 'cancelling') {
            abortController.abort();
          }
        })
        .catch(() => {});
    }, 500);

    let backups: FileBackupEntry[] = [];
    let catalogPreUpdated = false;
    let pgCommitted = false;
    let rollbackFailed = false;
    let activatedInst: ActivatedMediaResult | null = null;
    const previousSongActiveVersion = song.activeAssetVersion;

    try {
      const sourceOriginalPath =
        (song.mainAudioPath && fsSync.existsSync(song.mainAudioPath)
          ? song.mainAudioPath
          : null) ?? this.deps.mediaStorage.resolveActivePath(song.id, 'original');

      if (!sourceOriginalPath) {
        throw new Error(
          `Original audio file missing for song ${song.id}; cannot regenerate instrumental`,
        );
      }
      await validateOriginalRecordingFile(sourceOriginalPath);

      await fs.mkdir(stagingDir, { recursive: true });
      const runtimeSettings = await this.deps.pipelineRepo.getRuntimePipelineSettings();

      const artists = await this.deps.catalogRepo.getSongArtists(song.id);
      const primaryArtist = artists[0]?.name || 'Unknown Artist';
      const album = song.albumId ? await this.deps.catalogRepo.getAlbumById(song.albumId) : null;
      const lib = await this.deps.catalogRepo.findLibraryById(song.libraryId);

      const safeArtist = sanitizeMediaFilename(primaryArtist);
      const safeTitle = sanitizeMediaFilename(song.title || 'Unknown Title');
      const baseFilename = `${safeArtist} - ${safeTitle}`;
      const targetDir = await resolveReplacementTargetDir({
        libraryRoot: lib?.path ?? this.deps.downloadsDir,
        primaryArtist,
        existingMainPath: song.mainAudioPath,
        existingInstrumentalPath: song.instrumentalAudioPath,
      });
      const finalInstrumentalPath = path.join(targetDir, `${baseFilename} (Instrumental).mp3`);
      const stagedInstrumentalPath = path.join(stagingDir, `${baseFilename} (Instrumental).mp3`);

      const sepUpdated = await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'separating',
        progress: 25,
        message: `Regenerating instrumental track for "${song.title}"...`,
      });
      if (!sepUpdated) {
        throw new JobCancelledError(job.id);
      }
      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      await this.runInstrumentalSeparation({
        replacementJobId: job.id,
        inputPath: sourceOriginalPath,
        outputInstrumentalPath: stagedInstrumentalPath,
        requestId: `rep-inst-${job.id}-att-${attemptNum}-${++separationSeq}`,
        title: song.title,
        artist: primaryArtist,
        album: album?.title,
        signal: abortController.signal,
      });
      await applyReplacementMp3Tags({
        audioPath: stagedInstrumentalPath,
        title: song.title,
        artist: formatArtistsForTag(primaryArtist, artists.map((a) => a.name)),
        artists: artists.map((a) => a.name),
        album: album?.title,
        albumArtist: song.albumArtist ?? primaryArtist,
        trackNumber: song.trackNumber,
        discNumber: song.discNumber,
        year: song.year,
        releaseDate: song.releaseDate,
        genre: song.genre,
        isrc: song.isrc,
        provenance: song.metadataProvenance,
        artworkPath: song.artworkPath ?? album?.artworkPath,
        artworkResolver: (p) => this.deps.catalogService.resolveArtworkFile(p),
        variant: 'instrumental',
      });
      await verifyValidMp3File(stagedInstrumentalPath);

      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      const finUpdated = await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'finalising',
        progress: 85,
        message: `Finalising instrumental file for "${song.title}"...`,
      });
      if (!finUpdated) {
        throw new JobCancelledError(job.id);
      }
      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      backups = await createFileBackups(
        [finalInstrumentalPath, song.instrumentalAudioPath],
        backupDir,
      );

      await atomicInstallFile(stagedInstrumentalPath, finalInstrumentalPath);
      await verifyValidMp3File(finalInstrumentalPath);

      activatedInst = await this.deps.mediaStorage.stageAndActivate({
        songId: song.id,
        variant: 'instrumental',
        sourceFilePath: finalInstrumentalPath,
        replacementJobId: job.id,
        previousAudioPath: song.instrumentalAudioPath ?? null,
        deferPgCommit: true,
      });

      const latestSong = await this.deps.catalogRepo.findSongById(song.id);
      if (latestSong && latestSong.activeAssetVersion > previousSongActiveVersion) {
        throw new StaleReplacementError(
          'Stale replacement: a newer version has already been committed',
        );
      }

      // Strictly update ONLY instrumentalAudioPath; original audio path & activeAssetVersion wait for atomic commit
      const preCommitCatalogResult = await this.deps.catalogRepo.updateSongPathsAndVersion(
        song.id,
        {
          instrumentalAudioPath: finalInstrumentalPath,
        },
      );
      if (!preCommitCatalogResult) {
        throw new Error(`Song ${song.id} not found during instrumental catalogue update`);
      }
      catalogPreUpdated = true;

      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      await this.deps.mediaStorage.commitActivation({
        songId: song.id,
        activations: [activatedInst],
        expectedPreviousVersion: previousSongActiveVersion,
        songUpdate: {
          instrumentalAudioPath: finalInstrumentalPath,
          activeAssetVersion: activatedInst.asset.version,
        },
      });
      pgCommitted = true;

      // POST-COMMIT BOUNDARY: Any failure below must NEVER roll back committed media.
      const postCommitErrors: string[] = [];

      if (job.refetchLyrics) {
        try {
          await this.fetchAndSaveDualLyrics({
            songId: song.id,
            audioFilePath: sourceOriginalPath,
            title: song.title,
            artist: primaryArtist,
            album: album?.title,
            durationSec: song.duration || undefined,
            providers: runtimeSettings.lyricProviders.providers,
            leadInMs: runtimeSettings.lyricProviders.leadInMs,
          });
        } catch (lrcErr) {
          postCommitErrors.push(
            `lyrics: ${lrcErr instanceof Error ? lrcErr.message : String(lrcErr)}`,
          );
        }
      }

      if (
        song.instrumentalAudioPath &&
        song.instrumentalAudioPath !== finalInstrumentalPath &&
        fsSync.existsSync(song.instrumentalAudioPath)
      ) {
        await fs.rm(song.instrumentalAudioPath, { force: true }).catch((clErr) => {
          postCommitErrors.push(
            `cleanup-inst: ${clErr instanceof Error ? clErr.message : String(clErr)}`,
          );
        });
      }

      if (this.deps.notifyReplacement) {
        try {
          const snapshot = (await this.deps.pipelineRepo.findReplacementJob(job.id)) ?? job;
          await this.deps.notifyReplacement(snapshot);
        } catch (notifyErr) {
          postCommitErrors.push(
            `notify: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`,
          );
        }
      }

      const initialPostCommitText =
        postCommitErrors.length > 0 ? postCommitErrors.join('; ') : null;

      try {
        await this.deps.pipelineRepo.updateReplacementJob(job.id, {
          status: 'completed',
          progress: 100,
          message: initialPostCommitText
            ? 'Instrumental committed with non-fatal post-commit warnings.'
            : 'Instrumental regenerated successfully.',
          error: null,
          postCommitError: initialPostCommitText,
        });
      } catch (jobUpdErr) {
        postCommitErrors.push(
          `job-completion: ${jobUpdErr instanceof Error ? jobUpdErr.message : String(jobUpdErr)}`,
        );
        this.deps.logger.error(
          { songId: song.id, jobId: job.id, err: jobUpdErr },
          'Post-commit instrumental job completion update failed; committed media preserved',
        );
      }

      if (postCommitErrors.length > 0) {
        const combinedPostErr = postCommitErrors.join('; ');
        this.deps.logger.warn(
          { songId: song.id, jobId: job.id, postCommitError: combinedPostErr },
          'Post-commit operation encountered error (media remains committed)',
        );
        await this.deps.mediaStorage
          .markJournalsPostCommitError(job.id, combinedPostErr)
          .catch(() => {});
      }
    } catch (err) {
      if (pgCommitted) {
        const postErr = err instanceof Error ? err.message : String(err);
        this.deps.logger.error(
          { songId: song.id, jobId: job.id, err },
          'Unexpected post-commit error; committed media preserved',
        );
        await this.deps.mediaStorage.markJournalsPostCommitError(job.id, postErr).catch(() => {});
        return;
      }

      const originalMessage = err instanceof Error ? err.message : String(err);
      const rollbackErrors: string[] = [];

      if (catalogPreUpdated) {
        try {
          await this.deps.catalogRepo.updateSongPathsAndVersion(song.id, {
            instrumentalAudioPath: song.instrumentalAudioPath,
            activeAssetVersion: song.activeAssetVersion,
          });
        } catch (catErr) {
          rollbackErrors.push(
            `catalog-restore: ${catErr instanceof Error ? catErr.message : String(catErr)}`,
          );
        }
      }

      if (activatedInst) {
        try {
          await this.deps.mediaStorage.rollbackActivation(activatedInst, {
            previousSongActiveVersion,
            failureReason: originalMessage,
          });
        } catch (rbErr) {
          const msg = rbErr instanceof Error ? rbErr.message : String(rbErr);
          rollbackErrors.push(`inst-rollback: ${msg}`);
          this.deps.logger.error(
            { songId: song.id, err: rbErr },
            'Failed to roll back replacement instrumental activation',
          );
        }
      }

      if (backups.length > 0 && rollbackErrors.length === 0) {
        const restoreErrs = await restoreFileBackups(backups);
        if (restoreErrs.length > 0) {
          rollbackErrors.push(...restoreErrs);
        }
      }

      rollbackFailed = rollbackErrors.length > 0;
      const rollbackErrorText = rollbackFailed ? rollbackErrors.join('; ') : null;

      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (!rollbackFailed) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }

      if (err instanceof CancellationNotConfirmedError) {
        this.deps.logger.error(
          { songId: song.id, jobId: job.id, err },
          'Audio engine cancellation not confirmed during instrumental replacement; keeping cancelling status',
        );
        throw err;
      }

      const cancelledNow =
        err instanceof JobCancelledError ||
        abortController.signal.aborted ||
        (await this.isReplacementCancelled(job.id).catch(() => false));

      if (cancelledNow) {
        await this.deps.pipelineRepo
          .updateReplacementJob(job.id, {
            status: rollbackFailed ? 'failed' : 'cancelled',
            progress: 0,
            message: rollbackFailed ? originalMessage : 'Instrumental regeneration cancelled',
            error: rollbackFailed ? originalMessage : null,
            rollbackError: rollbackErrorText,
          })
          .catch(() => {});
      } else {
        await this.deps.pipelineRepo
          .updateReplacementJob(job.id, {
            status: 'failed',
            progress: 0,
            message: originalMessage,
            error: originalMessage,
            rollbackError: rollbackErrorText,
          })
          .catch(() => {});
      }
    } finally {
      clearInterval(cancelWatch);
      unlinkAbort();
      unlinkLockAbort();
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (!rollbackFailed) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }
      await this.deps.pipelineRepo.releaseReplacementSongLock(song.id);
    }
  }

  private async emitTrackEvent(
    track: DownloadTrackJobRecord,
    eventType:
      | 'download.track.downloading'
      | 'download.track.processing'
      | 'media.track.ready'
      | 'download.track.failed',
    status: DownloadTrackJobRecord['status'],
    aggregateVersion: number,
    payload: Record<string, unknown>,
    songId?: number | null,
    error?: string | null,
  ): Promise<TrackEventEmitResult> {
    const envelope = createOutboxEnvelope({
      eventId: crypto.randomUUID(),
      eventType,
      aggregateType: 'download_track',
      aggregateId: track.id,
      aggregateVersion,
      traceId: track.downloadJobId,
      payload,
    });

    const updated = await this.deps.pipelineRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: track.id,
      status,
      songId,
      error,
      outboxEvent: envelope,
    });
    if (!updated) {
      const latest = await this.deps.pipelineRepo
        .findDownloadJob(track.downloadJobId)
        .catch(() => null);
      const latestTrack = latest?.tracks.find((t) => t.id === track.id) ?? null;
      const persistedJobStatus = latest?.job.status ?? null;
      const persistedTrackStatus = latestTrack?.status ?? null;

      if (
        persistedJobStatus === 'cancelled' ||
        persistedJobStatus === 'cancelling' ||
        persistedTrackStatus === 'cancelled' ||
        persistedTrackStatus === 'cancelling'
      ) {
        return {
          emitted: false,
          reason: 'cancelled',
          persistedJobStatus,
          persistedTrackStatus,
        };
      }

      const rejectionReason: 'missing' | 'conflict' =
        !latest || !latestTrack ? 'missing' : 'conflict';
      this.deps.logger.error(
        {
          trackJobId: track.id,
          downloadJobId: track.downloadJobId,
          requestedStatus: status,
          eventType,
          persistedJobStatus,
          persistedTrackStatus,
          rejectionReason,
          postMediaActivation: status === 'ready',
        },
        'Download track status transition rejected for non-cancellation reason',
      );
      return {
        emitted: false,
        reason: rejectionReason,
        persistedJobStatus,
        persistedTrackStatus,
      };
    }

    if (this.deps.notifyOutbox) {
      try {
        await this.deps.notifyOutbox(OUTBOX_REDIS_CHANNEL, envelope.eventId);
      } catch (notifyErr) {
        this.deps.logger.warn(
          { trackJobId: track.id, eventType, eventId: envelope.eventId, err: notifyErr },
          'Outbox notification failed after durable persistence',
        );
      }
    }
    return { emitted: true };
  }
}
