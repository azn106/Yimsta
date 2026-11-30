import crypto from 'node:crypto';
import { Queue, QueueEvents, Worker } from 'bullmq';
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
  PipelineRepositoryPort,
  getFairDownloadTrackPriorities,
  QQMusicProviderAdapter,
  verifyValidMp3File,
} from '@yimsta/domain';
import { ArtistArtworkProviders } from './artist-artwork-providers.js';
import { processArtistArtworkJob, shouldRefreshArtistArtwork } from './artist-artwork-worker.js';
import { AudioEngineClient, CancellationNotConfirmedError } from './audio-engine-client.js';
import { TrackPipelineProcessor, YtDlpTrackExecutor } from './download-processor.js';
import { withGlobalGpuLock } from './gpu-lock.js';
import { LibraryWatcher } from './library-watcher.js';
import { BullMqSeparationQueue } from './separation-queue.js';

export async function dispatchDownloadWorkerJob(
  processor: Pick<
    TrackPipelineProcessor,
    'processTrackJob' | 'processReplaceAudioJob' | 'processReplaceInstrumentalJob'
  >,
  job: { name: string; data: Record<string, unknown>; attemptsMade?: number },
  opts?: { signal?: AbortSignal },
): Promise<void> {
  const attemptNumber = (job.attemptsMade ?? 0) + 1;
  const passOpts = { signal: opts?.signal, attemptNumber };

  if (job.name === 'replace-audio') {
    await processor.processReplaceAudioJob(String(job.data.replacementJobId), passOpts);
    return;
  }
  if (job.name === 'replace-instrumental') {
    await processor.processReplaceInstrumentalJob(String(job.data.replacementJobId), passOpts);
    return;
  }
  if (job.name === 'process-track' || job.data.trackJobId) {
    await processor.processTrackJob(String(job.data.trackJobId), passOpts);
    return;
  }
  throw new Error(`Unsupported download queue job type: ${job.name}`);
}

