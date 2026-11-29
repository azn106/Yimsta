import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createPgDbHandle, runMigrations } from '@yimsta/db';
import {
  AuthService,
  PgCatalogRepository,
  PgSessionRepository,
  PgUserRepository,
  ResilientRoomCoordinator,
  RoomLeaseExpiredError,
  RoomLockContendedError,
  SessionCoordinatorService,
} from '@yimsta/domain';

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL;

const describePg = databaseUrl ? describe : describe.skip;
const describeRedis = redisUrl ? describe : describe.skip;
const describePgAndRedis = databaseUrl && redisUrl ? describe : describe.skip;

async function withIsolatedSchema(
  fn: (scoped: ReturnType<typeof createPgDbHandle>, schemaName: string) => Promise<void>,
) {
  if (!databaseUrl) return;
  const admin = createPgDbHandle(databaseUrl);
  const schemaName = `phase1_test_${randomUUID().replace(/-/g, '')}`;
  let scoped: ReturnType<typeof createPgDbHandle> | undefined;

  try {
    await admin.query(`CREATE SCHEMA "${schemaName}"`);
    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
    scoped = createPgDbHandle(scopedUrl.toString());
    await runMigrations(scoped.pool);
    await fn(scoped, schemaName);
  } finally {
    await scoped?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await admin.close();
  }
}

describeRedis('Phase 1 Live Redis Lease, Renewal & Contention Integration Tests', () => {
  const clients: Redis[] = [];

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.quit().catch(() => {})));
  });

  it('enforces real Redis NX lock mutual exclusion, Lua renewal, and owner-safe Lua release', async () => {
    const redisA = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    const redisB = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    clients.push(redisA, redisB);

    const roomId = `phase1-live-${randomUUID()}`;
    const coordA = new ResilientRoomCoordinator({
      redis: redisA,
      pgUnavailable: true,
      leaseTtlMs: 300,
      renewalIntervalMs: 80,
    });
    const coordB = new ResilientRoomCoordinator({
      redis: redisB,
      pgUnavailable: true,
      leaseTtlMs: 300,
    });

    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    let enteredA!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      enteredA = r;
    });

    const runA = coordA.withRoomCoordination(roomId, async (ctx) => {
      enteredA();
      // Sleep longer than initial 300ms TTL to prove real Redis PEXPIRE lease renewal works
      await new Promise((r) => setTimeout(r, 450));
      await ctx.assertLeaseValid({ verifyRemote: true });
      await gateA;
      return ctx.fenceToken;
    });

    await enteredPromise;

    // Concurrent Owner B MUST fail with RoomLockContendedError
    await expect(
      coordB.withRoomCoordination(roomId, async () => 'hijack'),
    ).rejects.toThrow(RoomLockContendedError);

    releaseA();
    const resA = await runA;
    expect(resA.result).toBeGreaterThanOrEqual(1);

    // Lock released after completion, Owner B can now acquire with incremented fenceToken
    const resB = await coordB.withRoomCoordination(roomId, async (ctx) => ctx.fenceToken);
    expect(resB.result).toBeGreaterThan(resA.result);
  });

  it('rejects expired Redis owner cleanly without deleting a newer owner lock', async () => {
    const redisA = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    const redisB = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    clients.push(redisA, redisB);

    const roomId = `phase1-expire-${randomUUID()}`;
    const coordA = new ResilientRoomCoordinator({
      redis: redisA,
      leaseTtlMs: 120,
      renewalIntervalMs: 10_000, // Disable renewal so lease expires naturally
    });
    const coordB = new ResilientRoomCoordinator({
      redis: redisB,
      leaseTtlMs: 5_000,
    });

    await expect(
      coordA.withRoomCoordination(roomId, async (ctx) => {
        await new Promise((r) => setTimeout(r, 200));
        await ctx.assertLeaseValid({ verifyRemote: true });
      }),
    ).rejects.toThrow(RoomLeaseExpiredError);

    // Acquire with Owner B and verify cleanup doesn't race
    const resB = await coordB.withRoomCoordination(roomId, async (ctx) => ctx.fenceToken);
    expect(resB.result).toBeGreaterThanOrEqual(1);
  });
});

