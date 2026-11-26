import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPgDbHandle, runMigrations, type DbHandle } from '@yimsta/db';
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
    expect(enqueueTrackSpy).toHaveBeenLastCalledWith(committedPgTrackId);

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
});
