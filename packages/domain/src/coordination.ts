import { CoordinationUnavailableError, DbHandle, InMemoryYimstaStore, acquirePgAdvisoryXactLock } from '@yimsta/db';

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
    fn: (ctx: {
      fenceToken: number;
      previousFenceToken: number;
      degradedCoordination: boolean;
    }) => Promise<T>,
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

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export class ResilientRoomCoordinator implements RoomCoordinationPort {
  private redisHealthy = true;

  constructor(
    private readonly options: {
      redis?: RedisLikeClient | null;
      dbHandle?: DbHandle | null;
      inMemoryStore?: InMemoryYimstaStore | null;
      redisUnavailable?: boolean;
      pgUnavailable?: boolean;
    },
  ) {
    this.redisHealthy = Boolean(options.redis) && !options.redisUnavailable;
  }

  setRedisAvailable(available: boolean): void {
    this.redisHealthy = available && Boolean(this.options.redis);
  }

  isRedisHealthy(): boolean {
    return this.redisHealthy && Boolean(this.options.redis);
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

  private async syncPersistedFenceToken(sessionId: string, fenceToken: number): Promise<void> {
    if (this.options.inMemoryStore) {
      const s = this.options.inMemoryStore.data.sessions.find((row) => row.id === sessionId);
      if (s && fenceToken > s.fenceToken) {
        s.fenceToken = fenceToken;
      }
      return;
    }
    if (this.options.dbHandle) {
      await this.options.dbHandle.query(
        'UPDATE sessions SET fence_token = GREATEST(fence_token, $2) WHERE id = $1',
        [sessionId, fenceToken],
      );
    }
  }

  async getHighestFenceToken(sessionId: string): Promise<number> {
    const persisted = await this.readPersistedFenceToken(sessionId);
    if (this.isRedisHealthy() && this.options.redis) {
      try {
        const val = await this.options.redis.get(`yimsta:room:fence:${sessionId}`);
        if (val) return Math.max(persisted, Number(val) || 0);
      } catch {
        this.redisHealthy = false;
      }
    }
    return persisted;
  }

  async allocateNextFenceToken(
    sessionId: string,
  ): Promise<{ fenceToken: number; degraded: boolean }> {
    if (this.isRedisHealthy() && this.options.redis) {
      try {
        const persisted = await this.readPersistedFenceToken(sessionId);
        const fenceKey = `yimsta:room:fence:${sessionId}`;
        let token = Number(await this.options.redis.incr(fenceKey));
        if (token <= persisted) {
          token = persisted + 1;
          await this.options.redis.set(fenceKey, String(token));
        }
        await this.syncPersistedFenceToken(sessionId, token);
        return { fenceToken: token, degraded: false };
      } catch {
        this.redisHealthy = false;
      }
    }

    // Fail-closed PG advisory fallback: synchronize monotonically via DB row update inside PG transaction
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
    fn: (ctx: {
      fenceToken: number;
      previousFenceToken: number;
      degradedCoordination: boolean;
    }) => Promise<T>,
  ): Promise<CoordinationLockResult<T>> {
    // 1. Primary path: Redis distributed lock + monotonic fence token
    if (this.isRedisHealthy() && this.options.redis) {
      const lockKey = `yimsta:room:lock:${sessionId}`;
      const fenceKey = `yimsta:room:fence:${sessionId}`;
      const ownerToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      try {
        const acquired = await this.options.redis.set(lockKey, ownerToken, 'PX', 10_000, 'NX');
        if (acquired) {
          try {
            const persisted = await this.readPersistedFenceToken(sessionId);
            const rawRedis = Number(await this.options.redis.incr(fenceKey));
            let fenceToken = rawRedis;
            let previousFenceToken = Math.max(persisted, rawRedis - 1);
            if (rawRedis <= persisted) {
              previousFenceToken = persisted;
              fenceToken = persisted + 1;
              await this.options.redis.set(fenceKey, String(fenceToken));
            }
            await this.syncPersistedFenceToken(sessionId, fenceToken);
            const result = await fn({
              fenceToken,
              previousFenceToken,
              degradedCoordination: false,
            });
            return {
              fenceToken,
              previousFenceToken,
              degradedCoordination: false,
              result,
            };
          } finally {
            try {
              await this.options.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, ownerToken);
            } catch {}
          }
        }
        // Contended lock wait/fallthrough -> fail closed if Redis failed or locked out
      } catch (err) {
        // Only fall back on transport/Redis errors, propagate domain errors
        if (err instanceof Error && err.name && err.name !== 'ReplyError' && !('command' in err)) {
          const msg = err.message.toLowerCase();
          if (!msg.includes('redis') && !msg.includes('connection') && !msg.includes('econn')) {
            throw err;
          }
        }
        this.redisHealthy = false;
      }
    }

    // 2. Fallback path: PostgreSQL advisory transaction lock (NEVER process-local mutexes!)
    if (this.options.pgUnavailable) {
      throw new CoordinationUnavailableError(
        'Safe room coordination unavailable: Redis is down and PostgreSQL advisory lock failed',
      );
    }

    if (this.options.dbHandle) {
      return this.options.dbHandle.withTransaction(async (_tx, client) => {
        await acquirePgAdvisoryXactLock(client, `room:${sessionId}`);
        const res = await client.query(
          `UPDATE sessions SET fence_token = fence_token + 1 WHERE id = $1 RETURNING fence_token, fence_token - 1 AS prev_fence_token`,
          [sessionId],
        );
        const fenceToken = Number(res.rows[0]?.fence_token ?? 1);
        const previousFenceToken = Number(res.rows[0]?.prev_fence_token ?? 0);
        const result = await fn({ fenceToken, previousFenceToken, degradedCoordination: true });
        return { fenceToken, previousFenceToken, degradedCoordination: true, result };
      });
    }

    if (this.options.inMemoryStore) {
      const store = this.options.inMemoryStore;
      return store.withLock(`pg_advisory:room:${sessionId}`, async () => {
        return store.withTransaction(async () => {
          const session = store.data.sessions.find((s) => s.id === sessionId);
          const previousFenceToken = session ? session.fenceToken : 0;
          const fenceToken = session ? ++session.fenceToken : 1;
          const result = await fn({ fenceToken, previousFenceToken, degradedCoordination: true });
          return { fenceToken, previousFenceToken, degradedCoordination: true, result };
        });
      });
    }

    throw new CoordinationUnavailableError();
  }
}
