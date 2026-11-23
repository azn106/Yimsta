import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';
import { runMigrations } from './pg-client.js';
import * as schema from './schema.js';

function createFakePool(applied = new Map<string, string>()) {
  const statements: string[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const normalized = sql.trim();
      if (normalized.startsWith('SELECT checksum FROM schema_migrations')) {
        const version = String(params?.[0]);
        const checksum = applied.get(version);
        return { rowCount: checksum ? 1 : 0, rows: checksum ? [{ checksum }] : [] };
      }
      if (normalized.startsWith('INSERT INTO schema_migrations')) {
        applied.set(String(params?.[0]), String(params?.[1]));
        return { rowCount: 1, rows: [] };
      }
      statements.push(normalized);
      return { rowCount: 0, rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn(async () => client),
  };
  return { pool: pool as unknown as Pool, client, statements, applied };
}

describe('runMigrations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('applies all numbered migrations 0000-0006 in order and records checksums', async () => {
    const fake = createFakePool();
    await runMigrations(fake.pool);

    expect([...fake.applied.keys()]).toEqual([
      '0000_initial.sql',
      '0001_complete_karaoke_schema.sql',
      '0002_auth_sessions_and_playback_epochs.sql',
      '0003_additive_public_uuid_identifiers.sql',
      '0004_database_finalisation_and_indexes.sql',
      '0005_final_integrity_corrections.sql',
      '0006_download_track_jobs_session_integrity.sql',
    ]);

    const migrationSql = fake.statements.filter(
      (sql) =>
        sql.startsWith('-- Yimsta Architecture V1.0 Initial PostgreSQL Migration') ||
        sql.startsWith('-- Complete karaoke feature-parity') ||
        sql.startsWith('-- Persist revocable user JWT sessions') ||
        sql.startsWith('-- Add stable public UUIDs') ||
        sql.startsWith('-- 0004_database_finalisation_and_indexes.sql') ||
        sql.startsWith('-- 0005_final_integrity_corrections.sql') ||
        sql.startsWith('-- 0006_download_track_jobs_session_integrity.sql'),
    );
    expect(migrationSql).toHaveLength(7);

    expect(fake.client.release).toHaveBeenCalledOnce();
    expect(fake.client.query).toHaveBeenCalledWith('SELECT pg_advisory_lock($1, $2)', [190352, 1]);
    expect(fake.client.query).toHaveBeenCalledWith('SELECT pg_advisory_unlock($1, $2)', [190352, 1]);
  });

  it('skips migrations already applied with matching checksums', async () => {
    const fake = createFakePool();
    await runMigrations(fake.pool);
    fake.statements.length = 0;

    await runMigrations(fake.pool);

    expect(
      fake.statements.some(
        (sql) =>
          sql.startsWith('-- Yimsta Architecture V1.0 Initial PostgreSQL Migration') ||
          sql.startsWith('-- Complete karaoke feature-parity') ||
          sql.startsWith('-- Persist revocable user JWT sessions') ||
          sql.startsWith('-- Add stable public UUIDs') ||
          sql.startsWith('-- 0004_database_finalisation_and_indexes.sql') ||
          sql.startsWith('-- 0005_final_integrity_corrections.sql') ||
          sql.startsWith('-- 0006_download_track_jobs_session_integrity.sql'),
      ),
    ).toBe(false);
  });

  it('refuses to run when an applied migration checksum has changed', async () => {
    const fake = createFakePool(new Map([['0000_initial.sql', 'incorrect-checksum']]));
    await expect(runMigrations(fake.pool)).rejects.toThrow(
      'Applied migration 0000_initial.sql has changed',
    );
    expect(fake.client.release).toHaveBeenCalledOnce();
  });

  it('rolls back failed migration transaction cleanly without recording checksum', async () => {
    const fake = createFakePool();
    const originalQuery = fake.client.query;
    fake.client.query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('-- 0005_final_integrity_corrections.sql')) {
        throw new Error('simulated migration DDL failure');
      }
      return originalQuery(sql, params);
    });

    await expect(runMigrations(fake.pool)).rejects.toThrow('simulated migration DDL failure');
    expect(fake.applied.has('0004_database_finalisation_and_indexes.sql')).toBe(true);
    expect(fake.applied.has('0005_final_integrity_corrections.sql')).toBe(false);
    expect(fake.statements).toContain('ROLLBACK');
    expect(fake.client.query).toHaveBeenCalledWith('SELECT pg_advisory_unlock($1, $2)', [190352, 1]);
    expect(fake.client.release).toHaveBeenCalledOnce();
  });

  it('verifies migration 0004/0005/0006 safety rules and Drizzle schema parity', async () => {
    const migrationsDir = path.resolve(import.meta.dirname, '../migrations');
    const sql0004 = await fs.readFile(
      path.join(migrationsDir, '0004_database_finalisation_and_indexes.sql'),
      'utf8',
    );
    const sql0005 = await fs.readFile(
      path.join(migrationsDir, '0005_final_integrity_corrections.sql'),
      'utf8',
    );
    const sql0006 = await fs.readFile(
      path.join(migrationsDir, '0006_download_track_jobs_session_integrity.sql'),
      'utf8',
    );

    // Must never swallow invalid_foreign_key or blind duplicate_object errors
    expect(sql0004).not.toMatch(/WHEN\s+invalid_foreign_key\s+THEN/i);
    expect(sql0004).not.toMatch(/WHEN\s+duplicate_object\s+THEN/i);
    expect(sql0005).not.toMatch(/WHEN\s+invalid_foreign_key\s+THEN/i);
    expect(sql0005).not.toMatch(/WHEN\s+duplicate_object\s+THEN/i);
    expect(sql0006).not.toMatch(/WHEN\s+invalid_foreign_key\s+THEN/i);
    expect(sql0006).not.toMatch(/WHEN\s+duplicate_object\s+THEN/i);

    // Must not reference nonexistent download_jobs.progress column
    expect(sql0004).not.toContain('chk_download_jobs_progress');
    expect(sql0005).not.toContain('chk_download_jobs_progress');
    expect(sql0006).not.toContain('chk_download_jobs_progress');

    // Keep 0005 original integrity boundaries and move queue_item/session CHECK to 0006
    expect(sql0005).not.toContain('chk_download_track_jobs_queue_item_requires_session');
    expect(sql0006).toContain('chk_download_track_jobs_queue_item_requires_session');
    expect(sql0006).toContain('CHECK (queue_item_id IS NULL OR session_id IS NOT NULL)');

    // Must enforce PG15+ column-specific ON DELETE SET NULL on composite FKs
    expect(sql0004).toContain('ON DELETE SET NULL (controller_id)');
    expect(sql0005).toContain('ON DELETE SET NULL (controller_id)');
    expect(sql0005).toContain('ON DELETE SET NULL (current_queue_item_id)');
    expect(sql0005).toContain('ON DELETE SET NULL (queue_item_id)');

    // Verify all 27 tables + Drizzle checks/indexes/FKs match SQL migrations
    const tables = [
      schema.users,
      schema.userSessions,
      schema.settings,
      schema.libraries,
      schema.artists,
      schema.albums,
      schema.songs,
      schema.songArtists,
      schema.lyrics,
      schema.playlists,
      schema.playlistSongs,
      schema.playlistShares,
      schema.favorites,
      schema.sessions,
      schema.roomControllers,
      schema.roomStates,
      schema.queueItems,
      schema.downloadJobs,
      schema.downloadTrackJobs,
      schema.replacementJobs,
      schema.songVerifiedSources,
      schema.mediaAssets,
      schema.mediaActivationJournals,
      schema.outboxEvents,
      schema.processedEvents,
      schema.consumerCheckpoints,
      schema.deadLetterEvents,
    ];
    expect(tables).toHaveLength(27);

    const drizzleCheckNames = new Set<string>();
    const drizzleIndexNames = new Set<string>();
    const drizzleFkNames = new Set<string>();
    for (const tbl of tables) {
      const cfg = getTableConfig(tbl);
      for (const c of cfg.checks) drizzleCheckNames.add(c.name);
      for (const idx of cfg.indexes) {
        if (idx.config.name) drizzleIndexNames.add(idx.config.name);
      }
      for (const fk of cfg.foreignKeys) {
        const name = fk.getName();
        if (name) drizzleFkNames.add(name);
      }
    }

    const expectedChecks = [
      'chk_users_role',
      'chk_songs_variant',
      'chk_songs_duration',
      'chk_songs_file_size',
      'chk_songs_track_number',
      'chk_songs_disc_number',
      'chk_songs_active_asset_version',
      'chk_song_artists_position',
      'chk_playlist_songs_position',
      'playlist_shares_permission_check',
      'chk_sessions_status',
      'chk_sessions_fence_token',
      'chk_room_controllers_connection_state',
      'chk_room_controllers_client_type',
      'chk_room_states_variant',
      'chk_room_states_lyrics_format',
      'chk_room_states_playback_epoch',
      'chk_room_states_queue_version',
      'chk_room_states_seek_epoch',
      'chk_room_states_position_seconds',
      'chk_room_states_position_ms',
      'chk_room_states_duration_seconds',
      'chk_queue_items_status',
      'chk_queue_items_download_status',
      'chk_queue_items_position',
      'chk_download_jobs_status',
      'chk_download_jobs_total_tracks',
      'chk_download_jobs_completed_tracks',
      'chk_download_jobs_failed_tracks',
      'chk_download_track_jobs_queue_item_requires_session',
      'chk_download_track_jobs_status',
      'chk_download_track_jobs_duration',
      'chk_download_track_jobs_track_number',
      'chk_download_track_jobs_disc_number',
      'chk_download_track_jobs_progress',
      'chk_download_track_jobs_retry_count',
      'chk_download_track_jobs_position',
      'chk_download_track_jobs_aggregate_version',
      'chk_replacement_jobs_status',
      'chk_replacement_jobs_type',
      'chk_replacement_jobs_progress',
      'chk_media_assets_variant',
      'chk_media_assets_state',
      'chk_media_assets_version',
      'chk_media_assets_bytes',
      'chk_media_activation_journals_variant',
      'chk_media_activation_journals_status',
      'chk_media_activation_journals_prev_version',
      'chk_media_activation_journals_prop_version',
      'chk_outbox_events_status',
      'chk_outbox_events_aggregate_version',
      'chk_outbox_events_retry_count',
      'chk_processed_events_aggregate_version',
      'chk_consumer_checkpoints_last_version',
      'chk_dead_letter_events_aggregate_version',
    ];
    for (const chk of expectedChecks) {
      expect(drizzleCheckNames.has(chk), `Missing Drizzle check ${chk}`).toBe(true);
    }

    for (const idx of [
      'idx_songs_artist_id',
      'idx_songs_album_id',
      'idx_song_artists_artist_id',
      'idx_download_jobs_status',
      'idx_replacement_jobs_status',
      'idx_replacement_jobs_song_id',
      'idx_room_states_current_song',
      'idx_room_states_current_queue_item',
      'idx_queue_items_session_controller',
      'idx_download_track_jobs_session',
      'idx_download_track_jobs_queue_item',
      'idx_media_assets_replacement_job',
      'queue_items_one_playing_per_session_uidx',
      'media_assets_one_active_per_variant_uidx',
    ]) {
      expect(drizzleIndexNames.has(idx), `Missing Drizzle index ${idx}`).toBe(true);
    }

    expect(drizzleFkNames.has('fk_queue_items_room_controller')).toBe(true);
    expect(drizzleFkNames.has('fk_room_states_current_queue_item')).toBe(true);
    expect(drizzleFkNames.has('fk_download_track_jobs_room_queue_item')).toBe(true);
  });
});
