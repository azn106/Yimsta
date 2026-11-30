import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPgDbHandle, runMigrations } from '../../packages/db/src/pg-client.js';
import { ActiveReplacementConflictError } from '../../packages/domain/src/pipeline-service.js';
import { PgCatalogRepository, PgPipelineRepository } from '../../packages/domain/src/pg-repositories.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function withIsolatedSchema(
  fn: (scoped: ReturnType<typeof createPgDbHandle>, schemaName: string) => Promise<void>,
) {
  if (!databaseUrl) return;
  const admin = createPgDbHandle(databaseUrl);
  const schemaName = `migration_test_${randomUUID().replace(/-/g, '')}`;
  let scoped: ReturnType<typeof createPgDbHandle> | undefined;

  try {
    await admin.query(`CREATE SCHEMA "${schemaName}"`);
    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
    scoped = createPgDbHandle(scopedUrl.toString());
    await fn(scoped, schemaName);
  } finally {
    await scoped?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await admin.close();
  }
}

async function seedMinimalCatalog(scoped: ReturnType<typeof createPgDbHandle>, suffix: string) {
  const userRes = await scoped.query<{ id: number }>(
    `INSERT INTO users (username, password_hash, role)
     VALUES ($1, 'hash', 'user')
     RETURNING id`,
    [`user-${suffix}`],
  );
  const userId = userRes.rows[0]!.id;

  const libRes = await scoped.query<{ id: number }>(
    `INSERT INTO libraries (name, path)
     VALUES ($1, $2)
     RETURNING id`,
    [`Lib ${suffix}`, `/tmp/lib-${suffix}`],
  );
  const libraryId = libRes.rows[0]!.id;

  const artistRes = await scoped.query<{ id: number }>(
    `INSERT INTO artists (name)
     VALUES ($1)
     RETURNING id`,
    [`Artist ${suffix}`],
  );
  const artistId = artistRes.rows[0]!.id;

  const songRes = await scoped.query<{ id: number }>(
    `INSERT INTO songs (library_id, artist_id, title, normalized_title)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [libraryId, artistId, `Song ${suffix}`, `song ${suffix}`],
  );
  const songId = songRes.rows[0]!.id;

  return { userId, libraryId, artistId, songId };
}

async function seedRoomSession(
  scoped: ReturnType<typeof createPgDbHandle>,
  hostUserId: number,
  sessionId: string,
  roomCode: string,
) {
  await scoped.query(
    `INSERT INTO sessions (id, room_code, name, host_user_id, status)
     VALUES ($1, $2, $3, $4, 'active')`,
    [sessionId, roomCode, `Room ${roomCode}`, hostUserId],
  );
  await scoped.query(`INSERT INTO room_states (session_id) VALUES ($1)`, [sessionId]);
}

describe.skipIf(!databaseUrl)('PostgreSQL schema migrations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('backfills legacy album artists and song/album genres without changing media paths', async () => {
    await withIsolatedSchema(async (scoped) => {
      const migrationsDir = resolve(import.meta.dirname, '../../packages/db/migrations');
      await scoped.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          checksum TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      const migrationFiles = (await readdir(migrationsDir))
        .filter((entry) => /^\d{4}_.+\.sql$/.test(entry) && entry < '0011_music_catalog_foundation.sql')
        .sort();
      for (const version of migrationFiles) {
        const sqlText = await readFile(join(migrationsDir, version), 'utf8');
        await scoped.query(sqlText);
        await scoped.query(
          'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
          [version, createHash('sha256').update(sqlText).digest('hex')],
        );
      }

      const seeded = await seedMinimalCatalog(scoped, 'catalog-foundation');
      const album = await scoped.query<{ id: number }>(
        'INSERT INTO albums (artist_id, title, year) VALUES ($1, $2, $3) RETURNING id',
        [seeded.artistId, 'Legacy Album', 2020],
      );
      const albumId = album.rows[0]!.id;
      const originalPath = '/library/Artist/Legacy Song.mp3';
      const instrumentalPath = '/library/Artist/Legacy Song_inst.mp3';
      await scoped.query(
        `UPDATE songs
            SET album_id = $1, genre = '  Pop   Rock  ',
                main_audio_path = $2, instrumental_audio_path = $3
          WHERE id = $4`,
        [albumId, originalPath, instrumentalPath, seeded.songId],
      );
      await scoped.query(
        'UPDATE artists SET musicbrainz_id = $2 WHERE id = $1',
        [seeded.artistId, 'artist-mbid-catalog-foundation'],
      );

      await runMigrations(scoped.pool);

      const albumArtist = await scoped.query(
        'SELECT artist_id, position FROM album_artists WHERE album_id = $1',
        [albumId],
      );
      expect(albumArtist.rows).toEqual([{ artist_id: seeded.artistId, position: 0 }]);

      const songGenre = await scoped.query<{ name: string; normalized_name: string }>(
        `SELECT g.name, g.normalized_name
           FROM song_genres sg JOIN genres g ON g.id = sg.genre_id
          WHERE sg.song_id = $1`,
        [seeded.songId],
      );
      expect(songGenre.rows).toEqual([{ name: 'Pop   Rock', normalized_name: 'pop rock' }]);

      const albumGenre = await scoped.query(
        'SELECT genre_id FROM album_genres WHERE album_id = $1',
        [albumId],
      );
      expect(albumGenre.rowCount).toBe(1);

      const legacySong = await scoped.query<{
        genre: string;
        main_audio_path: string;
        instrumental_audio_path: string;
      }>(
        'SELECT genre, main_audio_path, instrumental_audio_path FROM songs WHERE id = $1',
        [seeded.songId],
      );
      expect(legacySong.rows[0]).toEqual({
        genre: '  Pop   Rock  ',
        main_audio_path: originalPath,
        instrumental_audio_path: instrumentalPath,
      });

      await expect(
        scoped.query(
          'INSERT INTO artists (name, musicbrainz_id) VALUES ($1, $2)',
          ['Duplicate MBID Artist', 'artist-mbid-catalog-foundation'],
        ),
      ).rejects.toThrow();

      await scoped.query(
        'UPDATE albums SET musicbrainz_release_id = $2 WHERE id = $1',
        [albumId, 'release-mbid-catalog-foundation'],
      );
      await expect(
        scoped.query(
          'INSERT INTO albums (artist_id, title, musicbrainz_release_id) VALUES ($1, $2, $3)',
          [seeded.artistId, 'Different Release Edition', 'release-mbid-catalog-foundation'],
        ),
      ).rejects.toThrow();
    });
  });

  it('reconciles lyric sidecar revisions transactionally and preserves history', async () => {
    await withIsolatedSchema(async (scoped) => {
      await runMigrations(scoped.pool);
      const seeded = await seedMinimalCatalog(scoped, 'lyric-assets');
      const repo = new PgCatalogRepository(scoped);
      const first = await repo.reconcileLocalLyricAsset({
        songId: seeded.songId, format: 'lrc', language: 'und',
        filePath: '/library/Artist/Song.lrc', checksum: 'a'.repeat(64), source: 'local',
      });
      const repeated = await repo.reconcileLocalLyricAsset({
        songId: seeded.songId, format: 'lrc', language: 'und',
        filePath: '/library/Artist/Song.lrc', checksum: 'a'.repeat(64), source: 'local',
      });
      expect(repeated.id).toBe(first.id);
      expect(repeated.revision).toBe(1);

      const changed = await repo.reconcileLocalLyricAsset({
        songId: seeded.songId, format: 'lrc', language: 'und',
        filePath: '/library/Artist/Song.lrc', checksum: 'b'.repeat(64), source: 'local',
      });
      expect(changed.revision).toBe(2);
      expect(changed.isActive).toBe(true);

      const history = await repo.listLyricAssets(seeded.songId);
      expect(history.map((asset) => ({ revision: asset.revision, isActive: asset.isActive }))).toEqual([
        { revision: 1, isActive: false },
        { revision: 2, isActive: true },
      ]);

      expect(await repo.deactivateMissingLocalLyricAssets(seeded.songId, [])).toBe(1);
      const afterRemoval = await repo.listLyricAssets(seeded.songId);
      expect(afterRemoval.every((asset) => !asset.isActive)).toBe(true);
    });
  });

  it('serializes same-song replacement admission and worker execution across repository instances', async () => {
    await withIsolatedSchema(async (scoped) => {
      await runMigrations(scoped.pool);
      const first = await seedMinimalCatalog(scoped, 'replacement-lock-a');
      const second = await seedMinimalCatalog(scoped, 'replacement-lock-b');
      const repoA = new PgPipelineRepository(scoped);
      const repoB = new PgPipelineRepository(scoped);
      const now = new Date();
      const makeJob = (id: string, songId: number) => ({
        id,
        songId,
        type: 'replace_instrumental' as const,
        youtubeUrl: null,
        reSeparateInstrumental: true,
        refetchLyrics: false,
        status: 'queued' as const,
        progress: 0,
        message: 'queued',
        error: null,
        rollbackError: null,
        postCommitError: null,
        createdAt: now,
        updatedAt: now,
      });

      const admission = await Promise.allSettled([
        repoA.createReplacementJob(makeJob('rep-concurrent-a', first.songId)),
        repoB.createReplacementJob(makeJob('rep-concurrent-b', first.songId)),
      ]);
      expect(admission.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = admission.find((result) => result.status === 'rejected');
      expect(rejected?.status).toBe('rejected');
      if (rejected?.status === 'rejected') {
        expect(rejected.reason).toBeInstanceOf(ActiveReplacementConflictError);
      }

      // A different song is independent and can be admitted concurrently.
      await expect(
        repoB.createReplacementJob(makeJob('rep-independent-song', second.songId)),
      ).resolves.toMatchObject({ songId: second.songId, status: 'queued' });

      // PostgreSQL session advisory locks fence separate repository/worker instances.
      const firstLockSignal = await repoA.acquireReplacementSongLock(first.songId);
      expect(firstLockSignal.aborted).toBe(false);
      let secondLockAcquired = false;
      const secondLockPromise = repoB.acquireReplacementSongLock(first.songId).then((signal) => {
        secondLockAcquired = true;
        return signal;
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(secondLockAcquired).toBe(false);
      await repoA.releaseReplacementSongLock(first.songId);
      const secondLockSignal = await secondLockPromise;
      expect(secondLockSignal.aborted).toBe(false);
      await repoB.releaseReplacementSongLock(first.songId);
    });
  });

  it('applies the complete schema (0000-0013) to an empty isolated schema and is safely repeatable', async () => {
    await withIsolatedSchema(async (scoped) => {
      await runMigrations(scoped.pool);

      const tables = await scoped.query<{ table_name: string }>(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_type = 'BASE TABLE'
          ORDER BY table_name`,
      );
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        'album_artists',
        'album_genres',
        'albums',
        'artists',
        'consumer_checkpoints',
        'dead_letter_events',
        'download_job_admissions',
        'download_jobs',
        'download_track_jobs',
        'favorites',
        'genres',
        'libraries',
        'lyric_assets',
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
        'song_genres',
        'song_verified_sources',
        'songs',
        'user_sessions',
        'users',
      ]);

      const migrationCount = await scoped.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM schema_migrations',
      );
      expect(migrationCount.rows[0]?.count).toBe('14');

      const replacementIndex = await scoped.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = current_schema()
            AND indexname = 'replacement_jobs_one_active_per_song_uidx'`,
      );
      expect(replacementIndex.rowCount).toBe(1);

      const requiredColumns = await scoped.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name
           FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND (table_name, column_name) IN (
              ('users', 'public_id'),
              ('libraries', 'public_id'),
              ('artists', 'public_id'),
              ('artists', 'artwork_source'),
              ('artists', 'artwork_source_url'),
              ('artists', 'artwork_verified'),
              ('artists', 'artwork_fetched_at'),
              ('artists', 'artwork_refresh_after'),
              ('artists', 'artwork_library_id'),
              ('albums', 'public_id'),
              ('albums', 'musicbrainz_release_id'),
              ('albums', 'musicbrainz_release_group_id'),
              ('songs', 'public_id'),
              ('songs', 'musicbrainz_recording_id'),
              ('playlists', 'public_id'),
              ('queue_items', 'public_id'),
              ('room_states', 'playback_epoch'),
              ('room_states', 'queue_version'),
              ('room_states', 'seek_epoch'),
              ('user_sessions', 'token_jti'),
              ('download_jobs', 'admission_key'),
              ('download_job_admissions', 'admission_key'),
              ('lyric_assets', 'format'),
              ('lyric_assets', 'language'),
              ('lyric_assets', 'revision'),
              ('lyric_assets', 'is_active')
            )`,
      );
      expect(requiredColumns.rows).toHaveLength(26);

      const pgConstraints = await scoped.query<{ conname: string; contype: string; def: string }>(
        `SELECT c.conname, c.contype::text AS contype, pg_get_constraintdef(c.oid) AS def
           FROM pg_constraint c
          WHERE c.connamespace = current_schema()::regnamespace`,
      );
      const pgConstraintMap = new Map(pgConstraints.rows.map((r) => [r.conname, r]));

      const pgIndexes = await scoped.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`,
      );
      const pgIndexSet = new Set(pgIndexes.rows.map((r) => r.indexname));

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
        expect(pgConstraintMap.has(chk), `Missing PG CHECK ${chk}`).toBe(true);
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
      ]) {
        expect(pgIndexSet.has(idx), `Missing PG index ${idx}`).toBe(true);
      }

      // Verify column-specific ON DELETE SET NULL definitions and catalog metadata in live PostgreSQL
      expect(pgConstraintMap.get('fk_queue_items_room_controller')?.def).toContain(
        'ON DELETE SET NULL (controller_id)',
      );
      expect(pgConstraintMap.get('fk_room_states_current_queue_item')?.def).toContain(
        'ON DELETE SET NULL (current_queue_item_id)',
      );
      expect(pgConstraintMap.get('fk_download_track_jobs_room_queue_item')?.def).toContain(
        'ON DELETE SET NULL (queue_item_id)',
      );
      expect(pgConstraintMap.get('chk_download_jobs_status')?.def).toContain('cancelling');
      expect(pgConstraintMap.get('chk_download_track_jobs_status')?.def).toContain('cancelling');
      expect(pgConstraintMap.get('chk_replacement_jobs_status')?.def).toContain('cancelling');

      const compositeFkCatalog = await scoped.query<{
        conname: string;
        contype: string;
        confdeltype: string;
        local_cols: string[];
        ref_table: string;
        ref_cols: string[];
        del_set_cols: string[] | null;
      }>(
        `SELECT c.conname,
                c.contype::text AS contype,
                c.confdeltype::text AS confdeltype,
                ARRAY(
                  SELECT a.attname::text
                    FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
                   ORDER BY u.ord
                ) AS local_cols,
                rf.relname::text AS ref_table,
                ARRAY(
                  SELECT a.attname::text
                    FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum
                   ORDER BY u.ord
                ) AS ref_cols,
                CASE
                  WHEN c.confdelsetcols IS NULL THEN NULL
                  ELSE ARRAY(
                    SELECT a.attname::text
                      FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord)
                      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
                     ORDER BY u.ord
                  )
                END AS del_set_cols
           FROM pg_constraint c
           JOIN pg_class rf ON rf.oid = c.confrelid
          WHERE c.connamespace = current_schema()::regnamespace
            AND c.conname = ANY($1::text[])
          ORDER BY c.conname`,
        [
          [
            'fk_download_track_jobs_room_queue_item',
            'fk_queue_items_room_controller',
            'fk_room_states_current_queue_item',
          ],
        ],
      );

      expect(compositeFkCatalog.rows).toEqual([
        {
          conname: 'fk_download_track_jobs_room_queue_item',
          contype: 'f',
          confdeltype: 'n',
          local_cols: ['session_id', 'queue_item_id'],
          ref_table: 'queue_items',
          ref_cols: ['session_id', 'id'],
          del_set_cols: ['queue_item_id'],
        },
        {
          conname: 'fk_queue_items_room_controller',
          contype: 'f',
          confdeltype: 'n',
          local_cols: ['session_id', 'controller_id'],
          ref_table: 'room_controllers',
          ref_cols: ['session_id', 'controller_id'],
          del_set_cols: ['controller_id'],
        },
        {
          conname: 'fk_room_states_current_queue_item',
          contype: 'f',
          confdeltype: 'n',
          local_cols: ['session_id', 'current_queue_item_id'],
          ref_table: 'queue_items',
          ref_cols: ['session_id', 'id'],
          del_set_cols: ['current_queue_item_id'],
        },
      ]);

      expect(pgConstraintMap.has('fk_room_states_current_song')).toBe(true);
      expect(pgConstraintMap.has('fk_queue_items_download_job')).toBe(true);
      expect(pgConstraintMap.has('fk_download_track_jobs_session')).toBe(true);
      expect(pgConstraintMap.has('fk_download_track_jobs_queue_item')).toBe(true);
      expect(pgConstraintMap.has('fk_media_assets_replacement_job')).toBe(true);
      expect(pgConstraintMap.has('fk_media_activation_journals_replacement_job')).toBe(true);

      // A second run must verify checksums and skip all already-applied migrations.
      await runMigrations(scoped.pool);
      const repeatedCount = await scoped.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM schema_migrations',
      );
      expect(repeatedCount.rows[0]?.count).toBe('14');
    });
  });

  it('upgrades an existing untracked initial schema without losing its data', async () => {
    await withIsolatedSchema(async (scoped) => {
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
      expect(migrationCount.rows[0]?.count).toBe('14');
    });
  });

  it('upgrades legacy whole-tuple fk_queue_items_room_controller to ON DELETE SET NULL (controller_id) and preserves queue rows on controller deletion', async () => {
    await withIsolatedSchema(async (scoped) => {
      for (const file of [
        '0000_initial.sql',
        '0001_complete_karaoke_schema.sql',
        '0002_auth_sessions_and_playback_epochs.sql',
        '0003_additive_public_uuid_identifiers.sql',
      ]) {
        const sql = await readFile(
          new URL(`../../packages/db/migrations/${file}`, import.meta.url),
          'utf8',
        );
        await scoped.query(sql);
      }

      // Simulate legacy 0004 whole-tuple FK before 0005 upgrade
      await scoped.query(`
        ALTER TABLE queue_items
          ADD CONSTRAINT fk_queue_items_room_controller
          FOREIGN KEY (session_id, controller_id) REFERENCES room_controllers(session_id, controller_id)
          ON DELETE SET NULL
      `);

      const { userId, songId } = await seedMinimalCatalog(scoped, 'upgrade');
      await seedRoomSession(scoped, userId, 'sess-up-1', 'UPG1');
      await scoped.query(
        `INSERT INTO room_controllers (session_id, controller_id, display_name, token_jti)
         VALUES ('sess-up-1', 'ctrl-up-1', 'Singer 1', 'jti-up-1')`,
      );
      await scoped.query(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, controller_id, position, status)
         VALUES ('sess-up-1', $1, 'Track 1', 'Artist', 'ctrl-up-1', 0, 'queued')`,
        [songId],
      );

      const m5 = await readFile(
        new URL('../../packages/db/migrations/0005_final_integrity_corrections.sql', import.meta.url),
        'utf8',
      );
      await scoped.query(m5);

      await scoped.query(`DELETE FROM room_controllers WHERE controller_id = 'ctrl-up-1'`);
      const items = await scoped.query<{ session_id: string; controller_id: string | null }>(
        `SELECT session_id, controller_id FROM queue_items WHERE session_id = 'sess-up-1'`,
      );
      expect(items.rows).toEqual([{ session_id: 'sess-up-1', controller_id: null }]);
    });
  });

  it('enforces room ownership on composite FKs, supports NULL guest controllers, and deletes controller safely without failing NOT NULL session_id', async () => {
    await withIsolatedSchema(async (scoped) => {
      await runMigrations(scoped.pool);
      const { userId, songId } = await seedMinimalCatalog(scoped, 'ownership');
      await seedRoomSession(scoped, userId, 'room-a', 'RMAA');
      await seedRoomSession(scoped, userId, 'room-b', 'RMBB');

      await scoped.query(
        `INSERT INTO room_controllers (session_id, controller_id, display_name, token_jti)
         VALUES ('room-a', 'ctrl-a', 'Alice', 'jti-a'), ('room-b', 'ctrl-b', 'Bob', 'jti-b')`,
      );

      // Guest queue item (NULL controller_id) must succeed
      const guestItem = await scoped.query<{ id: number }>(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, controller_id, position)
         VALUES ('room-a', $1, 'Guest Song', 'Artist', NULL, 0)
         RETURNING id`,
        [songId],
      );
      expect(guestItem.rows).toHaveLength(1);

      // Controller queue item in matching room succeeds
      const ctrlItem = await scoped.query<{ id: number }>(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, controller_id, position)
         VALUES ('room-a', $1, 'Alice Song', 'Artist', 'ctrl-a', 1)
         RETURNING id`,
        [songId],
      );
      const ctrlItemId = ctrlItem.rows[0]!.id;

      // Cross-room controller reference must be rejected by PostgreSQL (23503)
      await expect(
        scoped.query(
          `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, controller_id, position)
           VALUES ('room-a', $1, 'Cross Room', 'Artist', 'ctrl-b', 2)`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Deleting controller sets ONLY controller_id = NULL while keeping session_id intact
      await scoped.query(`DELETE FROM room_controllers WHERE session_id = 'room-a' AND controller_id = 'ctrl-a'`);
      const preserved = await scoped.query<{ session_id: string; controller_id: string | null }>(
        `SELECT session_id, controller_id FROM queue_items WHERE id = $1`,
        [ctrlItemId],
      );
      expect(preserved.rows).toEqual([{ session_id: 'room-a', controller_id: null }]);

      // room_states.current_queue_item_id rejects queue item from another room
      await expect(
        scoped.query(
          `UPDATE room_states SET current_queue_item_id = $1 WHERE session_id = 'room-b'`,
          [ctrlItemId],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // room_states.current_queue_item_id accepts queue item from the SAME room and nulls only current_queue_item_id on delete
      await scoped.query(
        `UPDATE room_states SET current_queue_item_id = $1 WHERE session_id = 'room-a'`,
        [ctrlItemId],
      );

      // download_track_jobs rejects cross-room queue_item_id and preserves session_id when queue item is deleted
      await scoped.query(
        `INSERT INTO download_jobs (id, source_url_or_query) VALUES ('dj-1', 'https://example.com')`,
      );
      await expect(
        scoped.query(
          `INSERT INTO download_track_jobs (id, download_job_id, title, artist, session_id, queue_item_id)
           VALUES ('dtj-bad', 'dj-1', 'T', 'A', 'room-b', $1)`,
          [ctrlItemId],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      await scoped.query(
        `INSERT INTO download_track_jobs (id, download_job_id, title, artist, session_id, queue_item_id)
         VALUES ('dtj-good', 'dj-1', 'T', 'A', 'room-a', $1)`,
        [ctrlItemId],
      );

      await scoped.query(`DELETE FROM queue_items WHERE id = $1`, [ctrlItemId]);
      const rsRow = await scoped.query<{ session_id: string; current_queue_item_id: number | null }>(
        `SELECT session_id, current_queue_item_id FROM room_states WHERE session_id = 'room-a'`,
      );
      expect(rsRow.rows).toEqual([{ session_id: 'room-a', current_queue_item_id: null }]);

      const dtjRow = await scoped.query<{ session_id: string | null; queue_item_id: number | null }>(
        `SELECT session_id, queue_item_id FROM download_track_jobs WHERE id = 'dtj-good'`,
      );
      expect(dtjRow.rows).toEqual([{ session_id: 'room-a', queue_item_id: null }]);
    });
  });

  it('enforces all status/type CHECK constraints, numeric bounds, partial unique indexes, and negative lyric offsets', async () => {
    await withIsolatedSchema(async (scoped) => {
      await runMigrations(scoped.pool);
      const { userId, songId } = await seedMinimalCatalog(scoped, 'checks');
      await seedRoomSession(scoped, userId, 'room-chk', 'CHCK');

      // Negative lyric offsets must remain valid
      await scoped.query(
        `UPDATE songs SET lyric_offset_ms = -750, lrc_offset_ms = -500, elrc_offset_ms = -250 WHERE id = $1`,
        [songId],
      );
      await scoped.query(
        `UPDATE room_states SET lrc_offset_ms = -300, elrc_offset_ms = -120 WHERE session_id = 'room-chk'`,
      );

      // Invalid status/type values must be rejected with check_violation (23514)
      await expect(
        scoped.query(
          `INSERT INTO room_controllers (session_id, controller_id, display_name, token_jti, connection_state)
           VALUES ('room-chk', 'c1', 'Bad State', 'j1', 'away')`,
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        scoped.query(
          `INSERT INTO room_controllers (session_id, controller_id, display_name, token_jti, client_type)
           VALUES ('room-chk', 'c2', 'Bad Type', 'j2', 'admin_tablet')`,
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        scoped.query(`UPDATE room_states SET variant = 'karaoke' WHERE session_id = 'room-chk'`),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        scoped.query(`UPDATE room_states SET lyrics_format = 'srt' WHERE session_id = 'room-chk'`),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        scoped.query(
          `INSERT INTO queue_items (session_id, song_title, artist_name, download_status)
           VALUES ('room-chk', 'S', 'A', 'unknown')`,
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        scoped.query(
          `INSERT INTO download_jobs (id, source_url_or_query, status) VALUES ('dj-bad', 'q', 'bogus')`,
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        scoped.query(
          `INSERT INTO replacement_jobs (id, song_id, status) VALUES ('rj-bad', $1, 'bogus')`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        scoped.query(
          `INSERT INTO replacement_jobs (id, song_id, type) VALUES ('rj-bad-type', $1, 'bogus')`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        scoped.query(
          `INSERT INTO media_activation_journals (id, song_id, variant, proposed_asset_id, proposed_version, status)
           VALUES ('maj-bad', $1, 'original', 'a1', 1, 'bogus')`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Invalid numeric bounds rejected
      await expect(
        scoped.query(`UPDATE songs SET duration = -1 WHERE id = $1`, [songId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        scoped.query(`UPDATE songs SET track_number = 0 WHERE id = $1`, [songId]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        scoped.query(`UPDATE room_states SET playback_epoch = -1 WHERE session_id = 'room-chk'`),
      ).rejects.toMatchObject({ code: '23514' });

      // Partial unique index: max 1 playing queue item per session
      await scoped.query(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, position, status)
         VALUES ('room-chk', $1, 'Play 1', 'Artist', 0, 'playing')`,
        [songId],
      );
      await expect(
        scoped.query(
          `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, position, status)
           VALUES ('room-chk', $1, 'Play 2', 'Artist', 1, 'playing')`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Partial unique index: max 1 active media asset per (song_id, variant)
      await scoped.query(
        `INSERT INTO media_assets (id, song_id, variant, version, relative_path, sha256, byte_size, state)
         VALUES ('ma-1', $1, 'instrumental', 1, 'a.mp3', 'abc', 100, 'active'),
                ('ma-2', $1, 'instrumental', 2, 'b.mp3', 'def', 200, 'staged')`,
        [songId],
      );
      await expect(
        scoped.query(
          `INSERT INTO media_assets (id, song_id, variant, version, relative_path, sha256, byte_size, state)
           VALUES ('ma-3', $1, 'instrumental', 3, 'c.mp3', 'ghi', 300, 'active')`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });
  });

  it('rolls back cleanly if an existing constraint collides with an unexpected definition', async () => {
    await withIsolatedSchema(async (scoped) => {
      for (const file of [
        '0000_initial.sql',
        '0001_complete_karaoke_schema.sql',
        '0002_auth_sessions_and_playback_epochs.sql',
        '0003_additive_public_uuid_identifiers.sql',
      ]) {
        const sql = await readFile(
          new URL(`../../packages/db/migrations/${file}`, import.meta.url),
          'utf8',
        );
        await scoped.query(sql);
      }

      // Create conflicting fk_queue_items_download_job pointing to wrong action (CASCADE instead of SET NULL)
      await scoped.query(`
        ALTER TABLE queue_items
          ADD CONSTRAINT fk_queue_items_download_job
          FOREIGN KEY (download_job_id) REFERENCES download_jobs(id) ON DELETE CASCADE
      `);

      await expect(runMigrations(scoped.pool)).rejects.toThrow(
        /fk_queue_items_download_job exists with unexpected definition/,
      );

      const applied = await scoped.query<{ version: string }>(
        `SELECT version FROM schema_migrations WHERE version = '0004_database_finalisation_and_indexes.sql'`,
      );
      expect(applied.rows).toHaveLength(0);
    });
  });

  it('enforces download_track_jobs nullable session_id / queue_item_id ownership parity against MATCH SIMPLE bypass', async () => {
    await withIsolatedSchema(async (scoped) => {
      await runMigrations(scoped.pool);
      const { userId, libraryId, songId } = await seedMinimalCatalog(scoped, 'dtj-null-guard');
      await seedRoomSession(scoped, userId, 'room-dtj-1', 'DTJ1');
      await seedRoomSession(scoped, userId, 'room-dtj-2', 'DTJ2');

      const qiRoom1Res = await scoped.query<{ id: number }>(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, position, status)
         VALUES ('room-dtj-1', $1, 'Room 1 Track', 'Artist', 0, 'queued')
         RETURNING id`,
        [songId],
      );
      const qiRoom1Id = qiRoom1Res.rows[0]!.id;

      const qiRoom2Res = await scoped.query<{ id: number }>(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, position, status)
         VALUES ('room-dtj-2', $1, 'Room 2 Track', 'Artist', 0, 'queued')
         RETURNING id`,
        [songId],
      );
      const qiRoom2Id = qiRoom2Res.rows[0]!.id;

      await scoped.query(
        `INSERT INTO download_jobs (id, user_id, library_id, source_url_or_query, status, total_tracks)
         VALUES ('dj-null-guard', $1, $2, 'https://example.com/playlist', 'queued', 2)`,
        [userId, libraryId],
      );

      // 1. NULL session_id + NULL queue_item_id is allowed (standalone download)
      await scoped.query(
        `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
         VALUES ('dtj-standalone', 'dj-null-guard', 'Standalone', 'Artist', 'queued', NULL, NULL)`,
      );

      // 2. NULL session_id + non-NULL queue_item_id (referencing a valid queue item) is rejected by CHECK
      await expect(
        scoped.query(
          `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
           VALUES ('dtj-bypass-insert', 'dj-null-guard', 'Bypass Insert', 'Artist', 'queued', NULL, $1)`,
          [qiRoom1Id],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'chk_download_track_jobs_queue_item_requires_session',
      });

      // 3. Valid session_id + queue_item_id belonging to that same session is allowed
      await scoped.query(
        `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
         VALUES ('dtj-same-room', 'dj-null-guard', 'Same Room', 'Artist', 'queued', 'room-dtj-1', $1)`,
        [qiRoom1Id],
      );

      // Updating session_id to NULL while keeping queue_item_id non-NULL is also rejected by CHECK
      await expect(
        scoped.query(`UPDATE download_track_jobs SET session_id = NULL WHERE id = 'dtj-same-room'`),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'chk_download_track_jobs_queue_item_requires_session',
      });

      // 4. Valid session_id + queue_item_id belonging to another session is rejected by composite FK
      await expect(
        scoped.query(
          `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
           VALUES ('dtj-cross-room', 'dj-null-guard', 'Cross Room', 'Artist', 'queued', 'room-dtj-1', $1)`,
          [qiRoom2Id],
        ),
      ).rejects.toMatchObject({
        code: '23503',
        constraint: 'fk_download_track_jobs_room_queue_item',
      });
    });
  });

  it('upgrades a database with original 0000-0005 applied via runMigrations(), skips 0005 without checksum error, reconciles legacy rows, and enforces 0006-0013 idempotently', async () => {
    await withIsolatedSchema(async (scoped) => {
      await scoped.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          checksum TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      const priorFiles = [
        '0000_initial.sql',
        '0001_complete_karaoke_schema.sql',
        '0002_auth_sessions_and_playback_epochs.sql',
        '0003_additive_public_uuid_identifiers.sql',
        '0004_database_finalisation_and_indexes.sql',
        '0005_final_integrity_corrections.sql',
      ];
      const recordedChecksums = new Map<string, string>();

      for (const file of priorFiles) {
        const sqlText = await readFile(
          new URL(`../../packages/db/migrations/${file}`, import.meta.url),
          'utf8',
        );
        const checksum = createHash('sha256').update(sqlText).digest('hex');
        recordedChecksums.set(file, checksum);
        await scoped.query(sqlText);
        await scoped.query(
          'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
          [file, checksum],
        );
      }

      const { userId, libraryId, songId } = await seedMinimalCatalog(scoped, 'upgrade-0006');
      await scoped.query(
        `INSERT INTO lyrics (song_id, lrc_path, elrc_path, source)
         VALUES ($1, '/library/Artist/Song.lrc', '/library/Artist/Song.elrc.lrc', 'lrclib')`,
        [songId],
      );
      await seedRoomSession(scoped, userId, 'room-up6', 'UP66');

      const qiRes = await scoped.query<{ id: number }>(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, position, status)
         VALUES ('room-up6', $1, 'Queued Song', 'Artist', 0, 'queued')
         RETURNING id`,
        [songId],
      );
      const qiId = qiRes.rows[0]!.id;

      await scoped.query(
        `INSERT INTO download_jobs (id, user_id, library_id, source_url_or_query, status, total_tracks)
         VALUES ('dj-up6', $1, $2, 'https://example.com/up6', 'queued', 3)`,
        [userId, libraryId],
      );

      // Seed legacy rows valid under 0000-0005 (including NULL session_id + valid queue_item_id via MATCH SIMPLE)
      await scoped.query(
        `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
         VALUES ('dtj-up6-standalone', 'dj-up6', 'Solo', 'Artist', 'queued', NULL, NULL),
                ('dtj-up6-valid', 'dj-up6', 'Room Track', 'Artist', 'queued', 'room-up6', $1),
                ('dtj-up6-legacy-null-sess', 'dj-up6', 'Legacy Recoverable', 'Artist', 'queued', NULL, $1)`,
        [qiId],
      );

      // Run actual runMigrations(): 0000-0005 must be skipped cleanly; 0006 must be applied
      await runMigrations(scoped.pool);

      const appliedRows = await scoped.query<{ version: string; checksum: string }>(
        `SELECT version, checksum FROM schema_migrations ORDER BY version`,
      );
      expect(appliedRows.rows.map((r) => r.version)).toEqual([
        ...priorFiles,
        '0006_download_track_jobs_session_integrity.sql',
        '0007_job_cancellation_lifecycle.sql',
        '0008_replacement_job_concurrency.sql',
        '0009_download_admission_limits.sql',
        '0010_guest_controller_download_admission.sql',
        '0011_music_catalog_foundation.sql',
        '0012_lyrics_asset_history.sql',
        '0013_artist_artwork_metadata.sql',
      ]);
      const checksumByVersion = new Map(appliedRows.rows.map((r) => [r.version, r.checksum]));
      for (const file of priorFiles) {
        expect(checksumByVersion.get(file)).toBe(recordedChecksums.get(file));
      }

      const migratedLyrics = await scoped.query<{
        format: string;
        language: string;
        file_path: string;
        source: string | null;
        revision: number;
        is_active: boolean;
      }>(
        `SELECT format, language, file_path, source, revision, is_active
           FROM lyric_assets WHERE song_id = $1 ORDER BY format`,
        [songId],
      );
      expect(migratedLyrics.rows).toEqual([
        {
          format: 'elrc',
          language: 'und',
          file_path: '/library/Artist/Song.elrc.lrc',
          source: 'lrclib',
          revision: 1,
          is_active: true,
        },
        {
          format: 'lrc',
          language: 'und',
          file_path: '/library/Artist/Song.lrc',
          source: 'lrclib',
          revision: 1,
          is_active: true,
        },
      ]);

      // A historical revision remains available while a single newer revision is active.
      await scoped.query(
        `UPDATE lyric_assets SET is_active = FALSE
          WHERE song_id = $1 AND format = 'lrc' AND language = 'und' AND revision = 1`,
        [songId],
      );
      await scoped.query(
        `INSERT INTO lyric_assets (song_id, format, language, file_path, source, revision, is_active)
         VALUES ($1, 'lrc', 'und', '/library/Artist/Song.v2.lrc', 'manual', 2, TRUE)`,
        [songId],
      );
      await scoped.query(
        `INSERT INTO lyric_assets (song_id, format, language, file_path, source, revision, is_active)
         VALUES ($1, 'lrc', 'en', '/library/Artist/Song.en.lrc', 'manual', 1, TRUE)`,
        [songId],
      );
      await expect(
        scoped.query(
          `INSERT INTO lyric_assets (song_id, format, language, file_path, revision, is_active)
           VALUES ($1, 'lrc', 'und', '/library/Artist/Song.duplicate.lrc', 3, TRUE)`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23505', constraint: 'lyric_assets_one_active_variant_uidx' });

      // A revision number is unique within a song/format/language, even when inactive.
      await expect(
        scoped.query(
          `INSERT INTO lyric_assets (song_id, format, language, file_path, revision, is_active)
           VALUES ($1, 'lrc', 'en', '/library/Artist/Song.en.v1-duplicate.lrc', 1, FALSE)`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23505', constraint: 'lyric_assets_song_format_language_revision_uidx' });

      await expect(
        scoped.query(
          `INSERT INTO lyric_assets (song_id, format, language, file_path)
           VALUES ($1, 'ass', 'en', '/library/Artist/Song.ass')`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'lyric_assets_format_check' });

      await expect(
        scoped.query(
          `INSERT INTO lyric_assets (song_id, format, language, file_path)
           VALUES ($1, 'txt', '  ', '/library/Artist/Song.txt')`,
          [songId],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'lyric_assets_language_nonempty_check' });

      // Legacy row must be preserved and backfilled with session_id from queue_items
      const jobsAfterUpgrade = await scoped.query<{
        id: string;
        session_id: string | null;
        queue_item_id: number | null;
      }>(
        `SELECT id, session_id, queue_item_id FROM download_track_jobs WHERE download_job_id = 'dj-up6' ORDER BY id`,
      );
      expect(jobsAfterUpgrade.rows).toEqual([
        { id: 'dtj-up6-legacy-null-sess', session_id: 'room-up6', queue_item_id: qiId },
        { id: 'dtj-up6-standalone', session_id: null, queue_item_id: null },
        { id: 'dtj-up6-valid', session_id: 'room-up6', queue_item_id: qiId },
      ]);

      // New CHECK rejects NULL session_id + non-NULL queue_item_id
      await expect(
        scoped.query(
          `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
           VALUES ('dtj-up6-bad', 'dj-up6', 'Bad', 'Artist', 'queued', NULL, $1)`,
          [qiId],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'chk_download_track_jobs_queue_item_requires_session',
      });

      // Second runMigrations() run is safe and preserves all checksums unchanged
      await runMigrations(scoped.pool);
      const secondPassRows = await scoped.query<{ version: string; checksum: string }>(
        `SELECT version, checksum FROM schema_migrations ORDER BY version`,
      );
      expect(secondPassRows.rows).toEqual(appliedRows.rows);
    });
  });

  it('0006 clears unresolvable queue_item_id without deleting rows and rejects conflicting CHECK definitions', async () => {
    await withIsolatedSchema(async (scoped) => {
      await runMigrations(scoped.pool);
      const { userId, libraryId } = await seedMinimalCatalog(scoped, 'orphan-0006');
      await scoped.query(
        `INSERT INTO download_jobs (id, user_id, library_id, source_url_or_query, status, total_tracks)
         VALUES ('dj-orphan', $1, $2, 'https://example.com/orphan', 'queued', 1)`,
        [userId, libraryId],
      );

      // Simulate pre-0006 table state containing an unresolvable dangling (NULL, 999999) row
      await scoped.query(
        `ALTER TABLE download_track_jobs DROP CONSTRAINT chk_download_track_jobs_queue_item_requires_session`,
      );
      await scoped.query(`ALTER TABLE download_track_jobs DROP CONSTRAINT fk_download_track_jobs_queue_item`);
      await scoped.query(
        `ALTER TABLE download_track_jobs DROP CONSTRAINT fk_download_track_jobs_room_queue_item`,
      );
      await scoped.query(
        `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
         VALUES ('dtj-orphan-row', 'dj-orphan', 'Orphaned Queue Ref', 'Artist', 'queued', NULL, 999999)`,
      );

      const m6 = await readFile(
        new URL(
          '../../packages/db/migrations/0006_download_track_jobs_session_integrity.sql',
          import.meta.url,
        ),
        'utf8',
      );
      await scoped.query(m6);

      // Row is preserved with queue_item_id cleared to NULL
      const orphaned = await scoped.query<{ session_id: string | null; queue_item_id: number | null }>(
        `SELECT session_id, queue_item_id FROM download_track_jobs WHERE id = 'dtj-orphan-row'`,
      );
      expect(orphaned.rows).toEqual([{ session_id: null, queue_item_id: null }]);

      // Re-running 0006 SQL is idempotent, and conflicting definition raises an exception
      await scoped.query(m6);
      await seedRoomSession(scoped, userId, 'room-conflict-0006', 'CNF6');
      await scoped.query(
        `UPDATE download_track_jobs
            SET session_id = 'room-conflict-0006'
          WHERE id = 'dtj-orphan-row'`,
      );
      await scoped.query(
        `ALTER TABLE download_track_jobs DROP CONSTRAINT chk_download_track_jobs_queue_item_requires_session`,
      );
      await scoped.query(
        `ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_queue_item_requires_session CHECK (session_id IS NOT NULL OR queue_item_id IS NOT NULL)`,
      );
      await expect(scoped.query(m6)).rejects.toThrow(
        /chk_download_track_jobs_queue_item_requires_session exists with unexpected definition/,
      );
    });
  });

  it('allows hard-deleting a session referenced by both queue_items and download_track_jobs without leaving invalid references', async () => {
    await withIsolatedSchema(async (scoped) => {
      await runMigrations(scoped.pool);
      const { userId, libraryId, songId } = await seedMinimalCatalog(scoped, 'sess-del');
      await seedRoomSession(scoped, userId, 'room-hard-del', 'HDEL');

      const qiRes = await scoped.query<{ id: number }>(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, position, status)
         VALUES ('room-hard-del', $1, 'Session Track', 'Artist', 0, 'queued')
         RETURNING id`,
        [songId],
      );
      const qiId = qiRes.rows[0]!.id;

      await scoped.query(
        `INSERT INTO download_jobs (id, user_id, library_id, source_url_or_query, status, total_tracks)
         VALUES ('dj-hard-del', $1, $2, 'https://example.com/hdel', 'queued', 1)`,
        [userId, libraryId],
      );

      await scoped.query(
        `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
         VALUES ('dtj-hard-del', 'dj-hard-del', 'Linked Track', 'Artist', 'queued', 'room-hard-del', $1)`,
        [qiId],
      );

      // Hard-delete session directly
      await scoped.query(`DELETE FROM sessions WHERE id = 'room-hard-del'`);

      const sessRemaining = await scoped.query(`SELECT id FROM sessions WHERE id = 'room-hard-del'`);
      expect(sessRemaining.rows).toHaveLength(0);

      const qiRemaining = await scoped.query(`SELECT id FROM queue_items WHERE id = $1`, [qiId]);
      expect(qiRemaining.rows).toHaveLength(0);

      const dtjAfter = await scoped.query<{
        id: string;
        session_id: string | null;
        queue_item_id: number | null;
      }>(`SELECT id, session_id, queue_item_id FROM download_track_jobs WHERE id = 'dtj-hard-del'`);
      expect(dtjAfter.rows).toEqual([
        { id: 'dtj-hard-del', session_id: null, queue_item_id: null },
      ]);

      // Also verify safety under pg_dump-like reversed FK OID order (fk_download_track_jobs_session created before queue_items FK)
      await seedRoomSession(scoped, userId, 'room-hard-del-2', 'HDE2');
      const qi2Res = await scoped.query<{ id: number }>(
        `INSERT INTO queue_items (session_id, song_id, song_title, artist_name, position, status)
         VALUES ('room-hard-del-2', $1, 'Session Track 2', 'Artist', 0, 'queued')
         RETURNING id`,
        [songId],
      );
      const qi2Id = qi2Res.rows[0]!.id;

      await scoped.query(
        `ALTER TABLE queue_items DROP CONSTRAINT IF EXISTS queue_items_session_id_fkey`,
      );
      await scoped.query(
        `ALTER TABLE download_track_jobs DROP CONSTRAINT fk_download_track_jobs_session`,
      );
      await scoped.query(
        `ALTER TABLE download_track_jobs ADD CONSTRAINT fk_download_track_jobs_session FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL`,
      );
      await scoped.query(
        `ALTER TABLE queue_items ADD CONSTRAINT queue_items_session_id_fkey FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE`,
      );

      await scoped.query(
        `INSERT INTO download_track_jobs (id, download_job_id, title, artist, status, session_id, queue_item_id)
         VALUES ('dtj-hard-del-2', 'dj-hard-del', 'Linked Track 2', 'Artist', 'queued', 'room-hard-del-2', $1)`,
        [qi2Id],
      );

      await scoped.query(`DELETE FROM sessions WHERE id = 'room-hard-del-2'`);
      const dtj2After = await scoped.query<{
        id: string;
        session_id: string | null;
        queue_item_id: number | null;
      }>(
        `SELECT id, session_id, queue_item_id FROM download_track_jobs WHERE id = 'dtj-hard-del-2'`,
      );
      expect(dtj2After.rows).toEqual([
        { id: 'dtj-hard-del-2', session_id: null, queue_item_id: null },
      ]);
    });
  });
});
