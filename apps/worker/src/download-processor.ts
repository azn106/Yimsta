import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
  isOfficialArtistOrLabel,
  isTopicChannel,
  matchSpotifyTrackToYouTube,
  isPathWithinRoot,
  normalizeArtistList,
  normalizeSongTitle,
  resolvePrimaryArtistName,
  resolveReplacementDownloadFormat,
  resolveTrackLibraryPaths,
  validateOriginalRecordingFile,
  verifyValidMp3File,
  writeMp3Tags,
} from '@yimsta/domain';
import {
  isValidArtworkUrl,
  validateAndCanonicalizeYouTubeUrl,
} from '@yimsta/shared';
import { AudioEngineClient } from './audio-engine-client.js';

const execFileAsync = promisify(execFile);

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

function normalizeYouTubeArtistChannel(value: string): string {
  return (value || '')
    .trim()
    .replace(/\s*-\s*topic$/i, '')
    .replace(/\s*vevo$/i, '')
    .replace(/\s+official(?:\s+artist\s+channel)?$/i, '')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function primaryYouTubeArtist(value: string): string {
  return (value || '')
    .split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+|[,;&]/i)[0]
    .trim();
}

function normalizeYouTubeTrackTitle(value: string): string {
  let title = (value || '').trim();
  title = title.replace(/\s*[\(\[\{]\s*(?:official\s+)?(?:audio|music video|video|lyrics|lyric video|visualizer)\s*[\)\]\}]\s*$/i, '');
  title = title.replace(/\s+(?:official audio|official music video|lyrics|lyric video|visualizer)$/i, '');
  title = title.replace(/\s*[-–—]\s*$/, '');
  title = title.replace(/\s*[\(\[\{]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)\]\}]+[\)\]\}]/i, '');
  title = title.replace(/\s+(?:feat\.?|ft\.?|featuring|with)\s+.+$/i, '');
  return normalizeSongTitle(title);
}

async function writeArtworkJpegSidecar(params: {
  buffer: Buffer;
  targetPath: string;
  libraryRoot: string;
  tempDir: string;
  trackId: string;
}): Promise<boolean> {
  if (fsSync.existsSync(params.targetPath)) return false;
  if (!(await isPathWithinRoot(path.dirname(params.targetPath), params.libraryRoot))) {
    throw new Error('Artwork sidecar path is outside the configured library root');
  }

  await fs.mkdir(path.dirname(params.targetPath), { recursive: true });
  await fs.mkdir(params.tempDir, { recursive: true });
  const tempInput = path.join(params.tempDir, 'tmp_art_sidecar_' + params.trackId + '.img');
  const tempOutput = path.join(
    path.dirname(params.targetPath),
    '.' + path.basename(params.targetPath) + '.' + params.trackId + '.tmp.jpg',
  );

  try {
    await fs.writeFile(tempInput, params.buffer);
    const isJpeg =
      params.buffer.length >= 3 &&
      params.buffer[0] === 0xff &&
      params.buffer[1] === 0xd8 &&
      params.buffer[2] === 0xff;

    if (isJpeg) {
      await fs.writeFile(tempOutput, params.buffer);
    } else {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-v', 'error', '-i', tempInput, '-frames:v', '1', '-q:v', '2', tempOutput],
        { timeout: 30_000, maxBuffer: 1024 * 1024 },
      );
    }

    if (fsSync.existsSync(params.targetPath)) return false;
    const outputStat = await fs.stat(tempOutput);
    if (!outputStat.isFile() || outputStat.size === 0) {
      throw new Error('Converted artwork sidecar is empty');
    }
    await fs.rename(tempOutput, params.targetPath);
    return true;
  } finally {
    await fs.rm(tempInput, { force: true }).catch(() => {});
    await fs.rm(tempOutput, { force: true }).catch(() => {});
  }
}

