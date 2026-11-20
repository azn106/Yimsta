import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgDbHandle, runInitialSqlMigration, type DbHandle } from '@yimsta/db';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('PostgreSQL production bootstrap integration', () => {
  let handle: DbHandle | null = null;

  beforeAll(async () => {
    handle = createPgDbHandle(databaseUrl!);
    await runInitialSqlMigration(handle!.pool);
  });

  afterAll(async () => {
    if (handle) await handle.close();
  });

  it('applies the initial schema repeatedly and exposes required production tables', async () => {
    await expect(runInitialSqlMigration(handle.pool)).resolves.toBeUndefined();

    const requiredTables = [
      'users',
      'sessions',
      'room_controllers',
      'room_states',
      'queue_items',
      'media_assets',
      'media_activation_journals',
      'outbox_events',
      'processed_events',
      'consumer_checkpoints',
      'dead_letter_events',
    ];
    const result = await handle!.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [requiredTables],
    );

    expect(result.rows.map((row) => row.table_name).sort()).toEqual([...requiredTables].sort());
  });

  it('uses real PostgreSQL transaction commit and rollback semantics', async () => {
    const key = `integration_probe_${randomUUID()}`;
    try {
      await handle!.withTransaction(async (_tx, client) => {
        await client.query('INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)', [
          key,
          JSON.stringify({ committed: true }),
        ]);
      });

      const committed = await handle!.query<{ value: { committed: boolean } }>(
        'SELECT value FROM settings WHERE key = $1',
        [key],
      );
      expect(committed.rows[0]?.value.committed).toBe(true);

      await expect(
        handle!.withTransaction(async (_tx, client) => {
          await client.query('DELETE FROM settings WHERE key = $1', [key]);
          throw new Error('intentional rollback probe');
        }),
      ).rejects.toThrow('intentional rollback probe');

      const afterRollback = await handle.query<{ value: { committed: boolean } }>(
        'SELECT value FROM settings WHERE key = $1',
        [key],
      );
      expect(afterRollback.rows[0]?.value.committed).toBe(true);
    } finally {
      await handle.query('DELETE FROM settings WHERE key = $1', [key]);
    }
  });
});
