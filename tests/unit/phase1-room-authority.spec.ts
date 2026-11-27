import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoordinationUnavailableError, InMemoryYimstaStore } from '@yimsta/db';
import {
  AuthService,
  InMemoryCatalogRepository,
  InMemorySessionRepository,
  InMemoryUserRepository,
  PgSessionRepository,
  RELEASE_ROOM_LOCK_LUA,
  RENEW_ROOM_LOCK_LUA,
  type RedisLikeClient,
  ResilientRoomCoordinator,
  RoomLeaseExpiredError,
  RoomLockContendedError,
  RoomLockRenewalError,
  RoomOwnershipLostError,
  SessionCoordinatorService,
  SessionDomainError,
} from '@yimsta/domain';
import { YimstaExceptionFilter } from '../../apps/api/src/runtime/error-filter.js';

/**
 * Stateful in-memory Redis mock supporting PX TTL expiration, NX, and real RENEW/RELEASE Lua behavior.
 */
function createStatefulRedis() {
  const entries = new Map<string, { value: string; expiresAtMs: number | null }>();
  const counters = new Map<string, number>();

  const prune = (key: string) => {
    const entry = entries.get(key);
    if (entry && entry.expiresAtMs !== null && Date.now() >= entry.expiresAtMs) {
      entries.delete(key);
    }
  };

  const client: RedisLikeClient & {
    forceExpire: (key: string) => void;
    forceHijack: (key: string, newOwner: string, ttlMs?: number) => void;
    peek: (key: string) => string | null;
    failNextEvalWith: (err: Error) => void;
    failNextGetWith: (err: Error) => void;
  } = {
    async set(key: string, value: string, ...args: any[]) {
      prune(key);
      let px: number | null = null;
      let nx = false;
      for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]).toUpperCase();
        if (arg === 'PX') {
          px = Number(args[i + 1]);
          i += 1;
        } else if (arg === 'NX') {
          nx = true;
        }
      }
      if (nx && entries.has(key)) {
        return null;
      }
      entries.set(key, {
        value: String(value),
        expiresAtMs: px !== null ? Date.now() + px : null,
      });
      return 'OK';
    },
    async get(key: string) {
      if (pendingGetError) {
        const err = pendingGetError;
        pendingGetError = null;
        throw err;
      }
      prune(key);
      if (entries.has(key)) return entries.get(key)!.value;
      if (counters.has(key)) return String(counters.get(key)!);
      return null;
    },
    async del(key: string) {
      prune(key);
      const existed = entries.delete(key) || counters.delete(key);
      return existed ? 1 : 0;
    },
    async incr(key: string) {
      const next = (counters.get(key) ?? Number(entries.get(key)?.value ?? 0)) + 1;
      counters.set(key, next);
      entries.set(key, { value: String(next), expiresAtMs: null });
      return next;
    },
    async eval(script: string, _numKeys: number, ...args: any[]) {
      if (pendingEvalError) {
        const err = pendingEvalError;
        pendingEvalError = null;
        throw err;
      }
      const key = String(args[0]);
      const owner = String(args[1]);
      prune(key);
      const current = entries.get(key);
      if (!current || current.value !== owner) {
        return 0;
      }
      if (script.includes('pexpire')) {
        const ttlMs = Number(args[2]);
        current.expiresAtMs = Date.now() + ttlMs;
        return 1;
      }
      if (script.includes('del')) {
        entries.delete(key);
        return 1;
      }
      return 0;
    },
    async ping() {
      return 'PONG';
    },
    forceExpire(key: string) {
      entries.delete(key);
    },
    forceHijack(key: string, newOwner: string, ttlMs = 10_000) {
      entries.set(key, { value: newOwner, expiresAtMs: Date.now() + ttlMs });
    },
    peek(key: string) {
      prune(key);
      return entries.get(key)?.value ?? null;
    },
    failNextEvalWith(err: Error) {
      pendingEvalError = err;
    },
    failNextGetWith(err: Error) {
      pendingGetError = err;
    },
  };

  let pendingEvalError: Error | null = null;
  let pendingGetError: Error | null = null;

  return client;
}

