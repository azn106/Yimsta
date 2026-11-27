import crypto from 'node:crypto';
import { CoordinationUnavailableError, DbHandle, InMemoryYimstaStore, acquirePgAdvisoryXactLock } from '@yimsta/db';

export type RoomCoordinationState =
  | 'idle'
  | 'acquired'
  | 'contended'
  | 'expired'
  | 'renewal_failed'
  | 'ownership_lost'
  | 'degraded'
  | 'unavailable';

export class RoomCoordinationError extends Error {
  public readonly statusCode = 409;

  constructor(
    public readonly code: string,
    public readonly state: RoomCoordinationState,
    message: string,
    public readonly sessionId?: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'RoomCoordinationError';
  }
}

export class RoomLockContendedError extends RoomCoordinationError {
  constructor(sessionId: string, message = `Room ${sessionId} mutation lock is held by another owner`) {
    super('ROOM_LOCK_CONTENDED', 'contended', message, sessionId);
    this.name = 'RoomLockContendedError';
  }
}

export class RoomLeaseExpiredError extends RoomCoordinationError {
  constructor(sessionId: string, message = `Room ${sessionId} coordination lease has expired`) {
    super('ROOM_LEASE_EXPIRED', 'expired', message, sessionId);
    this.name = 'RoomLeaseExpiredError';
  }
}

export class RoomLockRenewalError extends RoomCoordinationError {
  constructor(
    sessionId: string,
    message = `Room ${sessionId} coordination lease renewal failed`,
    options?: { cause?: unknown },
  ) {
    super('ROOM_LOCK_RENEWAL_FAILED', 'renewal_failed', message, sessionId, options);
    this.name = 'RoomLockRenewalError';
  }
}

export class RoomOwnershipLostError extends RoomCoordinationError {
  constructor(sessionId: string, message = `Room ${sessionId} lock ownership was lost`) {
    super('ROOM_OWNERSHIP_LOST', 'ownership_lost', message, sessionId);
    this.name = 'RoomOwnershipLostError';
  }
}

export interface RoomCoordinationContext {
  fenceToken: number;
  previousFenceToken: number;
  degradedCoordination: boolean;
  lockOwnerToken: string | null;
  leaseState: () => RoomCoordinationState;
  leaseExpiresAtMs: () => number | null;
  abortSignal: AbortSignal;
  assertLeaseValid: (options?: { verifyRemote?: boolean }) => Promise<void>;
}

export interface RoomCoordinationOptions {
  acquireTimeoutMs?: number;
  retryDelayMs?: number;
  leaseTtlMs?: number;
  renewalIntervalMs?: number;
  readOnly?: boolean;
}

export interface CoordinationLockResult<T> {
  fenceToken: number;
  previousFenceToken: number;
  degradedCoordination: boolean;
  result: T;
}

export interface RoomCoordinationPort {
  isRedisHealthy(): boolean;
  withRoomCoordination<T>(
    sessionId: string,
    fn: (ctx: RoomCoordinationContext) => Promise<T>,
    options?: RoomCoordinationOptions,
  ): Promise<CoordinationLockResult<T>>;
  allocateNextFenceToken(sessionId: string): Promise<{ fenceToken: number; degraded: boolean }>;
  getHighestFenceToken(sessionId: string): Promise<number>;
}

