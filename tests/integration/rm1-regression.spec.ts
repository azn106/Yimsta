import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgDbHandle, runMigrations, type DbHandle } from '@yimsta/db';
import { PgUserRepository, verifyHs256Jwt } from '@yimsta/domain';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';
import type { UserJwtClaims, GuestJwtClaims } from '@yimsta/contracts';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected the server to issue an HttpOnly yimsta_token cookie');
  return decodeURIComponent(match[1]);
}

describePostgres('RM1 PostgreSQL Final Authentication & Guest Identity Regression Suite', () => {
  let tmpRoot: string;
  let libDir: string;
  let adminDbHandle: DbHandle;
  let schemaName: string;
  let scopedDbHandle: DbHandle;
  let handle: YimstaNestHandle;
  let httpServer: any;
  let baseUrl: string;
  let adminUserId: number;

  async function loginAdmin(password = 'password123'): Promise<string> {
    const loginRes = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'rm1admin', password })
      .expect(200);
    return extractAuthCookieToken(loginRes.headers['set-cookie']);
  }

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required for PostgreSQL RM1 regression tests');

    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm1-pg-'));
    libDir = path.join(tmpRoot, 'library');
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
    schemaName = `rm1_reg_${randomUUID().replace(/-/g, '')}`;
    await adminDbHandle.query(`CREATE SCHEMA "${schemaName}"`);

    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
    scopedDbHandle = createPgDbHandle(scopedUrl.toString());
    await runMigrations(scopedDbHandle.pool);

    handle = await createYimstaNestApp({
      mode: 'postgres',
      mediaLibraryRoot: tmpRoot,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: databaseUrl,
        REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379',
        PREVIEW_DATABASE_URL: scopedUrl.toString(),
        DATA_DIR: dataDir,
        PREVIEW_DATA_DIR: previewDataDir,
        JWT_SECRET: 'rm1-pg-user-secret-32-chars-minimum',
        GUEST_JWT_SECRET: 'rm1-pg-guest-secret-32-chars-minimum',
        PREVIEW_MODE: 'true',
      },
    });

    await handle.app.listen(0);
    httpServer = handle.app.getHttpServer();
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'rm1admin',
        password: 'password123',
        libraryName: 'RM1 PG Lib',
        libraryPath: libDir,
      })
      .expect(201);

    adminUserId = setupRes.body.user.id;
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

  it('Test A: Login persists session in PostgreSQL, logout revokes it, and active socket disconnects', async () => {
    const adminToken = await loginAdmin();
    const claims = verifyHs256Jwt<UserJwtClaims>(adminToken, 'rm1-pg-user-secret-32-chars-minimum');

    // Persistence assertion: Session exists in DB and is active
    const userRepo = new PgUserRepository(scopedDbHandle);
    const sessionRecord = await userRepo.findUserSessionByJti(claims.jti);
    expect(sessionRecord).not.toBeNull();
    expect(sessionRecord?.userId).toBe(adminUserId);
    expect(sessionRecord?.revokedAt).toBeNull();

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

    // Log out via API
    await request(httpServer)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    // Persistence assertion: revoked_at is populated in PostgreSQL after logout
    const revokedRecord = await userRepo.findUserSessionByJti(claims.jti);
    expect(revokedRecord?.revokedAt).not.toBeNull();

    await disconnectPromise;
    expect(socket.connected).toBe(false);
  });

  it('Test B: Password change revokes all existing sessions in PostgreSQL', async () => {
    const token1 = await loginAdmin();
    const claims1 = verifyHs256Jwt<UserJwtClaims>(token1, 'rm1-pg-user-secret-32-chars-minimum');
    const adminToken = await loginAdmin();

    const userRepo = new PgUserRepository(scopedDbHandle);
    const s1 = await userRepo.findUserSessionByJti(claims1.jti);
    expect(s1?.revokedAt).toBeNull();

    // Change password
    await request(httpServer)
      .patch(`/api/users/${adminUserId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ password: 'newpassword456' })
      .expect(200);

    // Persistence assertion: all sessions for adminUserId have revoked_at not null
    const allSessions = await scopedDbHandle.query(
      'SELECT * FROM user_sessions WHERE user_id = $1',
      [adminUserId],
    );
    expect(allSessions.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of allSessions.rows) {
      expect(row.revoked_at).not.toBeNull();
    }

    // Token1 rejected with 401
    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token1}`)
      .expect(401);

    // Reset password back
    const loginNew = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'rm1admin', password: 'newpassword456' })
      .expect(200);
    const tokenNew = extractAuthCookieToken(loginNew.headers['set-cookie']);

    await request(httpServer)
      .patch(`/api/users/${adminUserId}`)
      .set('Authorization', `Bearer ${tokenNew}`)
      .send({ password: 'password123' })
      .expect(200);
  });

  it('Test C: Role change revokes sessions in PostgreSQL', async () => {
    const adminToken = await loginAdmin();

    const createReg = await request(httpServer)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'reguserpg', password: 'password123', role: 'user' })
      .expect(201);
    const regUserId = createReg.body.user.id;

    const regLogin = await request(httpServer)
      .post('/api/auth/login')
      .send({ username: 'reguserpg', password: 'password123' })
      .expect(200);
    const regToken = extractAuthCookieToken(regLogin.headers['set-cookie']);
    const regClaims = verifyHs256Jwt<UserJwtClaims>(regToken, 'rm1-pg-user-secret-32-chars-minimum');

    const userRepo = new PgUserRepository(scopedDbHandle);
    const preSession = await userRepo.findUserSessionByJti(regClaims.jti);
    expect(preSession?.revokedAt).toBeNull();

    // Elevate to admin
    await request(httpServer)
      .patch(`/api/users/${regUserId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'admin' })
      .expect(200);

    // Persistence assertion: sessions for regUserId are revoked
    const postSession = await userRepo.findUserSessionByJti(regClaims.jti);
    expect(postSession?.revokedAt).not.toBeNull();

    await request(httpServer)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${regToken}`)
      .expect(401);
  });

  it('Test D: Guest identity takeover rejection', async () => {
    const adminToken = await loginAdmin();
    const roomRes = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'PG Takeover Room' })
      .expect(201);
    const roomCode = roomRes.body.session.roomCode;

    const joinA = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'Alice', clientType: 'singer' })
      .expect(200);
    const controllerIdA = joinA.body.controllerId;

    const joinB = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'Bob', clientType: 'singer' })
      .expect(200);
    const guestJwtB = joinB.body.guestJwt;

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

  it('Test E: Dedicated superseded guest identity test with real HTTP and Socket.IO flows', async () => {
    const adminToken = await loginAdmin();
    const roomRes = await request(httpServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Superseded Room' })
      .expect(201);
    const roomCode = roomRes.body.session.roomCode;
    const sessionId = roomRes.body.session.id;

    // 1 & 2. Join as Guest A
    const joinA = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({ roomCode, displayName: 'Charlie', clientType: 'singer' })
      .expect(200);
    const controllerIdA = joinA.body.controllerId;
    const tokenA = joinA.body.guestJwt;
    const claimsA = verifyHs256Jwt<GuestJwtClaims>(tokenA, 'rm1-pg-guest-secret-32-chars-minimum');

    // Verify initial controller record in PostgreSQL stores tokenA's JTI
    const ctrlRowPre = await scopedDbHandle.query(
      'SELECT token_jti FROM room_controllers WHERE controller_id = $1',
      [controllerIdA],
    );
    expect(ctrlRowPre.rows[0]?.token_jti).toBe(claimsA.jti);

    // 3 & 4. Connect Guest A to Socket.IO namespace
    const socketA = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: tokenA },
      transports: ['websocket'],
      timeout: 3000,
    });

    await new Promise<void>((resolve, reject) => {
      socketA.once('connect', resolve);
      socketA.on('connect_error', reject);
    });
    expect(socketA.connected).toBe(true);

    const ackA = await new Promise<any>((resolve) => {
      socketA.emit('room:join', { sessionId, role: 'guest' }, resolve);
    });
    expect(ackA?.ok).toBe(true);

    const disconnectPromiseA = new Promise<any>((resolve) => {
      socketA.once('disconnect', resolve);
    });

    // 5. Reconnect using Guest A's controllerId and tokenA through real join endpoint (issues tokenB)
    const joinRe = await request(httpServer)
      .post('/api/karaoke/sessions/join')
      .send({
        roomCode,
        controllerId: controllerIdA,
        guestJwt: tokenA,
        displayName: 'Charlie',
        clientType: 'singer',
      })
      .expect(200);
    const tokenB = joinRe.body.guestJwt;
    const claimsB = verifyHs256Jwt<GuestJwtClaims>(tokenB, 'rm1-pg-guest-secret-32-chars-minimum');

    // 6. Verify PostgreSQL stores new JTI from tokenB, not tokenA
    const ctrlRowPost = await scopedDbHandle.query(
      'SELECT token_jti FROM room_controllers WHERE controller_id = $1',
      [controllerIdA],
    );
    expect(ctrlRowPost.rows[0]?.token_jti).toBe(claimsB.jti);
    expect(ctrlRowPost.rows[0]?.token_jti).not.toBe(claimsA.jti);

    // 7. Verify active socket authenticated with tokenA is immediately disconnected
    await Promise.race([
      disconnectPromiseA,
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                'Expected active socket authenticated with tokenA to be immediately disconnected when tokenA was superseded',
              ),
            ),
          3000,
        ),
      ),
    ]);
    expect(socketA.connected).toBe(false);

    // 8. Attempt fresh Socket.IO connection using tokenA; must be rejected
    const rejectedSocket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: tokenA },
      transports: ['polling'],
      reconnection: false,
      timeout: 3000,
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Expected tokenA reconnection attempt to be rejected')),
        3000,
      );
      rejectedSocket.once('connect', () => {
        clearTimeout(timer);
        reject(new Error('Expected tokenA reconnection attempt to be rejected, but it connected'));
      });
      rejectedSocket.once('connect_error', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    expect(rejectedSocket.connected).toBe(false);
    rejectedSocket.disconnect();

    // 9. Verify superseded tokenA is also rejected by bound guest HTTP endpoint
    await request(httpServer)
      .get(`/api/karaoke/sessions/${sessionId}/state`)
      .set('x-guest-token', tokenA)
      .expect(401);

    // 10. Connect using tokenB, join same room, and verify replacement identity remains valid
    const socketB = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: tokenB },
      transports: ['websocket'],
      timeout: 3000,
    });

    await new Promise<void>((resolve, reject) => {
      socketB.once('connect', resolve);
      socketB.on('connect_error', reject);
    });
    expect(socketB.connected).toBe(true);

    const ackB = await new Promise<any>((resolve) => {
      socketB.emit('room:join', { sessionId, role: 'guest' }, resolve);
    });
    expect(ackB?.ok).toBe(true);

    const stateResB = await request(httpServer)
      .get(`/api/karaoke/sessions/${sessionId}/state`)
      .set('x-guest-token', tokenB)
      .expect(200);
    expect(stateResB.body.state?.session?.id).toBe(sessionId);

    socketB.disconnect();
  });
});
