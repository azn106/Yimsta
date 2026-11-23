import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';

export type YimstaDrizzleDb = NodePgDatabase<typeof schema>;

export interface DbHandle {
  pool: Pool;
  db: YimstaDrizzleDb;
  query<R extends QueryResultRow = any>(sql: string, params?: unknown[]): Promise<QueryResult<R>>;
  ping(): Promise<boolean>;
  withTransaction<T>(fn: (tx: YimstaDrizzleDb, client: PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export class CoordinationUnavailableError extends Error {
  constructor(message = 'Safe room coordination could not be established (Redis & PostgreSQL unavailable)') {
    super(message);
    this.name = 'CoordinationUnavailableError';
  }
}

export function deriveAdvisoryLockPair(lockKey: string): [number, number] {
  const digest = crypto.createHash('sha256').update(lockKey).digest();
  // Read signed 32-bit integers matching Postgres pg_advisory_xact_lock(int4, int4)
  const classId = digest.readInt32BE(0);
  const objId = digest.readInt32BE(4);
  return [classId, objId];
}

export async function acquirePgAdvisoryXactLock(
  client: Pick<PoolClient, 'query'>,
  lockKey: string,
): Promise<void> {
  const [classId, objId] = deriveAdvisoryLockPair(lockKey);
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [classId, objId]);
}

export function createPgDbHandle(databaseUrl: string): DbHandle {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  const db = drizzle(pool, { schema });
  const txStorage = new AsyncLocalStorage<{ tx: YimstaDrizzleDb; client: PoolClient; depth: number }>();

  return {
    pool,
    db,
    query<R extends QueryResultRow = any>(sql: string, params?: unknown[]): Promise<QueryResult<R>> {
      const active = txStorage.getStore();
      const target = active ? active.client : pool;
      return target.query<R>(sql, params);
    },
    async ping(): Promise<boolean> {
      try {
        const res: QueryResult<QueryResultRow> = await pool.query('SELECT 1 AS ok');
        return res.rowCount === 1;
      } catch {
        return false;
      }
    },
    async withTransaction<T>(
      fn: (tx: YimstaDrizzleDb, client: PoolClient) => Promise<T>,
    ): Promise<T> {
      const existing = txStorage.getStore();
      if (existing) {
        const nextDepth = existing.depth + 1;
        const spName = `yimsta_sp_${nextDepth}`;
        await existing.client.query(`SAVEPOINT ${spName}`);
        try {
          const result = await txStorage.run(
            { tx: existing.tx, client: existing.client, depth: nextDepth },
            () => fn(existing.tx, existing.client),
          );
          await existing.client.query(`RELEASE SAVEPOINT ${spName}`);
          return result;
        } catch (err) {
          try {
            await existing.client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
          } catch {}
          throw err;
        }
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx = drizzle(client, { schema });
        const result = await txStorage.run({ tx, client, depth: 0 }, () => fn(tx, client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {}
        throw err;
      } finally {
        client.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export async function runMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  let lockAcquired = false;
  try {
    // Serialize migration runners across API/worker/startup processes.
    await client.query('SELECT pg_advisory_lock($1, $2)', [190352, 1]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(currentDir, '../migrations'),
      path.resolve(currentDir, '../../migrations'),
    ];
    let migrationDir: string | null = null;
    for (const candidate of candidates) {
      try {
        const entries = await fs.readdir(candidate);
        if (entries.some((entry) => /^\\d{4}_.+\\.sql$/.test(entry))) {
          migrationDir = candidate;
          break;
        }
      } catch {}
    }
    if (!migrationDir) {
      throw new Error('Could not locate PostgreSQL migrations directory');
    }

    const files = (await fs.readdir(migrationDir))
      .filter((entry) => /^\\d{4}_.+\\.sql$/.test(entry))
      .sort();

    for (const version of files) {
      const sqlText = await fs.readFile(path.join(migrationDir, version), 'utf8');
      const checksum = crypto.createHash('sha256').update(sqlText).digest('hex');
      const applied = await client.query(
        'SELECT checksum FROM schema_migrations WHERE version = $1',
        [version],
      );
      if (applied.rowCount) {
        if (applied.rows[0].checksum !== checksum) {
          throw new Error(`Applied migration ${version} has changed; create a new migration instead`);
        }
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(sqlText);
        await client.query(
          'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
          [version, checksum],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [190352, 1]);
      } catch {}
    }
    client.release();
  }
}

// Backwards-compatible name for existing callers; this now applies every pending migration.
export async function runInitialSqlMigration(pool: Pool): Promise<void> {
  await runMigrations(pool);
}
