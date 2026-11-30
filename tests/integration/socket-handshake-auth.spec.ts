import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected server to set an HttpOnly yimsta_token cookie');
  return decodeURIComponent(match[1]);
}

function expectHandshakeRejection(url: string, opts: Parameters<typeof ioClient>[1]): Promise<Error> {
  return new Promise<Error>((resolve, reject) => {
    const socket = ioClient(url, {
      reconnection: false,
      timeout: 3000,
      ...opts,
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        socket.disconnect();
        reject(new Error('Timed out waiting for handshake rejection'));
      });
    }, 3000);

    socket.once('connect', () => {
      finish(() => {
        socket.disconnect();
        reject(new Error('Expected Socket.IO handshake rejection (connect_error), but socket connected'));
      });
    });

    socket.once('connect_error', (err) => {
      finish(() => {
        expect(socket.connected).toBe(false);
        socket.disconnect();
        resolve(err);
      });
    });
  });
}

describe('Socket.IO pre-connect handshake auth & guest JTI invalidation', () => {
  let tmpRoot: string;
  let libDir: string;
  let handle: YimstaNestHandle;
  let httpServer: any;
  let baseUrl: string;
  let adminToken: string;
  let sampleSongId: number;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-sock-auth-'));
    libDir = path.join(tmpRoot, 'library');
    await fs.mkdir(libDir, { recursive: true });
    await fs.writeFile(path.join(libDir, 'Fixture - Track.mp3'), Buffer.from('ID3_FAKE_MP3'));
    await fs.writeFile(path.join(libDir, 'Fixture - Track.lrc'), '[00:01.00] Line 1\n');

    handle = await createYimstaNestApp({
      mode: 'memory',
      mediaLibraryRoot: tmpRoot,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        YIMSTA_DATA_DIR: path.join(tmpRoot, 'data'),
        JWT_SECRET: 'handshake-user-secret-32-chars-min',
        GUEST_JWT_SECRET: 'handshake-guest-secret-32-chars-min',
        PREVIEW_MODE: 'true',
      },
    });

    // Simulate real PostgreSQL round-trip latency on guest controller lookup during socket auth
    const origFindSession = handle.ctx.sessionRepo.findSessionById.bind(handle.ctx.sessionRepo);
    const origFindController = handle.ctx.sessionRepo.findRoomController.bind(handle.ctx.sessionRepo);
    handle.ctx.sessionRepo.findSessionById = async (sessionId: string) => {
      await new Promise((r) => setTimeout(r, 20));
      return origFindSession(sessionId);
    };
    handle.ctx.sessionRepo.findRoomController = async (sessionId: string, controllerId: string) => {
      await new Promise((r) => setTimeout(r, 20));
      return origFindController(sessionId, controllerId);
    };

    await handle.app.listen(0);
    httpServer = handle.app.getHttpServer();
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'sockadmin',
        password: 'password123',
        libraryName: 'Socket Fixture Lib',
        libraryPath: libDir,
      })
      .expect(201);
    adminToken = extractAuthCookieToken(setupRes.headers['set-cookie']);

    const songsRes = await request(httpServer)
      .get('/api/songs')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    sampleSongId = songsRes.body.items[0].id;
  });

  afterAll(async () => {
    await handle.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('completes auth before connect under DB latency, rejects bad handshakes with connect_error, and disconnects superseded guest sockets', async () => {
    const roomRes = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Handshake Auth Room' })
      .expect(201);
    const sessionId = roomRes.body.session.id;
    const roomCode = roomRes.body.session.roomCode;

    // Invalid/missing token must trigger connect_error before connect
    await expectHandshakeRejection(`${baseUrl}/karaoke`, {
      auth: {},
      transports: ['websocket'],
    });
    await expectHandshakeRejection(`${baseUrl}/karaoke`, {
      auth: { token: 'invalid.jwt.token' },
      transports: ['polling'],
    });

    // Valid guest joins via HTTP and connects via Socket.IO
    const joinA = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'Alex', clientType: 'singer' })
      .expect(200);
    const controllerId = joinA.body.controllerId;
    const tokenA = joinA.body.guestJwt;

    // Emit room:join synchronously inside the 'connect' handler while DB auth latency is active
    const socketA: ClientSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: tokenA },
      transports: ['websocket'],
      timeout: 3000,
    });

    const ackA = await new Promise<any>((resolve, reject) => {
      socketA.once('connect', () => {
        socketA.emit('room:join', { sessionId, role: 'guest' }, resolve);
      });
      socketA.once('connect_error', reject);
    });
    expect(ackA?.ok).toBe(true);
    expect(socketA.connected).toBe(true);

    const roomErrorsA: Array<{ code?: string; message?: string }> = [];
    socketA.on('room:error', (payload) => roomErrorsA.push(payload));
    const disconnectPromiseA = new Promise<string>((resolve) => {
      socketA.once('disconnect', resolve);
    });

    // Reclaim controllerId with tokenA -> rotates token_jti and issues tokenB
    const joinB = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({
        roomCode,
        controllerId,
        guestJwt: tokenA,
        displayName: 'Alex',
        clientType: 'singer',
      })
      .expect(200);
    const tokenB = joinB.body.guestJwt;
    expect(tokenB).not.toBe(tokenA);

    // Active socketA must immediately disconnect upon supersession
    await Promise.race([
      disconnectPromiseA,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Expected superseded socketA to disconnect')), 3000),
      ),
    ]);
    expect(socketA.connected).toBe(false);
    expect(roomErrorsA.some((e) => e.code === 'GUEST_TOKEN_SUPERSEDED')).toBe(true);

    // Fresh connection using superseded tokenA must fail at handshake with connect_error
    await expectHandshakeRejection(`${baseUrl}/karaoke`, {
      auth: { token: tokenA },
      transports: ['polling'],
    });
    await expectHandshakeRejection(`${baseUrl}/karaoke`, {
      auth: { guestJwt: tokenA },
      transports: ['websocket'],
    });

    // Replacement tokenB connects, emits room:join immediately inside 'connect', and performs valid controller operations
    const socketB = ioClient(`${baseUrl}/karaoke`, {
      auth: { guestJwt: tokenB },
      transports: ['websocket'],
      timeout: 3000,
    });
    const ackB = await new Promise<any>((resolve, reject) => {
      socketB.once('connect', () => {
        socketB.emit('room:join', { sessionId, role: 'guest' }, resolve);
      });
      socketB.once('connect_error', reject);
    });
    expect(ackB?.ok).toBe(true);
    expect(socketB.connected).toBe(true);

    await request(httpServer)
      .post(`/api/karaoke/sessions/${sessionId}/queue`)
      .set('x-guest-token', tokenB)
      .send({ songId: sampleSongId, singerName: 'Alex' })
      .expect(201);

    socketB.disconnect();
  });

  it('authenticates user tokens & HttpOnly cookies at handshake and rejects revoked user sessions with connect_error', async () => {
    const loginRes = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'sockadmin', password: 'password123' })
      .expect(200);
    const cookieToken = extractAuthCookieToken(loginRes.headers['set-cookie']);

    const roomRes = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'User Auth Socket Room' })
      .expect(201);
    const sessionId = roomRes.body.session.id;

    // 1. Verify real Socket.IO HTTP handshake with HttpOnly Cookie header
    const openValid = await request(httpServer)
      .get('/socket.io/?EIO=4&transport=polling')
      .set('Cookie', `yimsta_token=${encodeURIComponent(cookieToken)}`)
      .expect(200);
    const sidValid = JSON.parse(openValid.text.slice(1)).sid as string;

    await request(httpServer)
      .post(`/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sidValid)}`)
      .set('Cookie', `yimsta_token=${encodeURIComponent(cookieToken)}`)
      .set('Content-Type', 'text/plain;charset=UTF-8')
      .send('40/karaoke,')
      .expect(200);

    const pollValid = await request(httpServer)
      .get(`/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sidValid)}`)
      .set('Cookie', `yimsta_token=${encodeURIComponent(cookieToken)}`)
      .expect(200);
    expect(pollValid.text).toContain('40/karaoke,');

    // 2. Connect real Socket.IO client, join immediately on connect, then revoke via logout
    const userSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: cookieToken },
      transports: ['websocket'],
      timeout: 3000,
    });

    const joinAck = await new Promise<any>((resolve, reject) => {
      userSocket.once('connect', () => {
        userSocket.emit('room:join', { sessionId, role: 'stage' }, resolve);
      });
      userSocket.once('connect_error', reject);
    });
    expect(userSocket.connected).toBe(true);
    expect(joinAck?.ok).toBe(true);

    const disconnectPromise = new Promise<string>((resolve) => {
      userSocket.once('disconnect', resolve);
    });

    await request(httpServer)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${cookieToken}`)
      .expect(200);

    await disconnectPromise;
    expect(userSocket.connected).toBe(false);

    // 3. Fresh handshake with revoked token must be rejected with connect_error
    await expectHandshakeRejection(`${baseUrl}/karaoke`, {
      auth: { token: cookieToken },
      transports: ['websocket'],
    });

    // 4. Fresh Engine.IO Cookie handshake after logout must return Socket.IO CONNECT_ERROR (44/karaoke)
    const openRevoked = await request(httpServer)
      .get('/socket.io/?EIO=4&transport=polling')
      .set('Cookie', `yimsta_token=${encodeURIComponent(cookieToken)}`)
      .expect(200);
    const sidRevoked = JSON.parse(openRevoked.text.slice(1)).sid as string;

    await request(httpServer)
      .post(`/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sidRevoked)}`)
      .set('Cookie', `yimsta_token=${encodeURIComponent(cookieToken)}`)
      .set('Content-Type', 'text/plain;charset=UTF-8')
      .send('40/karaoke,')
      .expect(200);

    const pollRevoked = await request(httpServer)
      .get(`/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sidRevoked)}`)
      .set('Cookie', `yimsta_token=${encodeURIComponent(cookieToken)}`)
      .expect(200);
    expect(pollRevoked.text).toContain('44/karaoke,');
  });
});
