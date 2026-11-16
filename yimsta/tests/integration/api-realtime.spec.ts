import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PlaybackSyncPulse, SessionStateDto } from '@yimsta/contracts';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';
import { createOutboxEnvelope } from '@yimsta/db';

describe('Yimsta API & Socket.IO V1.0 Integration Suite', () => {
  let tmpRoot: string;
  let libDir: string;
  let handle: YimstaNestHandle;
  let httpServer: any;
  let baseUrl: string;
  let adminToken: string;
  let sampleSongId: number;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-api-int-'));
    libDir = path.join(tmpRoot, 'library');
    await fs.mkdir(libDir, { recursive: true });

    // Create dummy media files so catalog scan indexes a song + audio ranges work
    await fs.writeFile(
      path.join(libDir, 'SZA - Kill Bill.mp3'),
      Buffer.from('ID3_DUMMY_ORIGINAL_MP3_PAYLOAD_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
    );
    await fs.writeFile(
      path.join(libDir, 'SZA - Kill Bill (Instrumental).mp3'),
      Buffer.from('ID3_DUMMY_INST_MP3_PAYLOAD_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
    );
    await fs.writeFile(
      path.join(libDir, 'SZA - Kill Bill.lrc'),
      '[00:01.00] I might kill my ex\n[00:05.00] Not the best idea\n',
    );

    handle = await createYimstaNestApp({
      mode: 'memory',
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        YIMSTA_DATA_DIR: path.join(tmpRoot, 'data'),
        JWT_SECRET: 'integration-user-secret',
        GUEST_JWT_SECRET: 'integration-guest-secret',
        PREVIEW_MODE: 'true',
      },
    });

    await handle.app.listen(0);
    httpServer = handle.app.getHttpServer();
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await handle.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('completes setup, issues OpenAPI docs, and enforces RBAC & last-admin protection', async () => {
    const status0 = await request(httpServer).get('/api/setup/status').expect(200);
    expect(status0.body.setupCompleted).toBe(false);

    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'hostadmin',
        password: 'supersecretpassword',
        libraryName: 'Test Library',
        libraryPath: libDir,
      })
      .expect(201);

    adminToken = setupRes.body.token;
    expect(setupRes.body.user.role).toBe('admin');

    const docs = await request(httpServer).get('/api/docs.json').expect(200);
    expect(docs.body.openapi).toBe('3.0.3');
    expect(JSON.stringify(docs.body)).not.toContain('downloader_concurrency');

    const songsRes = await request(httpServer)
      .get('/api/songs')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(songsRes.body.items.length).toBeGreaterThanOrEqual(1);
    sampleSongId = songsRes.body.items[0].id;

    // Last admin cannot demote or delete self
    await request(httpServer)
      .patch(`/api/users/${setupRes.body.user.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'user' })
      .expect(409);

    await request(httpServer)
      .delete(`/api/users/${setupRes.body.user.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(409);
  });

  it('retires downloader_concurrency completely from settings API', async () => {
    const getRes = await request(httpServer)
      .get('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(getRes.body).not.toHaveProperty('downloader_concurrency');

    await request(httpServer)
      .put('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ downloader_concurrency: 8 })
      .expect(400);
  });

  it('serves RFC-7233 byte range audio streams and validates font magic bytes', async () => {
    await request(httpServer)
      .head(`/api/songs/${sampleSongId}/audio?variant=instrumental`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const rangeRes = await request(httpServer)
      .get(`/api/songs/${sampleSongId}/audio?variant=original`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Range', 'bytes=0-9')
      .expect(206);
    expect(rangeRes.headers['content-range']).toMatch(/^bytes 0-9\/\d+$/);

    await request(httpServer)
      .get(`/api/songs/${sampleSongId}/audio`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Range', 'bytes=99999-100050')
      .expect(416);

    // Reject spoofed non-font upload, accept real TTF header
    await request(httpServer)
      .post('/api/fonts')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('font', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'fake.ttf')
      .expect(400);

    const ttfHeader = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x0f, 0x00, 0x80]);
    const fontRes = await request(httpServer)
      .post('/api/fonts')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('font', ttfHeader, 'PartyFont.ttf')
      .expect(201);
    expect(fontRes.body.font.family).toBe('PartyFont');
  });

  it('enforces bound guestJwt permissions and TV Stage vs Host Remote vs Guest Socket.IO authority', async () => {
    const createA = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Room A' })
      .expect(201);
    const roomAId: string = createA.body.session.id;
    const roomACode: string = createA.body.session.roomCode;

    const createB = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Room B' })
      .expect(201);
    const roomBId: string = createB.body.session.id;

    // Guest joins Room A
    const joinRes = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode: roomACode, displayName: 'Jordan', clientType: 'singer' })
      .expect(200);
    const guestJwt: string = joinRes.body.guestJwt;
    expect(guestJwt).toBeTruthy();

    // Host adds an item first
    const hostAdd = await request(httpServer)
      .post(`/api/karaoke/sessions/${roomAId}/queue`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ songId: sampleSongId, singerName: 'Host' })
      .expect(201);
    const hostQueueItemId = hostAdd.body.state.queue[0].id;

    // Guest adds their own item
    const guestAdd = await request(httpServer)
      .post(`/api/karaoke/sessions/${roomAId}/queue`)
      .set('x-guest-token', guestJwt)
      .send({ songId: sampleSongId, singerName: 'Jordan' })
      .expect(201);
    expect(guestAdd.body.state.queue).toHaveLength(2);
    const guestItemId = guestAdd.body.state.queue[1].id;

    // Cross-room guest token blocked (403)
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomBId}/queue`)
      .set('x-guest-token', guestJwt)
      .send({ songId: sampleSongId })
      .expect(403);

    // Guest cannot issue playback command (403)
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomAId}/command`)
      .set('x-guest-token', guestJwt)
      .send({ command: 'PAUSE' })
      .expect(403);

    // Guest cannot delete host's queue item (403), CAN delete own item (200)
    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomAId}/queue/${hostQueueItemId}`)
      .set('x-guest-token', guestJwt)
      .expect(403);

    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomAId}/queue/${guestItemId}`)
      .set('x-guest-token', guestJwt)
      .expect(200);

    // Connect TV Stage, Host Remote, and Guest sockets over Socket.IO /karaoke
    const stageSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: adminToken },
      transports: ['websocket'],
    });
    const remoteSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: adminToken },
      transports: ['websocket'],
    });
    const guestSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { guestJwt },
      transports: ['websocket'],
    });

    await Promise.all([
      new Promise<void>((res) => stageSocket.on('connect', res)),
      new Promise<void>((res) => remoteSocket.on('connect', res)),
      new Promise<void>((res) => guestSocket.on('connect', res)),
    ]);

    // Guest must be rejected trying to impersonate stage
    const badGuestAck = await new Promise<any>((res) =>
      guestSocket.emit('room:join', { sessionId: roomAId, role: 'stage' }, res),
    );
    expect(badGuestAck.ok).toBe(false);

    // Valid joins
    const stageAck = await new Promise<any>((res) =>
      stageSocket.emit('room:join', { sessionId: roomAId, role: 'stage' }, res),
    );
    const remoteAck = await new Promise<any>((res) =>
      remoteSocket.emit('room:join', { sessionId: roomAId, role: 'host_remote' }, res),
    );
    const guestAck = await new Promise<any>((res) =>
      guestSocket.emit('room:join', { sessionId: roomAId, role: 'guest' }, res),
    );
    expect(stageAck.ok).toBe(true);
    expect(remoteAck.ok).toBe(true);
    expect(guestAck.ok).toBe(true);

    // Guest playback:sync MUST be rejected; TV Stage playback:sync MUST propagate to remote & guest
    const rejectedSync = await new Promise<any>((res) =>
      guestSocket.emit('playback:sync', { sessionId: roomAId }, res),
    );
    expect(rejectedSync.ok).toBe(false);

    const pulsePromise = new Promise<PlaybackSyncPulse>((res) => remoteSocket.once('playback:sync', res));
    const syncAck = await new Promise<any>((res) =>
      stageSocket.emit(
        'playback:sync',
        {
          sessionId: roomAId,
          queueItemId: hostQueueItemId,
          songId: sampleSongId,
          playing: true,
          positionSeconds: 12.5,
          durationSeconds: 180,
          variant: 'instrumental',
          lyricsFormat: 'lrc',
          lrcOffsetMs: 0,
          elrcOffsetMs: 0,
          fenceToken: stageAck.fenceToken,
          sentAtMs: Date.now(),
        },
        res,
      ),
    );
    expect(syncAck.ok).toBe(true);
    const receivedPulse = await pulsePromise;
    expect(receivedPulse.positionSeconds).toBeCloseTo(12.5, 1);

    stageSocket.disconnect();
    remoteSocket.disconnect();
    guestSocket.disconnect();

    // Test heartbeat expiry reaper closing stale room
    const sessionRow = await handle.ctx.sessionRepo.findSessionById(roomAId);
    if (sessionRow) {
      sessionRow.lastHostHeartbeatAt = new Date(Date.now() - 120_000);
    }
    const reaped = await handle.sweepStaleSessionsOnce(new Date());
    expect(reaped).toContain(roomAId);
  });

  it('delivers worker outbox events idempotently to promote queued downloads to playing', async () => {
    const createRoom = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Outbox Room' })
      .expect(201);
    const sessionId: string = createRoom.body.session.id;

    // Enqueue a download placeholder
    const dlEnqueue = await request(httpServer)
      .post(`/api/karaoke/sessions/${sessionId}/queue`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Pending Track',
        artist: 'Test Artist',
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      })
      .expect(201);
    const downloadJobId: string = dlEnqueue.body.downloadJobId;
    expect(downloadJobId).toBeTruthy();

    // Simulate worker committing an outbox event (worker never mutates queue_items!)
    await handle.ctx.outboxStore.appendOutboxEvent(
      createOutboxEnvelope({
        aggregateType: 'download_job',
        aggregateId: downloadJobId,
        aggregateVersion: 1,
        eventType: 'media.track.ready',
        payload: {
          downloadJobId,
          songId: sampleSongId,
          songTitle: 'SZA - Kill Bill',
          artistName: 'SZA',
          hasInstrumental: true,
          status: 'completed',
        },
      }),
    );

    const dispatch1 = await handle.dispatchOutboxOnce();
    expect(dispatch1.published).toBe(1);

    // Duplicate delivery is strictly idempotent
    const dispatch2 = await handle.dispatchOutboxOnce();
    expect(dispatch2.published).toBe(0);

    const stateRes = await request(httpServer)
      .get(`/api/karaoke/sessions/${sessionId}/state`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const state: SessionStateDto = stateRes.body.state;
    expect(state.playback.songId).toBe(sampleSongId);
    expect(state.queue[0].status).toBe('playing');
  });
});
