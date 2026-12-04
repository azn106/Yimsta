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

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected the server to issue an HttpOnly yimsta_token cookie');
  return decodeURIComponent(match[1]);
}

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
      mediaLibraryRoot: tmpRoot,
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

  it('allows only explicitly configured browser origins for credentialed API CORS', async () => {
    const allowed = await request(httpServer)
      .get('/api/setup/status')
      .set('Origin', 'http://localhost:5173')
      .expect(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const rejected = await request(httpServer)
      .get('/api/setup/status')
      .set('Origin', 'https://untrusted.example')
      .expect(200);
    expect(rejected.headers['access-control-allow-origin']).toBeUndefined();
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

    adminToken = extractAuthCookieToken(setupRes.headers['set-cookie']);
    expect(setupRes.body).not.toHaveProperty('token');
    expect(setupRes.headers['set-cookie']?.[0]).toMatch(/HttpOnly/i);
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

  it('authenticates HTTP requests with the HttpOnly cookie and no bearer token', async () => {
    const response = await request(httpServer)
      .get('/api/auth/me')
      .set('Cookie', `yimsta_token=${adminToken}`)
      .expect(200);
    expect(response.body.user.username).toBe('hostadmin');
  });


  it('rejects untrusted browser origins at the Socket.IO handshake', async () => {
    const socket = ioClient(`${baseUrl}/karaoke`, {
      auth: {},
      extraHeaders: { Origin: 'https://untrusted.example' },
      transports: ['polling'],
      reconnection: false,
    });

    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => reject(new Error('Untrusted Socket.IO origin was accepted')));
      socket.once('connect_error', () => resolve());
    });
    expect(socket.connected).toBe(false);
    socket.disconnect();
  });

  it('allows configured cookie-authenticated mutations and rejects cross-origin CSRF attempts', async () => {
    await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Cookie', `yimsta_token=${adminToken}`)
      .set('Origin', 'http://localhost:5173')
      .send({ name: 'Allowed Cookie Origin' })
      .expect(201);

    await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Cookie', `yimsta_token=${adminToken}`)
      .set('Origin', 'https://untrusted.example')
      .send({ name: 'CSRF Attempt' })
      .expect(403);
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
          seekEpoch: stageAck.state.playback.seekEpoch,
          playbackEpoch: stageAck.state.playback.playbackEpoch,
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

  it('keeps socket room context when a client requests to leave a different room', async () => {
    const created = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Mismatched Leave Room' })
      .expect(201);
    const sessionId: string = created.body.session.id;

    const socket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: adminToken },
      transports: ['websocket'],
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });

    const joined = await new Promise<any>((resolve) =>
      socket.emit('room:join', { sessionId, role: 'stage' }, resolve),
    );
    expect(joined.ok).toBe(true);

    // A leave request for another room must not remove the active room context.
    socket.emit('room:leave', { sessionId: 'not-the-joined-room' });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const heartbeat = await new Promise<any>((resolve) =>
      socket.emit('host:heartbeat', { sessionId, fenceToken: joined.fenceToken }, resolve),
    );
    expect(heartbeat.ok).toBe(true);

    socket.disconnect();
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

    // Flush the API-enqueued download.track.queued event before worker completion
    await handle.dispatchOutboxOnce();

    // Simulate worker committing an outbox event (worker never mutates room queue tables!)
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

  it('rejects ?token= on audio endpoints, issues short-lived stream tickets, and blocks revoked guests', async () => {
    // Query-string account JWT and guestToken MUST be rejected
    await request(httpServer)
      .get(`/api/songs/${sampleSongId}/audio?variant=original&token=${encodeURIComponent(adminToken)}`)
      .expect(401);

    const createRoom = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Ticket Room' })
      .expect(201);
    const roomId: string = createRoom.body.session.id;
    const roomCode: string = createRoom.body.session.roomCode;

    const joinRes = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'Sam', clientType: 'singer' })
      .expect(200);
    const guestJwt: string = joinRes.body.guestJwt;
    const guestControllerId: string = joinRes.body.controllerId;

    await request(httpServer)
      .get(`/api/songs/${sampleSongId}/audio?variant=original&guestToken=${encodeURIComponent(guestJwt)}`)
      .expect(401);

    // Mint short-lived stream ticket via POST /api/songs/:id/stream-ticket
    const ticketRes = await request(httpServer)
      .post(`/api/songs/${sampleSongId}/stream-ticket`)
      .set('x-guest-token', guestJwt)
      .expect(200);
    const ticket: string = ticketRes.body.ticket;
    expect(ticket).toBeTruthy();

    // Ticket works for matching songId with RFC-7233 range + private no-store headers
    const audioRes = await request(httpServer)
      .get(`/api/songs/${sampleSongId}/audio?variant=instrumental&ticket=${encodeURIComponent(ticket)}`)
      .set('Range', 'bytes=0-7')
      .expect(206);
    expect(audioRes.headers['cache-control']).toBe('private, no-store');
    expect(audioRes.headers['referrer-policy']).toBe('no-referrer');

    // Ticket fails closed for a different songId
    await request(httpServer)
      .get(`/api/songs/${sampleSongId + 999}/audio?ticket=${encodeURIComponent(ticket)}`)
      .expect(403);

    // Revoking guest invalidates previously minted guest media tickets too
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/leave`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ controllerId: guestControllerId })
      .expect(200);

    await request(httpServer)
      .get(`/api/songs/${sampleSongId}/audio?ticket=${encodeURIComponent(ticket)}`)
      .expect(403);
  });

  it('enforces non-host user RBAC on HTTP room mutations and safe Zod socket validation', async () => {
    // Admin creates a non-admin secondary user
    await request(httpServer)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'member1', password: 'memberpassword123', role: 'user' })
      .expect(201);

    const memberLogin = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'member1', password: 'memberpassword123' })
      .expect(200);
    const memberToken = extractAuthCookieToken(memberLogin.headers['set-cookie']);
    expect(memberLogin.body).not.toHaveProperty('token');

    const hostRoom = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Host Exclusive Room' })
      .expect(201);
    const hostRoomId: string = hostRoom.body.session.id;

    // Non-host user CANNOT control, reorder, heartbeat, update lyrics-settings, or close host's room
    await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/play`)
      .set('Authorization', `Bearer ${memberToken}`)
      .expect(403);
    await request(httpServer)
      .put(`/api/karaoke/sessions/${hostRoomId}/queue/reorder`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ orderedItemIds: [] })
      .expect(403);
    await request(httpServer)
      .put(`/api/karaoke/sessions/${hostRoomId}/lyrics-settings`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ settings: { fontSize: 32 } })
      .expect(403);
    await request(httpServer)
      .post(`/api/karaoke/sessions/${hostRoomId}/close`)
      .set('Authorization', `Bearer ${memberToken}`)
      .expect(403);

    // Non-host user CANNOT join Socket.IO as stage/host_remote on host's room, and malformed payloads return { ok: false }
    const memberSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: memberToken },
      transports: ['websocket'],
    });
    await new Promise<void>((res) => memberSocket.on('connect', res));

    const badJoin = await new Promise<any>((res) =>
      memberSocket.emit('room:join', { sessionId: hostRoomId, role: 'stage' }, res),
    );
    expect(badJoin.ok).toBe(false);

    const malformedJoin = await new Promise<any>((res) =>
      memberSocket.emit('room:join', { bad: true }, res),
    );
    expect(malformedJoin.ok).toBe(false);

    const hostSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: adminToken },
      transports: ['websocket'],
    });
    await new Promise<void>((res) => hostSocket.on('connect', res));
    await new Promise<any>((res) =>
      hostSocket.emit('room:join', { sessionId: hostRoomId, role: 'stage' }, res),
    );

    const malformedCmd = await new Promise<any>((res) =>
      hostSocket.emit('playback:command', { command: 'NOT_A_VALID_CMD' }, res),
    );
    expect(malformedCmd.ok).toBe(false);

    const malformedSync = await new Promise<any>((res) =>
      hostSocket.emit('playback:sync', { positionSeconds: 'not-a-number' }, res),
    );
    expect(malformedSync.ok).toBe(false);

    memberSocket.disconnect();
    hostSocket.disconnect();
  });
});
