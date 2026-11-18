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
import { DownloadTrackJobRecord, createOutboxEnvelope } from '@yimsta/db';
import {
  CatalogService,
  CatalogRepositoryPort,
  LyricsService,
  MediaAssetStorage,
  PipelineRepositoryPort,
} from '@yimsta/domain';
import { validateAndCanonicalizeYouTubeUrl } from '@yimsta/shared';
import { AudioEngineClient } from './audio-engine-client.js';

const execFileAsync = promisify(execFile);

export interface TrackDownloadExecutor {
  downloadAudio(params: {
    track: DownloadTrackJobRecord;
    targetAudioPath: string;
    signal?: AbortSignal;
  }): Promise<void>;
}

export class YtDlpTrackExecutor implements TrackDownloadExecutor {
  constructor(private readonly ytdlpBinPath: string) {}

  async downloadAudio(params: {
    track: DownloadTrackJobRecord;
    targetAudioPath: string;
    signal?: AbortSignal;
  }): Promise<void> {
    await fs.mkdir(path.dirname(params.targetAudioPath), { recursive: true });
    let sourceArg: string;
    if (params.track.youtubeUrl) {
      const check = validateAndCanonicalizeYouTubeUrl(params.track.youtubeUrl);
      if (!check.valid || !check.canonicalUrl) {
        throw new Error(check.error ?? 'Blocked YouTube URL');
      }
      sourceArg = check.canonicalUrl;
    } else {
      sourceArg = `ytsearch1:${params.track.artist} ${params.track.title} audio`;
    }

    const bin = fsSync.existsSync(this.ytdlpBinPath) ? this.ytdlpBinPath : 'yt-dlp';
    await execFileAsync(
      bin,
      [
        '--no-playlist',
        '--extract-audio',
        '--audio-format',
        'mp3',
        '--audio-quality',
        '0',
        '-o',
        params.targetAudioPath,
        sourceArg,
      ],
      { timeout: 180_000, signal: params.signal },
    );
  }
}

class TrackCancelledError extends Error {
  constructor(trackJobId: string) {
    super(`Download track ${trackJobId} was cancelled`);
    this.name = 'TrackCancelledError';
  }
}

/**
 * Worker track pipeline processor:
 * Downloads audio, invokes audio-engine stem separation, runs lyrics cascade,
 * stores immutable versioned assets, and emits transactional outbox events ONLY.
 * NEVER directly mutates room queue or session tables and NEVER imports Socket.IO.
 */
