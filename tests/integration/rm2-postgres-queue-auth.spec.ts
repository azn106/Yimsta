import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createOutboxEnvelope, createPgDbHandle, runMigrations, type DbHandle } from '@yimsta/db';
import { PgPipelineRepository } from '@yimsta/domain';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected yimsta_token Set-Cookie header');
  return decodeURIComponent(match[1]);
}

describePostgres('RM2 PostgreSQL Room Queue Authorisation Regression Suite', () => {
  let tmpRoot: string;
  let adminDbHandle: DbHandle;
  let schemaName: string;
  let scopedDbHandle: DbHandle;
  let handle: YimstaNestHandle;
  let httpServer: any;
  let adminToken: string;
  let hostToken: string;
  let plainUserToken: string;
  let plainUserCookie: string;
  let sampleSongId: number;
  let enqueueTrackSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required for PostgreSQL RM2 regression tests');

    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm2-pg-'));
    const libDir = path.join(tmpRoot, 'library');
    const dataDir = path.join(tmpRoot, 'data');
    const previewDataDir = path.join(tmpRoot, 'preview-data');
    await Promise.all([
      fs.mkdir(libDir, { recursive: true }),
      fs.mkdir(dataDir, { recursive: true }),
      fs.mkdir(previewDataDir, { recursive: true }),
    ]);

    await fs.writeFile(path.join(libDir, 'Test - Song.mp3'), Buffer.from('FAKE_MP3'));
    await fs.writeFile(path.join(libDir, 'Test - Song.lrc'), '[00:01.00] Line 1\n');

    adminDbHandle = createPgDbHandle(databaseUrl);
    schemaName = `rm2_reg_${randomUUID().replace(/-/g, '')}`;
    await adminDbHandle.query(`CREATE SCHEMA "${schemaName}"`);

    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
    scopedDbHandle = createPgDbHandle(scopedUrl.toString());
    await runMigrations(scopedDbHandle.pool);

    enqueueTrackSpy = vi.fn(async () => {});

    handle = await createYimstaNestApp({
      mode: 'postgres',
      mediaLibraryRoot: tmpRoot,
      redisUnavailable: true,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: scopedUrl.toString(),
        PREVIEW_DATABASE_URL: scopedUrl.toString(),
        DATA_DIR: dataDir,
        PREVIEW_DATA_DIR: previewDataDir,
        JWT_SECRET: 'rm2-pg-user-secret-32-chars-minimum',
        GUEST_JWT_SECRET: 'rm2-pg-guest-secret-32-chars-minimum',
        PREVIEW_MODE: 'false',
        AUTO_REGISTER_SAMPLE_LIBRARY: 'false',
      },
      queuePort: {
        enqueueDownloadTrack: enqueueTrackSpy,
        enqueueReplacement: vi.fn(async () => {}),
      },
    });

    await handle.app.listen(0);
    httpServer = handle.app.getHttpServer();

    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'rm2admin',
        password: 'password123',
        libraryName: 'RM2 PG Lib',
        libraryPath: libDir,
      })
      .expect(201);
    adminToken = extractAuthCookieToken(setupRes.headers['set-cookie']);

    await request(httpServer)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'pghost', password: 'password123', role: 'user' })
      .expect(201);

    await request(httpServer)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'pgplain', password: 'password123', role: 'user' })
      .expect(201);

    const loginHost = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'pghost', password: 'password123' })
      .expect(200);
    hostToken = extractAuthCookieToken(loginHost.headers['set-cookie']);

    const loginPlain = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'pgplain', password: 'password123' })
      .expect(200);
    plainUserCookie = extractAuthCookieToken(loginPlain.headers['set-cookie']);
    plainUserToken = plainUserCookie;

    const songsRes = await request(httpServer)
      .get('/api/songs')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    sampleSongId = songsRes.body.items[0].id;
  });

  afterAll(async () => {
    try {
      if (handle) await handle.close();
    } finally {
      try {
        if (scopedDbHandle) await scopedDbHandle.close();
      } finally {
        try {
          if (adminDbHandle && schemaName) {
            await adminDbHandle.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
            await adminDbHandle.close();
          }
        } finally {
          if (tmpRoot) {
            await fs.rm(tmpRoot, { recursive: true, force: true });
          }
        }
      }
    }
  });

  it('persists scoped PG queue authorization, atomic reorder, display read-only enforcement, and zero-orphan closed-room download rollback', async () => {
    const adminRoom = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'PG Admin Room' })
      .expect(201);
    const adminRoomId: string = adminRoom.body.session.id;

    const hostRoom = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostToken}`)
      .send({ name: 'PG Host Room' })
      .expect(201);
    const hostRoomId: string = hostRoom.body.session.id;
    const hostRoomCode: string = hostRoom.body.session.roomCode;

    // GET /sessions returns only pghost's room for pghost, none for pgplain
    const hostList = await request(httpServer)
      .get('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostToken}`)
      .expect(200);
    expect(hostList.body.sessions.map((s: any) => s.id)).toEqual([hostRoomId]);

    const plainList = await request(httpServer)
      .get('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(200);
    expect(plainList.body.sessions).toEqual([]);

    // Host adds Song 1 ('playing') + Song 2 & 3 ('queued')
    const add1 = await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/queue`)
      .set('Authorization', `Bearer ${hostToken}`)
      .send({ songId: sampleSongId })
      .expect(201);
    const playingId = add1.body.state.queue[0].id;

    const add2 = await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/queue`)
      .set('Authorization', `Bearer ${hostToken}`)
      .send({ songId: sampleSongId })
      .expect(201);
    const queuedA = add2.body.state.queue[1].id;

    // pgplain joins via room code and uses cookie + x-guest-token dual credentials
    const joinPlain = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode: hostRoomCode, displayName: 'PGMember', clientType: 'singer' })
      .expect(200);
    const guestJwt: string = joinPlain.body.guestJwt;

    // Without x-guest-token, pgplain is rejected (403)
    await request(httpServer)
      .delete(`/api/karaoke/sessions/${hostRoomId}/queue/${queuedA}`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(403);

    // With Cookie + x-guest-token, pgplain can add own queued item (pinned user_name, NULL user_id)
    const guestAdd = await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/queue`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', guestJwt)
      .send({ songId: sampleSongId, singerName: 'FakeAdmin' })
      .expect(201);
    const guestItemId = guestAdd.body.state.queue[2].id;

    const itemRow = await scopedDbHandle.query('SELECT user_id, controller_id, user_name FROM queue_items WHERE id = $1', [
      guestItemId,
    ]);
    expect(itemRow.rows[0].user_id).toBeNull();
    expect(itemRow.rows[0].user_name).toBe('PGMember');

    // Dual credentials CANNOT delete host's playing or queued items
    const delPlaying = await request(httpServer)
      .delete(`/api/karaoke/sessions/${hostRoomId}/queue/${playingId}`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', guestJwt)
      .expect(403);
    expect(delPlaying.body.code).toBe('FORBIDDEN_QUEUE_REMOVE');
    await request(httpServer)
      .delete(`/api/karaoke/sessions/${hostRoomId}/queue/${queuedA}`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', guestJwt)
      .expect(403);

    // Atomic reorder rolls back cleanly on invalid mix of queued + playing IDs
    await request(httpServer)
      .put(`/api/karaoke/sessions/${hostRoomId}/queue/reorder`)
      .set('Authorization', `Bearer ${hostToken}`)
      .send({ orderedItemIds: [guestItemId, playingId] })
      .expect(400);

    const reorderOk = await request(httpServer)
      .put(`/api/karaoke/sessions/${hostRoomId}/queue/reorder`)
      .set('Authorization', `Bearer ${hostToken}`)
      .send({ orderedItemIds: [guestItemId, queuedA] })
      .expect(200);
    expect(reorderOk.body.state.queue.filter((q: any) => q.status === 'queued').map((q: any) => q.id)).toEqual([
      guestItemId,
      queuedA,
    ]);

    // Read-only display guest blocked
    const joinDisp = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode: hostRoomCode, displayName: 'PGDisplay', clientType: 'display' })
      .expect(200);
    await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/queue`)
      .set('x-guest-token', joinDisp.body.guestJwt)
      .send({ songId: sampleSongId })
      .expect(403);

    // Mid-flight close cleanup leaves 0 download_jobs / download_track_jobs / outbox_events rows in PG
    await request(httpServer)
      .post(`/api/karaoke/sessions/${adminRoomId}/close`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const beforeJobs = await scopedDbHandle.query('SELECT COUNT(*)::int AS c FROM download_jobs');
    const beforeTracks = await scopedDbHandle.query('SELECT COUNT(*)::int AS c FROM download_track_jobs');
    const beforeOutbox = await scopedDbHandle.query('SELECT COUNT(*)::int AS c FROM outbox_events');

    await request(httpServer)
      .post(`/api/karaoke/sessions/${adminRoomId}/queue`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Closed Room PG DL',
        artist: 'Artist',
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      })
      .expect(404);

    const afterJobs = await scopedDbHandle.query('SELECT COUNT(*)::int AS c FROM download_jobs');
    const afterTracks = await scopedDbHandle.query('SELECT COUNT(*)::int AS c FROM download_track_jobs');
    const afterOutbox = await scopedDbHandle.query('SELECT COUNT(*)::int AS c FROM outbox_events');
    expect(afterJobs.rows[0].c).toBe(beforeJobs.rows[0].c);
    expect(afterTracks.rows[0].c).toBe(beforeTracks.rows[0].c);
    expect(afterOutbox.rows[0].c).toBe(beforeOutbox.rows[0].c);
    expect(enqueueTrackSpy).not.toHaveBeenCalled();

    // Invalid x-guest-token alongside pgplain cookie never falls back
    await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/queue`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', 'invalid.pg.guest.jwt')
      .send({ songId: sampleSongId })
      .expect(401);

    // Post-commit BullMQ failure in PG preserves download_jobs, download_track_jobs, outbox_events, and queue_items,
    // and live dispatchOutboxOnce recovers the queued track once BullMQ succeeds
    enqueueTrackSpy.mockRejectedValueOnce(new Error('Simulated PG BullMQ outage'));
    const pgDl = await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/queue`)
      .set('Authorization', `Bearer ${hostToken}`)
      .send({
        title: 'PG Recoverable DL',
        artist: 'PG Artist',
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      })
      .expect(201);
    const pgJobId: string = pgDl.body.downloadJobId;
    expect(enqueueTrackSpy).toHaveBeenCalledTimes(1);

    const committedPgJob = await handle.ctx.pipelineRepo.findDownloadJob(pgJobId);
    expect(committedPgJob).not.toBeNull();
    expect(committedPgJob!.tracks).toHaveLength(1);
    const committedPgTrackId = committedPgJob!.tracks[0].id;
    expect(pgDl.body.state.queue.some((q: any) => q.downloadJobId === pgJobId)).toBe(true);

    const outboxRecovered = await handle.dispatchOutboxOnce();
    expect(outboxRecovered.published).toBeGreaterThanOrEqual(1);
    expect(enqueueTrackSpy).toHaveBeenLastCalledWith(committedPgTrackId, 1);

    // Reclaimed/superseded & revoked guest JWTs are rejected in PG
    const pgReclaim = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({
        roomCode: hostRoomCode,
        controllerId: joinPlain.body.controllerId,
        guestJwt,
        displayName: 'PGMember',
        clientType: 'singer',
      })
      .expect(200);
    await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/queue`)
      .set('x-guest-token', guestJwt)
      .send({ songId: sampleSongId })
      .expect(401);
    await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/leave`)
      .set('x-guest-token', pgReclaim.body.guestJwt)
      .send({})
      .expect(200);
    await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/queue`)
      .set('x-guest-token', pgReclaim.body.guestJwt)
      .send({ songId: sampleSongId })
      .expect(403);
  });

  it('RM2 Fix A (PostgreSQL): enforces atomic cancellation-safe worker transitions, concurrent lock ordering, and outbox rollback', async () => {
    const pgRepo = new PgPipelineRepository(scopedDbHandle);
    const created = await handle.ctx.pipelineService.createDownloadJob({
      userId: null,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'PG FixA Cancelled Track',
            artist: 'PG Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    });
    const cancelledTrackId = created.tracks[0].id;
    expect(await pgRepo.cancelDownloadJob(created.job.id)).toBe(true);

    for (const targetStatus of ['downloading', 'processing', 'ready', 'failed'] as const) {
      const upd = await pgRepo.updateDownloadTrackStatusWithOutbox({
        trackJobId: cancelledTrackId,
        status: targetStatus,
        songId: targetStatus === 'ready' ? sampleSongId : null,
        error: targetStatus === 'failed' ? 'pg err' : null,
        outboxEvent: createOutboxEnvelope({
          eventId: randomUUID(),
          eventType:
            targetStatus === 'ready'
              ? 'media.track.ready'
              : (`download.track.${targetStatus}` as any),
          aggregateType: 'download_track',
          aggregateId: cancelledTrackId,
          aggregateVersion: 2,
          traceId: created.job.id,
          payload: { downloadJobId: created.job.id, trackJobId: cancelledTrackId, status: targetStatus },
        }),
      });
      expect(upd).toBeNull();
    }

    const pgOutboxAfterCancel = await scopedDbHandle.query(
      'SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY aggregate_version ASC',
      [cancelledTrackId],
    );
    expect(pgOutboxAfterCancel.rows.map((r) => r.event_type)).toEqual(['download.track.queued']);
    const afterCancelled = await pgRepo.findDownloadJob(created.job.id);
    expect(afterCancelled?.job.status).toBe('cancelled');
    expect(afterCancelled?.tracks[0].status).toBe('cancelled');

    // Concurrent PostgreSQL transaction race: cancel holds download_jobs lock while worker waits -> worker returns null cleanly without deadlock
    const raceJob = await handle.ctx.pipelineService.createDownloadJob({
      userId: null,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'PG FixA Concurrent Race',
            artist: 'PG Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    });
    const raceTrackId = raceJob.tracks[0].id;

    let releaseCancelTx!: () => void;
    const cancelLocked = new Promise<void>((resolve) => {
      releaseCancelTx = resolve;
    });
    let signalLockHeld!: () => void;
    const waitLockHeld = new Promise<void>((resolve) => {
      signalLockHeld = resolve;
    });

    const cancelTx = scopedDbHandle.withTransaction(async (_tx, client) => {
      await client.query(`UPDATE download_jobs SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [
        raceJob.job.id,
      ]);
      signalLockHeld();
      await cancelLocked;
      await client.query(
        `UPDATE download_track_jobs SET status = 'cancelled', updated_at = NOW() WHERE download_job_id = $1 AND status NOT IN ('ready', 'failed')`,
        [raceJob.job.id],
      );
    });

    await waitLockHeld;
    const workerAttempt = pgRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: raceTrackId,
      status: 'downloading',
      outboxEvent: createOutboxEnvelope({
        eventId: randomUUID(),
        eventType: 'download.track.downloading',
        aggregateType: 'download_track',
        aggregateId: raceTrackId,
        aggregateVersion: 2,
        traceId: raceJob.job.id,
        payload: { downloadJobId: raceJob.job.id, trackJobId: raceTrackId, status: 'downloading' },
      }),
    });
    await new Promise((r) => setTimeout(r, 50));
    releaseCancelTx();
    const [, workerOutcome] = await Promise.all([cancelTx, workerAttempt]);
    expect(workerOutcome).toBeNull();

    const raceFinal = await pgRepo.findDownloadJob(raceJob.job.id);
    expect(raceFinal?.job.status).toBe('cancelled');
    expect(raceFinal?.tracks[0].status).toBe('cancelled');
    const raceOutbox = await scopedDbHandle.query(
      'SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY aggregate_version ASC',
      [raceTrackId],
    );
    expect(raceOutbox.rows.map((r) => r.event_type)).toEqual(['download.track.queued']);

    // Normal transitions + outbox rollback (duplicate aggregate_version = 1 violates outbox_agg_ver_uidx)
    const normalJob = await handle.ctx.pipelineService.createDownloadJob({
      userId: null,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'PG FixA Rollback & Normal',
            artist: 'PG Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    });
    const normalTrackId = normalJob.tracks[0].id;

    await expect(
      pgRepo.updateDownloadTrackStatusWithOutbox({
        trackJobId: normalTrackId,
        status: 'downloading',
        outboxEvent: createOutboxEnvelope({
          eventId: randomUUID(),
          eventType: 'download.track.downloading',
          aggregateType: 'download_track',
          aggregateId: normalTrackId,
          aggregateVersion: 1,
          traceId: normalJob.job.id,
          payload: { downloadJobId: normalJob.job.id, trackJobId: normalTrackId, status: 'downloading' },
        }),
      }),
    ).rejects.toThrow();

    const afterRollback = await pgRepo.findDownloadJob(normalJob.job.id);
    expect(afterRollback?.tracks[0].status).toBe('queued');
    expect(afterRollback?.job.status).toBe('queued');

    expect(
      (
        await pgRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: normalTrackId,
          status: 'downloading',
          outboxEvent: createOutboxEnvelope({
            eventId: randomUUID(),
            eventType: 'download.track.downloading',
            aggregateType: 'download_track',
            aggregateId: normalTrackId,
            aggregateVersion: 2,
            traceId: normalJob.job.id,
            payload: { downloadJobId: normalJob.job.id, trackJobId: normalTrackId, status: 'downloading' },
          }),
        })
      )?.status,
    ).toBe('downloading');
    expect(
      (
        await pgRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: normalTrackId,
          status: 'processing',
          outboxEvent: createOutboxEnvelope({
            eventId: randomUUID(),
            eventType: 'download.track.processing',
            aggregateType: 'download_track',
            aggregateId: normalTrackId,
            aggregateVersion: 3,
            traceId: normalJob.job.id,
            payload: { downloadJobId: normalJob.job.id, trackJobId: normalTrackId, status: 'processing' },
          }),
        })
      )?.status,
    ).toBe('processing');
    expect(
      (
        await pgRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: normalTrackId,
          status: 'ready',
          songId: sampleSongId,
          outboxEvent: createOutboxEnvelope({
            eventId: randomUUID(),
            eventType: 'media.track.ready',
            aggregateType: 'download_track',
            aggregateId: normalTrackId,
            aggregateVersion: 4,
            traceId: normalJob.job.id,
            payload: { downloadJobId: normalJob.job.id, trackJobId: normalTrackId, songId: sampleSongId },
          }),
        })
      )?.status,
    ).toBe('ready');

    // Failed immutability and disallowed worker target states ('queued', 'cancelled') in PG
    for (const disallowed of ['queued', 'cancelled'] as const) {
      expect(
        await pgRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: normalTrackId,
          status: disallowed,
          outboxEvent: createOutboxEnvelope({
            eventId: randomUUID(),
            eventType: 'download.track.downloading',
            aggregateType: 'download_track',
            aggregateId: normalTrackId,
            aggregateVersion: 5,
            traceId: normalJob.job.id,
            payload: { downloadJobId: normalJob.job.id, trackJobId: normalTrackId, status: disallowed },
          }),
        }),
      ).toBeNull();
    }

    // Cancelled parent with non-cancelled child row in PG rejects worker update cleanly
    const parentOnlyCancelled = await handle.ctx.pipelineService.createDownloadJob({
      userId: null,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'PG Parent Only Cancelled',
            artist: 'PG Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          },
        ],
      },
    });
    await scopedDbHandle.query(`UPDATE download_jobs SET status = 'cancelled' WHERE id = $1`, [
      parentOnlyCancelled.job.id,
    ]);
    expect(
      await pgRepo.updateDownloadTrackStatusWithOutbox({
        trackJobId: parentOnlyCancelled.tracks[0].id,
        status: 'downloading',
        outboxEvent: createOutboxEnvelope({
          eventId: randomUUID(),
          eventType: 'download.track.downloading',
          aggregateType: 'download_track',
          aggregateId: parentOnlyCancelled.tracks[0].id,
          aggregateVersion: 2,
          traceId: parentOnlyCancelled.job.id,
          payload: {
            downloadJobId: parentOnlyCancelled.job.id,
            trackJobId: parentOnlyCancelled.tracks[0].id,
            status: 'downloading',
          },
        }),
      }),
    ).toBeNull();

    // Multi-track PG parent rollup: T1 ready + T2 queued -> queued, T2 downloading -> downloading,
    // T2 processing -> processing, T2 failed -> ready (mixed), plus all-failed -> failed
    const pgMulti = await handle.ctx.pipelineService.createDownloadJob({
      userId: null,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          { title: 'PG M1', artist: 'PG A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
          { title: 'PG M2', artist: 'PG A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        ],
      },
    });
    const [pgm1, pgm2] = pgMulti.tracks;
    await pgRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: pgm1.id,
      status: 'ready',
      songId: sampleSongId,
      outboxEvent: createOutboxEnvelope({
        eventId: randomUUID(),
        eventType: 'media.track.ready',
        aggregateType: 'download_track',
        aggregateId: pgm1.id,
        aggregateVersion: 2,
        traceId: pgMulti.job.id,
        payload: { downloadJobId: pgMulti.job.id, trackJobId: pgm1.id, songId: sampleSongId },
      }),
    });
    expect((await pgRepo.findDownloadJob(pgMulti.job.id))?.job.status).toBe('queued');

    await pgRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: pgm2.id,
      status: 'downloading',
      outboxEvent: createOutboxEnvelope({
        eventId: randomUUID(),
        eventType: 'download.track.downloading',
        aggregateType: 'download_track',
        aggregateId: pgm2.id,
        aggregateVersion: 2,
        traceId: pgMulti.job.id,
        payload: { downloadJobId: pgMulti.job.id, trackJobId: pgm2.id, status: 'downloading' },
      }),
    });
    expect((await pgRepo.findDownloadJob(pgMulti.job.id))?.job.status).toBe('downloading');

    await pgRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: pgm2.id,
      status: 'processing',
      outboxEvent: createOutboxEnvelope({
        eventId: randomUUID(),
        eventType: 'download.track.processing',
        aggregateType: 'download_track',
        aggregateId: pgm2.id,
        aggregateVersion: 3,
        traceId: pgMulti.job.id,
        payload: { downloadJobId: pgMulti.job.id, trackJobId: pgm2.id, status: 'processing' },
      }),
    });
    expect((await pgRepo.findDownloadJob(pgMulti.job.id))?.job.status).toBe('processing');

    await pgRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: pgm2.id,
      status: 'failed',
      error: 'pg track 2 failed',
      outboxEvent: createOutboxEnvelope({
        eventId: randomUUID(),
        eventType: 'download.track.failed',
        aggregateType: 'download_track',
        aggregateId: pgm2.id,
        aggregateVersion: 4,
        traceId: pgMulti.job.id,
        payload: { downloadJobId: pgMulti.job.id, trackJobId: pgm2.id, reason: 'pg track 2 failed' },
      }),
    });
    const pgMultiMixed = await pgRepo.findDownloadJob(pgMulti.job.id);
    expect(pgMultiMixed?.job.status).toBe('ready');
    expect(pgMultiMixed?.job.completedTracks).toBe(1);
    expect(pgMultiMixed?.job.failedTracks).toBe(1);

    // Failed track cannot transition back to ready or downloading in PG
    for (const rev of ['downloading', 'ready'] as const) {
      expect(
        await pgRepo.updateDownloadTrackStatusWithOutbox({
          trackJobId: pgm2.id,
          status: rev,
          songId: rev === 'ready' ? sampleSongId : null,
          outboxEvent: createOutboxEnvelope({
            eventId: randomUUID(),
            eventType: rev === 'ready' ? 'media.track.ready' : 'download.track.downloading',
            aggregateType: 'download_track',
            aggregateId: pgm2.id,
            aggregateVersion: 5,
            traceId: pgMulti.job.id,
            payload: { downloadJobId: pgMulti.job.id, trackJobId: pgm2.id, status: rev },
          }),
        }),
      ).toBeNull();
    }

    // All-failed multi-track job in PG
    const pgAllFail = await handle.ctx.pipelineService.createDownloadJob({
      userId: null,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          { title: 'PG F1', artist: 'PG A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
          { title: 'PG F2', artist: 'PG A', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        ],
      },
    });
    const [pgf1, pgf2] = pgAllFail.tracks;
    await pgRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: pgf1.id,
      status: 'failed',
      error: 'pgf1',
      outboxEvent: createOutboxEnvelope({
        eventId: randomUUID(),
        eventType: 'download.track.failed',
        aggregateType: 'download_track',
        aggregateId: pgf1.id,
        aggregateVersion: 2,
        traceId: pgAllFail.job.id,
        payload: { downloadJobId: pgAllFail.job.id, trackJobId: pgf1.id, reason: 'pgf1' },
      }),
    });
    expect((await pgRepo.findDownloadJob(pgAllFail.job.id))?.job.status).toBe('queued');
    await pgRepo.updateDownloadTrackStatusWithOutbox({
      trackJobId: pgf2.id,
      status: 'failed',
      error: 'pgf2',
      outboxEvent: createOutboxEnvelope({
        eventId: randomUUID(),
        eventType: 'download.track.failed',
        aggregateType: 'download_track',
        aggregateId: pgf2.id,
        aggregateVersion: 2,
        traceId: pgAllFail.job.id,
        payload: { downloadJobId: pgAllFail.job.id, trackJobId: pgf2.id, reason: 'pgf2' },
      }),
    });
    const pgAllFailFinal = await pgRepo.findDownloadJob(pgAllFail.job.id);
    expect(pgAllFailFinal?.job.status).toBe('failed');
    expect(pgAllFailFinal?.job.completedTracks).toBe(0);
    expect(pgAllFailFinal?.job.failedTracks).toBe(2);
  });

  it('enforces PostgreSQL downloader ownership for listing, cancellation and history while preserving admin/system visibility', async () => {
    const pgRepo = new PgPipelineRepository(scopedDbHandle);
    const hostClaims = await handle.ctx.authService.authenticateUserToken(hostToken);
    const plainClaims = await handle.ctx.authService.authenticateUserToken(plainUserToken);

    const createJob = async (token: string, title: string): Promise<string> => {
      const response = await request(httpServer)
        .post('/api/downloader/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send({
          tracks: [{
            title,
            artist: 'PG Ownership',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          }],
        })
        .expect(201);
      return response.body.job.id;
    };

    const hostJobId = await createJob(hostToken, 'PG host-owned job');
    const plainJobId = await createJob(plainUserToken, 'PG plain-user-owned job');
    const systemJob = await handle.ctx.pipelineService.createDownloadJob({
      userId: null,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [{
          title: 'PG system-owned job',
          artist: 'PG Ownership',
          youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        }],
      },
    });

    const hostList = await request(httpServer)
      .get('/api/downloader/jobs')
      .set('Authorization', `Bearer ${hostToken}`)
      .expect(200);
    const hostIds = hostList.body.jobs.map((job: { id: string }) => job.id);
    expect(hostIds).toContain(hostJobId);
    expect(hostIds).not.toContain(plainJobId);
    expect(hostIds).not.toContain(systemJob.job.id);

    const plainList = await request(httpServer)
      .get('/api/downloader/jobs')
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(200);
    const plainIds = plainList.body.jobs.map((job: { id: string }) => job.id);
    expect(plainIds).toContain(plainJobId);
    expect(plainIds).not.toContain(hostJobId);
    expect(plainIds).not.toContain(systemJob.job.id);

    await request(httpServer)
      .delete(`/api/downloader/jobs/${plainJobId}`)
      .set('Authorization', `Bearer ${hostToken}`)
      .expect(404);
    expect((await pgRepo.findDownloadJob(plainJobId))?.job.status).toBe('queued');

    await request(httpServer)
      .delete(`/api/downloader/jobs/${hostJobId}`)
      .set('Authorization', `Bearer ${hostToken}`)
      .expect(200);
    await request(httpServer)
      .delete(`/api/downloader/jobs/${plainJobId}`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(200);

    const cleared = await request(httpServer)
      .delete('/api/downloader/jobs/history')
      .set('Authorization', `Bearer ${hostToken}`)
      .expect(200);
    expect(cleared.body.deletedJobs).toBeGreaterThanOrEqual(1);
    expect(await pgRepo.findDownloadJob(hostJobId)).toBeNull();
    expect((await pgRepo.findDownloadJob(plainJobId))?.job.status).toBe('cancelled');
    expect((await pgRepo.findDownloadJob(systemJob.job.id))?.job.userId).toBeNull();

    const adminList = await request(httpServer)
      .get('/api/downloader/jobs')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const adminIds = adminList.body.jobs.map((job: { id: string }) => job.id);
    expect(adminIds).toContain(plainJobId);
    expect(adminIds).toContain(systemJob.job.id);
    expect(hostClaims.claims.sub).not.toBe(plainClaims.claims.sub);
  });

});
