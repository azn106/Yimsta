-- 0004_database_finalisation_and_indexes.sql
-- Yimsta PostgreSQL Architecture V1.0 — Referential Integrity, Core Checks & Indexes

-- ============================================================================
-- 1. Pre-constraint data validation & safe sanitization (preserves all rows)
-- ============================================================================
DO $$
DECLARE
  v_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_count
    FROM room_states rs
   WHERE rs.current_song_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM songs s WHERE s.id = rs.current_song_id);
  IF v_count > 0 THEN
    RAISE NOTICE 'Sanitizing % room_states rows with dangling current_song_id', v_count;
    UPDATE room_states rs
       SET current_song_id = NULL
     WHERE rs.current_song_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM songs s WHERE s.id = rs.current_song_id);
  END IF;

  SELECT COUNT(*) INTO v_count
    FROM room_states rs
   WHERE rs.current_queue_item_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM queue_items qi WHERE qi.id = rs.current_queue_item_id);
  IF v_count > 0 THEN
    RAISE NOTICE 'Sanitizing % room_states rows with dangling current_queue_item_id', v_count;
    UPDATE room_states rs
       SET current_queue_item_id = NULL
     WHERE rs.current_queue_item_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM queue_items qi WHERE qi.id = rs.current_queue_item_id);
  END IF;

  SELECT COUNT(*) INTO v_count
    FROM queue_items qi
   WHERE qi.download_job_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM download_jobs dj WHERE dj.id = qi.download_job_id);
  IF v_count > 0 THEN
    RAISE NOTICE 'Sanitizing % queue_items rows with dangling download_job_id', v_count;
    UPDATE queue_items qi
       SET download_job_id = NULL
     WHERE qi.download_job_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM download_jobs dj WHERE dj.id = qi.download_job_id);
  END IF;

  SELECT COUNT(*) INTO v_count
    FROM queue_items qi
   WHERE qi.controller_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM room_controllers rc
        WHERE rc.session_id = qi.session_id AND rc.controller_id = qi.controller_id
     );
  IF v_count > 0 THEN
    RAISE NOTICE 'Sanitizing % queue_items rows with orphaned or cross-room controller_id (session_id preserved)', v_count;
    UPDATE queue_items qi
       SET controller_id = NULL
     WHERE qi.controller_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM room_controllers rc
          WHERE rc.session_id = qi.session_id AND rc.controller_id = qi.controller_id
       );
  END IF;

  SELECT COUNT(*) INTO v_count
    FROM download_track_jobs dtj
   WHERE dtj.session_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = dtj.session_id);
  IF v_count > 0 THEN
    RAISE NOTICE 'Sanitizing % download_track_jobs rows with dangling session_id', v_count;
    UPDATE download_track_jobs dtj
       SET session_id = NULL
     WHERE dtj.session_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = dtj.session_id);
  END IF;

  SELECT COUNT(*) INTO v_count
    FROM download_track_jobs dtj
   WHERE dtj.queue_item_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM queue_items qi WHERE qi.id = dtj.queue_item_id);
  IF v_count > 0 THEN
    RAISE NOTICE 'Sanitizing % download_track_jobs rows with dangling queue_item_id', v_count;
    UPDATE download_track_jobs dtj
       SET queue_item_id = NULL
     WHERE dtj.queue_item_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM queue_items qi WHERE qi.id = dtj.queue_item_id);
  END IF;

  SELECT COUNT(*) INTO v_count
    FROM media_assets ma
   WHERE ma.replacement_job_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM replacement_jobs rj WHERE rj.id = ma.replacement_job_id);
  IF v_count > 0 THEN
    RAISE NOTICE 'Sanitizing % media_assets rows with dangling replacement_job_id', v_count;
    UPDATE media_assets ma
       SET replacement_job_id = NULL
     WHERE ma.replacement_job_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM replacement_jobs rj WHERE rj.id = ma.replacement_job_id);
  END IF;

  SELECT COUNT(*) INTO v_count
    FROM media_activation_journals maj
   WHERE maj.replacement_job_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM replacement_jobs rj WHERE rj.id = maj.replacement_job_id);
  IF v_count > 0 THEN
    RAISE NOTICE 'Sanitizing % media_activation_journals rows with dangling replacement_job_id', v_count;
    UPDATE media_activation_journals maj
       SET replacement_job_id = NULL
     WHERE maj.replacement_job_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM replacement_jobs rj WHERE rj.id = maj.replacement_job_id);
  END IF;