async function createRoomFixture(opts?: { useRedis?: boolean; leaseTtlMs?: number }) {
  const store = new InMemoryYimstaStore();
  const redis = opts?.useRedis === false ? undefined : createStatefulRedis();
  const coordinator = new ResilientRoomCoordinator({
    redis,
    inMemoryStore: store,
    redisUnavailable: opts?.useRedis === false,
    leaseTtlMs: opts?.leaseTtlMs ?? 10_000,
  });
  const userRepo = new InMemoryUserRepository(store);
  const catalogRepo = new InMemoryCatalogRepository(store);
  const sessionRepo = new InMemorySessionRepository(store);
  const auth = new AuthService(userRepo, {
    jwtSecret: 'phase1-user-secret-32-chars-minimum',
    guestJwtSecret: 'phase1-guest-secret-32-chars-minimum',
  });

  const host = await userRepo.createUser({
    username: 'stageHost',
    passwordHash: 'hash',
    role: 'user',
  });
  const coHost = await userRepo.createUser({
    username: 'coHost',
    passwordHash: 'hash',
    role: 'admin',
  });
  const lib = await catalogRepo.createLibrary('Main', '/tmp/phase1-lib');
  const artist = await catalogRepo.getOrCreateArtist('SZA');
  const song1 = await catalogRepo.upsertSongFromScan({
    libraryId: lib.id,
    primaryArtistId: artist.id,
    artistIds: [artist.id],
    albumId: null,
    title: 'Snooze',
    normalizedTitle: 'snooze',
    audioPath: '/tmp/phase1-lib/snooze.mp3',
    isInstrumental: false,
    duration: 201,
    fileSize: 2048,
    format: 'mp3',
  });
  const song2 = await catalogRepo.upsertSongFromScan({
    libraryId: lib.id,
    primaryArtistId: artist.id,
    artistIds: [artist.id],
    albumId: null,
    title: 'Kill Bill',
    normalizedTitle: 'kill bill',
    audioPath: '/tmp/phase1-lib/kill-bill.mp3',
    isInstrumental: false,
    duration: 153,
    fileSize: 2048,
    format: 'mp3',
  });

  const svc = new SessionCoordinatorService(sessionRepo, coordinator, auth);
  const room = await svc.createSession({ hostUserId: host.id, name: 'Phase 1 Room' });

  return {
    store,
    redis,
    coordinator,
    userRepo,
    catalogRepo,
    sessionRepo,
    auth,
    svc,
    host,
    coHost,
    song1,
    song2,
    sessionId: room.session.id,
    roomCode: room.session.roomCode,
  };
}

