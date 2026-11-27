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
  })
  it('atomically fences outbox-driven queue projections with real Redis and PostgreSQL', async () => {
    const redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    try {
      await withIsolatedSchema(async (scoped) => {
        const userRepo = new PgUserRepository(scoped);
        const catalogRepo = new PgCatalogRepository(scoped);
        const sessionRepo = new PgSessionRepository(scoped);
        const coordinator = new ResilientRoomCoordinator({ redis, dbHandle: scoped });
        const auth = new AuthService(userRepo, {
          jwtSecret: 'pg-redis-projection-user-secret-min',
          guestJwtSecret: 'pg-redis-projection-guest-secret-min',
        });
        const host = await userRepo.createUser({
          username: 'projectionHost',
          passwordHash: 'hash',
          role: 'admin',
        });
        const lib = await catalogRepo.createLibrary('Projection Lib', '/tmp/pg-projection-lib');
        const artist = await catalogRepo.getOrCreateArtist('Artist');
        const song = await catalogRepo.upsertSongFromScan({
          libraryId: lib.id,
          primaryArtistId: artist.id,
          artistIds: [artist.id],
          albumId: null,
          title: 'Projection Track',
          normalizedTitle: 'projection track',
          audioPath: '/tmp/pg-projection-lib/track.mp3',
          isInstrumental: false,
          duration: 180,
          fileSize: 1024,
          format: 'mp3',
        });
        const svc = new SessionCoordinatorService(sessionRepo, coordinator, auth);
        const room = await svc.createSession({ hostUserId: host.id, name: 'Projection Room' });
        const downloadJobId = 'pg-redis-projection-job';
        await svc.enqueueDownloadPlaceholder({
          sessionId: room.session.id,
          input: { title: 'Projection Track', artist: 'Artist' },
          downloadJobId,
          actor: {
            kind: 'user',
            userId: host.id,
            userRole: host.role,
            username: host.username,
          },
        });

        const before = await sessionRepo.findSessionById(room.session.id);
        const readyEvent = {
          eventType: 'media.track.ready',
          payload: { downloadJobId, trackJobId: 'projection-track-job', songId: song.id },
        } as any;

        vi.spyOn(sessionRepo, 'updateRoomState').mockRejectedValueOnce(
          new Error('PG outbox projection rollback'),
        );
        await expect(svc.handleOutboxEvent(readyEvent)).rejects.toThrow(
          'PG outbox projection rollback',
        );

        const rolledBackQueue = await sessionRepo.listQueue(room.session.id);
        const afterRollbackSession = await sessionRepo.findSessionById(room.session.id);
        expect(afterRollbackSession?.fenceToken).toBe(before?.fenceToken);
        expect(rolledBackQueue).toHaveLength(1);
        expect(rolledBackQueue[0]).toMatchObject({
          downloadJobId,
          songId: null,
          downloadStatus: 'queued',
          status: 'queued',
        });

        const affected = await svc.handleOutboxEvent(readyEvent);
        const committed = await svc.getSessionState(room.session.id);
        expect(affected).toEqual([room.session.id]);
        expect(committed.session.fenceToken).toBeGreaterThan(before!.fenceToken);
        expect(committed.queue[0]).toMatchObject({
          downloadJobId,
          songId: song.id,
          downloadStatus: 'ready',
          status: 'playing',
        });
        expect(committed.playback.songId).toBe(song.id);
      });
    } finally {
      await redis.quit().catch(() => {});
    }
  });
;
});