export async function processSeparationWorkerJob(params: {
  job: { id?: string; name: string; data: Record<string, unknown>; attemptsMade?: number };
  audioEngine: AudioEngineClient;
  withGpuLock: <T>(fn: (signal: AbortSignal) => Promise<T>, options?: { signal?: AbortSignal }) => Promise<T>;
  pipelineRepo?: Pick<
    PipelineRepositoryPort,
    'findDownloadTrackJob' | 'findReplacementJob' | 'finalizeCancelledDownloadTrack' | 'updateReplacementJob'
  >;
  signal?: AbortSignal;
  pollIntervalMs?: number;
}): Promise<string | null> {
  const data = params.job.data ?? {};
  const trackJobId = typeof data.trackJobId === 'string' && data.trackJobId ? data.trackJobId : null;
  const replacementJobId =
    typeof data.replacementJobId === 'string' && data.replacementJobId ? data.replacementJobId : null;

  type ParentJobState = 'active' | 'cancelled' | 'superseded';
  const getParentJobState = async (): Promise<ParentJobState> => {
    if (!params.pipelineRepo) return params.signal?.aborted ? 'cancelled' : 'active';
    if (trackJobId) {
      if (typeof params.pipelineRepo.findDownloadTrackJob !== 'function') {
        throw new Error('Pipeline repository cannot verify the parent download track state');
      }
      const found = await params.pipelineRepo.findDownloadTrackJob(trackJobId);
      if (
        !found ||
        found.track.status === 'cancelled' ||
        found.track.status === 'cancelling' ||
        found.job.status === 'cancelled' ||
        found.job.status === 'cancelling'
      ) {
        return 'cancelled';
      }
      // A child separation must not outlive a failed, completed or otherwise
      // superseded parent attempt (for example after startup reconciliation).
      if (found.track.status !== 'processing' || found.job.status !== 'processing') {
        return 'superseded';
      }
    }
    if (replacementJobId) {
      const rep = await params.pipelineRepo.findReplacementJob(replacementJobId);
      if (!rep || rep.status === 'cancelled' || rep.status === 'cancelling') {
        return 'cancelled';
      }
      if (rep.status !== 'separating') return 'superseded';
    }
    return params.signal?.aborted ? 'cancelled' : 'active';
  };

  const finalizeCancelledInRepo = async () => {
    if (!params.pipelineRepo) return;
    if (trackJobId) {
      await params.pipelineRepo.finalizeCancelledDownloadTrack(trackJobId).catch(() => {});
    }
    if (replacementJobId) {
      await params.pipelineRepo
        .updateReplacementJob(replacementJobId, {
          status: 'cancelled',
          progress: 0,
          message: 'Separation cancelled',
          error: null,
        })
        .catch(() => {});
    }
  };

  if (params.job.name !== 'separate-instrumental') {
    throw new Error(`Unsupported separation queue job type: ${params.job.name}`);
  }
  const inputPath = typeof data.inputPath === 'string' ? data.inputPath : '';
  const outputInstrumentalPath = typeof data.outputInstrumentalPath === 'string' ? data.outputInstrumentalPath : '';
  if (!trackJobId && !replacementJobId) {
    throw new Error('Separation queue job is missing its parent download or replacement job id');
  }
  if (!inputPath || !outputInstrumentalPath) {
    throw new Error('Separation queue job is missing inputPath or outputInstrumentalPath');
  }

  const initialParentState = await getParentJobState();
  if (initialParentState !== 'active') {
    if (initialParentState === 'cancelled') await finalizeCancelledInRepo();
    return null;
  }

  const attemptNumber = (params.job.attemptsMade ?? 0) + 1;
  const entityKey = replacementJobId ?? trackJobId ?? params.job.id ?? crypto.randomUUID();
  const requestId =
    typeof data.requestId === 'string' && data.requestId.trim()
      ? data.requestId.trim()
      : `sep-${entityKey}-att-${attemptNumber}`;

  const abortController = new AbortController();
  const onExternalAbort = () => abortController.abort();
  if (params.signal?.aborted) {
    abortController.abort();
  } else {
    params.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  const watchTimer = params.pipelineRepo
    ? setInterval(() => {
        void getParentJobState()
          .then((state) => {
            if (state !== 'active') abortController.abort();
          })
          .catch(() => {});
      }, params.pollIntervalMs ?? 500)
    : null;

  try {
    const engineHealth = await params.audioEngine.health();
    const parentStateAfterHealth = await getParentJobState();
    if (abortController.signal.aborted || parentStateAfterHealth !== 'active') {
      if (parentStateAfterHealth === 'cancelled') await finalizeCancelledInRepo();
      return null;
    }
    if (!engineHealth.ok || !engineHealth.cudaAvailable) {
      throw new Error(
        'Audio engine GPU separation unavailable; CPU fallback is disabled by policy',
      );
    }

    const sep = await params.withGpuLock((lockSignal) =>
      params.audioEngine.separateInstrumental({
        inputPath,
        outputInstrumentalPath,
        outputVocalPath: typeof data.outputVocalPath === 'string' ? data.outputVocalPath : undefined,
        requestId,
        title: typeof data.title === 'string' ? data.title : undefined,
        artist: typeof data.artist === 'string' ? data.artist : undefined,
        album: typeof data.album === 'string' ? data.album : undefined,
        albumArtist: typeof data.albumArtist === 'string' ? data.albumArtist : undefined,
        track: typeof data.track === 'string' ? data.track : undefined,
        disc: typeof data.disc === 'string' ? data.disc : undefined,
        date: typeof data.date === 'string' ? data.date : undefined,
        genre: typeof data.genre === 'string' ? data.genre : undefined,
        isrc: typeof data.isrc === 'string' ? data.isrc : undefined,
        artworkPath: typeof data.artworkPath === 'string' ? data.artworkPath : undefined,
        bitrate: typeof data.bitrate === 'string' ? data.bitrate : undefined,
        signal: AbortSignal.any([abortController.signal, lockSignal]),
      }),
      { signal: abortController.signal },
    );

    if (sep.cancelled || sep.code === 'OPERATION_CANCELLED' || abortController.signal.aborted) {
      const parentStateAfterSeparation = await getParentJobState();
      if (parentStateAfterSeparation === 'cancelled') await finalizeCancelledInRepo();
      if (parentStateAfterSeparation !== 'active') return null;
      throw new Error('Audio Engine cancelled separation while the parent job remains active');
    }

    if (!sep.ok || !sep.instrumental_mp3_path) {
      throw new Error(sep.error || sep.code || 'Audio separation did not produce an instrumental file');
    }
    await verifyValidMp3File(sep.instrumental_mp3_path);
    return sep.instrumental_mp3_path;
  } catch (err) {
    if (err instanceof CancellationNotConfirmedError) {
      throw err;
    }
    const parentStateAfterError = await getParentJobState().catch(() => 'active' as const);
    if (parentStateAfterError === 'cancelled') {
      await finalizeCancelledInRepo();
      return null;
    }
    if (parentStateAfterError === 'superseded') return null;
    throw err;
  } finally {
    if (watchTimer) clearInterval(watchTimer);
    params.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function reEnqueueQueuedJobs(params: {
  pipelineRepo: Pick<PgPipelineRepository, 'listQueuedDownloadTracks' | 'listQueuedReplacementJobs'> &
    Partial<Pick<PgPipelineRepository, 'findDownloadJob' | 'findReplacementJob' | 'listDownloadTracksForScheduling'>>;
  downloadQueue: Pick<Queue, 'getJob' | 'add'>;
  logger?: { info: (obj: unknown, msg: string) => void; warn?: (obj: unknown, msg: string) => void };
}): Promise<{ reEnqueuedTracks: number; reEnqueuedReplacements: number }> {
  let reEnqueuedTracks = 0;
  let reEnqueuedReplacements = 0;

  const queuedTracks = await params.pipelineRepo.listQueuedDownloadTracks();
  const schedulingTracks = params.pipelineRepo.listDownloadTracksForScheduling
    ? await params.pipelineRepo.listDownloadTracksForScheduling()
    : queuedTracks;
  const priorities = getFairDownloadTrackPriorities(schedulingTracks);
  for (const track of queuedTracks) {
    try {
      const existing = await params.downloadQueue.getJob(track.id);
      if (existing) continue;

      if (typeof params.pipelineRepo.findDownloadJob === 'function') {
        const latest = await params.pipelineRepo.findDownloadJob(track.downloadJobId);
        const latestTrack = latest?.tracks.find((t) => t.id === track.id);
        if (
          !latest ||
          !latestTrack ||
          latest.job.status === 'cancelled' ||
          latest.job.status === 'cancelling' ||
          latest.job.status === 'ready' ||
          latest.job.status === 'failed' ||
          latestTrack.status !== 'queued'
        ) {
          continue;
        }
      }

      await params.downloadQueue.add(
        'process-track',
        { trackJobId: track.id },
        { jobId: track.id, priority: priorities.get(track.id) ?? 1 },
      );
      reEnqueuedTracks++;
    } catch (err) {
      params.logger?.warn?.(
        { trackJobId: track.id, err },
        'Failed to re-enqueue queued download track during recovery',
      );
    }
  }

  const queuedReplacements = await params.pipelineRepo.listQueuedReplacementJobs();
  for (const rep of queuedReplacements) {
    try {
      const existing = await params.downloadQueue.getJob(rep.id);
      if (existing) continue;

      if (typeof params.pipelineRepo.findReplacementJob === 'function') {
        const latestRep = await params.pipelineRepo.findReplacementJob(rep.id);
        if (!latestRep || latestRep.status !== 'queued') {
          continue;
        }
      }

      const jobName =
        rep.type === 'replace_instrumental' ? 'replace-instrumental' : 'replace-audio';
      await params.downloadQueue.add(
        jobName,
        { replacementJobId: rep.id },
        { jobId: rep.id, priority: 1 },
      );
      reEnqueuedReplacements++;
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
  const artistArtworkQueue = new Queue('yimsta-artist-artwork', { connection: redis });
  await artistArtworkQueue.setGlobalConcurrency(1);
  const artistArtworkProviders = new ArtistArtworkProviders({
    fanartTvApiKey: config.fanartTvApiKey,
    fanartTvClientKey: config.fanartTvClientKey,
    audioDbApiKey: config.audioDbApiKey,
    musicBrainzRateLimitStore: redis,
  });
  const artistArtworkWorker = new Worker(
    'yimsta-artist-artwork',
    async (job) => processArtistArtworkJob({
      artistId: Number(job.data.artistId),
      catalogRepo,
      providers: artistArtworkProviders,
    }),
    {
      connection: redis,
      concurrency: 1,
      // BullMQ applies this limiter globally across workers sharing the queue.
      // Global concurrency alone prevents overlap but does not enforce a 1 req/sec interval.
      limiter: { max: 1, duration: 1_100 },
    },
  );

  const enqueueStaleArtistArtwork = async () => {
    if (!config.fanartTvApiKey && !config.audioDbApiKey) return;
    const artists = await catalogRepo.listArtists();
    const now = new Date();
    for (const artist of artists) {
      if (artist.songCount < 1) continue;
      const existingArtwork = await catalogService.resolveArtistArtworkFile(artist);
      if ((existingArtwork || !artist.artworkPath) && !shouldRefreshArtistArtwork(artist, now)) continue;
      await artistArtworkQueue.add(
        'refresh-artist-artwork',
        { artistId: artist.id },
        {
          jobId: `artist-${artist.id}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    }
  };
  await enqueueStaleArtistArtwork();
  const artistArtworkRefreshInterval = setInterval(() => {
    void enqueueStaleArtistArtwork().catch((err) => {
      logger.warn({ err }, 'Artist artwork refresh scheduling failed');
    });
  }, 6 * 60 * 60 * 1000);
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

  const separationQueue = new Queue('yimsta-separation', { connection: redis });
  await separationQueue.setGlobalConcurrency(config.separationWorkerConcurrency);
  const separationQueueEvents = new QueueEvents('yimsta-separation', { connection: redis });
  await separationQueueEvents.waitUntilReady();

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
    withGpuLock: (fn, options) => withGlobalGpuLock(redis, config.audioEngineTimeoutMs, fn, options),
    separationQueue: new BullMqSeparationQueue(separationQueue, separationQueueEvents),
  });

  const startupJobRecon = await trackProcessor.reconcileInterruptedJobsOnStartup();
  logger.info({ startupJobRecon }, 'Interrupted download/replacement job reconciliation complete');

  const downloadQueue = new Queue('yimsta-download', { connection: redis });
  await downloadQueue.setGlobalConcurrency(config.downloadWorkerConcurrency);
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

  const workerShutdownController = new AbortController();

  // Strict BullMQ workers — sequential download/replacement processing (concurrency: 1)
  const downloadWorker = new Worker(
    'yimsta-download',
    async (job) => {
      await dispatchDownloadWorkerJob(
        trackProcessor,
        {
          name: job.name,
          data: (job.data ?? {}) as Record<string, unknown>,
          attemptsMade: job.attemptsMade,
        },
        { signal: workerShutdownController.signal },
      );
    },
    { connection: redis, concurrency: config.downloadWorkerConcurrency },
  );

  const separationWorker = new Worker(
    'yimsta-separation',
    async (job) => {
      return processSeparationWorkerJob({
        job: {
          id: job.id,
          name: job.name,
          data: (job.data ?? {}) as Record<string, unknown>,
          attemptsMade: job.attemptsMade,
        },
        audioEngine,
        withGpuLock: (fn, options) => withGlobalGpuLock(redis, config.audioEngineTimeoutMs, fn, options),
        pipelineRepo,
        signal: workerShutdownController.signal,
      });
    },
    { connection: redis, concurrency: config.separationWorkerConcurrency },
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
    clearInterval(artistArtworkRefreshInterval);
    workerShutdownController.abort();
    trackProcessor.abortAllActiveJobs();
    watcher.stop();
    await downloadWorker.close();
    await separationWorker.close();
    await scanWorker.close();
    await artistArtworkWorker.close();
    await artistArtworkQueue.close();
    await separationQueueEvents.close();
    await separationQueue.close();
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
