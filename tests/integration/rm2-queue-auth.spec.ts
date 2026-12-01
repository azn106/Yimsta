import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected yimsta_token Set-Cookie header');
  return decodeURIComponent(match[1]);
}

describe('RM2 HTTP & Socket.IO Room Queue Authorisation Integration Suite', () => {
  let tmpRoot: string;
  let handle: YimstaNestHandle;
  let httpServer: any;
  let baseUrl: string;
  let adminToken: string;
  let hostAToken: string;
  let hostBToken: string;
  let plainUserToken: string;
  let plainUserCookie: string;
  let sampleSongId: number;
  let enqueueTrackSpy: ReturnType<typeof vi.fn>;
  let onResolveHook: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm2-int-'));
    const libDir = path.join(tmpRoot, 'library');
    const dataDir = path.join(tmpRoot, 'data');
    await fs.mkdir(libDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(libDir, 'SZA - Snooze.mp3'), Buffer.from('FAKE_AUDIO_BYTES'));
    await fs.writeFile(path.join(libDir, 'SZA - Snooze.lrc'), '[00:01.00] Snooze\n');

    enqueueTrackSpy = vi.fn(async () => {});

    handle = await createYimstaNestApp({
      mode: 'memory',
      mediaLibraryRoot: tmpRoot,
      redisUnavailable: true,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATA_DIR: dataDir,
        PREVIEW_DATA_DIR: path.join(tmpRoot, 'preview'),
        JWT_SECRET: 'rm2-int-user-secret-32-chars-minimum',
        GUEST_JWT_SECRET: 'rm2-int-guest-secret-32-chars-minimum',
        PREVIEW_MODE: 'false',
        AUTO_REGISTER_SAMPLE_LIBRARY: 'false',
      },
      queuePort: {
        enqueueDownloadTrack: enqueueTrackSpy,
        enqueueReplacement: vi.fn(async () => {}),
      },
      resolver: {
        async resolveQuery(query: string, limit = 10, offset = 0) {
          if (onResolveHook) {
            const hook = onResolveHook;
            onResolveHook = null;
            await hook();
          }
          return Array.from({ length: limit }, (_, index) => ({
            id: `yt_mock${offset + index + 1}`,
            title: `${query} ${offset + index + 1}`,
            artist: 'Mock Artist',
            artists: ['Mock Artist'],
            album: null,
            duration: 180,
            source: 'youtube' as const,
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            artworkUrl: null,
          }));
        },
      },
    });

    await handle.app.listen(0);
    httpServer = handle.app.getHttpServer();
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'rm2admin',
        password: 'password123',
        libraryName: 'RM2 Test Lib',
        libraryPath: libDir,
      })
      .expect(201);
    adminToken = extractAuthCookieToken(setupRes.headers['set-cookie']);

    await request(httpServer)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'hosta', password: 'password123', role: 'user' })
      .expect(201);

    await request(httpServer)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'hostb', password: 'password123', role: 'user' })
      .expect(201);

    await request(httpServer)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'plainuser', password: 'password123', role: 'user' })
      .expect(201);

    const loginHostA = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'hosta', password: 'password123' })
      .expect(200);
    hostAToken = extractAuthCookieToken(loginHostA.headers['set-cookie']);

    const loginHostB = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'hostb', password: 'password123' })
      .expect(200);
    hostBToken = extractAuthCookieToken(loginHostB.headers['set-cookie']);

    const loginPlain = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'plainuser', password: 'password123' })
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
    await handle?.close();
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  async function emitJoin(socket: ClientSocket, sessionId: string, role: string) {
    return new Promise<any>((resolve) => {
      socket.emit('room:join', { sessionId, role }, resolve);
    });
  }

  it('returns bounded downloader search pages with a next offset', async () => {
    const response = await request(httpServer)
      .post('/api/downloader/resolve')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'pagination test', limit: 2, offset: 5 })
      .expect(201);

    expect(response.body.tracks).toHaveLength(2);
    expect(response.body.tracks[0].id).toBe('yt_mock6');
    expect(response.body.hasMore).toBe(true);
    expect(response.body.nextOffset).toBe(7);
  });

  it('scopes GET /sessions to hosted rooms for non-admins and blocks unjoined non-host users across HTTP & Socket.IO', async () => {
    const createA = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ name: 'Host A Secret Room' })
      .expect(201);
    const roomAId: string = createA.body.session.id;

    const createB = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostBToken}`)
      .send({ name: 'Host B Secret Room' })
      .expect(201);
    const roomBId: string = createB.body.session.id;

    // Seed an item in Room A as hostA
    const seedRes = await request(httpServer)
      .post(`/api/karaoke/sessions/${roomAId}/queue`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ songId: sampleSongId })
      .expect(201);
    const hostItemId: number = seedRes.body.state.queue[0].id;

    // RM2-02: GET /sessions only shows rooms owned by user, unless admin
    const hostAList = await request(httpServer)
      .get('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostAToken}`)
      .expect(200);
    expect(hostAList.body.sessions.map((s: any) => s.id)).toEqual([roomAId]);

    const plainList = await request(httpServer)
      .get('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(200);
    expect(plainList.body.sessions).toEqual([]);

    const adminList = await request(httpServer)
      .get('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const adminIds = adminList.body.sessions.map((s: any) => s.id);
    expect(adminIds).toContain(roomAId);
    expect(adminIds).toContain(roomBId);

    // Unjoined non-host user CANNOT view state, enqueue, delete, reorder, or leave Room A
    await request(httpServer)
      .get(`/api/karaoke/sessions/${roomAId}/state`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(403);

    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomAId}/queue`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .send({ songId: sampleSongId })
      .expect(403);

    const dlCallsBefore = enqueueTrackSpy.mock.calls.length;
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomAId}/queue`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .send({ title: 'Blocked', artist: 'Singer', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
      .expect(403);
    expect(enqueueTrackSpy.mock.calls.length).toBe(dlCallsBefore);

    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomAId}/queue/${hostItemId}`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .expect(403);

    await request(httpServer)
      .put(`/api/karaoke/sessions/${roomAId}/queue/reorder`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .send({ orderedItemIds: [hostItemId] })
      .expect(403);

    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomAId}/leave`)
      .set('Authorization', `Bearer ${plainUserToken}`)
      .send({ controllerId: 'ctrl_arbitrary' })
      .expect(403);

    // Same block applies when sent via HttpOnly yimsta_token cookie (with allowed Origin so we hit RM2 auth, not CSRF)
    const cookieBlocked = await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomAId}/queue/${hostItemId}`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .expect(403);
    expect(cookieBlocked.body.code).toBe('FORBIDDEN_ROOM_MEMBERSHIP');

    // Unjoined non-host user CANNOT join Room A over Socket.IO for ANY role
    const unjoinedSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: plainUserToken },
      transports: ['websocket'],
    });
    await new Promise<void>((res, rej) => {
      unjoinedSocket.once('connect', res);
      unjoinedSocket.once('connect_error', rej);
    });
    for (const role of ['guest', 'display', 'stage', 'host_remote']) {
      const ack = await emitJoin(unjoinedSocket, roomAId, role);
      expect(ack.ok).toBe(false);
    }
    unjoinedSocket.disconnect();

    // Admin retains full inspection & management capability across Host A's room
    await request(httpServer)
      .get(`/api/karaoke/sessions/${roomAId}/state`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomAId}/queue/${hostItemId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  it('removes a former host socket from room membership after host authority transfers', async () => {
    const created = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ name: 'Host Transfer Socket Room' })
      .expect(201);
    const roomId: string = created.body.session.id;

    const hostA = await handle.ctx.usersRepo.findByUsername('hosta');
    const hostB = await handle.ctx.usersRepo.findByUsername('hostb');
    expect(hostA).not.toBeNull();
    expect(hostB).not.toBeNull();

    const formerHostSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: hostAToken },
      transports: ['websocket'],
    });
    await new Promise<void>((resolve, reject) => {
      formerHostSocket.once('connect', resolve);
      formerHostSocket.once('connect_error', reject);
    });

    const formerHostJoin = await emitJoin(formerHostSocket, roomId, 'host_remote');
    expect(formerHostJoin.ok).toBe(true);

    await handle.ctx.sessionCoordinator.transferHost({
      sessionId: roomId,
      newHostUserId: hostB!.id,
      actingUserId: hostA!.id,
      actingUserRole: 'user',
      expectedFenceToken: formerHostJoin.fenceToken,
    });

    let formerHostReceivedState = false;
    formerHostSocket.on('room:state', () => {
      formerHostReceivedState = true;
    });

    // Session-state publication must prune the former host before broadcasting.
    await handle.ctx.onSessionStateChanged?.(roomId);
    expect(formerHostReceivedState).toBe(false);

    const formerHostHeartbeat = await new Promise<any>((resolve) =>
      formerHostSocket.emit(
        'host:heartbeat',
        { sessionId: roomId, fenceToken: formerHostJoin.fenceToken },
        resolve,
      ),
    );
    expect(formerHostHeartbeat.ok).toBe(false);

    const newHostSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: hostBToken },
      transports: ['websocket'],
    });
    await new Promise<void>((resolve, reject) => {
      newHostSocket.once('connect', resolve);
      newHostSocket.once('connect_error', reject);
    });

    const newHostJoin = await emitJoin(newHostSocket, roomId, 'host_remote');
    expect(newHostJoin.ok).toBe(true);

    const newHostState = new Promise<unknown>((resolve) =>
      newHostSocket.once('room:state', resolve),
    );
    await handle.ctx.onSessionStateChanged?.(roomId);
    await newHostState;
    expect(formerHostReceivedState).toBe(false);

    formerHostSocket.disconnect();
    newHostSocket.disconnect();
  });

  it('enforces dual-credential non-host user room membership, singerName pinning, queued-only guest delete, and read-only display role', async () => {
    const createRoom = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ name: 'Dual Cred Room' })
      .expect(201);
    const roomId: string = createRoom.body.session.id;
    const roomCode: string = createRoom.body.session.roomCode;

    // Host seeds Song 1 ('playing') and Song 2 ('queued')
    const hostFirst = await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ songId: sampleSongId })
      .expect(201);
    const hostPlayingId = hostFirst.body.state.queue[0].id;

    // Logged-in plainuser joins via room code as a bound singer guest
    const joinSinger = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'RealGuest', clientType: 'singer' })
      .expect(200);
    const singerJwt: string = joinSinger.body.guestJwt;
    const singerCtrlId: string = joinSinger.body.controllerId;

    // Also join a second singer and a read-only display controller
    const joinOtherSinger = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'OtherSinger', clientType: 'singer' })
      .expect(200);
    const otherSingerJwt: string = joinOtherSinger.body.guestJwt;

    const joinDisplay = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'TVWallDisplay', clientType: 'display' })
      .expect(200);
    const displayJwt: string = joinDisplay.body.guestJwt;

    // Browser sends BOTH Cookie (plainuser) + x-guest-token (RealGuest):
    // 1) Can read state
    await request(httpServer)
      .get(`/api/karaoke/sessions/${roomId}/state`)
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', singerJwt)
      .expect(200);

    // 2) Enqueue ignores spoofed singerName and attributes controllerId cleanly (NOT plainuser's userId)
    const guestEnqueue = await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', singerJwt)
      .send({ songId: sampleSongId, singerName: 'HostImpersonator' })
      .expect(201);
    const guestItem = guestEnqueue.body.state.queue[1];
    expect(guestItem.userName).toBe('RealGuest');
    expect(guestItem.controllerId).toBe(singerCtrlId);
    expect(guestItem.userId).toBeNull();

    // 3) CRITICAL RM2-01 check: plainuser cookie + x-guest-token CANNOT delete host's item!
    const dualDeleteHostRes = await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomId}/queue/${hostPlayingId}`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', singerJwt)
      .expect(403);
    expect(dualDeleteHostRes.body.code).toBe('FORBIDDEN_QUEUE_REMOVE');

    // 4) Other singer adds an item; RealGuest cannot delete OtherSinger's item
    const otherEnqueue = await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('x-guest-token', otherSingerJwt)
      .send({ songId: sampleSongId })
      .expect(201);
    const otherItem = otherEnqueue.body.state.queue[2];

    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomId}/queue/${otherItem.id}`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', singerJwt)
      .expect(403);

    // Invalid x-guest-token alongside valid non-host user cookie MUST fail (never fall back to user privilege)
    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomId}/queue/${guestItem.id}`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', 'invalid.guest.token')
      .expect(401);

    // 5) RealGuest CAN delete their own upcoming queued item with dual credentials
    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomId}/queue/${guestItem.id}`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', singerJwt)
      .expect(200);

    // 6) Host skips hostPlayingId so OtherSinger's item becomes 'playing'; OtherSinger CANNOT delete their own now-playing item (RM2-04)
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/skip`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .expect(200);

    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomId}/queue/${otherItem.id}`)
      .set('x-guest-token', otherSingerJwt)
      .expect(403);

    // Host skips OtherSinger's item -> status becomes 'skipped'; OtherSinger still CANNOT delete it
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/skip`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .expect(200);

    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomId}/queue/${otherItem.id}`)
      .set('x-guest-token', otherSingerJwt)
      .expect(403);

    // 7) Socket.IO dual credentials (yimsta_token cookie + auth.guestJwt) uses guest authority cleanly
    const dualSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { guestJwt: singerJwt },
      extraHeaders: { cookie: `yimsta_token=${encodeURIComponent(plainUserCookie)}` },
      transports: ['websocket'],
    });
    await new Promise<void>((res, rej) => {
      dualSocket.once('connect', res);
      dualSocket.once('connect_error', rej);
    });
    expect((await emitJoin(dualSocket, roomId, 'guest')).ok).toBe(true);
    expect((await emitJoin(dualSocket, roomId, 'stage')).ok).toBe(false);
    expect((await emitJoin(dualSocket, roomId, 'host_remote')).ok).toBe(false);
    dualSocket.disconnect();

    // 8) Display guest is strictly read-only across HTTP & Socket.IO (RM2-05)
    await request(httpServer)
      .get(`/api/karaoke/sessions/${roomId}/state`)
      .set('x-guest-token', displayJwt)
      .expect(200);

    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('x-guest-token', displayJwt)
      .send({ songId: sampleSongId })
      .expect(403);

    const spyCountBeforeDisplay = enqueueTrackSpy.mock.calls.length;
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('x-guest-token', displayJwt)
      .send({ title: 'Blocked DL', artist: 'Artist', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
      .expect(403);
    expect(enqueueTrackSpy.mock.calls.length).toBe(spyCountBeforeDisplay);

    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomId}/queue/${otherItem.id}`)
      .set('x-guest-token', displayJwt)
      .expect(403);

    await request(httpServer)
      .put(`/api/karaoke/sessions/${roomId}/queue/reorder`)
      .set('x-guest-token', displayJwt)
      .send({ orderedItemIds: [otherItem.id] })
      .expect(403);

    const displaySocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { guestJwt: displayJwt },
      transports: ['websocket'],
    });
    await new Promise<void>((res, rej) => {
      displaySocket.once('connect', res);
      displaySocket.once('connect_error', rej);
    });
    expect((await emitJoin(displaySocket, roomId, 'display')).ok).toBe(true);
    expect((await emitJoin(displaySocket, roomId, 'guest')).ok).toBe(false);
    expect((await emitJoin(displaySocket, roomId, 'stage')).ok).toBe(false);
    expect((await emitJoin(displaySocket, roomId, 'host_remote')).ok).toBe(false);
    displaySocket.disconnect();

    // 9) /api/downloader/resolve accepts valid bound guest, rejects invalid dual credentials & revoked/superseded guests
    await request(httpServer)
      .post('/api/downloader/resolve')
      .set('x-guest-token', singerJwt)
      .send({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
      .expect(201);

    await request(httpServer)
      .post('/api/downloader/resolve')
      .set('x-guest-token', 'invalid.guest.token')
      .send({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
      .expect(401);

    // Invalid x-guest-token on enqueue alongside non-host user cookie never falls back to cookie
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(plainUserCookie)}`)
      .set('x-guest-token', 'invalid.guest.token')
      .send({ songId: sampleSongId })
      .expect(401);

    // Reclaim RealGuest token -> old singerJwt is superseded across queue mutations and resolve
    const reclaimed = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({
        roomCode,
        controllerId: singerCtrlId,
        guestJwt: singerJwt,
        displayName: 'RealGuest',
        clientType: 'singer',
      })
      .expect(200);
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('x-guest-token', singerJwt)
      .send({ songId: sampleSongId })
      .expect(401);
    await request(httpServer)
      .post('/api/downloader/resolve')
      .set('x-guest-token', singerJwt)
      .send({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
      .expect(401);

    // Revoke controller via leave -> replacement token is also rejected
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/leave`)
      .set('x-guest-token', reclaimed.body.guestJwt)
      .send({})
      .expect(200);
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('x-guest-token', reclaimed.body.guestJwt)
      .send({ songId: sampleSongId })
      .expect(403);
    await request(httpServer)
      .post('/api/downloader/resolve')
      .set('x-guest-token', reclaimed.body.guestJwt)
      .send({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
      .expect(403);
  });

  it('prevents closed-room mutations, enforces download guest singerName pinning, and rolls back mid-flight aborted download jobs with zero orphans', async () => {
    const createRoom = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ name: 'Download & Close Room' })
      .expect(201);
    const roomId: string = createRoom.body.session.id;
    const roomCode: string = createRoom.body.session.roomCode;

    const joinRes = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'DlGuest', clientType: 'singer' })
      .expect(200);
    const guestJwt: string = joinRes.body.guestJwt;

    // Guest download enqueue pins userName to verified displayName and dispatches job cleanly
    const dlOk = await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('x-guest-token', guestJwt)
      .send({
        title: 'Valid DL Song',
        artist: 'Artist',
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        singerName: 'SpoofedDLName',
      })
      .expect(201);
    expect(dlOk.body.state.queue[0].userName).toBe('DlGuest');
    const validJobId: string = dlOk.body.downloadJobId;
    expect(validJobId).toBeTruthy();

    // Seed two upcoming items and test PUT /reorder validation (RM2-06)
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ songId: sampleSongId })
      .expect(201);
    const s2 = await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ songId: sampleSongId })
      .expect(201);
    const q1 = s2.body.state.queue.find((q: any) => q.status === 'queued' && q.songId === null)!;
    const q2 = s2.body.state.queue.find((q: any) => q.status === 'queued' && q.songId !== null)!;
    const playingItem = s2.body.state.queue.find((q: any) => q.status === 'playing')!;

    await request(httpServer)
      .put(`/api/karaoke/sessions/${roomId}/queue/reorder`)
      .set('x-guest-token', guestJwt)
      .send({ orderedItemIds: [q2.id, q1.id] })
      .expect(403);

    await request(httpServer)
      .put(`/api/karaoke/sessions/${roomId}/queue/reorder`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ orderedItemIds: [playingItem.id, q2.id, q1.id] })
      .expect(400);

    const reorderedRes = await request(httpServer)
      .put(`/api/karaoke/sessions/${roomId}/queue/reorder`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ orderedItemIds: [q2.id, q1.id] })
      .expect(200);
    expect(reorderedRes.body.state.queue.filter((q: any) => q.status === 'queued').map((q: any) => q.id)).toEqual([
      q2.id,
      q1.id,
    ]);

    // Simulate room closing mid-flight: assertCanMutateQueue passes, download_jobs+outbox are written,
    // and then the room is closed before enqueueDownloadPlaceholder acquires the lock -> 404 + zero orphans!
    const jobsBeforeAbort = (await handle.ctx.pipelineRepo.listDownloadJobs()).length;
    const outboxBeforeAbort = handle.ctx.memoryStore!.data.outboxEvents.length;
    const spyCountBeforeAbort = enqueueTrackSpy.mock.calls.length;

    const origCreateDl = handle.ctx.pipelineRepo.createDownloadJobWithTracksAndOutbox.bind(
      handle.ctx.pipelineRepo,
    );
    const spyCreateDl = vi
      .spyOn(handle.ctx.pipelineRepo, 'createDownloadJobWithTracksAndOutbox')
      .mockImplementationOnce(async (params) => {
        await origCreateDl(params);
        await handle.ctx.sessionRepo.closeSession(roomId, new Date());
      });

    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({
        title: 'Aborted Mid-Flight DL',
        artist: 'Artist',
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      })
      .expect(404);

    spyCreateDl.mockRestore();

    // Zero orphaned download_jobs, download_track_jobs, outbox_events, or BullMQ jobs!
    expect((await handle.ctx.pipelineRepo.listDownloadJobs()).length).toBe(jobsBeforeAbort);
    expect(handle.ctx.memoryStore!.data.outboxEvents.length).toBe(outboxBeforeAbort);
    expect(enqueueTrackSpy.mock.calls.length).toBe(spyCountBeforeAbort);

    // Closed room rejects subsequent catalog enqueue, download enqueue (no artifacts!), delete, reorder
    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ songId: sampleSongId })
      .expect(404);

    await request(httpServer)
      .post(`/api/karaoke/sessions/${roomId}/queue`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({
        title: 'Closed Room DL',
        artist: 'Artist',
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      })
      .expect(404);
    expect((await handle.ctx.pipelineRepo.listDownloadJobs()).length).toBe(jobsBeforeAbort);
    expect(enqueueTrackSpy.mock.calls.length).toBe(spyCountBeforeAbort);

    await request(httpServer)
      .delete(`/api/karaoke/sessions/${roomId}/queue/${q2.id}`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .expect(404);

    await request(httpServer)
      .put(`/api/karaoke/sessions/${roomId}/queue/reorder`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .send({ orderedItemIds: [q2.id, q1.id] })
      .expect(404);

    const closedState = await request(httpServer)
      .get(`/api/karaoke/sessions/${roomId}/state`)
      .set('Authorization', `Bearer ${hostAToken}`)
      .expect(200);
    expect(closedState.body.state.session.status).toBe('closed');
    expect(closedState.body.state.playback.playing).toBe(false);
  });
});