describe('Phase 1 — Room Authority, Redis Leases, Fencing & Transactional Mutations', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('1. Redis Room-Lock Ownership & Contention Handling', () => {
    it('enforces single concurrent owner in Redis and NEVER falls back to PG advisory lock on contention', async () => {
      const store = new InMemoryYimstaStore();
      const redis = createStatefulRedis();
      const pgLockSpy = vi.spyOn(store, 'withLock');
      const pgQuerySpy = vi.fn(async () => ({ rows: [], rowCount: 0 }));
      const fakeDbHandle = {
        query: pgQuerySpy,
        withTransaction: vi.fn(async (fn: any) => {
          const mockClient = {
            query: vi.fn(async (sql: string) => {
              if (sql.includes('UPDATE sessions SET fence_token')) {
                throw new Error('PG fallback fence increment MUST NOT run during test');
              }
              return { rows: [], rowCount: 0 };
            }),
          };
          return fn({}, mockClient);
        }),
      } as any;

      const coord = new ResilientRoomCoordinator({
        redis,
        dbHandle: fakeDbHandle,
      });
      const memCoord = new ResilientRoomCoordinator({
        redis,
        inMemoryStore: store,
      });

      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let enteredFirst!: () => void;
      const firstEntered = new Promise<void>((resolve) => {
        enteredFirst = resolve;
      });

      const firstRun = coord.withRoomCoordination('room-contend', async (ctx) => {
        expect(ctx.degradedCoordination).toBe(false);
        expect(ctx.leaseState()).toBe('acquired');
        enteredFirst();
        await firstGate;
        return 'owner-a';
      });

      await firstEntered;

      // Second concurrent caller hits contended lock -> must throw RoomLockContendedError, NEVER PG fallback
      await expect(
        memCoord.withRoomCoordination('room-contend', async () => 'owner-b'),
      ).rejects.toThrow(RoomLockContendedError);

      await expect(
        coord.withRoomCoordination('room-contend', async () => 'owner-b-2'),
      ).rejects.toThrow(RoomLockContendedError);

      // Neither PG fallback nor premature fence persistence ran while Owner A was inside callback or during contention
      expect(pgLockSpy).toHaveBeenCalledTimes(0);
      expect(fakeDbHandle.withTransaction).toHaveBeenCalledTimes(0);
      expect(pgQuerySpy).toHaveBeenCalledTimes(1);

      releaseFirst();
      const result = await firstRun;
      expect(result.result).toBe('owner-a');
      expect(fakeDbHandle.withTransaction).toHaveBeenCalledTimes(1); // Only Owner A's post-success syncPersistedFenceToken
      expect(redis.peek('yimsta:room:lock:room-contend')).toBeNull();
    });

    it('supports bounded Redis retry wait when acquireTimeoutMs > 0 without touching PG fallback', async () => {
      const store = new InMemoryYimstaStore();
      const redis = createStatefulRedis();
      const coord = new ResilientRoomCoordinator({
        redis,
        inMemoryStore: store,
        retryDelayMs: 10,
      });

      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      let entered!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        entered = r;
      });

      const first = coord.withRoomCoordination('room-retry', async () => {
        entered();
        await gate;
        return 'first';
      });
      await enteredPromise;

      setTimeout(() => releaseFirst(), 30);

      const second = await coord.withRoomCoordination(
        'room-retry',
        async (ctx) => {
          expect(ctx.degradedCoordination).toBe(false);
          return ctx.fenceToken;
        },
        { acquireTimeoutMs: 250 },
      );

      const firstRes = await first;
      expect(firstRes.result).toBe('first');
      expect(second.result).toBeGreaterThan(firstRes.fenceToken);
    });

    it('falls back to PG advisory only when Redis transport is genuinely unavailable, never re-executes failed callbacks, and recovers via ping', async () => {
      const store = new InMemoryYimstaStore();
      store.data.sessions.push({
        id: 'room-recover',
        roomCode: 'RECV01',
        name: 'Recover Room',
        hostUserId: 1,
        status: 'active',
        fenceToken: 1,
        lastHostHeartbeatAt: new Date(),
        createdAt: new Date(),
        closedAt: null,
      });
      const redis = createStatefulRedis();
      let setShouldFail = true;
      const origSet = redis.set.bind(redis);
      redis.set = async (...args: any[]) => {
        if (setShouldFail) {
          throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
        }
        return origSet(args[0], args[1], ...args.slice(2));
      };

      const coord = new ResilientRoomCoordinator({
        redis,
        inMemoryStore: store,
        healthCheckIntervalMs: 20,
      });

      // Redis down -> degrades cleanly to PG/store advisory lock
      const degraded = await coord.withRoomCoordination('room-recover', async (ctx) => ({
        degraded: ctx.degradedCoordination,
        state: ctx.leaseState(),
        fenceToken: ctx.fenceToken,
      }));
      expect(degraded.degradedCoordination).toBe(true);
      expect(degraded.result.state).toBe('degraded');
      expect(coord.isRedisHealthy()).toBe(false);

      // Bring Redis back online and wait past healthCheckIntervalMs -> recovers automatically via ping()
      setShouldFail = false;
      await new Promise((r) => setTimeout(r, 30));

      const recovered = await coord.withRoomCoordination('room-recover', async (ctx) => ({
        degraded: ctx.degradedCoordination,
        state: ctx.leaseState(),
        fenceToken: ctx.fenceToken,
      }));
      expect(recovered.degradedCoordination).toBe(false);
      expect(recovered.result.state).toBe('acquired');
      expect(coord.isRedisHealthy()).toBe(true);
      expect(recovered.fenceToken).toBeGreaterThan(degraded.fenceToken);

      // Callback throwing an error mentioning "redis" or "connection" MUST NOT fall back or re-run fn!
      let fnCalls = 0;
      await expect(
        coord.withRoomCoordination('room-recover', async () => {
          fnCalls += 1;
          throw new Error('Domain validation mentioning redis connection error');
        }),
      ).rejects.toThrow('Domain validation mentioning redis connection error');
      expect(fnCalls).toBe(1);
      expect(coord.isRedisHealthy()).toBe(true);
      expect(redis.peek('yimsta:room:lock:room-recover')).toBeNull();

      // Both Redis & PG unavailable -> fail closed
      const unavailable = new ResilientRoomCoordinator({
        redisUnavailable: true,
        pgUnavailable: true,
      });
      await expect(
        unavailable.withRoomCoordination('room-recover', async () => 'never'),
      ).rejects.toThrow(CoordinationUnavailableError);
    });
  });

  describe('2. Renewable Redis Leases, Expiry & Ownership Protection', () => {
    it('renews lease via RENEW_ROOM_LOCK_LUA during long operations and releases safely on completion', async () => {
      vi.useFakeTimers();
      const store = new InMemoryYimstaStore();
      const redis = createStatefulRedis();
      const evalSpy = vi.spyOn(redis, 'eval');
      const coord = new ResilientRoomCoordinator({
        redis,
        inMemoryStore: store,
        leaseTtlMs: 300,
        renewalIntervalMs: 100,
      });

      let done!: () => void;
      const workGate = new Promise<void>((r) => {
        done = r;
      });

      const running = coord.withRoomCoordination('room-renew', async (ctx) => {
        await workGate;
        await ctx.assertLeaseValid({ verifyRemote: true });
        return ctx.leaseState();
      });

      await vi.advanceTimersByTimeAsync(110);
      expect(evalSpy).toHaveBeenCalledWith(
        RENEW_ROOM_LOCK_LUA,
        1,
        'yimsta:room:lock:room-renew',
        expect.any(String),
        '300',
      );

      await vi.advanceTimersByTimeAsync(110);
      done();
      const res = await running;
      expect(res.result).toBe('acquired');
      expect(evalSpy).toHaveBeenCalledWith(
        RELEASE_ROOM_LOCK_LUA,
        1,
        'yimsta:room:lock:room-renew',
        expect.any(String),
      );
      expect(redis.peek('yimsta:room:lock:room-renew')).toBeNull();
    });

    it('detects hijack/expiry, aborts signal, rejects expired mutations, and NEVER deletes newer owner lock', async () => {
      const store = new InMemoryYimstaStore();
      const redis = createStatefulRedis();
      const coord = new ResilientRoomCoordinator({
        redis,
        inMemoryStore: store,
        leaseTtlMs: 120,
        renewalIntervalMs: 40,
      });

      await expect(
        coord.withRoomCoordination('room-hijack', async (ctx) => {
          // Simulate Owner A pausing until lease expires and Owner B takes over
          redis.forceHijack('yimsta:room:lock:room-hijack', 'newer-owner-token', 10_000);
          await new Promise<void>((resolve) => {
            if (ctx.abortSignal.aborted) return resolve();
            ctx.abortSignal.addEventListener('abort', () => resolve(), { once: true });
          });
          expect(ctx.leaseState()).toBe('ownership_lost');
          await ctx.assertLeaseValid({ verifyRemote: true });
        }),
      ).rejects.toThrow(RoomOwnershipLostError);

      // Newer owner's lock MUST still be intact because RELEASE_ROOM_LOCK_LUA compares ownerToken!
      expect(redis.peek('yimsta:room:lock:room-hijack')).toBe('newer-owner-token');
    });

    it('aborts and rejects when lease renewal fails or lease expires naturally', async () => {
      const store = new InMemoryYimstaStore();
      const redis = createStatefulRedis();
      const coord = new ResilientRoomCoordinator({
        redis,
        inMemoryStore: store,
        leaseTtlMs: 150,
        renewalIntervalMs: 40,
      });

      redis.failNextEvalWith(new Error('Redis connection dropped during PEXPIRE'));

      await expect(
        coord.withRoomCoordination('room-renew-fail', async (ctx) => {
          await new Promise<void>((resolve) => {
            if (ctx.abortSignal.aborted) return resolve();
            ctx.abortSignal.addEventListener('abort', () => resolve(), { once: true });
          });
          expect(ctx.leaseState()).toBe('renewal_failed');
          await ctx.assertLeaseValid();
        }),
      ).rejects.toThrow(RoomLockRenewalError);

      // Re-enable Redis and test natural expiry when key disappears
      coord.setRedisAvailable(true);
      await expect(
        coord.withRoomCoordination('room-expire', async (ctx) => {
          redis.forceExpire('yimsta:room:lock:room-expire');
          await new Promise((r) => setTimeout(r, 60));
          await ctx.assertLeaseValid({ verifyRemote: true });
        }),
      ).rejects.toThrow(RoomLeaseExpiredError);
    });
  });

  describe('3. Monotonic Fencing Tokens & Atomic Validation Across All Mutations', () => {
    it('rejects stale fenceToken across queue, playback, settings, heartbeat, close, host transfer, and sync pulses', async () => {
      const f = await createRoomFixture();
      const hostActor = {
        kind: 'user' as const,
        userId: f.host.id,
        userRole: f.host.role,
        username: f.host.username,
      };

      // Enqueue 2 songs as initial fenceToken=1 -> bumps fenceToken
      await f.svc.enqueueSong({
        sessionId: f.sessionId,
        input: { songId: f.song1.id },
        actor: hostActor,
      });
      const afterSong1 = await f.svc.getSessionState(f.sessionId);
      const fenceAfter1 = afterSong1.session.fenceToken;
      expect(fenceAfter1).toBe(2);

      // Advance fence via enqueueSong #2 -> fenceToken becomes 3
      await f.svc.enqueueSong({
        sessionId: f.sessionId,
        input: { songId: f.song2.id, fenceToken: fenceAfter1 },
        actor: hostActor,
      });
      const afterSong2 = await f.svc.getSessionState(f.sessionId);
      const currentFence = afterSong2.session.fenceToken;
      expect(currentFence).toBe(3);

      const staleFence = 1;
      const queuedItemId = afterSong2.queue[1].id;

      // Future tokens are invalid too: clients must present the exact current token.
      await expect(
        f.svc.enqueueSong({
          sessionId: f.sessionId,
          input: { songId: f.song2.id, fenceToken: currentFence + 1000 },
          actor: hostActor,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      // Every room/queue mutation rejects stale fenceToken with 409 STALE_FENCE_TOKEN
      await expect(
        f.svc.enqueueSong({
          sessionId: f.sessionId,
          input: { songId: f.song2.id, fenceToken: staleFence },
          actor: hostActor,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.enqueueDownloadPlaceholder({
          sessionId: f.sessionId,
          input: { title: 'DL', artist: 'A', fenceToken: staleFence },
          downloadJobId: 'dl_stale',
          actor: hostActor,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.removeQueueItem({
          sessionId: f.sessionId,
          itemId: queuedItemId,
          actor: hostActor,
          expectedFenceToken: staleFence,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.reorderQueue(f.sessionId, [queuedItemId], hostActor, staleFence),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.applyPlaybackCommand({
          sessionId: f.sessionId,
          command: { command: 'PAUSE', fenceToken: staleFence },
          actorRole: 'stage',
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.updateLyricsSettings(f.sessionId, { fontSize: 28 }, staleFence),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.recordHostHeartbeat(f.sessionId, staleFence),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.closeSession(f.sessionId, f.host.id, f.host.role, staleFence),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.recordPlaybackSyncPulse({
          sessionId: f.sessionId,
          queueItemId: afterSong2.playback.queueItemId,
          songId: f.song1.id,
          playing: true,
          positionSeconds: 10,
          durationSeconds: 201,
          variant: 'instrumental',
          lyricsFormat: 'elrc',
          lrcOffsetMs: 0,
          elrcOffsetMs: 0,
          fenceToken: staleFence,
          sentAtMs: Date.now(),
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.recordPlaybackSyncPulse({
          sessionId: f.sessionId,
          queueItemId: afterSong2.playback.queueItemId,
          songId: f.song1.id,
          playing: true,
          positionSeconds: 10,
          durationSeconds: 201,
          variant: 'instrumental',
          lyricsFormat: 'elrc',
          lrcOffsetMs: 0,
          elrcOffsetMs: 0,
          fenceToken: currentFence + 1000,
          sentAtMs: Date.now(),
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      // Transfer host ownership -> invalidates prior owner's fenceToken & playbackEpoch
      const latestBeforeTransfer = await f.svc.getSessionState(f.sessionId);
      const transferred = await f.svc.transferHost({
        sessionId: f.sessionId,
        newHostUserId: f.coHost.id,
        actingUserId: f.host.id,
        actingUserRole: f.host.role,
        expectedFenceToken: latestBeforeTransfer.session.fenceToken,
      });
      expect(transferred.session.hostUserId).toBe(f.coHost.id);
      expect(transferred.session.fenceToken).toBeGreaterThan(latestBeforeTransfer.session.fenceToken);

      // Previous host can no longer mutate (both forbidden AND stale token rejected)
      await expect(
        f.svc.applyPlaybackCommand({
          sessionId: f.sessionId,
          command: { command: 'PAUSE', fenceToken: latestBeforeTransfer.session.fenceToken },
          actorRole: 'stage',
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      await expect(
        f.svc.closeSession(f.sessionId, f.host.id, f.host.role),
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_HOST_ONLY' });

      // Current owner with latest fenceToken succeeds
      const paused = await f.svc.applyPlaybackCommand({
        sessionId: f.sessionId,
        command: { command: 'PAUSE', fenceToken: transferred.session.fenceToken },
        actorRole: 'host_remote',
      });
      expect(paused.playback.playing).toBe(false);
    });

    it('rejects database mutations at commit boundary when lease/fence changed mid-flight', async () => {
      const f = await createRoomFixture();

      // Direct PgSessionRepository SQL contract tests for atomic fence checks on queue/session mutations
      const queries: Array<{ sql: string; params?: unknown[] }> = [];
      const mockClient = {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('SELECT status, fence_token FROM sessions')) {
            return { rows: [{ status: 'active', fence_token: 99 }], rowCount: 1 };
          }
          if (sql.includes('SELECT * FROM room_states')) {
            return {
              rows: [
                {
                  session_id: f.sessionId,
                  current_queue_item_id: null,
                  current_song_id: null,
                  playback_epoch: 0,
                  queue_version: 0,
                  seek_epoch: 0,
                  playing: false,
                  position_seconds: 0,
                  position_ms: 0,
                  duration_seconds: 0,
                  variant: 'instrumental',
                  lyrics_format: 'elrc',
                  lrc_offset_ms: 0,
                  elrc_offset_ms: 0,
                  lyrics_settings: null,
                  updated_at: new Date(),
                },
              ],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        }),
      };
      const mockDb = {
        query: mockClient.query,
        withTransaction: vi.fn(async (fn: any) => fn({}, mockClient)),
      };
      const pgRepo = new PgSessionRepository(mockDb as any);

      // 1) insertQueueItem with stale expectedFenceToken=5 when DB has 99 -> 409 STALE_FENCE_TOKEN
      await expect(
        pgRepo.insertQueueItem({
          sessionId: f.sessionId,
          songId: f.song1.id,
          downloadJobId: null,
          downloadStatus: 'ready',
          songTitle: 'Snooze',
          artistName: 'SZA',
          userId: f.host.id,
          controllerId: null,
          userName: 'stageHost',
          status: 'queued',
          expectedFenceToken: 5,
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

      // Verify single atomic INSERT ... FROM sessions WHERE s.fence_token = $11
      expect(queries[0].sql).toContain('s.fence_token = $11');

      // 2) reorderQueueItems with stale expectedFenceToken=5 -> 409 STALE_FENCE_TOKEN
      await expect(
        pgRepo.reorderQueueItems(f.sessionId, [1, 2], { expectedFenceToken: 5 }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });
    });
  });

  describe('4. Transactional Rollback for Multi-Step Room & Queue Mutations', () => {
    it('rolls back enqueueSong completely (no orphan queue item or cache/epoch mutation) if room state update fails', async () => {
      const f = await createRoomFixture();
      const actor = {
        kind: 'user' as const,
        userId: f.host.id,
        userRole: f.host.role,
        username: f.host.username,
      };

      const origUpdate = f.sessionRepo.updateRoomState.bind(f.sessionRepo);
      vi.spyOn(f.sessionRepo, 'updateRoomState').mockRejectedValueOnce(
        new Error('Simulated DB failure updating room_states'),
      );

      await expect(
        f.svc.enqueueSong({
          sessionId: f.sessionId,
          input: { songId: f.song1.id },
          actor,
        }),
      ).rejects.toThrow('Simulated DB failure updating room_states');

      const state = await f.svc.getSessionState(f.sessionId);
      expect(state.queue).toHaveLength(0);
      expect(state.session.fenceToken).toBe(1);
      expect(state.playback.songId).toBeNull();
      expect(state.playback.playing).toBe(false);
      expect(state.playback.seekEpoch).toBe(0);
      expect(state.playback.playbackEpoch).toBe(0);

      // Recovery works cleanly afterwards
      vi.spyOn(f.sessionRepo, 'updateRoomState').mockImplementation(origUpdate);
      const okState = await f.svc.enqueueSong({
        sessionId: f.sessionId,
        input: { songId: f.song1.id },
        actor,
      });
      expect(okState.queue).toHaveLength(1);
      expect(okState.playback.playing).toBe(true);
    });

    it('rolls back removeQueueItem and SKIP/SONG_FINISHED completely when promoteNextReadyInRoom fails', async () => {
      const f = await createRoomFixture();
      const actor = {
        kind: 'user' as const,
        userId: f.host.id,
        userRole: f.host.role,
        username: f.host.username,
      };

      await f.svc.enqueueSong({ sessionId: f.sessionId, input: { songId: f.song1.id }, actor });
      const withTwo = await f.svc.enqueueSong({
        sessionId: f.sessionId,
        input: { songId: f.song2.id },
        actor,
      });
      const playingId = withTwo.queue[0].id;
      const queuedId = withTwo.queue[1].id;

      // Fail on room_states update during removeQueueItem(playingId) -> delete MUST roll back!
      vi.spyOn(f.sessionRepo, 'updateRoomState').mockRejectedValueOnce(
        new Error('Simulated promotion failure on delete'),
      );
      await expect(
        f.svc.removeQueueItem({ sessionId: f.sessionId, itemId: playingId, actor }),
      ).rejects.toThrow('Simulated promotion failure on delete');

      const afterFailedRemove = await f.svc.getSessionState(f.sessionId);
      expect(afterFailedRemove.queue.map((q) => q.id)).toEqual([playingId, queuedId]);
      expect(afterFailedRemove.queue[0].status).toBe('playing');

      // Fail on updateRoomState during SKIP -> current track status='skipped' MUST roll back!
      vi.spyOn(f.sessionRepo, 'updateRoomState').mockRejectedValueOnce(
        new Error('Simulated promotion failure on SKIP'),
      );
      await expect(
        f.svc.applyPlaybackCommand({
          sessionId: f.sessionId,
          command: { command: 'SKIP' },
          actorRole: 'host_remote',
        }),
      ).rejects.toThrow('Simulated promotion failure on SKIP');

      const afterFailedSkip = await f.svc.getSessionState(f.sessionId);
      expect(afterFailedSkip.queue.map((q) => q.status)).toEqual(['playing', 'queued']);
      expect(afterFailedSkip.playback.songId).toBe(f.song1.id);
    });

    it('rolls back closeSession completely if updateRoomState fails, leaving session active', async () => {
      const f = await createRoomFixture();
      vi.spyOn(f.sessionRepo, 'updateRoomState').mockRejectedValueOnce(
        new Error('Simulated room_states lock error on close'),
      );

      await expect(
        f.svc.closeSession(f.sessionId, f.host.id, f.host.role),
      ).rejects.toThrow('Simulated room_states lock error on close');

      const state = await f.svc.getSessionState(f.sessionId);
      expect(state.session.status).toBe('active');
      expect(state.session.closedAt).toBeNull();
    });

    it('maps RoomCoordinationError subclasses to HTTP 409 JSON in YimstaExceptionFilter', () => {
      const filter = new YimstaExceptionFilter();
      const status = vi.fn().mockReturnThis();
      const json = vi.fn();
      const host = {
        switchToHttp: () => ({
          getResponse: () => ({ status, json }),
        }),
      } as any;

      filter.catch(new RoomLockContendedError('sess-1'), host);
      expect(status).toHaveBeenCalledWith(409);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'ROOM_LOCK_CONTENDED',
          state: 'contended',
        }),
      );
    });
  });
  describe('5. Fenced transactional outbox queue projections', () => {
    it('fences ready projections and rolls back the queue projection, promotion, and fence together', async () => {
      const f = await createRoomFixture();
      const downloadJobId = 'dl-phase1-ready-projection';
      await f.svc.enqueueDownloadPlaceholder({
        sessionId: f.sessionId,
        input: { title: 'Pending Track', artist: 'SZA' },
        downloadJobId,
        actor: {
          kind: 'user',
          userId: f.host.id,
          userRole: f.host.role,
          username: f.host.username,
        },
      });

      const before = await f.svc.getSessionState(f.sessionId);
      const event = {
        eventType: 'media.track.ready',
        payload: { downloadJobId, trackJobId: 'track-phase1-ready', songId: f.song1.id },
      } as any;

      vi.spyOn(f.sessionRepo, 'updateRoomState').mockRejectedValueOnce(
        new Error('Simulated outbox projection transaction failure'),
      );
      await expect(f.svc.handleOutboxEvent(event)).rejects.toThrow(
        'Simulated outbox projection transaction failure',
      );

      const rolledBack = await f.svc.getSessionState(f.sessionId);
      expect(rolledBack.session.fenceToken).toBe(before.session.fenceToken);
      expect(rolledBack.queue).toHaveLength(1);
      expect(rolledBack.queue[0]).toMatchObject({
        downloadJobId,
        songId: null,
        downloadStatus: 'queued',
        status: 'queued',
      });
      expect(rolledBack.playback.songId).toBeNull();

      const affected = await f.svc.handleOutboxEvent(event);
      const committed = await f.svc.getSessionState(f.sessionId);
      expect(affected).toEqual([f.sessionId]);
      expect(committed.session.fenceToken).toBeGreaterThan(before.session.fenceToken);
      expect(committed.queue[0]).toMatchObject({
        downloadJobId,
        songId: f.song1.id,
        downloadStatus: 'ready',
        status: 'playing',
      });
      expect(committed.playback.songId).toBe(f.song1.id);
    });
  });

});
