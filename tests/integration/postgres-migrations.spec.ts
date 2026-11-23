import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPgDbHandle, runMigrations } from '../../packages/db/src/pg-client.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('PostgreSQL schema migrations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('applies the complete schema to an empty isolated schema and is safely repeatable', async () => {
    if (!databaseUrl) return;

    const admin = createPgDbHandle(databaseUrl);
    const schemaName = `migration_test_${randomUUID().replace(/-/g, '')}`;
    let scoped: ReturnType<typeof createPgDbHandle> | undefined;

    try {
      await admin.query(`CREATE SCHEMA "${schemaName}"`);

      const scopedUrl = new URL(databaseUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
      scoped = createPgDbHandle(scopedUrl.toString());

      await runMigrations(scoped.pool);

      const tables = await scoped.query<{ table_name: string }>(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_type = 'BASE TABLE'
          ORDER BY table_name`,
      );
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        'albums',
        'artists',
        'consumer_checkpoints',
        'dead_letter_events',
        'download_jobs',
        'download_track_jobs',
        'favorites',
        'libraries',
        'lyrics',
        'media_activation_journals',
        'media_assets',
        'outbox_events',
        'playlist_shares',
        'playlist_songs',
        'playlists',
        'processed_events',
        'queue_items',
        'replacement_jobs',
        'room_controllers',
        'room_states',
        'schema_migrations',
        'sessions',
        'settings',
        'song_artists',
        'song_verified_sources',
        'songs',
        'user_sessions',
        'users',
      ]);

      const migrationCount = await scoped.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM schema_migrations',
      );
      expect(migrationCount.rows[0]?.count).toBe('4');

      const requiredColumns = await scoped.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name
           FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND (table_name, column_name) IN (
              ('users', 'public_id'),
              ('libraries', 'public_id'),
              ('artists', 'public_id'),
              ('albums', 'public_id'),
              ('songs', 'public_id'),
              ('playlists', 'public_id'),
              ('queue_items', 'public_id'),
              ('room_states', 'playback_epoch'),
              ('room_states', 'queue_version'),
              ('room_states', 'seek_epoch'),
              ('user_sessions', 'token_jti')
            )`,
      );
      expect(requiredColumns.rows).toHaveLength(11);

      const permissionConstraint = await scoped.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM pg_constraint
          WHERE conname = 'playlist_shares_permission_check'`,
      );
      expect(permissionConstraint.rows[0]?.count).toBe('1');

      // A second run must verify checksums and skip all already-applied migrations.
      await runMigrations(scoped.pool);
      const repeatedCount = await scoped.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM schema_migrations',
      );
      expect(repeatedCount.rows[0]?.count).toBe('4');
    } finally {
      await scoped?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await admin.close();
    }
  });
  it('upgrades an existing untracked initial schema without losing its data', async () => {
    if (!databaseUrl) return;

    const admin = createPgDbHandle(databaseUrl);
    const schemaName = `migration_legacy_${randomUUID().replace(/-/g, '')}`;
    let scoped: ReturnType<typeof createPgDbHandle> | undefined;

    try {
      await admin.query(`CREATE SCHEMA "${schemaName}"`);

      const scopedUrl = new URL(databaseUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
      scoped = createPgDbHandle(scopedUrl.toString());

      const initialSql = await readFile(
        new URL('../../packages/db/migrations/0000_initial.sql', import.meta.url),
        'utf8',
      );
      await scoped.query(initialSql);
      await scoped.query(
        "INSERT INTO users (username, password_hash) VALUES ('migration-baseline-user', 'test-hash')",
      );

      await runMigrations(scoped.pool);

      const user = await scoped.query<{ username: string; public_id: string }>(
        "SELECT username, public_id::text FROM users WHERE username = 'migration-baseline-user'",
      );
      expect(user.rows).toHaveLength(1);
      expect(user.rows[0]?.public_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      const migrationCount = await scoped.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM schema_migrations',
      );
      expect(migrationCount.rows[0]?.count).toBe('4');
    } finally {
      await scoped?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await admin.close();
    }
  });

});