END $$;

-- ============================================================================
-- 2. Foreign Key Constraints (explicit definition verification; never suppress invalid_foreign_key)
-- ============================================================================
DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_room_states_current_song';
  IF v_oid IS NULL THEN
    ALTER TABLE room_states
      ADD CONSTRAINT fk_room_states_current_song
      FOREIGN KEY (current_song_id) REFERENCES songs(id) ON DELETE SET NULL;
  ELSIF v_contype <> 'f' OR v_confrel <> 'songs' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['current_song_id']::name[] OR v_ref_cols <> ARRAY['id']::name[]
     OR v_del_set_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Constraint fk_room_states_current_song exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[];
BEGIN
  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord)
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_room_states_current_queue_item';
  IF v_oid IS NULL THEN
    ALTER TABLE room_states
      ADD CONSTRAINT fk_room_states_current_queue_item
      FOREIGN KEY (current_queue_item_id) REFERENCES queue_items(id) ON DELETE SET NULL;
  ELSIF v_contype <> 'f' OR v_confrel <> 'queue_items' OR v_confdeltype <> 'n'
     OR NOT (v_local_cols = ARRAY['current_queue_item_id']::name[] OR v_local_cols = ARRAY['session_id', 'current_queue_item_id']::name[]) THEN
    RAISE EXCEPTION 'Constraint fk_room_states_current_queue_item exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'queue_items' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_queue_items_download_job';
  IF v_oid IS NULL THEN
    ALTER TABLE queue_items
      ADD CONSTRAINT fk_queue_items_download_job
      FOREIGN KEY (download_job_id) REFERENCES download_jobs(id) ON DELETE SET NULL;
  ELSIF v_contype <> 'f' OR v_confrel <> 'download_jobs' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['download_job_id']::name[] OR v_ref_cols <> ARRAY['id']::name[]
     OR v_del_set_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Constraint fk_queue_items_download_job exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

-- Cross-room controller ownership enforcement (PG 15+ column-specific SET NULL preserves session_id)
DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'queue_items' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_queue_items_room_controller';
  IF v_oid IS NULL THEN
    ALTER TABLE queue_items
      ADD CONSTRAINT fk_queue_items_room_controller
      FOREIGN KEY (session_id, controller_id) REFERENCES room_controllers(session_id, controller_id)
      ON DELETE SET NULL (controller_id);
  ELSIF v_contype <> 'f' OR v_confrel <> 'room_controllers' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['session_id', 'controller_id']::name[]
     OR v_ref_cols <> ARRAY['session_id', 'controller_id']::name[]
     OR v_del_set_cols IS DISTINCT FROM ARRAY['controller_id']::name[] THEN
    RAISE EXCEPTION 'Constraint fk_queue_items_room_controller exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_download_track_jobs_session';
  IF v_oid IS NULL THEN
    ALTER TABLE download_track_jobs
      ADD CONSTRAINT fk_download_track_jobs_session
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL;
  ELSIF v_contype <> 'f' OR v_confrel <> 'sessions' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['session_id']::name[] OR v_ref_cols <> ARRAY['id']::name[]
     OR v_del_set_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Constraint fk_download_track_jobs_session exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_download_track_jobs_queue_item';
  IF v_oid IS NULL THEN
    ALTER TABLE download_track_jobs
      ADD CONSTRAINT fk_download_track_jobs_queue_item
      FOREIGN KEY (queue_item_id) REFERENCES queue_items(id) ON DELETE SET NULL;
  ELSIF v_contype <> 'f' OR v_confrel <> 'queue_items' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['queue_item_id']::name[] OR v_ref_cols <> ARRAY['id']::name[]
     OR v_del_set_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Constraint fk_download_track_jobs_queue_item exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'media_assets' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_media_assets_replacement_job';
  IF v_oid IS NULL THEN
    ALTER TABLE media_assets
      ADD CONSTRAINT fk_media_assets_replacement_job
      FOREIGN KEY (replacement_job_id) REFERENCES replacement_jobs(id) ON DELETE SET NULL;
  ELSIF v_contype <> 'f' OR v_confrel <> 'replacement_jobs' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['replacement_job_id']::name[] OR v_ref_cols <> ARRAY['id']::name[]
     OR v_del_set_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Constraint fk_media_assets_replacement_job exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'media_activation_journals' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_media_activation_journals_replacement_job';
  IF v_oid IS NULL THEN
    ALTER TABLE media_activation_journals
      ADD CONSTRAINT fk_media_activation_journals_replacement_job
      FOREIGN KEY (replacement_job_id) REFERENCES replacement_jobs(id) ON DELETE SET NULL;
  ELSIF v_contype <> 'f' OR v_confrel <> 'replacement_jobs' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['replacement_job_id']::name[] OR v_ref_cols <> ARRAY['id']::name[]
     OR v_del_set_cols IS NOT NULL THEN
    RAISE EXCEPTION 'Constraint fk_media_activation_journals_replacement_job exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

