import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { assertPreviewModeSafety, createLogger, loadConfig } from '@yimsta/config';
import { createPgDbHandle } from '@yimsta/db';
import {
  CatalogService,
  KugouProviderAdapter,
  LrcLibProviderAdapter,
  LyricsService,
  MediaAssetStorage,
  MusixmatchProviderAdapter,
  NetEaseProviderAdapter,
  PgCatalogRepository,
  PgMediaAssetRepository,
  PgPipelineRepository,
  QQMusicProviderAdapter,
} from '@yimsta/domain';
import { AudioEngineClient } from './audio-engine-client.js';
import { TrackPipelineProcessor, YtDlpTrackExecutor } from './download-processor.js';
import { withGlobalGpuLock } from './gpu-lock.js';
import { LibraryWatcher } from './library-watcher.js';

export async function dispatchDownloadWorkerJob(
  processor: Pick<
    TrackPipelineProcessor,
    'processTrackJob' | 'processReplaceAudioJob' | 'processReplaceInstrumentalJob'
  >,
  job: { name: string; data: Record<string, unknown> },
): Promise<void> {
  if (job.name === 'replace-audio') {
    await processor.processReplaceAudioJob(String(job.data.replacementJobId));
    return;
  }
  if (job.name === 'replace-instrumental') {
    await processor.processReplaceInstrumentalJob(String(job.data.replacementJobId));
    return;
  }
  if (job.name === 'process-track' || job.data.trackJobId) {
    await processor.processTrackJob(String(job.data.trackJobId));
    return;
  }
  throw new Error(`Unsupported download queue job type: ${job.name}`);
}

async function enqueueRecoveredJob(
  queue: Pick<Queue, 'getJob' | 'add'>,
  name: string,
  data: Record<string, unknown>,
  jobId: string,
  shouldEnqueue: () => Promise<boolean>,
): Promise<boolean> {
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (
      state === 'waiting' ||
      state === 'active' ||
      state === 'delayed' ||
      state === 'waiting-children' ||
      state === 'prioritized'
    ) {
      return false;
    }
    // A terminal BullMQ record must not permanently block a DB job that is
    // still queued (for example, after a worker crash before DB state commit).
    await existing.remove();
  }

  if (!(await shouldEnqueue())) return false;
  await queue.add(name, data, { jobId });
  return true;
}