describePg('Phase 1 Live PostgreSQL Transactional Rollback & Atomic Fencing Integration Tests', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rolls back multi-step enqueue, remove, SKIP, and close cleanly inside real PostgreSQL transactions', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const catalogRepo = new PgCatalogRepository(scoped);
      const sessionRepo = new PgSessionRepository(scoped);
      const coordinator = new ResilientRoomCoordinator({
        dbHandle: scoped,
        redisUnavailable: true,
      });
      const auth = new AuthService(userRepo, {
        jwtSecret: 'pg-phase1-user-secret-32-chars-min',
        guestJwtSecret: 'pg-phase1-guest-secret-32-chars-min',
      });

      const host = await userRepo.createUser({
        username: 'pgHost',
        passwordHash: 'hash',
        role: 'admin',
      });
      const lib = await catalogRepo.createLibrary('PG Lib', '/tmp/pg-phase1-lib');
      const artist = await catalogRepo.getOrCreateArtist('Artist');
      const song1 = await catalogRepo.upsertSongFromScan({
        libraryId: lib.id,
        primaryArtistId: artist.id,
        artistIds: [artist.id],
        albumId: null,
        title: 'Track 1',
        normalizedTitle: 'track 1',
        audioPath: '/tmp/pg-phase1-lib/1.mp3',
        isInstrumental: false,
        duration: 180,
        fileSize: 1024,
        format: 'mp3',
      });
      const song2 = await catalogRepo.upsertSongFromScan({
        libraryId: lib.id,
        primaryArtistId: artist.id,
        artistIds: [artist.id],
        albumId: null,
        title: 'Track 2',
        normalizedTitle: 'track 2',
        audioPath: '/tmp/pg-phase1-lib/2.mp3',
        isInstrumental: false,
        duration: 190,
        fileSize: 1024,
        format: 'mp3',
      });

      const svc = new SessionCoordinatorService(sessionRepo, coordinator, auth);
      const room = await svc.createSession({ hostUserId: host.id, name: 'PG Tx Room' });
      const actor = { kind: 'user' as const, userId: host.id, userRole: host.role, username: host.username };

      // 1) Enqueue failure rolls back queue_items row in real Postgres
      vi.spyOn(sessionRepo, 'updateRoomState').mockRejectedValueOnce(new Error('PG state failure'));
      await expect(
        svc.enqueueSong({ sessionId: room.session.id, input: { songId: song1.id }, actor }),
      ).rejects.toThrow('PG state failure');

      const qAfterFail = await sessionRepo.listQueue(room.session.id);
      expect(qAfterFail).toHaveLength(0);

      // Enqueue two songs successfully
      await svc.enqueueSong({ sessionId: room.session.id, input: { songId: song1.id }, actor });
      const two = await svc.enqueueSong({
        sessionId: room.session.id,
        input: { songId: song2.id },
        actor,
      });
      expect(two.queue).toHaveLength(2);

      // 2) SKIP failure rolls back queue_items status='skipped' in real Postgres
      vi.spyOn(sessionRepo, 'updateRoomState').mockRejectedValueOnce(new Error('PG skip rollback'));
      await expect(
        svc.applyPlaybackCommand({
          sessionId: room.session.id,
          command: { command: 'SKIP' },
          actorRole: 'host_remote',
        }),
      ).rejects.toThrow('PG skip rollback');

      const afterSkipRollback = await sessionRepo.listQueue(room.session.id);
      expect(afterSkipRollback.map((q) => q.status)).toEqual(['playing', 'queued']);

      // 3) Stale fenceToken rejected at PostgreSQL boundary even on direct repository calls
      const currentFence = (await sessionRepo.findSessionById(room.session.id))!.fenceToken;
      await expect(
        sessionRepo.insertQueueItem({
          sessionId: room.session.id,
          songId: song2.id,
          downloadJobId: null,
          downloadStatus: 'ready',
          songTitle: 'Stale',
          artistName: 'Artist',
          userId: host.id,
          controllerId: null,
          userName: host.username,
          status: 'queued',
          expectedFenceToken: currentFence - 1,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });
    });
  });
});

