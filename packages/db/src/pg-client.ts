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

export async function runInitialSqlMigration(pool: Pool): Promise<void> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../migrations/0000_initial.sql'),
    path.resolve(currentDir, '../../migrations/0000_initial.sql'),
  ];
  let sqlText: string | null = null;
  for (const filePath of candidates) {
    try {
      sqlText = await fs.readFile(filePath, 'utf8');
      break;
    } catch {}
  }
  if (!sqlText) {
    throw new Error('Could not locate 0000_initial.sql migration file');
  }
  await pool.query(sqlText);
}