export async function reEnqueueQueuedJobs(params: {
  pipelineRepo: Pick<PgPipelineRepository, 'listQueuedDownloadTracks' | 'listQueuedReplacementJobs'> &
    Partial<Pick<PgPipelineRepository, 'findDownloadJob' | 'findReplacementJob'>>;
  downloadQueue: Pick<Queue, 'getJob' | 'add'>;
  logger?: { info: (obj: unknown, msg: string) => void; warn?: (obj: unknown, msg: string) => void };
}): Promise<{ reEnqueuedTracks: number; reEnqueuedReplacements: number }> {
  let reEnqueuedTracks = 0;
  let reEnqueuedReplacements = 0;

  const queuedTracks = await params.pipelineRepo.listQueuedDownloadTracks();
  const queuedReplacements = await params.pipelineRepo.listQueuedReplacementJobs();
  const pending = [
    ...queuedTracks.map((track) => ({
      kind: 'track' as const,
      createdAt: track.createdAt,
      id: track.id,
      track,
    })),
    ...queuedReplacements.map((rep) => ({
      kind: 'replacement' as const,
      createdAt: rep.createdAt,
      id: rep.id,
      rep,
    })),
  ].sort(
    (a, b) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
      a.id.localeCompare(b.id),
  );

  // Rebuild one shared FIFO in original creation order across normal downloads
  // and both replacement types; never enqueue each category in separate batches.
  for (const item of pending) {
    if (item.kind === 'track') {
      const track = item.track;
      try {
        if (await enqueueRecoveredJob(
          params.downloadQueue,
          'process-track',
          { trackJobId: track.id },
          track.id,
          async () => {
            if (typeof params.pipelineRepo.findDownloadJob !== 'function') return true;
            const latest = await params.pipelineRepo.findDownloadJob(track.downloadJobId);
            const latestTrack = latest?.tracks.find((t) => t.id === track.id);
            return Boolean(
              latest &&
              latestTrack &&
              latest.job.status !== 'cancelled' &&
              latest.job.status !== 'ready' &&
              latest.job.status !== 'failed' &&
              latestTrack.status === 'queued'
            );
          },
        )) {
          reEnqueuedTracks++;
        }
      } catch (err) {
        params.logger?.warn?.(
          { trackJobId: track.id, err },
          'Failed to re-enqueue queued download track during recovery',
        );
      }
      continue;
    }

    const rep = item.rep;
    try {
      const jobName =
        rep.type === 'replace_instrumental' ? 'replace-instrumental' : 'replace-audio';
      if (await enqueueRecoveredJob(
        params.downloadQueue,
        jobName,
        { replacementJobId: rep.id },
        rep.id,
        async () => {
          if (typeof params.pipelineRepo.findReplacementJob !== 'function') return true;
          const latestRep = await params.pipelineRepo.findReplacementJob(rep.id);
          return latestRep?.status === 'queued';
        },
      )) {
        reEnqueuedReplacements++;
      }
    } catch (err) {
      params.logger?.warn?.(
        { replacementJobId: rep.id, err },
        'Failed to re-enqueue queued replacement job during recovery',
      );
    }
  }

  params.logger?.info(
    { reEnqueuedTracks, reEnqueuedReplacements },
    'Startup queued job recovery complete',
  );
  return { reEnqueuedTracks, reEnqueuedReplacements };
}

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  assertPreviewModeSafety(config);
  const logger = createLogger({ service: 'yimsta-worker', level: config.logLevel });

  const dbHandle = createPgDbHandle(config.databaseUrl);
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });

  const catalogRepo = new PgCatalogRepository(dbHandle);
  const pipelineRepo = new PgPipelineRepository(dbHandle);
  const mediaRepo = new PgMediaAssetRepository(dbHandle);

  const catalogService = new CatalogService(catalogRepo, config.storage.artworkDir);
  const mediaStorage = new MediaAssetStorage(
    config.storage.mediaRoot,
    config.storage.stagingRoot,
    mediaRepo,
  );

  const recon = await mediaStorage.reconcileOnStartup();
  logger.info({ recon }, 'Media storage startup reconciliation complete');

  const lyricsService = new LyricsService(
    [
      new NetEaseProviderAdapter(),
      new QQMusicProviderAdapter(),
      new KugouProviderAdapter(),
      new MusixmatchProviderAdapter(config.storage.musixmatchTokenPath),
      new LrcLibProviderAdapter(),
    ],
    config.storage.musixmatchTokenPath,
  );
  const audioEngine = new AudioEngineClient(config.audioEngineUrl, config.audioEngineTimeoutMs);

  const libs = await catalogRepo.listLibraries();
  const defaultLibraryId = libs[0]?.id ?? 1;

  const trackProcessor = new TrackPipelineProcessor({
    pipelineRepo,
    catalogRepo,
    catalogService,
    mediaStorage,
    lyricsService,
    audioEngine,
    executor: new YtDlpTrackExecutor(config.storage.ytdlpBinPath, config.previewMode),
    downloadsDir: config.storage.downloadsDir,
    defaultLibraryId,
    logger,
    previewMode: config.previewMode,
    notifyOutbox: async (channel, eventId) => {
      await redis.publish(channel, eventId);
    },
    withGpuLock: (fn) => withGlobalGpuLock(redis, config.audioEngineTimeoutMs, fn),
  });

  const startupJobRecon = await trackProcessor.reconcileInterruptedJobsOnStartup();
  logger.info({ startupJobRecon }, 'Interrupted download/replacement job reconciliation complete');

  const downloadQueue = new Queue('yimsta-download', { connection: redis });
  await reEnqueueQueuedJobs({ pipelineRepo, downloadQueue, logger });

  let recoveryRunning = false;
  const recoveryInterval = setInterval(async () => {
    if (recoveryRunning) return;
    recoveryRunning = true;
    try {
      await reEnqueueQueuedJobs({ pipelineRepo, downloadQueue, logger });
    } catch (err) {
      logger.error({ err }, 'Periodic queued job live recovery error');
    } finally {
      recoveryRunning = false;
    }
  }, 15_000);

  // Strict BullMQ workers — sequential download/replacement processing (concurrency: 1)
  const downloadWorker = new Worker(
    'yimsta-download',
    async (job) => {
      await dispatchDownloadWorkerJob(trackProcessor, {
        name: job.name,
        data: (job.data ?? {}) as Record<string, unknown>,
      });
    },
    { connection: redis, concurrency: 1 },
  );

  const scanWorker = new Worker(
    'yimsta-library-scan',
    async (job) => {
      await catalogService.scanLibrary(Number(job.data.libraryId));
    },
    { connection: redis, concurrency: 1 },
  );

  const watcher = new LibraryWatcher(catalogService, logger);
  watcher.start(async () => {
    const all = await catalogRepo.listLibraries();
    return all.map((l) => ({ id: l.id, path: l.path }));
  });

  logger.info('Yimsta Worker service started');

  const shutdown = async () => {
    logger.info('Shutting down Yimsta Worker...');
    clearInterval(recoveryInterval);
    watcher.stop();
    await downloadWorker.close();
    await scanWorker.close();
    await downloadQueue.close();
    await redis.quit();
    await dbHandle.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isEntrypoint) {
  bootstrap().catch((err) => {
    console.error('Worker bootstrap failed:', err);
    process.exit(1);
  });
}
