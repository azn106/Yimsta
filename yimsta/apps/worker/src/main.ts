import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { assertPreviewModeSafety, createLogger, loadConfig } from '@yimsta/config';
import { createPgDbHandle } from '@yimsta/db';
import {
  CatalogService,
  LrcLibProviderAdapter,
  LyricsService,
  MediaAssetStorage,
  PgCatalogRepository,
  PgMediaAssetRepository,
  PgPipelineRepository,
} from '@yimsta/domain';
import { AudioEngineClient } from './audio-engine-client.js';
import { TrackPipelineProcessor, YtDlpTrackExecutor } from './download-processor.js';
import { withGlobalGpuLock } from './gpu-lock.js';
import { LibraryWatcher } from './library-watcher.js';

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

  // Reconcile any interrupted media promotions cleanly at worker startup
  const recon = await mediaStorage.reconcileOnStartup();
  logger.info({ recon }, 'Media storage startup reconciliation complete');

  const lyricsService = new LyricsService(
    [new LrcLibProviderAdapter()],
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
    executor: new YtDlpTrackExecutor(config.storage.ytdlpBinPath),
    downloadsDir: config.storage.downloadsDir,
    defaultLibraryId,
    logger,
    notifyOutbox: async (channel, eventId) => {
      await redis.publish(channel, eventId);
    },
    withGpuLock: (fn) => withGlobalGpuLock(redis, config.audioEngineTimeoutMs, fn),
  });

  const startupJobRecon = await trackProcessor.reconcileInterruptedJobsOnStartup();
  logger.info({ startupJobRecon }, 'Interrupted download job reconciliation complete');

  // Strict BullMQ workers — separation worker always runs with concurrency: 1
  const downloadWorker = new Worker(
    'yimsta-download',
    async (job) => {
      await trackProcessor.processTrackJob(String(job.data.trackJobId));
    },
    { connection: redis, concurrency: 2 },
  );

  const separationWorker = new Worker(
    'yimsta-separation',
    async (job) => {
      await withGlobalGpuLock(redis, config.audioEngineTimeoutMs, async () => {
        const sep = await audioEngine.separateInstrumental(job.data);
        if (!sep.ok) {
          throw new Error(sep.error || sep.code || 'Audio separation failed');
        }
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
    watcher.stop();
    await downloadWorker.close();
    await separationWorker.close();
    await scanWorker.close();
    await redis.quit();
    await dbHandle.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Worker bootstrap failed:', err);
  process.exit(1);
});