-- ============================================================================
-- 3. Performance & Referential Indexes (non-duplicate)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_songs_artist_id ON songs(artist_id);
CREATE INDEX IF NOT EXISTS idx_songs_album_id ON songs(album_id);
CREATE INDEX IF NOT EXISTS idx_song_artists_artist_id ON song_artists(artist_id);
CREATE INDEX IF NOT EXISTS idx_download_jobs_status ON download_jobs(status);
CREATE INDEX IF NOT EXISTS idx_replacement_jobs_status ON replacement_jobs(status);
CREATE INDEX IF NOT EXISTS idx_replacement_jobs_song_id ON replacement_jobs(song_id);
CREATE INDEX IF NOT EXISTS idx_room_states_current_song ON room_states(current_song_id);
CREATE INDEX IF NOT EXISTS idx_room_states_current_queue_item ON room_states(current_queue_item_id);
CREATE INDEX IF NOT EXISTS idx_download_track_jobs_session ON download_track_jobs(session_id);
CREATE INDEX IF NOT EXISTS idx_download_track_jobs_queue_item ON download_track_jobs(queue_item_id);
CREATE INDEX IF NOT EXISTS idx_media_assets_replacement_job ON media_assets(replacement_job_id);

-- ============================================================================
-- 4. Core Status & Numeric CHECK Constraints (with pre-validation & definition check)
-- ============================================================================
DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM users WHERE role NOT IN ('user', 'admin');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % users rows with unexpected role to user', v_count;
    UPDATE users SET role = 'user' WHERE role NOT IN ('user', 'admin');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'users' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_users_role';
  IF v_oid IS NULL THEN
    ALTER TABLE users ADD CONSTRAINT chk_users_role CHECK (role IN ('user', 'admin'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkrole=anyarray[''user'',''admin'']' THEN
    RAISE EXCEPTION 'Constraint chk_users_role exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM sessions WHERE status NOT IN ('active', 'closed');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % sessions rows with unexpected status to closed', v_count;
    UPDATE sessions SET status = 'closed' WHERE status NOT IN ('active', 'closed');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'sessions' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_sessions_status';
  IF v_oid IS NULL THEN
    ALTER TABLE sessions ADD CONSTRAINT chk_sessions_status CHECK (status IN ('active', 'closed'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkstatus=anyarray[''active'',''closed'']' THEN
    RAISE EXCEPTION 'Constraint chk_sessions_status exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM queue_items WHERE status NOT IN ('queued', 'playing', 'played', 'skipped');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % queue_items rows with unexpected status to queued', v_count;
    UPDATE queue_items SET status = 'queued' WHERE status NOT IN ('queued', 'playing', 'played', 'skipped');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'queue_items' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_queue_items_status';
  IF v_oid IS NULL THEN
    ALTER TABLE queue_items ADD CONSTRAINT chk_queue_items_status CHECK (status IN ('queued', 'playing', 'played', 'skipped'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkstatus=anyarray[''queued'',''playing'',''played'',''skipped'']' THEN
    RAISE EXCEPTION 'Constraint chk_queue_items_status exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM media_assets WHERE variant NOT IN ('original', 'instrumental');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % media_assets rows with unexpected variant to original', v_count;
    UPDATE media_assets SET variant = 'original' WHERE variant NOT IN ('original', 'instrumental');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'media_assets' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_media_assets_variant';
  IF v_oid IS NULL THEN
    ALTER TABLE media_assets ADD CONSTRAINT chk_media_assets_variant CHECK (variant IN ('original', 'instrumental'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkvariant=anyarray[''original'',''instrumental'']' THEN
    RAISE EXCEPTION 'Constraint chk_media_assets_variant exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM media_assets WHERE state NOT IN ('staged', 'active', 'superseded', 'failed', 'activating');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % media_assets rows with unexpected state to failed', v_count;
    UPDATE media_assets SET state = 'failed' WHERE state NOT IN ('staged', 'active', 'superseded', 'failed', 'activating');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'media_assets' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_media_assets_state';
  IF v_oid IS NULL THEN
    ALTER TABLE media_assets ADD CONSTRAINT chk_media_assets_state CHECK (state IN ('staged', 'active', 'superseded', 'failed', 'activating'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkstate=anyarray[''staged'',''active'',''superseded'',''failed'',''activating'']' THEN
    RAISE EXCEPTION 'Constraint chk_media_assets_state exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM outbox_events WHERE status NOT IN ('pending', 'published', 'dead_letter');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % outbox_events rows with unexpected status to pending', v_count;
    UPDATE outbox_events SET status = 'pending' WHERE status NOT IN ('pending', 'published', 'dead_letter');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'outbox_events' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_outbox_events_status';
  IF v_oid IS NULL THEN
    ALTER TABLE outbox_events ADD CONSTRAINT chk_outbox_events_status CHECK (status IN ('pending', 'published', 'dead_letter'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkstatus=anyarray[''pending'',''published'',''dead_letter'']' THEN
    RAISE EXCEPTION 'Constraint chk_outbox_events_status exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM songs WHERE duration < 0;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % songs rows with negative duration to 0', v_count;
    UPDATE songs SET duration = 0 WHERE duration < 0;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'songs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_songs_duration';
  IF v_oid IS NULL THEN
    ALTER TABLE songs ADD CONSTRAINT chk_songs_duration CHECK (duration >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkduration>=0' THEN
    RAISE EXCEPTION 'Constraint chk_songs_duration exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM media_assets WHERE byte_size < 0;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % media_assets rows with negative byte_size to 0', v_count;
    UPDATE media_assets SET byte_size = 0 WHERE byte_size < 0;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'media_assets' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_media_assets_bytes';
  IF v_oid IS NULL THEN
    ALTER TABLE media_assets ADD CONSTRAINT chk_media_assets_bytes CHECK (byte_size >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkbyte_size>=0' THEN
    RAISE EXCEPTION 'Constraint chk_media_assets_bytes exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM download_track_jobs WHERE progress < 0 OR progress > 100;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % download_track_jobs rows with out-of-range progress', v_count;
    UPDATE download_track_jobs SET progress = LEAST(100, GREATEST(0, progress)) WHERE progress < 0 OR progress > 100;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_track_jobs_progress';
  IF v_oid IS NULL THEN
    ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_progress CHECK (progress >= 0 AND progress <= 100);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkprogress>=0andprogress<=100' THEN
    RAISE EXCEPTION 'Constraint chk_download_track_jobs_progress exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM replacement_jobs WHERE progress < 0 OR progress > 100;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % replacement_jobs rows with out-of-range progress', v_count;
    UPDATE replacement_jobs SET progress = LEAST(100, GREATEST(0, progress)) WHERE progress < 0 OR progress > 100;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'replacement_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_replacement_jobs_progress';
  IF v_oid IS NULL THEN
    ALTER TABLE replacement_jobs ADD CONSTRAINT chk_replacement_jobs_progress CHECK (progress >= 0 AND progress <= 100);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkprogress>=0andprogress<=100' THEN
    RAISE EXCEPTION 'Constraint chk_replacement_jobs_progress exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;