export interface RedisLikeClient {
  eval(script: string, numKeys: number, ...args: any[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: any[]): Promise<unknown>;
  del(key: string): Promise<number>;
  ping(): Promise<string>;
}

export const RENEW_ROOM_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

export const RELEASE_ROOM_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const DEFAULT_LEASE_TTL_MS = 10_000;
const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ResilientRoomCoordinator implements RoomCoordinationPort {
  private redisHealthy = true;
  private manualRedisDisabled = false;
  private lastRedisFailureAtMs: number | null = null;
  private readonly defaultLeaseTtlMs: number;
  private readonly defaultRenewalIntervalMs?: number;
  private readonly defaultAcquireTimeoutMs: number;
  private readonly defaultRetryDelayMs: number;
  private readonly healthCheckIntervalMs: number;

  constructor(
    private readonly options: {
      redis?: RedisLikeClient | null;
      dbHandle?: DbHandle | null;
      inMemoryStore?: InMemoryYimstaStore | null;
      redisUnavailable?: boolean;
      pgUnavailable?: boolean;
      leaseTtlMs?: number;
      renewalIntervalMs?: number;
      acquireTimeoutMs?: number;
      retryDelayMs?: number;
      healthCheckIntervalMs?: number;
    },
  ) {
    this.manualRedisDisabled = Boolean(options.redisUnavailable) || !options.redis;
    this.redisHealthy = Boolean(options.redis) && !options.redisUnavailable;
    this.defaultLeaseTtlMs = Math.max(50, options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
    this.defaultRenewalIntervalMs = options.renewalIntervalMs;
    this.defaultAcquireTimeoutMs = Math.max(0, options.acquireTimeoutMs ?? 0);
    this.defaultRetryDelayMs = Math.max(5, options.retryDelayMs ?? 20);
    this.healthCheckIntervalMs = Math.max(10, options.healthCheckIntervalMs ?? DEFAULT_HEALTH_CHECK_INTERVAL_MS);
  }

  setRedisAvailable(available: boolean): void {
    if (!available || !this.options.redis) {
      this.manualRedisDisabled = true;
      this.redisHealthy = false;
      return;
    }
    this.manualRedisDisabled = false;
    this.lastRedisFailureAtMs = null;
    this.redisHealthy = true;
  }

  isRedisHealthy(): boolean {
    return !this.manualRedisDisabled && this.redisHealthy && Boolean(this.options.redis);
  }

  private markRedisTransportFailed(): void {
    this.redisHealthy = false;
    this.lastRedisFailureAtMs = Date.now();
  }

  private async maybeRecoverRedis(): Promise<boolean> {
    if (this.manualRedisDisabled || !this.options.redis) {
      return false;
    }
    if (this.redisHealthy) {
      return true;
    }
    if (
      this.lastRedisFailureAtMs !== null &&
      Date.now() - this.lastRedisFailureAtMs < this.healthCheckIntervalMs
    ) {
      return false;
    }
    try {
      const pong = await this.options.redis.ping();
      if (String(pong).toUpperCase() === 'PONG') {
        this.redisHealthy = true;
        this.lastRedisFailureAtMs = null;
        return true;
      }
      this.lastRedisFailureAtMs = Date.now();
      return false;
    } catch {
      this.lastRedisFailureAtMs = Date.now();
      return false;
    }
  }

  private async readPersistedFenceToken(sessionId: string): Promise<number> {
    if (this.options.inMemoryStore) {
      const s = this.options.inMemoryStore.data.sessions.find((row) => row.id === sessionId);
      return s?.fenceToken ?? 0;
    }
    if (this.options.dbHandle) {
      const res = await this.options.dbHandle.query(
        'SELECT fence_token FROM sessions WHERE id = $1',
        [sessionId],
      );
      return Number(res.rows[0]?.fence_token ?? 0);
    }
    return 0;
  }

  /**
   * Synchronizes the Redis-allocated fence token into PostgreSQL / in-memory store
   * under the same room advisory lock used by PG fallback paths, ensuring monotonic
   * progression even across split-brain or recovery boundaries.
   */
  private async syncPersistedFenceToken(
    sessionId: string,
    candidateFenceToken: number,
    candidatePrevToken: number,
  ): Promise<{ fenceToken: number; previousFenceToken: number }> {
    if (this.options.inMemoryStore) {
      const store = this.options.inMemoryStore;
      return store.withLock(`pg_advisory:room:${sessionId}`, async () => {
        const s = store.data.sessions.find((row) => row.id === sessionId);
        if (!s) {
          return {
            fenceToken: candidateFenceToken,
            previousFenceToken: candidatePrevToken,
          };
        }
        const persisted = s.fenceToken;
        if (persisted >= candidateFenceToken) {
          return {
            fenceToken: persisted,
            previousFenceToken: candidatePrevToken,
          };
        }
        s.fenceToken = candidateFenceToken;
        return {
          fenceToken: candidateFenceToken,
          previousFenceToken: Math.max(persisted, candidatePrevToken),
        };
      });
    }

    if (this.options.dbHandle) {
      return this.options.dbHandle.withTransaction(async (_tx, client) => {
        await acquirePgAdvisoryXactLock(client, `room:${sessionId}`);
        const curRes = await client.query(
          'SELECT fence_token FROM sessions WHERE id = $1 FOR UPDATE',
          [sessionId],
        );
        if (!curRes.rows[0]) {
          return {
            fenceToken: candidateFenceToken,
            previousFenceToken: candidatePrevToken,
          };
        }
        const persisted = Number(curRes.rows[0].fence_token);
        if (persisted >= candidateFenceToken) {
          return {
            fenceToken: persisted,
            previousFenceToken: candidatePrevToken,
          };
        }
        await client.query(
          'UPDATE sessions SET fence_token = $2 WHERE id = $1',
          [sessionId, candidateFenceToken],
        );
        return {
          fenceToken: candidateFenceToken,
          previousFenceToken: Math.max(persisted, candidatePrevToken),
        };
      });
    }

    return {
      fenceToken: candidateFenceToken,
      previousFenceToken: candidatePrevToken,
    };
  }

  async getHighestFenceToken(sessionId: string): Promise<number> {
    const persisted = await this.readPersistedFenceToken(sessionId);
    if ((await this.maybeRecoverRedis()) && this.options.redis) {
      try {
        const val = await this.options.redis.get(`yimsta:room:fence:${sessionId}`);
        if (val) return Math.max(persisted, Number(val) || 0);
      } catch {
        this.markRedisTransportFailed();
      }
    }
    return persisted;
  }

  async allocateNextFenceToken(
    sessionId: string,
  ): Promise<{ fenceToken: number; degraded: boolean }> {
    if ((await this.maybeRecoverRedis()) && this.options.redis) {
      try {
        const persisted = await this.readPersistedFenceToken(sessionId);
        const fenceKey = `yimsta:room:fence:${sessionId}`;
        let token = Number(await this.options.redis.incr(fenceKey));
        if (token <= persisted) {
          token = persisted + 1;
          await this.options.redis.set(fenceKey, String(token));
        }
        const synced = await this.syncPersistedFenceToken(sessionId, token, Math.max(persisted, token - 1));
        if (synced.fenceToken > token) {
          await this.options.redis.set(fenceKey, String(synced.fenceToken));
        }
        return { fenceToken: synced.fenceToken, degraded: false };
      } catch {
        this.markRedisTransportFailed();
      }
    }

    if (this.options.pgUnavailable) {
      throw new CoordinationUnavailableError();
    }

    if (this.options.dbHandle) {
      const nextToken = await this.options.dbHandle.withTransaction(async (_tx, client) => {
        await acquirePgAdvisoryXactLock(client, `room:${sessionId}`);
        const res = await client.query(
          `UPDATE sessions SET fence_token = fence_token + 1 WHERE id = $1 RETURNING fence_token`,
          [sessionId],
        );
        if (!res.rows[0]) {
          throw new CoordinationUnavailableError(`Session ${sessionId} not found for PG fencing`);
        }
        return Number(res.rows[0].fence_token);
      });
      return { fenceToken: nextToken, degraded: true };
    }

    if (this.options.inMemoryStore) {
      const store = this.options.inMemoryStore;
      const nextToken = await store.withLock(`pg_advisory:room:${sessionId}`, async () => {
        const session = store.data.sessions.find((s) => s.id === sessionId);
        if (!session) throw new CoordinationUnavailableError(`Session ${sessionId} missing`);
        session.fenceToken += 1;
        return session.fenceToken;
      });
      return { fenceToken: nextToken, degraded: true };
    }

    throw new CoordinationUnavailableError();
  }

  async withRoomCoordination<T>(
    sessionId: string,
    fn: (ctx: RoomCoordinationContext) => Promise<T>,
    callOptions?: RoomCoordinationOptions,
  ): Promise<CoordinationLockResult<T>> {
    // 1. Primary path: Authoritative Redis distributed lock + renewable lease + monotonic fence token
    if ((await this.maybeRecoverRedis()) && this.options.redis) {
      const redis = this.options.redis;
      const lockKey = `yimsta:room:lock:${sessionId}`;
      const fenceKey = `yimsta:room:fence:${sessionId}`;
      const ownerToken = `${process.pid}-${Date.now()}-${crypto.randomUUID()}`;
      const leaseTtlMs = Math.max(50, callOptions?.leaseTtlMs ?? this.defaultLeaseTtlMs);
      const renewalIntervalMs = Math.max(
        15,
        callOptions?.renewalIntervalMs ??
          this.defaultRenewalIntervalMs ??
          Math.floor(leaseTtlMs / 3),
      );
      const acquireTimeoutMs = Math.max(0, callOptions?.acquireTimeoutMs ?? this.defaultAcquireTimeoutMs);
      const retryDelayMs = Math.max(5, callOptions?.retryDelayMs ?? this.defaultRetryDelayMs);

      let acquired = false;
      let acquiredAtMs = 0;
      let fenceToken = 0;
      let previousFenceToken = 0;
      let transportFailedBeforeWork = false;

      try {
        const deadline = Date.now() + acquireTimeoutMs;
        while (true) {
          const res = await redis.set(lockKey, ownerToken, 'PX', leaseTtlMs, 'NX');
          if (res !== null && res !== undefined && res !== false) {
            acquired = true;
            acquiredAtMs = Date.now();
            break;
          }
          if (Date.now() >= deadline) {
            throw new RoomLockContendedError(sessionId);
          }
          await sleep(Math.min(retryDelayMs, Math.max(1, deadline - Date.now())));
        }

        const persisted = await this.readPersistedFenceToken(sessionId);
        const rawRedis = Number(await redis.incr(fenceKey));
        let candidateToken = rawRedis;
        const candidatePrev = persisted;
        if (rawRedis <= persisted) {
          candidateToken = persisted + 1;
          await redis.set(fenceKey, String(candidateToken));
        }
        fenceToken = candidateToken;
        previousFenceToken = candidatePrev;
      } catch (err) {
        if (acquired) {
          try {
            await redis.eval(RELEASE_ROOM_LOCK_LUA, 1, lockKey, ownerToken);
          } catch {}
          acquired = false;
        }
        // Contention MUST fail closed and NEVER fall through to PG advisory locking
        if (err instanceof RoomLockContendedError) {
          throw err;
        }
        // Redis transport/unavailable error prior to entering user callback -> degrade to PG advisory lock
        this.markRedisTransportFailed();
        transportFailedBeforeWork = true;
      }

      if (acquired && !transportFailedBeforeWork) {
        let state: RoomCoordinationState = 'acquired';
        let leaseExpiresAtMs = acquiredAtMs + leaseTtlMs;
        const leaseRuntime: {
          failure: RoomCoordinationError | null;
          renewalInFlight: Promise<void> | null;
        } = {
          failure: null,
          renewalInFlight: null,
        };
        const getLeaseFailure = (): RoomCoordinationError | null => leaseRuntime.failure;
        const getRenewalInFlight = (): Promise<void> | null => leaseRuntime.renewalInFlight;
        let released = false;
        const abortController = new AbortController();
        let expiryTimer: ReturnType<typeof setTimeout> | null = null;

        const failLease = (err: RoomCoordinationError): void => {
          if (leaseRuntime.failure) return;
          leaseRuntime.failure = err;
          state = err.state;
          if (!abortController.signal.aborted) {
            abortController.abort(err);
          }
          if (renewalTimer) {
            clearInterval(renewalTimer);
          }
          if (expiryTimer) {
            clearTimeout(expiryTimer);
            expiryTimer = null;
          }
        };

        const scheduleExpiryTimer = (): void => {
          if (expiryTimer) {
            clearTimeout(expiryTimer);
            expiryTimer = null;
          }
          if (released || leaseRuntime.failure) return;
          const remainingMs = Math.max(1, leaseExpiresAtMs - Date.now());
          expiryTimer = setTimeout(() => {
            if (!released && !leaseRuntime.failure && Date.now() >= leaseExpiresAtMs) {
              failLease(new RoomLeaseExpiredError(sessionId));
            }
          }, remainingMs);
          expiryTimer.unref?.();
        };

        scheduleExpiryTimer();

        const renewalTimer = setInterval(() => {
          if (released || leaseRuntime.renewalInFlight || leaseRuntime.failure) return;
          if (Date.now() >= leaseExpiresAtMs) {
            failLease(new RoomLeaseExpiredError(sessionId));
            return;
          }
          leaseRuntime.renewalInFlight = redis
            .eval(RENEW_ROOM_LOCK_LUA, 1, lockKey, ownerToken, String(leaseTtlMs))
            .then(async (renewed) => {
              if (released || leaseRuntime.failure) return;
              if (Number(renewed) === 1) {
                leaseExpiresAtMs = Date.now() + leaseTtlMs;
                scheduleExpiryTimer();
                return;
              }
              try {
                const holder = await redis.get(lockKey);
                if (holder !== null && holder !== ownerToken) {
                  failLease(new RoomOwnershipLostError(sessionId));
                } else {
                  failLease(new RoomLeaseExpiredError(sessionId));
                }
              } catch (checkErr) {
                failLease(
                  new RoomOwnershipLostError(
                    sessionId,
                    `Room ${sessionId} lock lease could not be verified`,
                  ),
                );
                void checkErr;
              }
            })
            .catch((renewErr: unknown) => {
              if (released || leaseRuntime.failure) return;
              this.markRedisTransportFailed();
              failLease(
                new RoomLockRenewalError(
                  sessionId,
                  `Unable to renew room ${sessionId} Redis coordination lease`,
                  { cause: renewErr },
                ),
              );
            })
            .finally(() => {
              leaseRuntime.renewalInFlight = null;
            });
        }, renewalIntervalMs);
        renewalTimer.unref?.();

        const assertLeaseValid = async (verifyOpts?: { verifyRemote?: boolean }): Promise<void> => {
          const existingFailure = getLeaseFailure();
          if (existingFailure) {
            throw existingFailure;
          }
          if (Date.now() >= leaseExpiresAtMs) {
            const expiredErr = new RoomLeaseExpiredError(sessionId);
            failLease(expiredErr);
            throw expiredErr;
          }
          if (verifyOpts?.verifyRemote) {
            let currentHolder: string | null;
            try {
              currentHolder = await redis.get(lockKey);
            } catch (err) {
              this.markRedisTransportFailed();
              const renewalErr = new RoomLockRenewalError(
                sessionId,
                `Failed to verify remote ownership for room ${sessionId}`,
                { cause: err },
              );
              failLease(renewalErr);
              throw renewalErr;
            }
            if (currentHolder !== ownerToken) {
              const ownershipErr =
                currentHolder === null
                  ? new RoomLeaseExpiredError(sessionId)
                  : new RoomOwnershipLostError(sessionId);
              failLease(ownershipErr);
              throw ownershipErr;
            }
          }
        };

        try {
          const result = await fn({
            fenceToken,
            previousFenceToken,
            degradedCoordination: false,
            lockOwnerToken: ownerToken,
            leaseState: () => state,
            leaseExpiresAtMs: () => leaseExpiresAtMs,
            abortSignal: abortController.signal,
            assertLeaseValid,
          });
          released = true;
          clearInterval(renewalTimer);
          if (expiryTimer) {
            clearTimeout(expiryTimer);
            expiryTimer = null;
          }
          const pendingRenewal = getRenewalInFlight();
          if (pendingRenewal) {
            await pendingRenewal;
          }
          const failureAfterWork = getLeaseFailure();
          if (failureAfterWork) {
            throw failureAfterWork;
          }
          if (Date.now() >= leaseExpiresAtMs) {
            const expiredErr = new RoomLeaseExpiredError(sessionId);
            failLease(expiredErr);
            throw expiredErr;
          }
          if (!callOptions?.readOnly) {
            await this.syncPersistedFenceToken(sessionId, fenceToken, previousFenceToken);
          }
          return {
            fenceToken,
            previousFenceToken,
            degradedCoordination: false,
            result,
          };
        } finally {
          released = true;
          clearInterval(renewalTimer);
          if (expiryTimer) {
            clearTimeout(expiryTimer);
            expiryTimer = null;
          }
          const pendingRenewal = getRenewalInFlight();
          if (pendingRenewal) {
            await pendingRenewal.catch(() => {});
          }
          try {
            await redis.eval(RELEASE_ROOM_LOCK_LUA, 1, lockKey, ownerToken);
          } catch {
            // TTL guarantees bounded lock recovery if Redis cannot be reached during release.
          }
        }
      }
    }

    // 2. Degraded fallback path: PostgreSQL advisory transaction lock (NEVER reached on Redis lock contention!)
    if (this.options.pgUnavailable) {
      throw new CoordinationUnavailableError(
        'Safe room coordination unavailable: Redis is down and PostgreSQL advisory lock failed',
      );
    }

    if (this.options.dbHandle) {
      const abortController = new AbortController();
      return this.options.dbHandle.withTransaction(async (_tx, client) => {
        await acquirePgAdvisoryXactLock(client, `room:${sessionId}`);
        const sel = await client.query(
          `SELECT fence_token FROM sessions WHERE id = $1 FOR UPDATE`,
          [sessionId],
        );
        const previousFenceToken = Number(sel.rows[0]?.fence_token ?? 0);
        const fenceToken = previousFenceToken + 1;
        const result = await fn({
          fenceToken,
          previousFenceToken,
          degradedCoordination: true,
          lockOwnerToken: null,
          leaseState: () => 'degraded',
          leaseExpiresAtMs: () => null,
          abortSignal: abortController.signal,
          assertLeaseValid: async () => {},
        });
        if (!callOptions?.readOnly) {
          await client.query(
            `UPDATE sessions SET fence_token = GREATEST(fence_token, $2) WHERE id = $1`,
            [sessionId, fenceToken],
          );
        }
        return { fenceToken, previousFenceToken, degradedCoordination: true, result };
      });
    }

    if (this.options.inMemoryStore) {
      const store = this.options.inMemoryStore;
      const abortController = new AbortController();
      return store.withLock(`pg_advisory:room:${sessionId}`, async () => {
        return store.withTransaction(async () => {
          const session = store.data.sessions.find((s) => s.id === sessionId);
          const previousFenceToken = session ? session.fenceToken : 0;
          const fenceToken = previousFenceToken + 1;
          const result = await fn({
            fenceToken,
            previousFenceToken,
            degradedCoordination: true,
            lockOwnerToken: null,
            leaseState: () => 'degraded',
            leaseExpiresAtMs: () => null,
            abortSignal: abortController.signal,
            assertLeaseValid: async () => {},
          });
          if (!callOptions?.readOnly && session && session.fenceToken < fenceToken) {
            session.fenceToken = fenceToken;
          }
          return { fenceToken, previousFenceToken, degradedCoordination: true, result };
        });
      });
    }

    throw new CoordinationUnavailableError();
  }
}
