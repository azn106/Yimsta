import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected the server to issue an HttpOnly yimsta_token cookie');
  return decodeURIComponent(match[1]);
}

describe('RM1 Final Authentication & Guest Identity Regression Suite', () => {
  let tmpRoot: string;
  let libDir: string;
  let handle: YimstaNestHandle;
  let httpServer: any;
  let baseUrl: string;
  let adminUserId: number;

  async function loginAdmin(): Promise<string> {
    const loginRes = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'rm1admin', password: 'password123' })
      .expect(200);
    return extractAuthCookieToken(loginRes.headers['set-cookie']);
  }

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm1-reg-'));
    libDir = path.join(tmpRoot, 'library');
    await fs.mkdir(libDir, { recursive: true });

    await fs.writeFile(path.join(libDir, 'Test - Song.mp3'), Buffer.from('FAKE_MP3'));
    await fs.writeFile(path.join(libDir, 'Test - Song.lrc'), '[00:01.00] Line 1\n');

    handle = await createYimstaNestApp({
      mode: 'memory',
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        YIMSTA_DATA_DIR: path.join(tmpRoot, 'data'),
        JWT_SECRET: 'rm1-reg-user-secret-32-chars-minimum',
        GUEST_JWT_SECRET: 'rm1-reg-guest-secret-32-chars-minimum',
        PREVIEW_MODE: 'true',
      },
    });

    await handle.app.listen(0);
    httpServer = handle.app.getHttpServer();
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Complete setup
    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'rm1admin',
        password: 'password123',
        libraryName: 'RM1 Lib',
        libraryPath: libDir,
      })
      .expect(201);

    adminUserId = setupRes.body.user.id;
  });

  afterAll(async () => {
    await handle.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('Test A: Logout invalidates active Socket.IO connection and rejects re-connection', async () => {
    const adminToken = await loginAdmin();

    const socket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: adminToken },
      transports: ['websocket'],
      timeout: 3000,
    });

    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.on('connect_error', reject);
    });
    expect(socket.connected).toBe(true);

    const disconnectPromise = new Promise<any>((resolve) => {
      socket.once('disconnect', resolve);
    });

    // Log out via API using Bearer token
    await request(httpServer)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    // Socket should receive disconnection due to session revocation
    await disconnectPromise;
    expect(socket.connected).toBe(false);

    // Re-connecting with the revoked token must fail handshake
    const rejectedSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: adminToken },
      transports: ['polling'],
      reconnection: false,
      timeout: 3000,
    });

    await new Promise<void>((resolve) => {
      rejectedSocket.once('connect_error', resolve);
    });
    expect(rejectedSocket.connected).toBe(false);
    rejectedSocket.disconnect();
  });

  it('Test B: Password change revokes all existing sessions for that user', async () => {
    const adminToken = await loginAdmin();
    const token1 = await loginAdmin();

    // Verify token1 works
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token1}`)
      .expect(200);

    // Change password via admin patch
    await request(httpServer)
      .patch(`/api/users/${adminUserId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ password: 'newpassword456' })
      .expect(200);

    // Old token1 must now be rejected with 401 SESSION_REVOKED
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token1}`)
      .expect(401);

    // Login with new password
    const loginNew = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'rm1admin', password: 'newpassword456' })
      .expect(200);
    const tokenNew = extractAuthCookieToken(loginNew.headers['set-cookie']);

    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${tokenNew}`)
      .expect(200);

    // Reset password back for subsequent tests
    await request(httpServer)
      .patch(`/api/users/${adminUserId}`)
      .set('Authorization', `Bearer ${tokenNew}`)
      .send({ password: 'password123' })
      .expect(200);
  });

  it('Test C: Role change revokes sessions and strips old administrator privileges', async () => {
    const adminToken = await loginAdmin();

    // Create a regular user
    const createReg = await request(httpServer)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'reguser', password: 'password123', role: 'user' })
      .expect(201);

    const regLogin = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'reguser', password: 'password123' })
      .expect(200);
    const regToken = extractAuthCookieToken(regLogin.headers['set-cookie']);
    const regUserId = createReg.body.user.id;

    // Elevate reguser to admin
    await request(httpServer)
      .patch(`/api/users/${regUserId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'admin' })
      .expect(200);

    // Old regToken sessions should be revoked by role change
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${regToken}`)
      .expect(401);

    // New admin login
    const newAdminLogin = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'reguser', password: 'password123' })
      .expect(200);
    const newAdminToken = extractAuthCookieToken(newAdminLogin.headers['set-cookie']);

    // Demote back to user
    await request(httpServer)
      .patch(`/api/users/${regUserId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'user' })
      .expect(200);

    // New token sessions revoked by demotion role change
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${newAdminToken}`)
      .expect(401);
  });

  it('Test D: Guest identity takeover rejection', async () => {
    const adminToken = await loginAdmin();

    // Create room
    const roomRes = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Takeover Room' })
      .expect(201);
    const roomCode = roomRes.body.session.roomCode;

    // Guest A joins
    const joinA = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'Alice', clientType: 'singer' })
      .expect(200);
    const controllerIdA = joinA.body.controllerId;

    // Guest B joins
    const joinB = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'Bob', clientType: 'singer' })
      .expect(200);
    const guestJwtB = joinB.body.guestJwt;

    // Attempt to reconnect using Guest A's controller ID with Guest B's guest JWT -> MUST be rejected (403 GUEST_IDENTITY_MISMATCH)
    await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({
        roomCode,
        controllerId: controllerIdA,
        guestJwt: guestJwtB,
        displayName: 'Impostor',
        clientType: 'singer',
      })
      .expect(403);
  });

  it('Test E: Revoked or superseded guest JWTs cannot reconnect', async () => {
    const adminToken = await loginAdmin();

    // Create room
    const roomRes = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Revoke Room' })
      .expect(201);
    const roomCode = roomRes.body.session.roomCode;
    const sessionId = roomRes.body.session.id;

    // Guest joins
    const joinRes = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'Charlie', clientType: 'singer' })
      .expect(200);
    const guestJwt = joinRes.body.guestJwt;
    const controllerId = joinRes.body.controllerId;

    // Leave / revoke guest controller
    await request(httpServer)
      .post(`/api/karaoke/sessions/${sessionId}/leave`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ controllerId })
      .expect(200);

    // Attempt to reconnect with old revoked guestJwt -> rejected (403 GUEST_REVOKED)
    await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({
        roomCode,
        controllerId,
        guestJwt,
        displayName: 'Charlie',
        clientType: 'singer',
      })
      .expect(403);
  });
});