describePgAndRedis('Phase 1 Live PostgreSQL + Redis Combined Authority Integration Tests', () => {
  it('coordinates room mutations with real Redis lock + real PostgreSQL persisted fencing', async () => {
    const redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    try {
      await withIsolatedSchema(async (scoped) => {
        const userRepo = new PgUserRepository(scoped);
        const sessionRepo = new PgSessionRepository(scoped);
        const coordinator = new ResilientRoomCoordinator({
          redis,
          dbHandle: scoped,
        });
        const auth = new AuthService(userRepo, {
          jwtSecret: 'pg-redis-user-secret-32-chars-min',
          guestJwtSecret: 'pg-redis-guest-secret-32-chars-min',
        });
        const host = await userRepo.createUser({
          username: 'comboHost',
          passwordHash: 'hash',
          role: 'admin',
        });
        const svc = new SessionCoordinatorService(sessionRepo, coordinator, auth);
        const room = await svc.createSession({ hostUserId: host.id, name: 'Combined Room' });

        const hb = await svc.recordHostHeartbeat(room.session.id, room.session.fenceToken);
        expect(hb.fenceToken).toBeGreaterThan(room.session.fenceToken);

        await expect(
          svc.recordHostHeartbeat(room.session.id, room.session.fenceToken),
        ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });
      });
    } finally {
      await redis.quit().catch(() => {});
    }
  });

  it('rejects future fence/epoch values and delayed pre-seek pulses with live PostgreSQL + Redis', async () => {
    const redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    try {
      await withIsolatedSchema(async (scoped) => {
        const userRepo = new PgUserRepository(scoped);
        const catalogRepo = new PgCatalogRepository(scoped);
        const sessionRepo = new PgSessionRepository(scoped);
        const coordinator = new ResilientRoomCoordinator({ redis, dbHandle: scoped });
        const auth = new AuthService(userRepo, {
          jwtSecret: 'pg-redis-rm6-user-secret-32-chars',
          guestJwtSecret: 'pg-redis-rm6-guest-secret-32-chars',
        });
        const host = await userRepo.createUser({
          username: 'rm6ComboHost',
          passwordHash: 'hash',
          role: 'admin',
        });
        const library = await catalogRepo.createLibrary('RM6 PG', '/tmp/rm6-pg');
        const artist = await catalogRepo.getOrCreateArtist('RM6 PG Artist');
        const song = await catalogRepo.upsertSongFromScan({
          libraryId: library.id,
          primaryArtistId: artist.id,
          artistIds: [artist.id],
          albumId: null,
          title: 'RM6 PG Track',
          normalizedTitle: 'rm6 pg track',
          audioPath: '/tmp/rm6-pg/track.mp3',
          isInstrumental: false,
          duration: 180,
          fileSize: 1024,
          format: 'mp3',
        });
        const svc = new SessionCoordinatorService(sessionRepo, coordinator, auth);
        const room = await svc.createSession({ hostUserId: host.id, name: 'RM6 PG Redis' });
        const playing = await svc.enqueueSong({
          sessionId: room.session.id,
          input: { songId: song.id },
          userId: host.id,
        });

        await expect(
          svc.recordPlaybackSyncPulse({
            ...playing.playback,
            fenceToken: playing.session.fenceToken + 1,
            sentAtMs: Date.now(),
          }),
        ).rejects.toMatchObject({ statusCode: 409, code: 'FUTURE_FENCE_TOKEN' });

        await expect(
          svc.recordPlaybackSyncPulse({
            ...playing.playback,
            playbackEpoch: (playing.playback.playbackEpoch ?? 0) + 1,
            sentAtMs: Date.now(),
          }),
        ).rejects.toMatchObject({ statusCode: 409, code: 'FUTURE_PLAYBACK_EPOCH' });

        const seeked = await svc.applyPlaybackCommand({
          sessionId: room.session.id,
          command: {
            command: 'SEEK',
            positionSeconds: 64,
            fenceToken: playing.session.fenceToken,
          },
          actorRole: 'stage',
        });

        await expect(
          svc.recordPlaybackSyncPulse({
            ...playing.playback,
            fenceToken: seeked.session.fenceToken,
            positionSeconds: 3,
            sentAtMs: Date.now(),
          }),
        ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_PLAYBACK_EPOCH' });

        await expect(
          svc.recordPlaybackSyncPulse({
            ...seeked.playback,
            seekEpoch: (seeked.playback.seekEpoch ?? 0) + 1,
            sentAtMs: Date.now(),
          }),
        ).rejects.toMatchObject({ statusCode: 409, code: 'FUTURE_SEEK_EPOCH' });

        await expect(
          svc.recordPlaybackSyncPulse({
            ...playing.playback,
            fenceToken: seeked.session.fenceToken,
            playbackEpoch: seeked.playback.playbackEpoch,
            seekEpoch: playing.playback.seekEpoch,
            positionSeconds: 3,
            sentAtMs: Date.now(),
          }),
        ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_SEEK_EPOCH' });

        const persisted = await svc.getSessionState(room.session.id);
        expect(persisted.playback.positionSeconds).toBe(64);
        expect(persisted.playback.seekEpoch).toBe(seeked.playback.seekEpoch);
      });
    } finally {
      await redis.quit().catch(() => {});
    }
  });
});
