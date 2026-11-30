import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@yimsta/config';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  CatalogService,
  InMemoryCatalogRepository,
  InMemoryMediaAssetRepository,
  InMemoryPipelineRepository,
  LyricsService,
  MediaAssetStorage,
  PipelineService,
} from '@yimsta/domain';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';
import {
  AudioEngineClient,
  CancellationNotConfirmedError,
} from '../../apps/worker/src/audio-engine-client.js';
import {
  TrackPipelineProcessor,
  YtDlpTrackExecutor,
} from '../../apps/worker/src/download-processor.js';
import {
  dispatchDownloadWorkerJob,
  processSeparationWorkerJob,
} from '../../apps/worker/src/main.js';

function resolveSampleMp3(): string {
  const candidates = [
    path.resolve(process.cwd(), 'sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../../sample/SZA/SZA - Snooze.mp3'),
  ];
  for (const c of candidates) {
    if (fsSync.existsSync(c)) return c;
  }
  throw new Error(`Sample MP3 not found in candidates: ${candidates.join(', ')}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

async function waitForFileContent(filePath: string, timeoutMs = 4000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await fs.readFile(filePath, 'utf8')).trim();
      if (content) return content;
    } catch {
      // Wait for file to appear
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file content at ${filePath}`);
}

describe('Complete Job Cancellation Lifecycle Regression Suite', () => {
  const handles: YimstaNestHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close().catch(() => {});
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeHarness(name: string, audioEngine: AudioEngineClient, withGpuLock?: <T>(fn: (signal: AbortSignal) => Promise<T>, options?: { signal?: AbortSignal }) => Promise<T>) {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `yimsta-cancel-suite-${name}-`));
    tempDirs.push(tmpRoot);
    const libDir = path.join(tmpRoot, 'library');
    const mediaRoot = path.join(tmpRoot, 'media');
    const stagingRoot = path.join(tmpRoot, 'staging');
    const downloadsDir = path.join(tmpRoot, 'downloads');
    const artworkDir = path.join(tmpRoot, 'artwork');
    await Promise.all([
      fs.mkdir(libDir, { recursive: true }),
      fs.mkdir(mediaRoot, { recursive: true }),
      fs.mkdir(stagingRoot, { recursive: true }),
      fs.mkdir(downloadsDir, { recursive: true }),
      fs.mkdir(artworkDir, { recursive: true }),
    ]);

    const store = new InMemoryYimstaStore();
    store.data.settings.set('downloader', {
      autoSeparateInstrumental: true,
      autoFetchLyrics: false,
      audioBitrateKbps: 320,
    });
    const catalogRepo = new InMemoryCatalogRepository(store);
    const mediaRepo = new InMemoryMediaAssetRepository(store);
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const catalogService = new CatalogService(catalogRepo, artworkDir);
    const mediaStorage = new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
    const library = await catalogRepo.createLibrary('Cancel Lib', libDir);
    const pipelineService = new PipelineService(pipelineRepo, undefined, {
      enqueueDownloadTrack: async () => {},
      enqueueReplacement: async () => {},
    });

    const sample = resolveSampleMp3();
    const processor = new TrackPipelineProcessor({
      pipelineRepo,
      catalogRepo,
      catalogService,
      mediaStorage,
      lyricsService: new LyricsService([], path.join(tmpRoot, 'mxm.txt')),
      audioEngine,
      executor: {
        async downloadAudio({ targetAudioPath }) {
          await fs.mkdir(path.dirname(targetAudioPath), { recursive: true });
          await fs.copyFile(sample, targetAudioPath);
        },
      },
      downloadsDir,
      defaultLibraryId: library.id,
      logger: createLogger({ service: `cancel-${name}`, level: 'error' }),
      withGpuLock,
    });

    return {
      tmpRoot,
      libDir,
      downloadsDir,
      store,
      catalogRepo,
      catalogService,
      mediaRepo,
      mediaStorage,
      pipelineRepo,
      pipelineService,
      library,
      processor,
      sample,
    };
  }

  it('1-2-3) Propagates operation request_id to /separate and /cancel and holds GPU lock until /cancel confirms', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-cancel-gpulock-'));
    tempDirs.push(tmpRoot);

    const events: string[] = [];
    let separateReqId = '';
    let cancelReqId = '';
    let resolveSeparate!: (res: Response) => void;
    let resolveCancel!: (res: Response) => void;
    let releaseGpuLockFlag = false;

    const fetchFn: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      if (url.endsWith('/separate')) {
        separateReqId = body.request_id;
        events.push('separate-started');
        return new Promise<Response>((res) => {
          resolveSeparate = res;
        });
      }
      if (url.endsWith('/cancel')) {
        cancelReqId = body.operation_id;
        events.push('cancel-called');
        return new Promise<Response>((res) => {
          resolveCancel = res;
        });
      }
      return new Response('{}', { status: 404 });
    });

    const engine = new AudioEngineClient('http://audio.local:8000', 30_000, fetchFn);
    const controller = new AbortController();

    const lockPromise = (async () => {
      try {
        return await engine.separateInstrumental({
          inputPath: '/tmp/in.mp3',
          outputInstrumentalPath: '/tmp/out.mp3',
          requestId: 'op-track-1-att-1',
          signal: controller.signal,
        });
      } finally {
        releaseGpuLockFlag = true;
        events.push('gpu-lock-released');
      }
    })();

    await vi.waitFor(() => {
      expect(events).toContain('separate-started');
    });
    expect(separateReqId).toBe('op-track-1-att-1');

    // Trigger abort — must send POST /cancel and KEEP GPU lock held while /cancel is pending!
    controller.abort();
    await vi.waitFor(() => {
      expect(events).toContain('cancel-called');
    });
    expect(cancelReqId).toBe('op-track-1-att-1');

    // Even after a tick, lock MUST still be held until /cancel confirms
    await new Promise((r) => setTimeout(r, 40));
    expect(releaseGpuLockFlag).toBe(false);

    // Resolve /cancel with confirmed termination -> then separate responds 409 and GPU lock releases
    resolveCancel(
      new Response(
        JSON.stringify({ ok: true, operation_id: 'op-track-1-att-1', cancelled: true, confirmed: true, status: 'cancelled' }),
        { status: 200 },
      ),
    );
    resolveSeparate(
      new Response(
        JSON.stringify({ ok: false, code: 'OPERATION_CANCELLED', cancelled: true }),
        { status: 409 },
      ),
    );

    const sepRes = await lockPromise;
    expect(sepRes.cancelled).toBe(true);
    expect(releaseGpuLockFlag).toBe(true);
    expect(events.indexOf('cancel-called')).toBeLessThan(events.indexOf('gpu-lock-released'));
  });

  it('4) Failed /cancel confirmation does not falsely mark track/replacement cancelled and holds GPU lock until /separate settles', async () => {
    let gpuLocked = false;
    let separateReturnedAfterFailCancel = false;
    let resolveSeparate!: (res: Response) => void;
    let resolveCancel!: (res: Response) => void;

    const failingCancelEngine = new AudioEngineClient('http://audio.local:8000', 5000, async (input) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      if (url.endsWith('/separate')) {
        return new Promise<Response>((res) => {
          resolveSeparate = res;
        });
      }
      if (url.endsWith('/cancel')) {
        return new Promise<Response>((res) => {
          resolveCancel = res;
        });
      }
      return new Response('{}', { status: 404 });
    });

    const h = await makeHarness('unconfirmed-cancel', failingCancelEngine, async (fn, options) => {
      gpuLocked = true;
      try {
        return await fn(options?.signal ?? new AbortController().signal);
      } finally {
        gpuLocked = false;
      }
    });

    const created = await h.pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: h.library.id,
      request: {
        libraryId: h.library.id,
        tracks: [
          {
            title: 'Unconfirmed Song',
            artist: 'SZA',
            album: 'SOS',
            duration: 202,
            youtubeUrl: 'https://www.youtube.com/watch?v=good1234567',
          },
        ],
      },
    });
    const trackId = created.tracks[0].id;
    const shutdownController = new AbortController();

    const runPromise = h.processor.processTrackJob(trackId, {
      signal: shutdownController.signal,
      attemptNumber: 1,
    });

    await vi.waitFor(() => {
      expect(typeof resolveSeparate).toBe('function');
    });

    // User cancels active job -> enters 'cancelling' state, then signal fires
    expect(await h.pipelineRepo.cancelDownloadJob(created.job.id)).toBe(true);
    expect((await h.pipelineRepo.findDownloadJob(created.job.id))?.job.status).toBe('cancelling');
    shutdownController.abort();

    await vi.waitFor(() => {
      expect(typeof resolveCancel).toBe('function');
    });

    // Audio engine fails to confirm cancellation (504 timed out / confirmed: false)
    resolveCancel(
      new Response(
        JSON.stringify({ ok: false, cancelled: false, confirmed: false, error: 'Timed out' }),
        { status: 504 },
      ),
    );

    // GPU lock must STILL be held while original /separate is unresolved
    await new Promise((r) => setTimeout(r, 40));
    expect(gpuLocked).toBe(true);

    // Now original /separate fails HTTP 500
    separateReturnedAfterFailCancel = true;
    resolveSeparate(new Response(JSON.stringify({ ok: false, error: 'Process still hung' }), { status: 500 }));

    await expect(runPromise).rejects.toBeInstanceOf(CancellationNotConfirmedError);
    expect(separateReturnedAfterFailCancel).toBe(true);
    expect(gpuLocked).toBe(false);

    // DB MUST NOT falsely report 'cancelled' — must stay 'cancelling'!
    const finalJob = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(finalJob?.job.status).toBe('cancelling');
    expect(finalJob?.tracks[0].status).toBe('cancelling');
  });

  it('5-6-10) Enforces two-phase cancelling->cancelled lifecycle and rejects terminal cancellation (409) & late status overwrites', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-cancel-api-'));
    tempDirs.push(tmpRoot);
    const libDir = path.join(tmpRoot, 'library');
    const dataDir = path.join(tmpRoot, 'data');
    await Promise.all([fs.mkdir(libDir, { recursive: true }), fs.mkdir(dataDir, { recursive: true })]);

    const handle = await createYimstaNestApp({
      mode: 'memory',
      mediaLibraryRoot: tmpRoot,
      redisUnavailable: true,
      enableBackgroundLoops: false,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATA_DIR: dataDir,
        PREVIEW_DATA_DIR: path.join(tmpRoot, 'preview'),
        JWT_SECRET: 'cancel-suite-user-secret-32-chars-min',
        GUEST_JWT_SECRET: 'cancel-suite-guest-secret-32-chars-min',
        PREVIEW_MODE: 'false',
        AUTO_REGISTER_SAMPLE_LIBRARY: 'false',
      },
      queuePort: {
        enqueueDownloadTrack: vi.fn(async () => {}),
        hasDownloadTrackJob: async () => false,
        enqueueReplacement: vi.fn(async () => {}),
      },
    });
    handles.push(handle);
    await handle.app.listen(0);
    const httpServer = handle.app.getHttpServer();
    expect((httpServer.address() as AddressInfo).port).toBeGreaterThan(0);

    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'adminhost',
        password: 'password123',
        libraryName: 'Main',
        libraryPath: libDir,
      })
      .expect(201);
    const setCookie = setupRes.headers['set-cookie'];
    const token = (Array.isArray(setCookie) ? setCookie[0] : setCookie).match(/yimsta_token=([^;]+)/)![1];

    // 1. Active download job transitions to 'cancelling' on cancel, then 'cancelled' only after worker finalization
    const dl = await handle.ctx.pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [{ title: 'Active DL', artist: 'Artist', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
      },
    });
    await handle.ctx.pipelineRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: dl.tracks[0].id,
      status: 'processing',
      outboxEvent: {
        eventId: 'ev-proc-1',
        eventType: 'download.track.processing',
        aggregateType: 'download_track',
        aggregateId: dl.tracks[0].id,
        aggregateVersion: 2,
        occurredAt: new Date().toISOString(),
        traceId: dl.job.id,
        payload: {},
      },
    });

    const cancelActiveRes = await request(httpServer)
      .delete(`/api/downloader/jobs/${dl.job.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(cancelActiveRes.body).toMatchObject({
      ok: true,
      status: 'cancelling',
      cancellationRequested: true,
      cancelled: false,
    });
    expect((await handle.ctx.pipelineRepo.findDownloadJob(dl.job.id))?.tracks[0].status).toBe('cancelling');

    await handle.ctx.pipelineRepo.finalizeCancelledDownloadTrack(dl.tracks[0].id);
    expect((await handle.ctx.pipelineRepo.findDownloadJob(dl.job.id))?.job.status).toBe('cancelled');

    // Already terminal download job ('ready' or 'cancelled') rejects cancel with 409 Conflict
    await request(httpServer)
      .delete(`/api/downloader/jobs/${dl.job.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(409);

    const readyDl = await handle.ctx.pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [{ title: 'Ready DL', artist: 'Artist', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }],
      },
    });
    await handle.ctx.pipelineRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: readyDl.tracks[0].id,
      status: 'ready',
      songId: 1,
      outboxEvent: {
        eventId: 'ev-ready-1',
        eventType: 'media.track.ready',
        aggregateType: 'download_track',
        aggregateId: readyDl.tracks[0].id,
        aggregateVersion: 2,
        occurredAt: new Date().toISOString(),
        traceId: readyDl.job.id,
        payload: {},
      },
    });
    await request(httpServer)
      .delete(`/api/downloader/jobs/${readyDl.job.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(409);

    // 2. Replacement job status guards against late updates & terminal cancellation
    const now = new Date();
    const rep = await handle.ctx.pipelineRepo.createReplacementJob({
      id: 'rep_inst_cancel_api_test',
      songId: 1,
      type: 'replace_instrumental',
      youtubeUrl: null,
      reSeparateInstrumental: true,
      refetchLyrics: false,
      status: 'queued',
      progress: 0,
      message: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    await handle.ctx.pipelineRepo.updateReplacementJob(rep.id, {
      status: 'separating',
      progress: 50,
    });
    const cancelRepRes = await request(httpServer)
      .delete(`/api/replacement-jobs/${rep.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(cancelRepRes.body).toMatchObject({
      ok: true,
      status: 'cancelling',
      cancellationRequested: true,
      cancelled: false,
    });

    // Late non-terminal/completed overwrite on 'cancelling' MUST be rejected
    expect(
      await handle.ctx.pipelineRepo.updateReplacementJob(rep.id, { status: 'finalising', progress: 85 }),
    ).toBeNull();
    expect(
      await handle.ctx.pipelineRepo.updateReplacementJob(rep.id, { status: 'completed', progress: 100 }),
    ).toBeNull();

    // Transition to terminal 'cancelled' succeeds; subsequent completed/cancel returns null / 409
    expect(
      (await handle.ctx.pipelineRepo.updateReplacementJob(rep.id, { status: 'cancelled', progress: 0 }))?.status,
    ).toBe('cancelled');
    expect(
      await handle.ctx.pipelineRepo.updateReplacementJob(rep.id, { status: 'completed', progress: 100 }),
    ).toBeNull();

    await request(httpServer)
      .delete(`/api/replacement-jobs/${rep.id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(409);
  });

  it('7) Pre-commit cancellation check in processReplaceAudioJob and processReplaceInstrumentalJob blocks commitActivation and rolls back cleanly', async () => {
    for (const mode of ['replace_audio', 'replace_instrumental'] as const) {
      const dummyEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input, init) => {
        const url = String(input);
        if (url.endsWith('/health')) {
          return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body || '{}'));
        await fs.mkdir(path.dirname(body.output_instrumental_path), { recursive: true });
        await fs.copyFile(resolveSampleMp3(), body.output_instrumental_path);
        return new Response(
          JSON.stringify({ ok: true, instrumental_mp3_path: body.output_instrumental_path }),
          { status: 200 },
        );
      });

      const h = await makeHarness(`precommit-${mode}`, dummyEngine);
      const artistDir = path.join(h.libDir, 'SZA');
      await fs.mkdir(artistDir, { recursive: true });
      const origPath = path.join(artistDir, 'SZA - Snooze.mp3');
      await fs.copyFile(h.sample, origPath);
      const song = await h.catalogService.importAudioFile(h.library.id, origPath, {
        title: 'Snooze',
        artist: 'SZA',
      });
      await h.mediaStorage.stageAndActivate({
        songId: song.id,
        variant: 'original',
        sourceFilePath: origPath,
      });

      const repNow = new Date();
      const rep = await h.pipelineRepo.createReplacementJob({
        id: `rep_${mode}_precommit_${Date.now()}`,
        songId: song.id,
        type: mode,
        youtubeUrl: mode === 'replace_audio' ? 'https://www.youtube.com/watch?v=good1234567' : null,
        reSeparateInstrumental: true,
        refetchLyrics: false,
        status: 'queued',
        progress: 0,
        message: null,
        error: null,
        createdAt: repNow,
        updatedAt: repNow,
      });

      const commitSpy = vi.spyOn(h.mediaStorage, 'commitActivation');
      const origStageAndActivate = h.mediaStorage.stageAndActivate.bind(h.mediaStorage);
      vi.spyOn(h.mediaStorage, 'stageAndActivate').mockImplementation(async (params) => {
        const res = await origStageAndActivate(params);
        // Simulate cancellation landing RIGHT after stageAndActivate, immediately before commitActivation!
        await h.pipelineRepo.cancelReplacementJob(rep.id);
        return res;
      });

      if (mode === 'replace_audio') {
        await h.processor.processReplaceAudioJob(rep.id, { attemptNumber: 1 });
      } else {
        await h.processor.processReplaceInstrumentalJob(rep.id, { attemptNumber: 1 });
      }

      expect(commitSpy).not.toHaveBeenCalled();
      const updatedRep = await h.pipelineRepo.findReplacementJob(rep.id);
      expect(updatedRep?.status).toBe('cancelled');
      const restoredSong = await h.catalogRepo.findSongById(song.id);
      expect(restoredSong?.activeAssetVersion).toBe(1);
    }
  });

  it('8) Stale retry attempt isolation gives each attempt a distinct operationId', async () => {
    const seenRequestIds: string[] = [];
    const engine = new AudioEngineClient('http://audio.local:8000', 5000, async (input, init) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      if (url.endsWith('/separate')) {
        seenRequestIds.push(body.request_id);
        await fs.mkdir(path.dirname(body.output_instrumental_path), { recursive: true });
        await fs.copyFile(resolveSampleMp3(), body.output_instrumental_path);
        return new Response(
          JSON.stringify({ ok: true, instrumental_mp3_path: body.output_instrumental_path }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const h = await makeHarness('attempt-isolation', engine);
    const repNow = new Date();
    const rep = await h.pipelineRepo.createReplacementJob({
      id: 'rep_attempt_isolation_1',
      songId: 1,
      type: 'replace_instrumental',
      youtubeUrl: null,
      reSeparateInstrumental: true,
      refetchLyrics: false,
      status: 'queued',
      progress: 0,
      message: null,
      error: null,
      createdAt: repNow,
      updatedAt: repNow,
    });
    const fakeProcessor = {
      processTrackJob: vi.fn(async () => {}),
      processReplaceAudioJob: vi.fn(async () => {}),
      processReplaceInstrumentalJob: vi.fn(async (id: string, opts?: { attemptNumber?: number }) => {
        await engine.separateInstrumental({
          inputPath: h.sample,
          outputInstrumentalPath: path.join(h.downloadsDir, `att-${opts?.attemptNumber}.mp3`),
          requestId: `rep-inst-${id}-att-${opts?.attemptNumber ?? 1}`,
        });
      }),
    };

    await dispatchDownloadWorkerJob(fakeProcessor, {
      name: 'replace-instrumental',
      data: { replacementJobId: rep.id },
      attemptsMade: 0,
    });
    await dispatchDownloadWorkerJob(fakeProcessor, {
      name: 'replace-instrumental',
      data: { replacementJobId: rep.id },
      attemptsMade: 1,
    });

    expect(seenRequestIds).toHaveLength(2);
    expect(seenRequestIds[0]).not.toBe(seenRequestIds[1]);
    expect(seenRequestIds[0]).toContain('att-1');
    expect(seenRequestIds[1]).toContain('att-2');
  });

  it('9) yimsta-separation worker (processSeparationWorkerJob) propagates cancel to /cancel and finalizes cancelling track', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-sep-worker-cancel-'));
    tempDirs.push(tmpRoot);

    const store = new InMemoryYimstaStore();
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const pipelineService = new PipelineService(pipelineRepo);
    const created = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [{ title: 'Sep Worker Song', artist: 'Artist', youtubeUrl: 'https://www.youtube.com/watch?v=good1234567' }],
      },
    });
    const track = created.tracks[0];
    await pipelineRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: track.id,
      status: 'processing',
      outboxEvent: {
        eventId: 'ev-sep-proc',
        eventType: 'download.track.processing',
        aggregateType: 'download_track',
        aggregateId: track.id,
        aggregateVersion: 2,
        occurredAt: new Date().toISOString(),
        traceId: created.job.id,
        payload: {},
      },
    });

    let sepReqId = '';
    let cancelledReqId = '';
    let releaseGpu = false;
    let resolveSeparate!: (r: Response) => void;

    const engine = new AudioEngineClient('http://audio.local:8000', 5000, async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      if (url.endsWith('/separate')) {
        sepReqId = body.request_id;
        return new Promise<Response>((r) => {
          resolveSeparate = r;
        });
      }
      if (url.endsWith('/cancel')) {
        cancelledReqId = body.operation_id;
        return new Response(
          JSON.stringify({ ok: true, operation_id: cancelledReqId, cancelled: true, confirmed: true, status: 'cancelled' }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const jobPromise = processSeparationWorkerJob({
      job: {
        id: 'sep-job-1',
        name: 'separate-instrumental',
        data: {
          trackJobId: track.id,
          inputPath: '/tmp/in.mp3',
          outputInstrumentalPath: '/tmp/out.mp3',
        },
        attemptsMade: 0,
      },
      audioEngine: engine,
      withGpuLock: async (fn, options) => {
        try {
          return await fn(options?.signal ?? new AbortController().signal);
        } finally {
          releaseGpu = true;
        }
      },
      pipelineRepo,
      pollIntervalMs: 30,
    });

    await vi.waitFor(() => {
      expect(sepReqId).toBeTruthy();
    });

    expect(await pipelineRepo.cancelDownloadJob(created.job.id)).toBe(true);
    expect((await pipelineRepo.findDownloadJob(created.job.id))?.tracks[0].status).toBe('cancelling');

    await vi.waitFor(() => {
      expect(cancelledReqId).toBe(sepReqId);
    });
    resolveSeparate(new Response(JSON.stringify({ ok: false, cancelled: true, code: 'OPERATION_CANCELLED' }), { status: 409 }));

    await expect(jobPromise).resolves.toBeNull();
    expect(releaseGpu).toBe(true);
    expect((await pipelineRepo.findDownloadJob(created.job.id))?.job.status).toBe('cancelled');
    expect((await pipelineRepo.findDownloadJob(created.job.id))?.tracks[0].status).toBe('cancelled');
  });

  it('10) separation queue worker returns only a verified instrumental output path', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-separation-result-'));
    tempDirs.push(tmpRoot);
    const outputPath = path.join(tmpRoot, 'instrumental.mp3');
    const samplePath = resolveSampleMp3();
    const engine = new AudioEngineClient('http://audio.local:8000', 5000, async (input, init) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      if (url.endsWith('/separate')) {
        const body = JSON.parse(String(init?.body || '{}'));
        await fs.copyFile(samplePath, body.output_instrumental_path);
        return new Response(JSON.stringify({
          ok: true,
          instrumental_mp3_path: body.output_instrumental_path,
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    const result = await processSeparationWorkerJob({
      job: {
        id: 'sep-result-1',
        name: 'separate-instrumental',
        data: {
          trackJobId: 'track-separation-result-1',
          inputPath: samplePath,
          outputInstrumentalPath: outputPath,
          requestId: 'sep-result-request-1',
        },
      },
      audioEngine: engine,
      withGpuLock: async (fn, options) => fn(options?.signal ?? new AbortController().signal),
    });
    expect(result).toBe(outputPath);
    expect(await fs.readFile(outputPath)).toHaveLength((await fs.readFile(samplePath)).length);
  });

  it('11) production processor delegates instrumental separation to the queue port', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-separation-producer-route-'));
    tempDirs.push(tmpRoot);
    const engineFetch = vi.fn(async () => new Response('{}', { status: 404 }));
    const engine = new AudioEngineClient('http://audio.local:8000', 5000, engineFetch as typeof fetch);
    const h = await makeHarness('separation-queue-route', engine);
    const outputPath = path.join(tmpRoot, 'queued-instrumental.mp3');
    const separate = vi.fn(async () => {
      await fs.copyFile(h.sample, outputPath);
      return outputPath;
    });
    (h.processor as any).deps.separationQueue = { separate };

    const result = await (h.processor as any).runInstrumentalSeparation({
      trackJobId: 'track-queue-route',
      inputPath: h.sample,
      outputInstrumentalPath: outputPath,
      requestId: 'track-queue-route-attempt-1',
      title: 'Snooze',
      artist: 'SZA',
    });

    expect(result).toBe(outputPath);
    expect(separate).toHaveBeenCalledWith(expect.objectContaining({
      trackJobId: 'track-queue-route',
      requestId: 'track-queue-route-attempt-1',
    }));
    expect(engineFetch).not.toHaveBeenCalled();
  });

  it('12) separation worker rejects jobs without a durable parent identity', async () => {
    const engine = new AudioEngineClient('http://audio.local:8000', 5000, vi.fn() as typeof fetch);
    await expect(processSeparationWorkerJob({
      job: {
        id: 'sep-orphan',
        name: 'separate-instrumental',
        data: {
          inputPath: '/tmp/input.mp3',
          outputInstrumentalPath: '/tmp/output.mp3',
        },
      },
      audioEngine: engine,
      withGpuLock: async (fn, options) => fn(options?.signal ?? new AbortController().signal),
    })).rejects.toThrow(/parent download or replacement job id/);
  });

  it('13) stale separation work stops without changing an already failed parent job', async () => {
    const findDownloadTrackJob = vi.fn(async () => ({
      track: { status: 'failed' },
      job: { status: 'failed' },
    }));
    const finalizeCancelledDownloadTrack = vi.fn(async () => null);
    const pipelineRepo = {
      findDownloadTrackJob,
      finalizeCancelledDownloadTrack,
    };
    const engineFetch = vi.fn(async () => new Response('{}', { status: 404 }));
    const engine = new AudioEngineClient('http://audio.local:8000', 5000, engineFetch as typeof fetch);
    const withGpuLock = vi.fn(async (fn: (signal: AbortSignal) => Promise<unknown>) =>
      fn(new AbortController().signal),
    );

    await expect(processSeparationWorkerJob({
      job: {
        id: 'sep-stale-parent',
        name: 'separate-instrumental',
        data: {
          trackJobId: 'track-already-failed',
          inputPath: '/tmp/input.mp3',
          outputInstrumentalPath: '/tmp/output.mp3',
        },
      },
      audioEngine: engine,
      withGpuLock: withGpuLock as any,
      pipelineRepo: pipelineRepo as any,
    })).resolves.toBeNull();

    expect(engineFetch).not.toHaveBeenCalled();
    expect(withGpuLock).not.toHaveBeenCalled();
    expect(finalizeCancelledDownloadTrack).not.toHaveBeenCalled();
  });

  it('14) stale replacement separation stops after its parent leaves separating state', async () => {
    const findReplacementJob = vi.fn(async () => ({ status: 'completed' }));
    const updateReplacementJob = vi.fn(async () => null);
    const pipelineRepo = { findReplacementJob, updateReplacementJob };
    const engineFetch = vi.fn(async () => new Response('{}', { status: 404 }));
    const engine = new AudioEngineClient('http://audio.local:8000', 5000, engineFetch as typeof fetch);
    const withGpuLock = vi.fn(async (fn: (signal: AbortSignal) => Promise<unknown>) =>
      fn(new AbortController().signal),
    );
    const shutdownController = new AbortController();
    shutdownController.abort();

    await expect(processSeparationWorkerJob({
      job: {
        id: 'sep-stale-replacement',
        name: 'separate-instrumental',
        data: {
          replacementJobId: 'replacement-already-completed',
          inputPath: '/tmp/input.mp3',
          outputInstrumentalPath: '/tmp/output.mp3',
        },
      },
      audioEngine: engine,
      withGpuLock: withGpuLock as any,
      pipelineRepo: pipelineRepo as any,
      signal: shutdownController.signal,
    })).resolves.toBeNull();

    expect(engineFetch).not.toHaveBeenCalled();
    expect(withGpuLock).not.toHaveBeenCalled();
    expect(updateReplacementJob).not.toHaveBeenCalled();
  });

  it('15) YtDlpTrackExecutor terminates spawned child and descendant process group on abort', async () => {
    if (process.platform === 'win32') return;

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-ytdlp-pg-'));
    tempDirs.push(tmpRoot);
    const pidFile = path.join(tmpRoot, 'pids.txt');
    const scriptPath = path.join(tmpRoot, 'fake-ytdlp.cjs');
    const outPath = path.join(tmpRoot, 'out.mp3');

    await fs.writeFile(
      scriptPath,
      `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + ',' + grand.pid);
setInterval(() => {}, 1000);
`,
    );

    const executor = new YtDlpTrackExecutor(process.execPath, false, 1, 50, [scriptPath], 200);
    const ac = new AbortController();

    const dlPromise = executor.downloadAudio({
      track: {
        id: 't-pg-1',
        downloadJobId: 'j-pg-1',
        title: 'Test',
        artist: 'Artist',
        album: null,
        duration: 180,
        spotifyUrl: null,
        youtubeUrl: 'https://www.youtube.com/watch?v=good1234567',
        artworkUrl: null,
        status: 'downloading',
        songId: null,
        sessionId: null,
        queueItemId: null,
        error: null,
        aggregateVersion: 2,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      targetAudioPath: outPath,
      signal: ac.signal,
    });

    const pidRaw = await waitForFileContent(pidFile);
    const [childPid, grandPid] = pidRaw.split(',').map((n) => Number.parseInt(n, 10));
    expect(isPidAlive(childPid)).toBe(true);
    expect(isPidAlive(grandPid)).toBe(true);

    ac.abort();
    await expect(dlPromise).rejects.toThrow('Download aborted');

    await new Promise((r) => setTimeout(r, 100));
    expect(isPidAlive(childPid)).toBe(false);
    expect(isPidAlive(grandPid)).toBe(false);
  });
});
