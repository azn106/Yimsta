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

describe('artist artwork schema', () => {
  it('models verified provider provenance and refresh scheduling', () => {
    const cfg = getTableConfig(schema.artists);
    expect(cfg.columns.map((column) => column.name)).toContain('artwork_source');
    expect(cfg.columns.map((column) => column.name)).toContain('artwork_source_url');
    expect(cfg.columns.map((column) => column.name)).toContain('artwork_verified');
    expect(cfg.columns.map((column) => column.name)).toContain('artwork_fetched_at');
    expect(cfg.columns.map((column) => column.name)).toContain('artwork_refresh_after');
    expect(cfg.columns.map((column) => column.name)).toContain('artwork_library_id');
    expect(cfg.indexes.map((entry) => entry.config.name)).toContain('artists_artwork_refresh_idx');
  });
});

describe('lyrics asset schema', () => {
  it('models language-aware lyric formats, revisions, and one active asset per variant', () => {
    const cfg = getTableConfig(schema.lyricAssets);
    expect(cfg.name).toBe('lyric_assets');
    expect(cfg.columns.map((column) => column.name)).toEqual([
      'id',
      'song_id',
      'format',
      'language',
      'file_path',
      'source',
      'source_url',
      'checksum',
      'revision',
      'is_active',
      'created_at',
      'updated_at',
    ]);
    expect(cfg.indexes.map((entry) => entry.config.name)).toContain(
      'lyric_assets_song_format_language_revision_uidx',
    );
    expect(cfg.indexes.map((entry) => entry.config.name)).toContain(
      'lyric_assets_one_active_variant_uidx',
    );
    expect(cfg.foreignKeys.some((entry) => entry.reference().columns[0]?.name === 'song_id')).toBe(
      true,
    );
  });
});