export class TrackPipelineProcessor {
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
      withGpuLock?: <T>(fn: () => Promise<T>) => Promise<T>;
    },
  ) {}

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

  private async assertNotCancelled(trackJobId: string): Promise<void> {
    const found = await this.findTrackWithJob(trackJobId);
    if (!found || found.track.status === 'cancelled' || found.jobStatus === 'cancelled') {
      throw new TrackCancelledError(trackJobId);
    }
  }

  async reconcileInterruptedJobsOnStartup(): Promise<{
    reconciledTracks: number;
    cleanedTempFiles: number;
  }> {
    let reconciledTracks = 0;
    let cleanedTempFiles = 0;

    const jobs = await this.deps.pipelineRepo.listDownloadJobs();
    for (const entry of jobs) {
      for (const track of entry.tracks) {
        if (track.status === 'downloading' || track.status === 'processing') {
          const reason = 'Worker restarted while track pipeline was in progress';
          await this.emitTrackEvent(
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
          reconciledTracks++;
        }
      }
    }

    try {
      const entries = await fs.readdir(this.deps.downloadsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        // Temp files are named `${track.id}-${safeTitle}.mp3`
        await fs.rm(path.join(this.deps.downloadsDir, entry.name), { force: true });
        cleanedTempFiles++;
      }
    } catch {
      // downloadsDir may not exist yet
    }

    return { reconciledTracks, cleanedTempFiles };
  }

  async processTrackJob(trackJobId: string): Promise<void> {
    const initial = await this.findTrackWithJob(trackJobId);
    if (!initial || initial.track.status === 'cancelled' || initial.jobStatus === 'cancelled') {
      return;
    }

    const { track, libraryId } = initial;
    const lib = await this.deps.catalogRepo.findLibraryById(libraryId);
    const libraryRoot = lib?.path ?? this.deps.downloadsDir;
    let nextVersion = track.aggregateVersion + 1;

    const safeTitle = `${track.artist} - ${track.title}`.replace(/[\\/:*?"<>|]/g, '_');
    const rawDownloadPath = path.join(this.deps.downloadsDir, `${track.id}-${safeTitle}.mp3`);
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

    try {
      // 1. Downloading state -> Outbox
      await this.emitTrackEvent(track, 'download.track.downloading', 'downloading', nextVersion++, {
        downloadJobId: track.downloadJobId,
        trackJobId: track.id,
        sessionId: track.sessionId,
        queueItemId: track.queueItemId,
        status: 'downloading',
      } satisfies DownloadTrackProcessingPayload);

      await this.assertNotCancelled(track.id);
      await this.deps.executor.downloadAudio({
        track,
        targetAudioPath: rawDownloadPath,
        signal: abortController.signal,
      });
      await this.assertNotCancelled(track.id);

      // 2. Processing state -> Outbox
      await this.emitTrackEvent(track, 'download.track.processing', 'processing', nextVersion++, {
        downloadJobId: track.downloadJobId,
        trackJobId: track.id,
        sessionId: track.sessionId,
        queueItemId: track.queueItemId,
        status: 'processing',
      } satisfies DownloadTrackProcessingPayload);

      await this.assertNotCancelled(track.id);

      const finalOriginalPath = path.join(libraryRoot, `${safeTitle}.mp3`);
      await fs.mkdir(path.dirname(finalOriginalPath), { recursive: true });
      await fs.copyFile(rawDownloadPath, finalOriginalPath);

      const song = await this.deps.catalogService.importAudioFile(libraryId, finalOriginalPath, {
        title: track.title,
        artist: track.artist,
        album: track.album ?? undefined,
        duration: track.duration,
      });

      // Promote atomic original media asset (SHA-256 + fsync + active pointer)
      const activatedOrig = await this.deps.mediaStorage.stageAndActivate({
        songId: song.id,
        variant: 'original',
        sourceFilePath: finalOriginalPath,
      });

      await this.assertNotCancelled(track.id);

      // Attempt CUDA instrumental stem separation under global GPU lock
      const runGpu = this.deps.withGpuLock ?? ((fn) => fn());
      try {
        const engineHealth = await this.deps.audioEngine.health();
        if (engineHealth.ok && engineHealth.cudaAvailable) {
          const instOut = path.join(libraryRoot, `${safeTitle} (Instrumental).mp3`);
          const sep = await runGpu(() =>
            this.deps.audioEngine.separateInstrumental({
              inputPath: activatedOrig.activePath,
              outputInstrumentalPath: instOut,
              title: track.title,
              artist: track.artist,
              album: track.album ?? undefined,
            }),
          );
          if (sep.ok && sep.instrumental_mp3_path) {
            await this.deps.mediaStorage.stageAndActivate({
              songId: song.id,
              variant: 'instrumental',
              sourceFilePath: sep.instrumental_mp3_path,
            });
            await this.deps.catalogRepo.updateSongPathsAndVersion(song.id, {
              instrumentalAudioPath: sep.instrumental_mp3_path,
            });
          } else if (!sep.ok) {
            this.deps.logger.warn(
              { trackJobId, songId: song.id, code: sep.code, error: sep.error },
              'Audio engine rejected instrumental separation; keeping original track',
            );
          }
        }
      } catch (sepErr) {
        this.deps.logger.warn(
          { trackJobId, songId: song.id, err: sepErr },
          'Instrumental stem separation skipped or failed; original track preserved',
        );
      }

      // Lyrics cascade
      try {
        const lrcResult = await this.deps.lyricsService.runProviderCascade({
          title: track.title,
          artist: track.artist,
          album: track.album ?? undefined,
          durationSec: track.duration || undefined,
        });
        if (lrcResult.success && lrcResult.content) {
          const savedPath = await this.deps.lyricsService.writeSidecarLyric({
            audioFilePath: finalOriginalPath,
            format: lrcResult.format ?? 'lrc',
            content: lrcResult.content,
          });
          await this.deps.catalogRepo.upsertLyricsPaths({
            songId: song.id,
            lrcPath: lrcResult.format === 'elrc' ? undefined : savedPath,
            elrcPath: lrcResult.format === 'elrc' ? savedPath : undefined,
            source: lrcResult.provider ?? null,
          });
        }
      } catch (lrcErr) {
        this.deps.logger.warn({ trackJobId, err: lrcErr }, 'Lyrics fetch failed cleanly');
      }

      await this.assertNotCancelled(track.id);

      // 3. Emit ready outbox event atomically with track ready status
      await this.emitTrackEvent(
        track,
        'media.track.ready',
        'ready',
        nextVersion++,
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
    } catch (err) {
      if (err instanceof TrackCancelledError || abortController.signal.aborted) {
        this.deps.logger.info({ trackJobId: track.id }, 'Cancelled track pipeline stopped cleanly');
        return;
      }
      const reason = err instanceof Error ? err.message : String(err);
      await this.emitTrackEvent(
        track,
        'download.track.failed',
        'failed',
        nextVersion++,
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
    } finally {
      clearInterval(cancelWatch);
      await fs.rm(rawDownloadPath, { force: true }).catch(() => {});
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
  ): Promise<void> {
    const envelope = createOutboxEnvelope({
      eventId: crypto.randomUUID(),
      eventType,
      aggregateType: 'download_track',
      aggregateId: track.id,
      aggregateVersion,
      traceId: track.downloadJobId,
      payload,
    });

    await this.deps.pipelineRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: track.id,
      status,
      songId,
      error,
      outboxEvent: envelope,
    });

    if (this.deps.notifyOutbox) {
      await this.deps.notifyOutbox(OUTBOX_REDIS_CHANNEL, envelope.eventId).catch(() => {});
    }
  }
}
