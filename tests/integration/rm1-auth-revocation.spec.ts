import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { io as ioClient, type Socket } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { loadConfig } from '@yimsta/config';
import { createPgDbHandle, runMigrations } from '@yimsta/db';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL;
const describePgAndRedis = databaseUrl && redisUrl ? describe : describe.skip;

async function withIsolatedSchema(fn: (scopedUrl: string) => Promise<void>) {
  if (!databaseUrl) return;
  const admin = createPgDbHandle(databaseUrl);
  const schemaName = `rm1_auth_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  let scoped: ReturnType<typeof createPgDbHandle> | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schemaName}"`);
    const url = new URL(databaseUrl);
    url.searchParams.set('options', `-c search_path=${schemaName}`);
    scoped = createPgDbHandle(url.toString());
    await runMigrations(scoped.pool);
    await fn(url.toString());
  } finally {
    await scoped?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await admin.close();
  }
}

async function connectSocket(baseUrl: string, auth: Record<string, unknown>): Promise<Socket> {
  const socket = ioClient(`${baseUrl}/karaoke`, {
    auth,
    transports: ['websocket'],
    reconnection: false,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
  return socket;
}

async function waitForDisconnect(socket: Socket): Promise<void> {
  if (!socket.connected) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Socket was not disconnected by auth revocation')), 5_000);
    socket.once('disconnect', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function expectConnectionRejected(baseUrl: string, auth: Record<string, unknown>): Promise<void> {
  const socket = ioClient(`${baseUrl}/karaoke`, {
    auth,
    transports: ['websocket'],
    reconnection: false,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Socket remained connected when realtime authentication should be rejected'));
      }, 5_000);
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      socket.once('connect_error', finish);
      // Nest gateway connection hooks run after the Socket.IO handshake, so
      // authentication rejection can be delivered as connect followed by disconnect.
      socket.once('disconnect', finish);
    });
  } finally {
    socket.disconnect();
  }
}

describePgAndRedis('RM1 multi-instance authentication revocation integration', () => {
  it('revokes user and guest sockets across API instances and fails closed across Redis reconnect', async () => {
    await withIsolatedSchema(async (scopedDatabaseUrl) => {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm1-auth-'));
      let first: YimstaNestHandle | undefined;
      let second: YimstaNestHandle | undefined;
      const sockets: Socket[] = [];
      try {
        const createConfig = (instance: string) =>
          loadConfig({
            ...process.env,
            NODE_ENV: 'test',
            PREVIEW_MODE: 'false',
            DATABASE_URL: scopedDatabaseUrl,
            REDIS_URL: redisUrl!,
            DATA_DIR: path.join(tmpRoot, instance),
            JWT_SECRET: 'rm1-integration-user-secret-32-characters',
            GUEST_JWT_SECRET: 'rm1-integration-guest-secret-32-chars',
          });

        first = await createYimstaNestApp({ mode: 'postgres', config: createConfig('api-a') });
        second = await createYimstaNestApp({ mode: 'postgres', config: createConfig('api-b') });
        await first.app.listen(0, '127.0.0.1');
        await second.app.listen(0, '127.0.0.1');
        const secondAddress = second.app.getHttpServer().address() as AddressInfo;
        const secondUrl = `http://127.0.0.1:${secondAddress.port}`;

        const user = await first.ctx.usersRepo.createUser({
          username: 'rm1-multi-instance',
          passwordHash: 'test-hash',
          role: 'admin',
        });
        const userSession = await first.ctx.authService.issueAndPersistUserSession(user);
        const userSocket = await connectSocket(secondUrl, { token: userSession.token });
        sockets.push(userSocket);

        vi.spyOn(first.ctx.usersRepo, 'revokeUserSessionByJti').mockRejectedValueOnce(
          new Error('simulated PostgreSQL revocation failure'),
        );
        const failedLogout = await request(first.app.getHttpServer())
          .post('/api/auth/logout')
          .set('Cookie', `yimsta_token=${encodeURIComponent(userSession.token)}`)
          .set('Origin', 'http://localhost:5173')
          .expect(503);
        expect(failedLogout.body.code).toBe('LOGOUT_REVOCATION_UNAVAILABLE');
        await expect(first.ctx.authService.authenticateUserToken(userSession.token)).resolves.toBeTruthy();

        const userDisconnected = waitForDisconnect(userSocket);
        await first.ctx.authService.logout(userSession.token);
        await userDisconnected;

        const room = await first.ctx.sessionCoordinator.createSession({
          hostUserId: user.id,
          name: 'RM1 guest revocation room',
        });
        const guest = await first.ctx.sessionCoordinator.joinSession({
          roomCode: room.session.roomCode,
          displayName: 'RM1 Guest',
          clientType: 'singer',
        });
        const guestSocket = await connectSocket(secondUrl, { guestJwt: guest.guestJwt });
        sockets.push(guestSocket);

        const guestDisconnected = waitForDisconnect(guestSocket);
        await first.ctx.sessionCoordinator.leaveSession(guest.sessionId, guest.controllerId);
        await guestDisconnected;

        const recoverySession = await first.ctx.authService.issueAndPersistUserSession(user);
        const beforeRedisLoss = await connectSocket(secondUrl, { token: recoverySession.token });
        sockets.push(beforeRedisLoss);

        const subscriber = second.ctx.redisSub;
        if (!subscriber) throw new Error('Expected Redis subscriber for second API instance');
        const redisLossDisconnect = waitForDisconnect(beforeRedisLoss);
        subscriber.disconnect();
        await redisLossDisconnect;

        // Existing login sessions remain valid, but new realtime connections
        // are blocked until the revocation subscriber has recovered.
        await expectConnectionRejected(secondUrl, { token: recoverySession.token });

        // Reconnect the subscriber before adapter teardown. The interrupted
        // socket must stay disconnected, while fresh authenticated sockets can
        // use the restored subscription and revoked credentials remain rejected.
        await subscriber.connect();
        await subscriber.ping();
        const readyDeadline = Date.now() + 5_000;
        while (!second.ctx.authRevocationReady && Date.now() < readyDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(second.ctx.authRevocationReady).toBe(true);
        await expectConnectionRejected(secondUrl, { token: userSession.token });

        const afterRedisRecovery = await connectSocket(secondUrl, { token: recoverySession.token });
        sockets.push(afterRedisRecovery);
        const recoveredDisconnect = waitForDisconnect(afterRedisRecovery);
        await first.ctx.authService.logout(recoverySession.token);
        await recoveredDisconnect;
      } finally {
        for (const socket of sockets) socket.disconnect();
        await second?.close().catch(() => {});
        await first?.close().catch(() => {});
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  it('keeps PostgreSQL login sessions valid but blocks realtime auth when Redis is unavailable at startup', async () => {
    await withIsolatedSchema(async (scopedDatabaseUrl) => {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm1-redis-startup-'));
      let handle: YimstaNestHandle | undefined;
      try {
        const config = loadConfig({
          ...process.env,
          NODE_ENV: 'test',
          PREVIEW_MODE: 'false',
          DATABASE_URL: scopedDatabaseUrl,
          REDIS_URL: redisUrl!,
          DATA_DIR: path.join(tmpRoot, 'api'),
          JWT_SECRET: 'rm1-integration-user-secret-32-characters',
          GUEST_JWT_SECRET: 'rm1-integration-guest-secret-32-chars',
        });
        handle = await createYimstaNestApp({
          mode: 'postgres',
          config,
          redisUnavailable: true,
        });
        await handle.app.listen(0, '127.0.0.1');
        const address = handle.app.getHttpServer().address() as AddressInfo;
        const baseUrl = `http://127.0.0.1:${address.port}`;
        const user = await handle.ctx.usersRepo.createUser({
          username: 'rm1-redis-startup',
          passwordHash: 'test-hash',
          role: 'admin',
        });
        const session = await handle.ctx.authService.issueAndPersistUserSession(user);

        expect(handle.ctx.authRevocationReady).toBe(false);
        await expect(handle.ctx.authService.authenticateUserToken(session.token)).resolves.toBeTruthy();
        await expectConnectionRejected(baseUrl, { token: session.token });
        await expect(handle.ctx.authService.authenticateUserToken(session.token)).resolves.toBeTruthy();
      } finally {
        await handle?.close().catch(() => {});
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });

});