export function verifyYouTubeTrackMetadata(
  info: Record<string, unknown>,
  expected: DownloadTrackJobRecord,
): void {
  const sourceTitle = typeof info.track === 'string' ? info.track.trim() : '';
  const sourceArtist = typeof info.artist === 'string' ? info.artist.trim() : '';
  const channel =
    typeof info.channel === 'string' && info.channel.trim()
      ? info.channel.trim()
      : typeof info.uploader === 'string'
        ? info.uploader.trim()
        : '';

  if (!sourceTitle || !sourceArtist || !channel) {
    throw new Error(
      'YouTube source is missing reliable track, artist, or channel metadata. Choose an official artist upload or search by song name.',
    );
  }

  const sourceArtistKey = normalizeYouTubeArtistChannel(primaryYouTubeArtist(sourceArtist));
  const channelArtistKey = normalizeYouTubeArtistChannel(channel);
  const expectedArtistKey = normalizeYouTubeArtistChannel(primaryYouTubeArtist(expected.artist));
  const channelMatchesArtist =
    Boolean(sourceArtistKey) &&
    (sourceArtistKey === channelArtistKey ||
      channelArtistKey === expectedArtistKey ||
      isTopicChannel(channel, expected.artist) ||
      isOfficialArtistOrLabel(channel, expected.artist));
  if (!sourceArtistKey || sourceArtistKey !== expectedArtistKey || !channelMatchesArtist) {
    throw new Error(
      'YouTube source artist or uploader/channel does not match the requested artist. The source was rejected.',
    );
  }

  const expectedTitleKey = normalizeYouTubeTrackTitle(expected.title);
  const sourceTitleKey = normalizeYouTubeTrackTitle(sourceTitle);
  if (!expectedTitleKey || !sourceTitleKey || expectedTitleKey !== sourceTitleKey) {
    throw new Error(
      'YouTube source title does not match the requested song. The source was rejected.',
    );
  }

  const sourceDuration = Number(info.duration);
  if (
    expected.duration > 0 &&
    Number.isFinite(sourceDuration) &&
    sourceDuration > 0 &&
    Math.abs(sourceDuration - expected.duration) > 30
  ) {
    throw new Error(
      'YouTube source duration differs too much from the requested recording. The source was rejected.',
    );
  }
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
  ) {}

  private async verifySourceMetadata(
    bin: string,
    sourceArg: string,
    track: DownloadTrackJobRecord,
    signal?: AbortSignal,
  ): Promise<void> {
    let stdout: string;
    try {
      const result = await execFileAsync(
        bin,
        [
          ...this.executablePrefixArgs,
          '--no-warnings',
          '--quiet',
          '--no-playlist',
          '--dump-single-json',
          '--skip-download',
          '--js-runtimes',
          'node',
          '--extractor-args',
          'youtube:player_client=android,web',
          sourceArg,
        ],
        { timeout: 45_000, signal, maxBuffer: 2 * 1024 * 1024 },
      );
      stdout = result.stdout;
    } catch (err) {
      throw new Error(
        'Could not inspect YouTube source metadata: ' + sanitizeYtDlpError(err, sourceArg),
      );
    }

    let info: Record<string, unknown>;
    try {
      info = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
      throw new Error('YouTube source returned invalid metadata. The source was rejected.');
    }
    verifyYouTubeTrackMetadata(info, track);
  }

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
    if (!effectiveUrl) {
      throw new Error('No verified YouTube source was selected for this track.');
    }
    const check = validateAndCanonicalizeYouTubeUrl(effectiveUrl, { allowPlaylist: false });
    if (!check.valid || !check.canonicalUrl) {
      throw new Error(check.error ?? 'Blocked YouTube URL');
    }
    const sourceArg = check.canonicalUrl;
    const bin = fsSync.existsSync(this.ytdlpBinPath) ? this.ytdlpBinPath : 'yt-dlp';

    await this.verifySourceMetadata(bin, sourceArg, params.track, params.signal);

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
        await execFileAsync(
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
          { timeout: 180_000, signal: params.signal },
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

class JobCancelledError extends Error {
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
  private readonly songLocks = new Map<number, string>();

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
      withGpuLock?: <T>(fn: () => Promise<T>) => Promise<T>;
      previewMode?: boolean;
      fetchFn?: typeof fetch;
      sampleAudioPath?: string;
    },
  ) {}

  private tryAcquireSongLock(songId: number): string | null {
    if (this.songLocks.has(songId)) return null;
    const token = crypto.randomUUID();
    this.songLocks.set(songId, token);
    return token;
  }

  private releaseSongLock(songId: number, token: string): void {
    if (this.songLocks.get(songId) === token) {
      this.songLocks.delete(songId);
    }
  }

  private async findTrackWithJob(trackJobId: string): Promise<{
    track: DownloadTrackJobRecord;
    jobStatus: string;
    libraryId: number;
  } | null> {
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
    return !found || found.track.status === 'cancelled' || found.jobStatus === 'cancelled';
  }

  private async assertNotCancelled(trackJobId: string, signal?: AbortSignal): Promise<void> {
    if (await this.isTrackCancelled(trackJobId, signal)) {
      throw new JobCancelledError(trackJobId);
    }
  }

  private async assertReplacementNotCancelled(
    replacementJobId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new JobCancelledError(replacementJobId);
    }
    const found = await this.deps.pipelineRepo.findReplacementJob(replacementJobId);
    if (!found || found.status === 'cancelled') {
      throw new JobCancelledError(replacementJobId);
    }
  }

  private async fetchValidArtworkBuffer(
    artworkUrl?: string | null,
  ): Promise<{ buffer: Buffer; mime?: string } | null> {
    if (!artworkUrl || !isValidArtworkUrl(artworkUrl)) {
      return null;
    }
    const fetchImpl = this.deps.fetchFn ?? fetch;
    try {
      const res = await fetchImpl(artworkUrl, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const contentType = res.headers.get('content-type') || '';
      const arrBuf = await res.arrayBuffer();
      if (arrBuf.byteLength === 0 || arrBuf.byteLength > 10 * 1024 * 1024) return null;
      const buf = Buffer.from(arrBuf);
      const isImageMagic =
        (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
        (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
        (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP');
      if (!contentType.startsWith('image/') && !isImageMagic) {
        return null;
      }
      return { buffer: buf, mime: contentType || undefined };
    } catch {
      return null;
    }
  }

  private async runInstrumentalSeparation(params: {
    inputPath: string;
    outputInstrumentalPath: string;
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
  }): Promise<string | null> {
    if (params.signal?.aborted) {
      throw new JobCancelledError('separation');
    }

    if (this.deps.previewMode) {
      const sampleSrc = this.deps.sampleAudioPath ?? findSampleAudioFile();
      if (!sampleSrc || !fsSync.existsSync(sampleSrc)) {
        throw new Error('Preview mode sample audio not available for instrumental simulation');
      }
      await fs.mkdir(path.dirname(params.outputInstrumentalPath), { recursive: true });
      await fs.copyFile(sampleSrc, params.outputInstrumentalPath);
      if (params.signal?.aborted) {
        throw new JobCancelledError('separation');
      }
      await verifyValidMp3File(params.outputInstrumentalPath);
      return params.outputInstrumentalPath;
    }

    const engineHealth = await this.deps.audioEngine.health();
    if (params.signal?.aborted) {
      throw new JobCancelledError('separation');
    }
    if (!engineHealth.ok || !engineHealth.cudaAvailable) {
      throw new Error(
        'Audio engine GPU separation unavailable; CPU fallback is disabled by policy',
      );
    }

    const runGpu = this.deps.withGpuLock ?? ((fn) => fn());
    const sep = await runGpu(() =>
      this.deps.audioEngine.separateInstrumental({
        inputPath: params.inputPath,
        outputInstrumentalPath: params.outputInstrumentalPath,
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
      }),
    );

    if (params.signal?.aborted) {
      throw new JobCancelledError('separation');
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

  async processTrackJob(trackJobId: string): Promise<void> {
    const initial = await this.findTrackWithJob(trackJobId);
    if (!initial || initial.jobStatus === 'cancelled' || initial.track.status !== 'queued') {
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
    let bestExistingScore = -1;
    const targetIsrc = track.metadata?.isrc?.trim().toUpperCase() || null;
    const targetAlbumTitle = (track.album || '').trim().toLocaleLowerCase().replace(/\s+/g, ' ');
    for (const cand of titleMatches) {
      const candArtists = await this.deps.catalogRepo.getSongArtists(cand.id);
      const candPrimary = candArtists[0]?.name?.trim().toLocaleLowerCase();
      if (candPrimary !== targetPrimaryArtist.toLocaleLowerCase()) continue;

      const candidateIsrc = cand.isrc?.trim().toUpperCase() || null;
      const exactIsrc = Boolean(targetIsrc && candidateIsrc && targetIsrc === candidateIsrc);
      if (targetIsrc && candidateIsrc && targetIsrc !== candidateIsrc) continue;

      let candidateAlbumTitle = '';
      if (cand.albumId != null) {
        const candidateAlbum = await this.deps.catalogRepo.getAlbumById(cand.albumId);
        const title = candidateAlbum?.title?.trim() || '';
        if (title && title.toLocaleLowerCase() !== 'unknown album') {
          candidateAlbumTitle = title.toLocaleLowerCase().replace(/\s+/g, ' ');
        }
      }
      if (
        !exactIsrc &&
        targetAlbumTitle !== candidateAlbumTitle &&
        (targetAlbumTitle || candidateAlbumTitle)
      ) {
        continue;
      }

      if (
        !exactIsrc &&
        track.metadata?.trackNumber != null &&
        cand.trackNumber != null &&
        track.metadata.trackNumber !== cand.trackNumber
      ) {
        continue;
      }
      const durationDifference =
        track.duration > 0 && cand.duration > 0
          ? Math.abs(track.duration - cand.duration)
          : 0;
      if (!exactIsrc && durationDifference > 30) continue;

      const score =
        (exactIsrc ? 1000 : 0) +
        (targetAlbumTitle && targetAlbumTitle === candidateAlbumTitle ? 100 : 0) +
        (track.metadata?.trackNumber != null && track.metadata.trackNumber === cand.trackNumber
          ? 20
          : 0) +
        (durationDifference > 0 ? Math.max(0, 30 - durationDifference) : 0);
      if (score > bestExistingScore) {
        bestExistingScore = score;
        existingSong = cand;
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
    const cancelWatch = setInterval(() => {
      void this.findTrackWithJob(track.id)
        .then((res) => {
          if (!res || res.track.status === 'cancelled' || res.jobStatus === 'cancelled') {
            abortController.abort();
          }
        })
        .catch(() => {});
    }, 500);

    let cleanupSeparatedPath: string | null = null;
    let tempArtworkFile: string | null = null;
    let instrumentalInstalled = false;
    let terminalEventEmitted = false;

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

      // Resolve only a verified source: explicit URL, previously verified song source,
      // then the scored YouTube matcher. Never delegate to an unranked ytsearch result.
      let effectiveYoutubeUrl = track.youtubeUrl ?? null;
      let youtubeSourceVerified = false;

      if (!effectiveYoutubeUrl && existingSong) {
        const savedSource = await this.deps.pipelineRepo.getSongVerifiedSource(existingSong.id);
        if (savedSource) {
          const titleMatches =
            !savedSource.sourceTitle ||
            normalizeSongTitle(savedSource.sourceTitle) === targetNormTitle;
          const artistMatches =
            !savedSource.sourceArtist ||
            normalizeYouTubeArtistChannel(savedSource.sourceArtist) ===
              normalizeYouTubeArtistChannel(targetPrimaryArtist);
          const savedUrl = validateAndCanonicalizeYouTubeUrl(savedSource.youtubeUrl, {
            allowPlaylist: false,
          });
          if (titleMatches && artistMatches && savedUrl.valid && savedUrl.canonicalUrl) {
            effectiveYoutubeUrl = savedUrl.canonicalUrl;
            youtubeSourceVerified = true;
          }
        }
      }

      if (effectiveYoutubeUrl) {
        const explicitCheck = validateAndCanonicalizeYouTubeUrl(effectiveYoutubeUrl, {
          allowPlaylist: false,
        });
        if (!explicitCheck.valid || !explicitCheck.canonicalUrl) {
          throw new Error(explicitCheck.error ?? 'Blocked YouTube URL');
        }
        effectiveYoutubeUrl = explicitCheck.canonicalUrl;
      } else {
        const matched = await matchSpotifyTrackToYouTube(
          {
            title: track.title,
            artist: track.artist,
            album: track.album ?? undefined,
            duration: track.duration || undefined,
          },
          { fetchFn: this.deps.fetchFn },
        );
        if (!matched?.candidate?.url || matched.isLowConfidence) {
          throw new Error(
            'No high-confidence matching YouTube audio source was found for "' +
              track.title +
              '" by "' +
              track.artist +
              '". The track was not downloaded.',
          );
        }
        const matchedCheck = validateAndCanonicalizeYouTubeUrl(matched.candidate.url, {
          allowPlaylist: false,
        });
        if (!matchedCheck.valid || !matchedCheck.canonicalUrl) {
          throw new Error(matchedCheck.error ?? 'The matched YouTube source URL was rejected.');
        }
        effectiveYoutubeUrl = matchedCheck.canonicalUrl;
      }

      if (!effectiveYoutubeUrl) {
        throw new Error('A verified YouTube source URL is required before downloading.');
      }
      await this.deps.pipelineRepo.updateDownloadTrackSource(track.id, effectiveYoutubeUrl);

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
        youtubeSourceVerified = Boolean(effectiveYoutubeUrl);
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

      const artworkData = await this.fetchValidArtworkBuffer(track.artworkUrl);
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

      if (artworkData?.buffer) {
        await writeArtworkJpegSidecar({
          buffer: artworkData.buffer,
          targetPath: resolvedPaths.artworkPath,
          libraryRoot,
          tempDir: this.deps.downloadsDir,
          trackId: track.id,
        }).catch((artErr) => {
          this.deps.logger.warn({ trackJobId, err: artErr }, 'Song artwork sidecar save failed cleanly');
        });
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

      if (effectiveYoutubeUrl && youtubeSourceVerified) {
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
            inputPath: activatedOrig.activePath,
            outputInstrumentalPath: stagedInstPath,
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
      if (err instanceof TrackTransitionConflictError) {
        throw err;
      }
      if (
        err instanceof JobCancelledError ||
        (await this.isTrackCancelled(track.id, abortController.signal).catch(() => false))
      ) {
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
      await fs.rm(rawDownloadPath, { force: true }).catch(() => {});
      await fs.rm(stagedInstPath, { force: true }).catch(() => {});
      if (tempArtworkFile) {
        await fs.rm(tempArtworkFile, { force: true }).catch(() => {});
      }
      if (!instrumentalInstalled && cleanupSeparatedPath && cleanupSeparatedPath !== instOut) {
        await fs.rm(cleanupSeparatedPath, { force: true }).catch(() => {});
      }
    }
  }

  /**
   * Stage 4: Replace song recording source from verified YouTube URL with atomic rollback.
   */
  async processReplaceAudioJob(replacementJobId: string): Promise<void> {
    const job = await this.deps.pipelineRepo.findReplacementJob(replacementJobId);
    if (!job || job.status === 'cancelled') return;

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

    const lockToken = this.tryAcquireSongLock(song.id);
    if (!lockToken) {
      const conflictMsg = `Concurrent replacement lock active for song ${song.id}`;
      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'failed',
        progress: 0,
        message: conflictMsg,
        error: conflictMsg,
      });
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
    const cancelWatch = setInterval(() => {
      void this.deps.pipelineRepo
        .findReplacementJob(job.id)
        .then((res) => {
          if (!res || res.status === 'cancelled') {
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

      const formatExt = resolveReplacementDownloadFormat(song.format, song.mainAudioPath);
      const libraryRoot = lib?.path ?? this.deps.downloadsDir;
      const resolvedPaths = await resolveTrackLibraryPaths({
        libraryRoot,
        title: song.title,
        artist: primaryArtist,
        artists: artists.map((artist) => artist.name),
        albumArtist: song.albumArtist ?? primaryArtist,
        existingSong: song,
        extension: formatExt,
      });
      const baseFilename = resolvedPaths.trackStem;
      const finalMainPath = resolvedPaths.originalPath;
      const finalInstrumentalPath = resolvedPaths.instrumentalPath;

      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'downloading',
        progress: 25,
        message: `Downloading replacement audio for "${song.title}"...`,
      });
      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      const stagedMainPath = path.join(stagingDir, path.basename(finalMainPath));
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



      const stagedInstrumentalPath = path.join(stagingDir, path.basename(finalInstrumentalPath));
      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'separating',
        progress: 55,
        message: `Separating instrumental for "${song.title}"...`,
      });
      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      await this.runInstrumentalSeparation({
        inputPath: stagedMainPath,
        outputInstrumentalPath: stagedInstrumentalPath,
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

      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'finalising',
        progress: 85,
        message: `Finalising replacement assets for "${song.title}"...`,
      });

      backups = await createFileBackups(
        [
          finalMainPath,
          song.mainAudioPath,
          finalInstrumentalPath,
          song.instrumentalAudioPath,
        ],
        backupDir,
      );

      await atomicInstallFile(stagedMainPath, finalMainPath);
      await validateOriginalRecordingFile(finalMainPath);

      await atomicInstallFile(stagedInstrumentalPath, finalInstrumentalPath);
      await verifyValidMp3File(finalInstrumentalPath);

      activatedOrig = await this.deps.mediaStorage.stageAndActivate({
        songId: song.id,
        variant: 'original',
        sourceFilePath: finalMainPath,
        replacementJobId: job.id,
        previousAudioPath: song.mainAudioPath ?? null,
        deferPgCommit: true,
      });

      activatedInst = await this.deps.mediaStorage.stageAndActivate({
        songId: song.id,
        variant: 'instrumental',
        sourceFilePath: finalInstrumentalPath,
        replacementJobId: job.id,
        previousAudioPath: song.instrumentalAudioPath ?? null,
        deferPgCommit: true,
      });

      if (!activatedOrig || !activatedInst) {
        throw new Error('Replacement activation did not produce both original and instrumental assets');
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

      const updatedInstPath = finalInstrumentalPath;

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

      const activationsToCommit = [activatedOrig, activatedInst];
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

      if (err instanceof JobCancelledError || abortController.signal.aborted) {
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
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (!rollbackFailed) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }
      this.releaseSongLock(song.id, lockToken);
    }
  }

  /**
   * Stage 5: Regenerate instrumental stem from the existing original recording ONLY.
   * Never downloads from YouTube and never modifies the original audio file or path.
   */
  async processReplaceInstrumentalJob(replacementJobId: string): Promise<void> {
    const job = await this.deps.pipelineRepo.findReplacementJob(replacementJobId);
    if (!job || job.status === 'cancelled') return;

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

    const lockToken = this.tryAcquireSongLock(song.id);
    if (!lockToken) {
      const conflictMsg = `Concurrent replacement lock active for song ${song.id}`;
      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'failed',
        progress: 0,
        message: conflictMsg,
        error: conflictMsg,
      });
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
    const cancelWatch = setInterval(() => {
      void this.deps.pipelineRepo
        .findReplacementJob(job.id)
        .then((res) => {
          if (!res || res.status === 'cancelled') {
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

      const resolvedPaths = await resolveTrackLibraryPaths({
        libraryRoot: lib?.path ?? this.deps.downloadsDir,
        title: song.title,
        artist: primaryArtist,
        artists: artists.map((artist) => artist.name),
        albumArtist: song.albumArtist ?? primaryArtist,
        existingSong: song,
        extension: song.format || 'mp3',
      });
      const finalInstrumentalPath = resolvedPaths.instrumentalPath;
      const stagedInstrumentalPath = path.join(stagingDir, path.basename(finalInstrumentalPath));

      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'separating',
        progress: 25,
        message: `Regenerating instrumental track for "${song.title}"...`,
      });
      await this.assertReplacementNotCancelled(job.id, abortController.signal);

      await this.runInstrumentalSeparation({
        inputPath: sourceOriginalPath,
        outputInstrumentalPath: stagedInstrumentalPath,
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

      await this.deps.pipelineRepo.updateReplacementJob(job.id, {
        status: 'finalising',
        progress: 85,
        message: `Finalising instrumental file for "${song.title}"...`,
      });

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

      if (err instanceof JobCancelledError || abortController.signal.aborted) {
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
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (!rollbackFailed) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      }
      this.releaseSongLock(song.id, lockToken);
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

      if (persistedJobStatus === 'cancelled' || persistedTrackStatus === 'cancelled') {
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
