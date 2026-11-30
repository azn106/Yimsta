import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@yimsta/config';
import { createOutboxEnvelope, InMemoryYimstaStore } from '@yimsta/db';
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
import { AudioEngineClient } from '../../apps/worker/src/audio-engine-client.js';
import { TrackPipelineProcessor } from '../../apps/worker/src/download-processor.js';
import { reEnqueueQueuedJobs } from '../../apps/worker/src/main.js';

function resolveSampleMp3ForTest(): string {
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

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected yimsta_token Set-Cookie header');
  return decodeURIComponent(match[1]);
}

describe('RM2 Download Enqueue Lifecycle & Live Dispatch Recovery', () => {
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

  async function createAppWithMockBullMq(opts?: {
    enqueueBehavior?: (trackJobId: string, queueJobs: Map<string, string>) => Promise<void>;
    enableBackgroundLoops?: boolean;
  }) {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm2-dl-'));
    tempDirs.push(tmpRoot);
    const libDir = path.join(tmpRoot, 'library');
    const dataDir = path.join(tmpRoot, 'data');
    await fs.mkdir(libDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(libDir, 'Fixture - Track.mp3'), Buffer.from('FAKE_MP3'));
    await fs.writeFile(path.join(libDir, 'Fixture - Track.lrc'), '[00:01.00] Line 1\n');

    const queueJobs = new Map<string, string>();
    const enqueueCalls: string[] = [];

    const handle = await createYimstaNestApp({
      mode: 'memory',
      mediaLibraryRoot: tmpRoot,
      redisUnavailable: true,
      enableBackgroundLoops: opts?.enableBackgroundLoops ?? false,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATA_DIR: dataDir,
        PREVIEW_DATA_DIR: path.join(tmpRoot, 'preview'),
        JWT_SECRET: 'rm2-dl-user-secret-32-chars-minimum',
        GUEST_JWT_SECRET: 'rm2-dl-guest-secret-32-chars-minimum',
        PREVIEW_MODE: 'false',
        AUTO_REGISTER_SAMPLE_LIBRARY: 'false',
        OUTBOX_DISPATCH_INTERVAL_MS: '100',
      },
      queuePort: {
        async enqueueDownloadTrack(trackJobId: string) {
          enqueueCalls.push(trackJobId);
          if (opts?.enqueueBehavior) {
            await opts.enqueueBehavior(trackJobId, queueJobs);
            return;
          }
          queueJobs.set(trackJobId, trackJobId);
        },
        async hasDownloadTrackJob(trackJobId: string) {
          return queueJobs.has(trackJobId);
        },
        enqueueReplacement: vi.fn(async () => {}),
      },
    });
    handles.push(handle);

    await handle.app.listen(0);
    const httpServer = handle.app.getHttpServer();
    const addr = httpServer.address() as AddressInfo;
    expect(addr.port).toBeGreaterThan(0);

    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'dlhost',
        password: 'password123',
        libraryName: 'DL Lib',
        libraryPath: libDir,
      })
      .expect(201);
    const hostToken = extractAuthCookieToken(setupRes.headers['set-cookie']);

    const roomRes = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostToken}`)
      .send({ name: 'Recovery Room' })
      .expect(201);

    return {
      tmpRoot,
      handle,
      httpServer,
      hostToken,
      sessionId: roomRes.body.session.id as string,
      roomCode: roomRes.body.session.roomCode as string,
      queueJobs,
      enqueueCalls,
    };
  }

  it('1) Pre-commit DB failure leaves 0 DB jobs, tracks, outbox events, placeholders, or BullMQ jobs', async () => {
    const store = new InMemoryYimstaStore();
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const enqueueSpy = vi.fn(async () => {});
    const svc = new PipelineService(pipelineRepo, undefined, {
      enqueueDownloadTrack: enqueueSpy,
      hasDownloadTrackJob: async () => false,
      enqueueReplacement: vi.fn(async () => {}),
    });

    vi.spyOn(pipelineRepo, 'createDownloadJobWithTracksAndOutbox').mockRejectedValueOnce(
      new Error('PG disk full'),
    );

    await expect(
      svc.createDownloadJob({
        userId: 1,
        defaultLibraryId: 1,
        request: {
          libraryId: 1,
          tracks: [
            {
              title: 'Will Fail',
              artist: 'Artist',
              youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
              sessionId: 'sess-1',
            },
          ],
        },
      }),
    ).rejects.toThrow('PG disk full');

    expect(store.data.downloadJobs).toHaveLength(0);
    expect(store.data.downloadTrackJobs).toHaveLength(0);
    expect(store.data.outboxEvents).toHaveLength(0);
    expect(store.data.queueItems).toHaveLength(0);
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it('2-3-4-6) Preserves committed DB records & placeholder on post-commit BullMQ failure/timeout and recovers live without restart or duplicates', async () => {
    let failInitialDispatch = true;
    const { handle, httpServer, hostToken, sessionId, queueJobs, enqueueCalls } =
      await createAppWithMockBullMq({
        enableBackgroundLoops: false,
        enqueueBehavior: async (trackJobId, jobs) => {
          if (failInitialDispatch) {
            throw new Error('Redis ECONNREFUSED');
          }
          jobs.set(trackJobId, trackJobId);
        },
      });

    // Enqueue succeeds cleanly (201) and commits DB + placeholder despite BullMQ error
    const enqueueRes = await request(httpServer)
      .post(`/api/karaoke/sessions/${sessionId}/queue`)
      .set('Authorization', `Bearer ${hostToken}`)
      .send({
        title: 'Resilient Song',
        artist: 'Recovery Artist',
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      })
      .expect(201);

    const downloadJobId: string = enqueueRes.body.downloadJobId;
    expect(downloadJobId).toBeTruthy();

    const committed = await handle.ctx.pipelineRepo.findDownloadJob(downloadJobId);
    expect(committed).not.toBeNull();
    expect(committed!.tracks).toHaveLength(1);
    const trackId = committed!.tracks[0].id;
    expect(queueJobs.size).toBe(0);
    expect(enqueueCalls).toEqual([trackId]);
    expect(enqueueRes.body.state.queue).toHaveLength(1);
    expect(enqueueRes.body.state.queue[0].downloadJobId).toBe(downloadJobId);
    expect(handle.ctx.memoryStore!.data.outboxEvents).toHaveLength(1);

    // Outbox attempt while BullMQ is still down keeps event pending & scheduled for retry
    const retryTick = await handle.dispatchOutboxOnce();
    expect(retryTick.retried).toBe(1);
    expect(retryTick.published).toBe(0);
    expect(queueJobs.size).toBe(0);

    // Clear retry backoff window & restore BullMQ connectivity -> live recovery dispatches exact trackId!
    handle.ctx.memoryStore!.data.outboxEvents[0].nextAttemptAt = new Date(0);
    failInitialDispatch = false;

    const recoveredTick = await handle.dispatchOutboxOnce();
    expect(recoveredTick.published).toBe(1);
    expect(queueJobs.get(trackId)).toBe(trackId);
    expect(enqueueCalls).toEqual([trackId, trackId, trackId]);

    // Subsequent outbox/pipeline recovery check sees hasDownloadTrackJob=true -> zero duplicates!
    const ensureAgain = await handle.ctx.pipelineService.ensureDownloadTrackDispatched({
      downloadJobId,
      trackJobId: trackId,
    });
    expect(ensureAgain).toBe('already_queued');
    expect(enqueueCalls).toHaveLength(3);

    // Scenario 4: Timeout after BullMQ already accepted job -> safe retry produces zero duplicates
    const timeoutJobs = new Map<string, string>();
    const timeoutCalls: string[] = [];
    const timeoutService = new PipelineService(handle.ctx.pipelineRepo, undefined, {
      async enqueueDownloadTrack(id: string) {
        timeoutCalls.push(id);
        timeoutJobs.set(id, id);
        throw new Error('ETIMEDOUT waiting for Redis ACK');
      },
      async hasDownloadTrackJob(id: string) {
        return timeoutJobs.has(id);
      },
      enqueueReplacement: vi.fn(async () => {}),
    });
    const createdTimeout = await timeoutService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'Timed Out Song',
            artist: 'Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    });
    expect(timeoutJobs.has(createdTimeout.tracks[0].id)).toBe(true);
    const afterTimeoutRetry = await timeoutService.ensureDownloadTrackDispatched({
      downloadJobId: createdTimeout.job.id,
      trackJobId: createdTimeout.tracks[0].id,
    });
    expect(afterTimeoutRetry).toBe('already_queued');
    expect(timeoutCalls).toHaveLength(1);
  });

  it('5-6) Recovers partial multi-track dispatch only for undispatched tracks & runs live loop recovery without restart', async () => {
    const store = new InMemoryYimstaStore();
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const bullMqJobs = new Map<string, string>();
    const enqueueCalls: string[] = [];
    let failTrack2 = true;

    const svc = new PipelineService(pipelineRepo, undefined, {
      async enqueueDownloadTrack(trackJobId: string) {
        enqueueCalls.push(trackJobId);
        if (failTrack2 && trackJobId === t2Id) {
          throw new Error('Transient BullMQ blip on t2');
        }
        bullMqJobs.set(trackJobId, trackJobId);
      },
      async hasDownloadTrackJob(trackJobId: string) {
        return bullMqJobs.has(trackJobId);
      },
      enqueueReplacement: vi.fn(async () => {}),
    });

    const { job, tracks } = await svc.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          { title: 'T1', artist: 'A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
          { title: 'T2', artist: 'A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
          { title: 'T3', artist: 'A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        ],
      },
    });
    const [t1Id, t2Id, t3Id] = tracks.map((t) => t.id);

    const dispatchRes = await svc.dispatchDownloadTracks(tracks);
    expect(dispatchRes.dispatchedTrackIds).toEqual([t1Id, t3Id]);
    expect(dispatchRes.failedTracks).toEqual([
      { trackJobId: t2Id, error: 'Transient BullMQ blip on t2' },
    ]);
    expect(Array.from(bullMqJobs.keys()).sort()).toEqual([t1Id, t3Id].sort());

    // Live recovery (after transient outage clears) dispatches ONLY t2Id
    failTrack2 = false;
    enqueueCalls.length = 0;

    const recovered = await reEnqueueQueuedJobs({
      pipelineRepo: pipelineRepo as any,
      downloadQueue: {
        getJob: async (id: string) => (bullMqJobs.has(id) ? ({ id } as any) : undefined),
        add: async (_name: string, data: any) => {
          enqueueCalls.push(String(data.trackJobId));
          bullMqJobs.set(String(data.trackJobId), String(data.trackJobId));
          return { id: String(data.trackJobId) } as any;
        },
      },
    });
    expect(recovered.reEnqueuedTracks).toBe(1);
    expect(enqueueCalls).toEqual([t2Id]);
    expect(job.totalTracks).toBe(3);
  });

  it('6b) Live API background outbox loop dispatches queued download automatically without restart', async () => {
    const { handle, httpServer, hostToken, sessionId, queueJobs } =
      await createAppWithMockBullMq({
        enableBackgroundLoops: true,
      });

    // Pre-create a committed download job + placeholder where initial dispatch was missed
    const { job, tracks } = await handle.ctx.pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'AutoRecovered',
            artist: 'Loop Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            sessionId,
          },
        ],
      },
    });
    const users = await handle.ctx.usersRepo.findByUsername('dlhost');
    await handle.ctx.sessionCoordinator.enqueueDownloadPlaceholder({
      sessionId,
      input: {
        title: 'AutoRecovered',
        artist: 'Loop Artist',
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      },
      downloadJobId: job.id,
      actor: { kind: 'user', userId: users!.id, userRole: 'user', username: 'dlhost' },
    });

    expect(queueJobs.size).toBe(0);

    // Wait briefly for the live outboxTimer background loop to recover and dispatch automatically
    await vi.waitFor(
      () => {
        expect(queueJobs.has(tracks[0].id)).toBe(true);
      },
      { timeout: 2_000, interval: 25 },
    );

    const stateRes = await request(httpServer)
      .get(`/api/karaoke/sessions/${sessionId}/state`)
      .set('Authorization', `Bearer ${hostToken}`)
      .expect(200);
    expect(stateRes.body.state.queue[0].downloadStatus).toBe('queued');
  });

  it('7-8-9) Worker processTrackJob ignores ready/failed/cancelled/downloading/processing, and terminal jobs never re-enqueue', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm2-worker-idem-'));
    tempDirs.push(tmpRoot);

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const mediaRepo = new InMemoryMediaAssetRepository(store);
    const mediaStorage = new MediaAssetStorage(
      path.join(tmpRoot, 'media'),
      path.join(tmpRoot, 'staging'),
      mediaRepo,
    );
    const lib = await catalogRepo.createLibrary('Main', path.join(tmpRoot, 'lib'));
    const execSpy = vi.fn(async () => {});

    const processor = new TrackPipelineProcessor({
      pipelineRepo,
      catalogRepo,
      catalogService: {} as any,
      mediaStorage,
      lyricsService: new LyricsService([], path.join(tmpRoot, 'mxm.txt')),
      audioEngine: {} as any,
      executor: { downloadAudio: execSpy } as any,
      downloadsDir: path.join(tmpRoot, 'downloads'),
      defaultLibraryId: lib.id,
      logger: { info: () => {}, warn: () => {}, error: () => {} } as any,
    });

    const bullMqJobs = new Map<string, string>();
    const enqueueCalls: string[] = [];
    const pipelineService = new PipelineService(pipelineRepo, undefined, {
      enqueueDownloadTrack: async (id) => {
        enqueueCalls.push(id);
        bullMqJobs.set(id, id);
      },
      hasDownloadTrackJob: async (id) => bullMqJobs.has(id),
      enqueueReplacement: async () => {},
    });

    for (const terminalStatus of ['ready', 'failed', 'cancelled', 'downloading', 'processing'] as const) {
      const created = await pipelineService.createDownloadJob({
        userId: 1,
        defaultLibraryId: lib.id,
        deferQueueDispatch: true,
        request: {
          libraryId: lib.id,
          tracks: [
            {
              title: `Track-${terminalStatus}`,
              artist: 'Artist',
              youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            },
          ],
        },
      });
      const track = created.tracks[0];
      store.data.downloadTrackJobs.find((t) => t.id === track.id)!.status = terminalStatus;
      store.data.downloadJobs.find((j) => j.id === created.job.id)!.status = terminalStatus;

      // Worker processTrackJob refuses to re-process any non-queued track
      await processor.processTrackJob(track.id);
      expect(execSpy).not.toHaveBeenCalled();

      // Outbox ensureDownloadTrackDispatched skips terminal/active non-queued tracks
      const ensured = await pipelineService.ensureDownloadTrackDispatched({
        downloadJobId: created.job.id,
        trackJobId: track.id,
      });
      expect(ensured).toBe('skipped');
    }

    // reEnqueueQueuedJobs skips completed, failed, cancelled, downloading, processing tracks
    const rec = await reEnqueueQueuedJobs({
      pipelineRepo: pipelineRepo as any,
      downloadQueue: {
        getJob: async () => undefined,
        add: async (_n, data: any) => {
          enqueueCalls.push(String(data.trackJobId));
          return {} as any;
        },
      },
    });
    expect(rec.reEnqueuedTracks).toBe(0);
    expect(enqueueCalls).toHaveLength(0);
  });

  it('10-11) Skips closed-room outbox dispatch, defers mid-flight placeholder window, and blocks concurrent cancel/retry resurrection', async () => {
    const { handle, httpServer, hostToken, sessionId, queueJobs, enqueueCalls } =
      await createAppWithMockBullMq();

    // Inject a synthetic un-dispatched job for a room whose placeholder has NOT yet committed (<5s old)
    const { job: pendingJob, tracks: pendingTracks } =
      await handle.ctx.pipelineService.createDownloadJob({
        userId: 1,
        defaultLibraryId: 1,
        deferQueueDispatch: true,
        request: {
          libraryId: 1,
          tracks: [
            {
              title: 'MidFlight Pending',
              artist: 'Artist',
              youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
              sessionId,
            },
          ],
        },
      });

    // While placeholder does not exist yet (<5s), outbox defers cleanly via retry without calling BullMQ
    const deferred = await handle.dispatchOutboxOnce();
    expect(deferred.retried).toBe(1);
    expect(enqueueCalls).toHaveLength(0);
    expect(queueJobs.size).toBe(0);

    // Close the room before retry -> next outbox pass skips BullMQ dispatch cleanly with 0 orphans!
    await request(httpServer)
      .post(`/api/karaoke/sessions/${sessionId}/close`)
      .set('Authorization', `Bearer ${hostToken}`)
      .expect(200);

    const outboxEv = handle.ctx.memoryStore!.data.outboxEvents.find(
      (e) => e.aggregateId === pendingTracks[0].id,
    )!;
    outboxEv.nextAttemptAt = new Date(0);
    await handle.dispatchOutboxOnce();
    expect(enqueueCalls).toHaveLength(0);
    expect(queueJobs.size).toBe(0);
    expect(pendingJob.id).toBeTruthy();

    // Scenario 11: Concurrent cancelDownloadJob during in-flight hasDownloadTrackJob / getJob lookup
    const raceStore = new InMemoryYimstaStore();
    const raceRepo = new InMemoryPipelineRepository(raceStore);
    const raceEnqueues: string[] = [];
    let raceJobId = '';

    const raceService = new PipelineService(raceRepo, undefined, {
      enqueueDownloadTrack: async (id) => {
        raceEnqueues.push(id);
      },
      hasDownloadTrackJob: async () => {
        // Cancel happens mid-flight right as recovery checks BullMQ
        await raceRepo.cancelDownloadJob(raceJobId);
        return false;
      },
      enqueueReplacement: async () => {},
    });

    const raceCreated = await raceService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'Cancelled Mid Recovery',
            artist: 'Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    });
    raceJobId = raceCreated.job.id;

    const ensuredAfterCancel = await raceService.ensureDownloadTrackDispatched({
      downloadJobId: raceJobId,
      trackJobId: raceCreated.tracks[0].id,
    });
    expect(ensuredAfterCancel).toBe('skipped');
    expect(raceEnqueues).toHaveLength(0);

    // Same cancel race protection inside worker reEnqueueQueuedJobs
    const workerCancelStore = new InMemoryYimstaStore();
    const workerCancelRepo = new InMemoryPipelineRepository(workerCancelStore);
    const workerService = new PipelineService(workerCancelRepo);
    const wc = await workerService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'Worker Cancel Race',
            artist: 'Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    });
    const workerEnqueues: string[] = [];
    const wcRes = await reEnqueueQueuedJobs({
      pipelineRepo: workerCancelRepo as any,
      downloadQueue: {
        getJob: async () => {
          await workerCancelRepo.cancelDownloadJob(wc.job.id);
          return undefined;
        },
        add: async (_n, data: any) => {
          workerEnqueues.push(String(data.trackJobId));
          return {} as any;
        },
      },
    });
    expect(wcRes.reEnqueuedTracks).toBe(0);
    expect(workerEnqueues).toHaveLength(0);
    expect((await workerCancelRepo.findDownloadJob(wc.job.id))?.job.status).toBe('cancelled');
    expect(createOutboxEnvelope).toBeDefined();
  });

  it('12) Fix A repository invariants: rejects cancelled track/parent transitions, preserves normal/multi-track transitions, and rolls back on outbox failure', async () => {
    const store = new InMemoryYimstaStore();
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const pipelineService = new PipelineService(pipelineRepo);

    // 1. Cancelled track rejects downloading, processing, ready, failed
    for (const targetStatus of ['downloading', 'processing', 'ready', 'failed'] as const) {
      const created = await pipelineService.createDownloadJob({
        userId: 1,
        defaultLibraryId: 1,
        deferQueueDispatch: true,
        request: {
          libraryId: 1,
          tracks: [
            {
              title: `Cancelled-${targetStatus}`,
              artist: 'Artist',
              youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            },
          ],
        },
      });
      const track = created.tracks[0];
      expect(await pipelineRepo.cancelDownloadJob(created.job.id)).toBe(true);
      const eventsBefore = store.data.outboxEvents.filter((e) => e.aggregateId === track.id).length;

      const updated = await pipelineRepo.updateDownloadTrackStatusWithOutbox({
        trackJobId: track.id,
        status: targetStatus,
        songId: targetStatus === 'ready' ? 42 : null,
        error: targetStatus === 'failed' ? 'boom' : null,
        outboxEvent: createOutboxEnvelope({
          eventId: `ev-cancel-${targetStatus}`,
          eventType:
            targetStatus === 'ready'
              ? 'media.track.ready'
              : (`download.track.${targetStatus}` as any),
          aggregateType: 'download_track',
          aggregateId: track.id,
          aggregateVersion: 2,
          traceId: created.job.id,
          payload: { downloadJobId: created.job.id, trackJobId: track.id, status: targetStatus },
        }),
      });

      expect(updated).toBeNull();
      const after = await pipelineRepo.findDownloadJob(created.job.id);
      expect(after?.job.status).toBe('cancelled');
      expect(after?.tracks[0].status).toBe('cancelled');
      expect(store.data.outboxEvents.filter((e) => e.aggregateId === track.id)).toHaveLength(
        eventsBefore,
      );
    }

    // 2. Cancelled parent job rejects worker update even if child track is queued
    const parentCancelled = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'ParentCancelled',
            artist: 'Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    });
    store.data.downloadJobs.find((j) => j.id === parentCancelled.job.id)!.status = 'cancelled';
    const parentTrackId = parentCancelled.tracks[0].id;
    const rejectedParentRes = await pipelineRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: parentTrackId,
      status: 'downloading',
      outboxEvent: createOutboxEnvelope({
        eventId: 'ev-parent-cancelled',
        eventType: 'download.track.downloading',
        aggregateType: 'download_track',
        aggregateId: parentTrackId,
        aggregateVersion: 2,
        traceId: parentCancelled.job.id,
        payload: {
          downloadJobId: parentCancelled.job.id,
          trackJobId: parentTrackId,
          status: 'downloading',
        },
      }),
    });
    expect(rejectedParentRes).toBeNull();
    expect(
      store.data.outboxEvents.filter((e) => e.aggregateId === parentTrackId).map((e) => e.eventType),
    ).toEqual(['download.track.queued']);

    // 3. Normal transitions + terminal immutability + multi-track independence
    const multi = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          { title: 'M1', artist: 'A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
          { title: 'M2', artist: 'A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        ],
      },
    });
    const [m1, m2] = multi.tracks;

    // 3. Disallowed worker target statuses ('queued', 'cancelled') are rejected
    for (const disallowedTarget of ['queued', 'cancelled'] as const) {
      expect(
        await pipelineRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: m1.id,
          status: disallowedTarget,
          outboxEvent: createOutboxEnvelope({
            eventId: `ev-disallowed-${disallowedTarget}`,
            eventType: 'download.track.downloading',
            aggregateType: 'download_track',
            aggregateId: m1.id,
            aggregateVersion: 2,
            traceId: multi.job.id,
            payload: { downloadJobId: multi.job.id, trackJobId: m1.id, status: disallowedTarget },
          }),
        }),
      ).toBeNull();
    }

    expect(
      (
        await pipelineRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: m1.id,
          status: 'downloading',
          outboxEvent: createOutboxEnvelope({
            eventId: 'ev-m1-2',
            eventType: 'download.track.downloading',
            aggregateType: 'download_track',
            aggregateId: m1.id,
            aggregateVersion: 2,
            traceId: multi.job.id,
            payload: { downloadJobId: multi.job.id, trackJobId: m1.id, status: 'downloading' },
          }),
        })
      )?.status,
    ).toBe('downloading');

    expect(
      (
        await pipelineRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: m1.id,
          status: 'processing',
          outboxEvent: createOutboxEnvelope({
            eventId: 'ev-m1-3',
            eventType: 'download.track.processing',
            aggregateType: 'download_track',
            aggregateId: m1.id,
            aggregateVersion: 3,
            traceId: multi.job.id,
            payload: { downloadJobId: multi.job.id, trackJobId: m1.id, status: 'processing' },
          }),
        })
      )?.status,
    ).toBe('processing');

    expect(
      (
        await pipelineRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: m1.id,
          status: 'ready',
          songId: 101,
          outboxEvent: createOutboxEnvelope({
            eventId: 'ev-m1-4',
            eventType: 'media.track.ready',
            aggregateType: 'download_track',
            aggregateId: m1.id,
            aggregateVersion: 4,
            traceId: multi.job.id,
            payload: { downloadJobId: multi.job.id, trackJobId: m1.id, songId: 101 },
          }),
        })
      )?.status,
    ).toBe('ready');

    // Scenario 1: Track 1 ready while Track 2 remains queued -> parent remains 'queued' (never prematurely terminal)
    const afterM1Ready = await pipelineRepo.findDownloadJob(multi.job.id);
    expect(afterM1Ready?.job.status).toBe('queued');
    expect(afterM1Ready?.job.completedTracks).toBe(1);
    expect(afterM1Ready?.job.failedTracks).toBe(0);

    // Queued sibling m2 remains eligible for live dispatch recovery
    const queuedSiblingJobs = new Map<string, string>();
    const dispatchCheckSvc = new PipelineService(pipelineRepo, undefined, {
      enqueueDownloadTrack: async (id) => {
        queuedSiblingJobs.set(id, id);
      },
      hasDownloadTrackJob: async (id) => queuedSiblingJobs.has(id),
      enqueueReplacement: async () => {},
    });
    expect(
      await dispatchCheckSvc.ensureDownloadTrackDispatched({
        downloadJobId: multi.job.id,
        trackJobId: m2.id,
      }),
    ).toBe('dispatched');
    expect(queuedSiblingJobs.has(m2.id)).toBe(true);

    // Ready track cannot be overwritten to failed or downloading
    expect(
      await pipelineRepo.updateDownloadTrackStatusWithOutbox({
        trackJobId: m1.id,
        status: 'failed',
        error: 'late error',
        outboxEvent: createOutboxEnvelope({
          eventId: 'ev-m1-5',
          eventType: 'download.track.failed',
          aggregateType: 'download_track',
          aggregateId: m1.id,
          aggregateVersion: 5,
          traceId: multi.job.id,
          payload: { downloadJobId: multi.job.id, trackJobId: m1.id, reason: 'late' },
        }),
      }),
    ).toBeNull();

    // Scenario 2: Track 1 ready while Track 2 is downloading -> parent becomes 'downloading'
    expect(
      (
        await pipelineRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: m2.id,
          status: 'downloading',
          outboxEvent: createOutboxEnvelope({
            eventId: 'ev-m2-2',
            eventType: 'download.track.downloading',
            aggregateType: 'download_track',
            aggregateId: m2.id,
            aggregateVersion: 2,
            traceId: multi.job.id,
            payload: { downloadJobId: multi.job.id, trackJobId: m2.id, status: 'downloading' },
          }),
        })
      )?.status,
    ).toBe('downloading');
    expect((await pipelineRepo.findDownloadJob(multi.job.id))?.job.status).toBe('downloading');

    // Scenario 3: Track 1 ready while Track 2 is processing -> parent becomes 'processing'
    expect(
      (
        await pipelineRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: m2.id,
          status: 'processing',
          outboxEvent: createOutboxEnvelope({
            eventId: 'ev-m2-3',
            eventType: 'download.track.processing',
            aggregateType: 'download_track',
            aggregateId: m2.id,
            aggregateVersion: 3,
            traceId: multi.job.id,
            payload: { downloadJobId: multi.job.id, trackJobId: m2.id, status: 'processing' },
          }),
        })
      )?.status,
    ).toBe('processing');
    expect((await pipelineRepo.findDownloadJob(multi.job.id))?.job.status).toBe('processing');

    // 4. Outbox failure rolls back track & job status atomically
    vi.spyOn(store, 'appendOutboxEvent').mockRejectedValueOnce(new Error('Simulated outbox failure'));
    await expect(
      pipelineRepo.updateDownloadTrackStatusWithOutbox({
        trackJobId: m2.id,
        status: 'failed',
        error: 'failing',
        outboxEvent: createOutboxEnvelope({
          eventId: 'ev-m2-4-fail',
          eventType: 'download.track.failed',
          aggregateType: 'download_track',
          aggregateId: m2.id,
          aggregateVersion: 4,
          traceId: multi.job.id,
          payload: { downloadJobId: multi.job.id, trackJobId: m2.id, reason: 'failing' },
        }),
      }),
    ).rejects.toThrow('Simulated outbox failure');

    const m2AfterRollback = await pipelineRepo.findDownloadJob(multi.job.id);
    expect(m2AfterRollback?.tracks.find((t) => t.id === m2.id)?.status).toBe('processing');
    expect(m2AfterRollback?.job.status).toBe('processing');
    expect(m2AfterRollback?.job.failedTracks).toBe(0);

    // Scenario 4: Mixed ready and failed -> parent becomes 'ready' only after all tracks are terminal
    expect(
      (
        await pipelineRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: m2.id,
          status: 'failed',
          error: 'clean failure',
          outboxEvent: createOutboxEnvelope({
            eventId: 'ev-m2-4-ok',
            eventType: 'download.track.failed',
            aggregateType: 'download_track',
            aggregateId: m2.id,
            aggregateVersion: 4,
            traceId: multi.job.id,
            payload: { downloadJobId: multi.job.id, trackJobId: m2.id, reason: 'clean failure' },
          }),
        })
      )?.status,
    ).toBe('failed');
    const finalMulti = await pipelineRepo.findDownloadJob(multi.job.id);
    expect(finalMulti?.job.status).toBe('ready');
    expect(finalMulti?.job.completedTracks).toBe(1);
    expect(finalMulti?.job.failedTracks).toBe(1);

    // Failed track cannot transition back to downloading or ready
    for (const target of ['downloading', 'ready'] as const) {
      expect(
        await pipelineRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: m2.id,
          status: target,
          songId: target === 'ready' ? 202 : null,
          outboxEvent: createOutboxEnvelope({
            eventId: `ev-m2-rev-${target}`,
            eventType: target === 'ready' ? 'media.track.ready' : 'download.track.downloading',
            aggregateType: 'download_track',
            aggregateId: m2.id,
            aggregateVersion: 5,
            traceId: multi.job.id,
            payload: { downloadJobId: multi.job.id, trackJobId: m2.id, status: target },
          }),
        }),
      ).toBeNull();
    }
    expect((await pipelineRepo.findDownloadJob(multi.job.id))?.tracks.find((t) => t.id === m2.id)?.status).toBe('failed');

    // Scenario 5: All tracks failed -> parent remains non-terminal until last track fails, then becomes 'failed'
    const allFail = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          { title: 'F1', artist: 'A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
          { title: 'F2', artist: 'A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        ],
      },
    });
    const [f1, f2] = allFail.tracks;
    await pipelineRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: f1.id,
      status: 'failed',
      error: 'f1 failed',
      outboxEvent: createOutboxEnvelope({
        eventId: 'ev-f1-fail',
        eventType: 'download.track.failed',
        aggregateType: 'download_track',
        aggregateId: f1.id,
        aggregateVersion: 2,
        traceId: allFail.job.id,
        payload: { downloadJobId: allFail.job.id, trackJobId: f1.id, reason: 'f1 failed' },
      }),
    });
    const midAllFail = await pipelineRepo.findDownloadJob(allFail.job.id);
    expect(midAllFail?.job.status).toBe('queued');
    expect(midAllFail?.job.failedTracks).toBe(1);

    await pipelineRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: f2.id,
      status: 'failed',
      error: 'f2 failed',
      outboxEvent: createOutboxEnvelope({
        eventId: 'ev-f2-fail',
        eventType: 'download.track.failed',
        aggregateType: 'download_track',
        aggregateId: f2.id,
        aggregateVersion: 2,
        traceId: allFail.job.id,
        payload: { downloadJobId: allFail.job.id, trackJobId: f2.id, reason: 'f2 failed' },
      }),
    });
    const endAllFail = await pipelineRepo.findDownloadJob(allFail.job.id);
    expect(endAllFail?.job.status).toBe('failed');
    expect(endAllFail?.job.completedTracks).toBe(0);
    expect(endAllFail?.job.failedTracks).toBe(2);
  });

  it('13) Fix A worker race boundaries: cancellation before downloading, processing, ready, failed, and startup reconciliation leaves track cancelled with zero outbox/Redis noise and clean temp files', async () => {
    const samplePath = resolveSampleMp3ForTest();

    async function setupWorkerCase(name: string) {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `yimsta-rm2-fixa-${name}-`));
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
        autoSeparateInstrumental: false,
        autoFetchLyrics: false,
        audioBitrateKbps: 320,
      });
      const catalogRepo = new InMemoryCatalogRepository(store);
      const mediaRepo = new InMemoryMediaAssetRepository(store);
      const pipelineRepo = new InMemoryPipelineRepository(store);
      const catalogService = new CatalogService(catalogRepo, artworkDir);
      const mediaStorage = new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
      const lib = await catalogRepo.createLibrary('FixA Lib', libDir);
      const pipelineService = new PipelineService(pipelineRepo);
      const notifiedEventIds: string[] = [];

      const processor = new TrackPipelineProcessor({
        pipelineRepo,
        catalogRepo,
        catalogService,
        mediaStorage,
        lyricsService: new LyricsService([], path.join(tmpRoot, 'mxm.txt')),
        audioEngine: new AudioEngineClient('http://127.0.0.1:9999'),
        executor: {
          async downloadAudio({ targetAudioPath }) {
            await fs.mkdir(path.dirname(targetAudioPath), { recursive: true });
            await fs.copyFile(samplePath, targetAudioPath);
          },
        },
        downloadsDir,
        defaultLibraryId: lib.id,
        logger: createLogger({ service: `fixa-${name}`, level: 'error' }),
        previewMode: false,
        notifyOutbox: async (_channel, eventId) => {
          notifiedEventIds.push(eventId);
        },
      });

      const created = await pipelineService.createDownloadJob({
        userId: 1,
        defaultLibraryId: lib.id,
        deferQueueDispatch: true,
        request: {
          libraryId: lib.id,
          tracks: [
            {
              title: `Snooze-${name}`,
              artist: 'SZA',
              album: 'SOS',
              duration: 202,
              youtubeUrl: 'https://www.youtube.com/watch?v=good1234567',
            },
          ],
        },
      });

      return {
        store,
        pipelineRepo,
        catalogRepo,
        downloadsDir,
        notifiedEventIds,
        processor,
        jobId: created.job.id,
        trackId: created.tracks[0].id,
      };
    }

    // Boundary 1: Cancel immediately before emitTrackEvent('downloading')
    {
      const c = await setupWorkerCase('before-downloading');
      const origUpdate = c.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(c.pipelineRepo);
      vi.spyOn(c.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(
        async (params) => {
          if (params.status === 'downloading') {
            await c.pipelineRepo.cancelDownloadJob(c.jobId);
          }
          return origUpdate(params);
        },
      );

      await expect(c.processor.processTrackJob(c.trackId)).resolves.toBeUndefined();
      const found = await c.pipelineRepo.findDownloadJob(c.jobId);
      expect(found?.job.status).toBe('cancelled');
      expect(found?.tracks[0].status).toBe('cancelled');
      expect(
        c.store.data.outboxEvents.filter((e) => e.aggregateId === c.trackId).map((e) => e.eventType),
      ).toEqual(['download.track.queued']);
      expect(c.notifiedEventIds).toHaveLength(0);
      expect(await fs.readdir(c.downloadsDir)).toHaveLength(0);
      expect(await c.catalogRepo.listSongs()).toHaveLength(0);
    }

    // Boundary 2: Cancel after download/assertNotCancelled, immediately before emitTrackEvent('processing')
    {
      const c = await setupWorkerCase('before-processing');
      const origUpdate = c.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(c.pipelineRepo);
      vi.spyOn(c.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(
        async (params) => {
          if (params.status === 'processing') {
            await c.pipelineRepo.cancelDownloadJob(c.jobId);
          }
          return origUpdate(params);
        },
      );

      await expect(c.processor.processTrackJob(c.trackId)).resolves.toBeUndefined();
      const found = await c.pipelineRepo.findDownloadJob(c.jobId);
      expect(found?.job.status).toBe('cancelled');
      expect(found?.tracks[0].status).toBe('cancelled');
      expect(
        c.store.data.outboxEvents.filter((e) => e.aggregateId === c.trackId).map((e) => e.eventType),
      ).toEqual(['download.track.queued', 'download.track.downloading']);
      expect(c.notifiedEventIds).toHaveLength(1);
      expect(await fs.readdir(c.downloadsDir)).toHaveLength(0);
      expect(await c.catalogRepo.listSongs()).toHaveLength(0);
    }

    // Boundary 3: Cancel after final assertNotCancelled, immediately before emitTrackEvent('ready')
    {
      const c = await setupWorkerCase('before-ready');
      const origUpdate = c.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(c.pipelineRepo);
      vi.spyOn(c.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(
        async (params) => {
          if (params.status === 'ready') {
            await c.pipelineRepo.cancelDownloadJob(c.jobId);
          }
          return origUpdate(params);
        },
      );

      await expect(c.processor.processTrackJob(c.trackId)).resolves.toBeUndefined();
      const found = await c.pipelineRepo.findDownloadJob(c.jobId);
      expect(found?.job.status).toBe('cancelled');
      expect(found?.tracks[0].status).toBe('cancelled');
      expect(
        c.store.data.outboxEvents.filter((e) => e.aggregateId === c.trackId).map((e) => e.eventType),
      ).toEqual([
        'download.track.queued',
        'download.track.downloading',
        'download.track.processing',
      ]);
      expect(c.notifiedEventIds).toHaveLength(2);
      expect(await fs.readdir(c.downloadsDir)).toHaveLength(0);
    }

    // Boundary 4: Executor fails AND cancellation commits between isTrackCancelled check and emitTrackEvent('failed')
    {
      const c = await setupWorkerCase('before-failed');
      const failingProc = new TrackPipelineProcessor({
        pipelineRepo: c.pipelineRepo,
        catalogRepo: c.catalogRepo,
        catalogService: new CatalogService(c.catalogRepo, c.downloadsDir),
        mediaStorage: new MediaAssetStorage(c.downloadsDir, c.downloadsDir, new InMemoryMediaAssetRepository(c.store)),
        lyricsService: new LyricsService([], path.join(c.downloadsDir, 'mxm.txt')),
        audioEngine: new AudioEngineClient('http://127.0.0.1:9999'),
        executor: {
          async downloadAudio({ targetAudioPath }) {
            await fs.writeFile(targetAudioPath, Buffer.from('PARTIAL_FILE'));
            throw new Error('Transient yt-dlp network error');
          },
        },
        downloadsDir: c.downloadsDir,
        defaultLibraryId: 1,
        logger: createLogger({ service: 'fixa-before-failed', level: 'error' }),
        notifyOutbox: async (_ch, eventId) => {
          c.notifiedEventIds.push(eventId);
        },
      });
      const origUpdate = c.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(c.pipelineRepo);
      vi.spyOn(c.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(
        async (params) => {
          if (params.status === 'failed') {
            await c.pipelineRepo.cancelDownloadJob(c.jobId);
          }
          return origUpdate(params);
        },
      );

      await expect(failingProc.processTrackJob(c.trackId)).resolves.toBeUndefined();
      const found = await c.pipelineRepo.findDownloadJob(c.jobId);
      expect(found?.job.status).toBe('cancelled');
      expect(found?.tracks[0].status).toBe('cancelled');
      expect(
        c.store.data.outboxEvents.filter((e) => e.aggregateId === c.trackId).map((e) => e.eventType),
      ).toEqual(['download.track.queued', 'download.track.downloading']);
      expect(c.notifiedEventIds).toHaveLength(1);
      expect(await fs.readdir(c.downloadsDir)).toHaveLength(0);
    }

    // Boundary 5: Startup reconciliation concurrent cancellation does not resurrect or emit failed
    {
      const c = await setupWorkerCase('startup-recon');
      c.store.data.downloadJobs.find((j) => j.id === c.jobId)!.status = 'processing';
      c.store.data.downloadTrackJobs.find((t) => t.id === c.trackId)!.status = 'processing';
      const origUpdate = c.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(c.pipelineRepo);
      vi.spyOn(c.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(
        async (params) => {
          await c.pipelineRepo.cancelDownloadJob(c.jobId);
          return origUpdate(params);
        },
      );

      const recon = await c.processor.reconcileInterruptedJobsOnStartup();
      expect(recon.reconciledTracks).toBe(0);
      expect(c.notifiedEventIds).toHaveLength(0);
      const found = await c.pipelineRepo.findDownloadJob(c.jobId);
      expect(found?.job.status).toBe('cancelled');
      expect(found?.tracks[0].status).toBe('cancelled');
    }
  });

  it('14) Fix A non-cancellation transition rejections (conflict & missing row) log diagnostic context and fail operationally instead of misclassifying as clean cancellation', async () => {
    const samplePath = resolveSampleMp3ForTest();

    async function setupConflictCase(name: string) {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `yimsta-rm2-conflict-${name}-`));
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
        autoSeparateInstrumental: false,
        autoFetchLyrics: false,
        audioBitrateKbps: 320,
      });
      const catalogRepo = new InMemoryCatalogRepository(store);
      const mediaRepo = new InMemoryMediaAssetRepository(store);
      const pipelineRepo = new InMemoryPipelineRepository(store);
      const lib = await catalogRepo.createLibrary('Conflict Lib', libDir);
      const pipelineService = new PipelineService(pipelineRepo);
      const notifiedEventIds: string[] = [];
      const infoLogs: Array<{ meta: any; msg: string }> = [];
      const errorLogs: Array<{ meta: any; msg: string }> = [];

      const logger = {
        info: (meta: any, msg: string) => infoLogs.push({ meta, msg }),
        warn: () => {},
        error: (meta: any, msg: string) => errorLogs.push({ meta, msg }),
      } as any;

      const processor = new TrackPipelineProcessor({
        pipelineRepo,
        catalogRepo,
        catalogService: new CatalogService(catalogRepo, artworkDir),
        mediaStorage: new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo),
        lyricsService: new LyricsService([], path.join(tmpRoot, 'mxm.txt')),
        audioEngine: new AudioEngineClient('http://127.0.0.1:9999'),
        executor: {
          async downloadAudio({ targetAudioPath }) {
            await fs.mkdir(path.dirname(targetAudioPath), { recursive: true });
            await fs.copyFile(samplePath, targetAudioPath);
          },
        },
        downloadsDir,
        defaultLibraryId: lib.id,
        logger,
        previewMode: false,
        notifyOutbox: async (_ch, eventId) => {
          notifiedEventIds.push(eventId);
        },
      });

      const created = await pipelineService.createDownloadJob({
        userId: 1,
        defaultLibraryId: lib.id,
        deferQueueDispatch: true,
        request: {
          libraryId: lib.id,
          tracks: [
            {
              title: `Snooze-${name}`,
              artist: 'SZA',
              album: 'SOS',
              duration: 202,
              youtubeUrl: 'https://www.youtube.com/watch?v=good1234567',
            },
          ],
        },
      });

      return {
        store,
        pipelineRepo,
        downloadsDir,
        notifiedEventIds,
        infoLogs,
        errorLogs,
        processor,
        jobId: created.job.id,
        trackId: created.tracks[0].id,
      };
    }

    // Conflict: track already transitioned to 'failed' externally right before 'processing'
    {
      const c = await setupConflictCase('status-conflict');
      const origUpdate = c.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(c.pipelineRepo);
      vi.spyOn(c.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(
        async (params) => {
          if (params.status === 'processing') {
            await origUpdate({
              trackJobId: c.trackId,
              status: 'failed',
              error: 'external reaper failure',
              outboxEvent: createOutboxEnvelope({
                eventId: 'ev-ext-fail',
                eventType: 'download.track.failed',
                aggregateType: 'download_track',
                aggregateId: c.trackId,
                aggregateVersion: 99,
                traceId: c.jobId,
                payload: { downloadJobId: c.jobId, trackJobId: c.trackId, reason: 'external' },
              }),
            });
          }
          return origUpdate(params);
        },
      );

      await expect(c.processor.processTrackJob(c.trackId)).rejects.toThrow(/rejected \(conflict\)/);
      expect(c.infoLogs.some((l) => l.msg.includes('Cancelled track pipeline stopped cleanly'))).toBe(false);
      expect(c.errorLogs).toHaveLength(1);
      expect(c.errorLogs[0].meta).toMatchObject({
        trackJobId: c.trackId,
        downloadJobId: c.jobId,
        requestedStatus: 'processing',
        persistedJobStatus: 'failed',
        persistedTrackStatus: 'failed',
        rejectionReason: 'conflict',
      });
      // Only the initial downloading notification was sent; rejected processing transition did NOT notify
      expect(c.notifiedEventIds).toHaveLength(1);
      expect(await fs.readdir(c.downloadsDir)).toHaveLength(0);
    }

    // Missing row: job/track artifacts deleted right before 'ready' transition
    {
      const c = await setupConflictCase('missing-ready');
      const origUpdate = c.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(c.pipelineRepo);
      vi.spyOn(c.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(
        async (params) => {
          if (params.status === 'ready') {
            await c.pipelineRepo.deleteDownloadJobArtifacts(c.jobId);
          }
          return origUpdate(params);
        },
      );

      await expect(c.processor.processTrackJob(c.trackId)).rejects.toThrow(/rejected \(missing\)/);
      expect(c.infoLogs.some((l) => l.msg.includes('Cancelled track pipeline stopped cleanly'))).toBe(false);
      expect(c.errorLogs).toHaveLength(1);
      expect(c.errorLogs[0].meta).toMatchObject({
        trackJobId: c.trackId,
        downloadJobId: c.jobId,
        requestedStatus: 'ready',
        persistedJobStatus: null,
        persistedTrackStatus: null,
        rejectionReason: 'missing',
        postMediaActivation: true,
      });
      expect(c.notifiedEventIds).toHaveLength(2);
      expect(await fs.readdir(c.downloadsDir)).toHaveLength(0);
    }
  });
});