describe('runMigrations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('applies all numbered migrations 0000-0012 in order and records checksums', async () => {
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
      '0007_job_cancellation_lifecycle.sql',
      '0008_replacement_job_concurrency.sql',
      '0009_download_admission_limits.sql',
      '0010_guest_controller_download_admission.sql',
      '0011_music_catalog_foundation.sql',
      '0012_lyrics_asset_history.sql',
      '0013_artist_artwork_metadata.sql',
    ]);

    const migrationSql = fake.statements.filter(
      (sql) =>
        sql.startsWith('-- Yimsta Architecture V1.0 Initial PostgreSQL Migration') ||
        sql.startsWith('-- Complete karaoke feature-parity') ||
        sql.startsWith('-- Persist revocable user JWT sessions') ||
        sql.startsWith('-- Add stable public UUIDs') ||
        sql.startsWith('-- 0004_database_finalisation_and_indexes.sql') ||
        sql.startsWith('-- 0005_final_integrity_corrections.sql') ||
        sql.startsWith('-- 0006_download_track_jobs_session_integrity.sql') ||
        sql.startsWith('-- 0007_job_cancellation_lifecycle.sql') ||
        sql.startsWith('-- 0008_replacement_job_concurrency.sql') ||
        sql.startsWith('-- 0009_download_admission_limits.sql') ||
        sql.startsWith('-- 0010_guest_controller_download_admission.sql') ||
        sql.startsWith('-- 0011_music_catalog_foundation.sql') ||
        sql.startsWith('-- 0012_lyrics_asset_history.sql') ||
        sql.startsWith('-- 0013_artist_artwork_metadata.sql'),
    );
    expect(migrationSql).toHaveLength(14);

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
          sql.startsWith('-- 0006_download_track_jobs_session_integrity.sql') ||
          sql.startsWith('-- 0007_job_cancellation_lifecycle.sql') ||
          sql.startsWith('-- 0008_replacement_job_concurrency.sql') ||
          sql.startsWith('-- 0009_download_admission_limits.sql') ||
          sql.startsWith('-- 0010_guest_controller_download_admission.sql') ||
          sql.startsWith('-- 0011_music_catalog_foundation.sql') ||
          sql.startsWith('-- 0012_lyrics_asset_history.sql') ||
          sql.startsWith('-- 0013_artist_artwork_metadata.sql'),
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

  it('verifies migration 0004-0008 safety rules and Drizzle schema parity', async () => {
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
    const sql0007 = await fs.readFile(
      path.join(migrationsDir, '0007_job_cancellation_lifecycle.sql'),
      'utf8',
    );
    const sql0008 = await fs.readFile(
      path.join(migrationsDir, '0008_replacement_job_concurrency.sql'),
      'utf8',
    );

    // Must never swallow invalid_foreign_key or blind duplicate_object errors
    expect(sql0004).not.toMatch(/WHEN\s+invalid_foreign_key\s+THEN/i);
    expect(sql0004).not.toMatch(/WHEN\s+duplicate_object\s+THEN/i);
    expect(sql0005).not.toMatch(/WHEN\s+invalid_foreign_key\s+THEN/i);
    expect(sql0005).not.toMatch(/WHEN\s+duplicate_object\s+THEN/i);
    expect(sql0006).not.toMatch(/WHEN\s+invalid_foreign_key\s+THEN/i);
    expect(sql0006).not.toMatch(/WHEN\s+duplicate_object\s+THEN/i);
    expect(sql0007).not.toMatch(/WHEN\s+invalid_foreign_key\s+THEN/i);
    expect(sql0007).not.toMatch(/WHEN\s+duplicate_object\s+THEN/i);

    // Must not reference nonexistent download_jobs.progress column
    expect(sql0004).not.toContain('chk_download_jobs_progress');
    expect(sql0005).not.toContain('chk_download_jobs_progress');
    expect(sql0006).not.toContain('chk_download_jobs_progress');
    expect(sql0007).toContain('chk_download_jobs_status');
    expect(sql0007).toContain('chk_download_track_jobs_status');
    expect(sql0007).toContain('chk_replacement_jobs_status');
    expect(sql0007).toContain("'cancelling'");
    expect(sql0008).toContain('replacement_jobs_one_active_per_song_uidx');
    expect(sql0008).toContain("'cancelling'");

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
      schema.genres,
      schema.albumArtists,
      schema.songGenres,
      schema.albumGenres,
      schema.lyrics,
      schema.lyricAssets,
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
    expect(tables).toHaveLength(32);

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
      'genres_name_nonempty_check',
      'genres_normalized_name_nonempty_check',
      'album_artists_position_check',
      'song_genres_position_check',
      'album_genres_position_check',
      'lyric_assets_format_check',
      'lyric_assets_language_nonempty_check',
      'lyric_assets_file_path_nonempty_check',
      'lyric_assets_revision_positive_check',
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
      'artists_musicbrainz_uidx',
      'albums_musicbrainz_release_uidx',
      'songs_musicbrainz_recording_idx',
      'genres_normalized_name_uidx',
      'album_artists_album_artist_uidx',
      'album_artists_album_position_uidx',
      'album_artists_artist_idx',
      'song_genres_song_genre_uidx',
      'song_genres_song_position_uidx',
      'song_genres_genre_idx',
      'album_genres_album_genre_uidx',
      'album_genres_album_position_uidx',
      'album_genres_genre_idx',
      'lyric_assets_song_format_language_revision_uidx',
      'lyric_assets_one_active_variant_uidx',
      'lyric_assets_song_active_idx',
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
      'replacement_jobs_one_active_per_song_uidx',
    ]) {
      expect(drizzleIndexNames.has(idx), `Missing Drizzle index ${idx}`).toBe(true);
    }

    expect(drizzleFkNames.has('fk_queue_items_room_controller')).toBe(true);
    expect(drizzleFkNames.has('fk_room_states_current_queue_item')).toBe(true);
    expect(drizzleFkNames.has('fk_download_track_jobs_room_queue_item')).toBe(true);
  });

  it('keeps column-specific composite FKs free of whole-tuple onDelete("set null") without altering unrelated FKs', () => {
    const expectedCompositeFks = [
      {
        table: schema.queueItems,
        name: 'fk_queue_items_room_controller',
        localCols: ['session_id', 'controller_id'],
        foreignTable: 'room_controllers',
        foreignCols: ['session_id', 'controller_id'],
      },
      {
        table: schema.roomStates,
        name: 'fk_room_states_current_queue_item',
        localCols: ['session_id', 'current_queue_item_id'],
        foreignTable: 'queue_items',
        foreignCols: ['session_id', 'id'],
      },
      {
        table: schema.downloadTrackJobs,
        name: 'fk_download_track_jobs_room_queue_item',
        localCols: ['session_id', 'queue_item_id'],
        foreignTable: 'queue_items',
        foreignCols: ['session_id', 'id'],
      },
    ];

    for (const spec of expectedCompositeFks) {
      const cfg = getTableConfig(spec.table);
      const fk = cfg.foreignKeys.find((entry) => entry.getName() === spec.name);
      expect(fk, `Missing Drizzle foreign key ${spec.name}`).toBeDefined();

      const ref = fk!.reference();
      expect(ref.columns.map((c) => c.name)).toEqual(spec.localCols);
      expect(getTableConfig(ref.foreignTable as Parameters<typeof getTableConfig>[0]).name).toBe(
        spec.foreignTable,
      );
      expect(ref.foreignColumns.map((c) => c.name)).toEqual(spec.foreignCols);
      expect(fk!.onDelete).not.toBe('set null');
      expect(fk!.onDelete).toBe('no action');
    }

    // Unrelated foreign-key delete actions remain intact
    const expectSingleFkAction = (
      tbl: Parameters<typeof getTableConfig>[0],
      localCol: string,
      expectedOnDelete: string,
    ) => {
      const fk = getTableConfig(tbl).foreignKeys.find((entry) => {
        const cols = entry.reference().columns.map((c) => c.name);
        return cols.length === 1 && cols[0] === localCol;
      });
      expect(fk, `Missing single-column FK on ${getTableConfig(tbl).name}.${localCol}`).toBeDefined();
      expect(fk!.onDelete).toBe(expectedOnDelete);
    };

    expectSingleFkAction(schema.queueItems, 'session_id', 'cascade');
    expectSingleFkAction(schema.queueItems, 'song_id', 'set null');
    expectSingleFkAction(schema.queueItems, 'user_id', 'set null');
    expectSingleFkAction(schema.roomStates, 'session_id', 'cascade');
    expectSingleFkAction(schema.roomStates, 'current_song_id', 'set null');
    expectSingleFkAction(schema.downloadTrackJobs, 'download_job_id', 'cascade');
    expectSingleFkAction(schema.downloadTrackJobs, 'song_id', 'set null');
    expectSingleFkAction(schema.downloadTrackJobs, 'session_id', 'set null');
    expectSingleFkAction(schema.downloadTrackJobs, 'queue_item_id', 'set null');
    expectSingleFkAction(schema.mediaAssets, 'replacement_job_id', 'set null');
  });

  it('rejects whole-composite ON DELETE SET NULL drift for the three column-specific FKs in migrations', async () => {
    const migrationsDir = path.resolve(import.meta.dirname, '../migrations');
    const migrationFiles = (await fs.readdir(migrationsDir))
      .filter((entry) => /^\d{4}_.+\.sql$/.test(entry))
      .sort();

    const columnSpecificTargets = [
      {
        name: 'fk_queue_items_room_controller',
        targetColumn: 'controller_id',
        enforcedFromPrefix: 4,
      },
      {
        name: 'fk_room_states_current_queue_item',
        targetColumn: 'current_queue_item_id',
        // 0004 temporarily used a single-column FK before 0005 upgraded it to composite SET NULL (current_queue_item_id)
        enforcedFromPrefix: 5,
      },
      {
        name: 'fk_download_track_jobs_room_queue_item',
        targetColumn: 'queue_item_id',
        enforcedFromPrefix: 5,
      },
    ];

    for (const file of migrationFiles) {
      const prefix = Number.parseInt(file.slice(0, 4), 10);
      const sqlText = await fs.readFile(path.join(migrationsDir, file), 'utf8');

      for (const spec of columnSpecificTargets) {
        if (prefix < spec.enforcedFromPrefix) continue;

        // Match any ADD CONSTRAINT <spec.name> ... ; statement if present in this migration
        const addStmtRegex = new RegExp(
          `ADD\\s+CONSTRAINT\\s+"?${spec.name}"?\\b[^;]*;`,
          'gi',
        );
        const matches = sqlText.match(addStmtRegex) ?? [];
        for (const stmt of matches) {
          const expectedClause = new RegExp(
            `ON\\s+DELETE\\s+SET\\s+NULL\\s*\\(\\s*"?${spec.targetColumn}"?\\s*\\)`,
            'i',
          );
          expect(
            expectedClause.test(stmt),
            `${file} redefines ${spec.name} without column-specific ON DELETE SET NULL (${spec.targetColumn}):\n${stmt}`,
          ).toBe(true);
        }
      }
    }
  });
});
