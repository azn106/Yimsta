-- 0005_final_integrity_corrections.sql
-- Yimsta PostgreSQL Architecture V1.0 — Final Integrity Corrections:
--   1. Ensure fk_queue_items_room_controller uses column-specific ON DELETE SET NULL (controller_id)
--   2. Enforce cross-room queue ownership on room_states and download_track_jobs
--      (including chk_download_track_jobs_queue_item_requires_session to prevent MATCH SIMPLE bypass)
--   3. Enforce single active media asset per (song_id, variant) and single playing item per session
--   4. Add all remaining status/variant/type CHECK constraints (verified against application code)
--   5. Add all non-negative / positive / bounded numeric CHECK constraints (preserving negative lyric offsets)

-- ============================================================================
-- 1. Verify / Upgrade fk_queue_items_room_controller to ON DELETE SET NULL (controller_id)
-- ============================================================================
DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[]; v_bad_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_bad_count
    FROM queue_items qi
   WHERE qi.controller_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM room_controllers rc
        WHERE rc.session_id = qi.session_id AND rc.controller_id = qi.controller_id
     );
  IF v_bad_count > 0 THEN
    RAISE NOTICE 'Sanitizing % queue_items rows with orphaned or cross-room controller_id (session_id preserved)', v_bad_count;
    UPDATE queue_items qi
       SET controller_id = NULL
     WHERE qi.controller_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM room_controllers rc
          WHERE rc.session_id = qi.session_id AND rc.controller_id = qi.controller_id
       );
  END IF;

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
  ELSIF v_contype = 'f' AND v_confrel = 'room_controllers' AND v_confdeltype = 'n'
     AND v_local_cols = ARRAY['session_id', 'controller_id']::name[]
     AND v_ref_cols = ARRAY['session_id', 'controller_id']::name[]
     AND v_del_set_cols IS NULL THEN
    -- Upgrade legacy whole-tuple ON DELETE SET NULL to column-specific SET NULL (controller_id)
    ALTER TABLE queue_items DROP CONSTRAINT fk_queue_items_room_controller;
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

CREATE INDEX IF NOT EXISTS idx_queue_items_session_controller ON queue_items(session_id, controller_id);

-- ============================================================================
-- 2. Cross-Room Queue Ownership Enforcement (room_states & download_track_jobs)
-- ============================================================================
DO $$
DECLARE
  v_oid OID; v_contype CHAR; v_cols NAME[];
BEGIN
  SELECT c.oid, c.contype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord)
    INTO v_oid, v_contype, v_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'queue_items' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'queue_items_session_id_id_uidx';

  IF v_oid IS NULL THEN
    ALTER TABLE queue_items ADD CONSTRAINT queue_items_session_id_id_uidx UNIQUE (session_id, id);
  ELSIF v_contype <> 'u' OR v_cols <> ARRAY['session_id', 'id']::name[] THEN
    RAISE EXCEPTION 'Constraint queue_items_session_id_id_uidx exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_count INTEGER; v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT COUNT(*) INTO v_count
    FROM room_states rs
   WHERE rs.current_queue_item_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM queue_items qi WHERE qi.id = rs.current_queue_item_id AND qi.session_id = rs.session_id
     );
  IF v_count > 0 THEN
    RAISE NOTICE 'Clearing % room_states rows referencing cross-room or missing current_queue_item_id', v_count;
    UPDATE room_states rs
       SET current_queue_item_id = NULL
     WHERE rs.current_queue_item_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM queue_items qi WHERE qi.id = rs.current_queue_item_id AND qi.session_id = rs.session_id
       );
  END IF;

  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_room_states_current_queue_item';

  IF v_oid IS NULL THEN
    ALTER TABLE room_states
      ADD CONSTRAINT fk_room_states_current_queue_item
      FOREIGN KEY (session_id, current_queue_item_id) REFERENCES queue_items(session_id, id)
      ON DELETE SET NULL (current_queue_item_id);
  ELSIF v_contype = 'f' AND v_confrel = 'queue_items' AND v_confdeltype = 'n'
     AND v_local_cols = ARRAY['current_queue_item_id']::name[] THEN
    ALTER TABLE room_states DROP CONSTRAINT fk_room_states_current_queue_item;
    ALTER TABLE room_states
      ADD CONSTRAINT fk_room_states_current_queue_item
      FOREIGN KEY (session_id, current_queue_item_id) REFERENCES queue_items(session_id, id)
      ON DELETE SET NULL (current_queue_item_id);
  ELSIF v_contype <> 'f' OR v_confrel <> 'queue_items' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['session_id', 'current_queue_item_id']::name[]
     OR v_ref_cols <> ARRAY['session_id', 'id']::name[]
     OR v_del_set_cols IS DISTINCT FROM ARRAY['current_queue_item_id']::name[] THEN
    RAISE EXCEPTION 'Constraint fk_room_states_current_queue_item exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_count INTEGER; v_oid OID; v_contype CHAR; v_confrel NAME; v_confdeltype CHAR;
  v_local_cols NAME[]; v_ref_cols NAME[]; v_del_set_cols NAME[];
BEGIN
  SELECT COUNT(*) INTO v_count
    FROM download_track_jobs dtj
   WHERE dtj.session_id IS NOT NULL
     AND dtj.queue_item_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM queue_items qi WHERE qi.id = dtj.queue_item_id AND qi.session_id = dtj.session_id
     );
  IF v_count > 0 THEN
    RAISE NOTICE 'Clearing % download_track_jobs rows with cross-room queue_item_id (session_id preserved)', v_count;
    UPDATE download_track_jobs dtj
       SET queue_item_id = NULL
     WHERE dtj.session_id IS NOT NULL
       AND dtj.queue_item_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM queue_items qi WHERE qi.id = dtj.queue_item_id AND qi.session_id = dtj.session_id
       );
  END IF;

  SELECT c.oid, c.contype, rf.relname, c.confdeltype,
         ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord),
         ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = u.attnum ORDER BY u.ord),
         CASE WHEN c.confdelsetcols IS NULL THEN NULL ELSE ARRAY(SELECT a.attname FROM unnest(c.confdelsetcols) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum ORDER BY u.ord) END
    INTO v_oid, v_contype, v_confrel, v_confdeltype, v_local_cols, v_ref_cols, v_del_set_cols
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid LEFT JOIN pg_class rf ON rf.oid = c.confrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'fk_download_track_jobs_room_queue_item';

  IF v_oid IS NULL THEN
    ALTER TABLE download_track_jobs
      ADD CONSTRAINT fk_download_track_jobs_room_queue_item
      FOREIGN KEY (session_id, queue_item_id) REFERENCES queue_items(session_id, id)
      ON DELETE SET NULL (queue_item_id);
  ELSIF v_contype <> 'f' OR v_confrel <> 'queue_items' OR v_confdeltype <> 'n'
     OR v_local_cols <> ARRAY['session_id', 'queue_item_id']::name[]
     OR v_ref_cols <> ARRAY['session_id', 'id']::name[]
     OR v_del_set_cols IS DISTINCT FROM ARRAY['queue_item_id']::name[] THEN
    RAISE EXCEPTION 'Constraint fk_download_track_jobs_room_queue_item exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE
  v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count
    FROM download_track_jobs
   WHERE session_id IS NULL
     AND queue_item_id IS NOT NULL;
  IF v_count > 0 THEN
    RAISE NOTICE 'Reconciling % download_track_jobs rows with queue_item_id and NULL session_id', v_count;
    UPDATE download_track_jobs dtj
       SET session_id = qi.session_id
      FROM queue_items qi
     WHERE dtj.session_id IS NULL
       AND dtj.queue_item_id = qi.id;

    UPDATE download_track_jobs
       SET queue_item_id = NULL
     WHERE session_id IS NULL
       AND queue_item_id IS NOT NULL;
  END IF;

  SELECT c.oid, c.contype,
         regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs'
     AND c.connamespace = current_schema()::regnamespace
     AND c.conname = 'chk_download_track_jobs_queue_item_requires_session';

  IF v_oid IS NULL THEN
    ALTER TABLE download_track_jobs
      ADD CONSTRAINT chk_download_track_jobs_queue_item_requires_session
      CHECK (queue_item_id IS NULL OR session_id IS NOT NULL);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkqueue_item_idisnullorsession_idisnotnull' THEN
    RAISE EXCEPTION 'Constraint chk_download_track_jobs_queue_item_requires_session exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

-- ============================================================================
-- 3. Active Uniqueness Partial Indexes (reconcile duplicates safely first)
-- ============================================================================
DO $$
DECLARE v_count INTEGER;
BEGIN
  WITH ranked AS (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY song_id, variant ORDER BY version DESC, activated_at DESC NULLS LAST, created_at DESC) AS rn
      FROM media_assets
     WHERE state = 'active'
  )
  SELECT COUNT(*) INTO v_count FROM ranked WHERE rn > 1;
  IF v_count > 0 THEN
    RAISE NOTICE 'Superseding % older duplicate active media_assets rows', v_count;
    WITH ranked AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY song_id, variant ORDER BY version DESC, activated_at DESC NULLS LAST, created_at DESC) AS rn
        FROM media_assets
       WHERE state = 'active'
    )
    UPDATE media_assets ma
       SET state = 'superseded'
      FROM ranked r
     WHERE ma.id = r.id AND r.rn > 1;
  END IF;

  WITH ranked_playing AS (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY updated_at DESC, id DESC) AS rn
      FROM queue_items
     WHERE status = 'playing'
  )
  SELECT COUNT(*) INTO v_count FROM ranked_playing WHERE rn > 1;
  IF v_count > 0 THEN
    RAISE NOTICE 'Demoting % older duplicate playing queue_items rows to played', v_count;
    WITH ranked_playing AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY updated_at DESC, id DESC) AS rn
        FROM queue_items
       WHERE status = 'playing'
    )
    UPDATE queue_items qi
       SET status = 'played'
      FROM ranked_playing rp
     WHERE qi.id = rp.id AND rp.rn > 1;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS media_assets_one_active_per_variant_uidx
  ON media_assets(song_id, variant) WHERE state = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS queue_items_one_playing_per_session_uidx
  ON queue_items(session_id) WHERE status = 'playing';

-- ============================================================================
-- 4. Remaining Status / Variant / Type CHECK Constraints
-- ============================================================================
DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM room_controllers WHERE connection_state NOT IN ('connected', 'disconnected');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % room_controllers rows with unexpected connection_state to disconnected', v_count;
    UPDATE room_controllers SET connection_state = 'disconnected' WHERE connection_state NOT IN ('connected', 'disconnected');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_controllers' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_controllers_connection_state';
  IF v_oid IS NULL THEN
    ALTER TABLE room_controllers ADD CONSTRAINT chk_room_controllers_connection_state CHECK (connection_state IN ('connected', 'disconnected'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkconnection_state=anyarray[''connected'',''disconnected'']' THEN
    RAISE EXCEPTION 'Constraint chk_room_controllers_connection_state exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM room_controllers WHERE client_type NOT IN ('singer', 'display');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % room_controllers rows with unexpected client_type to singer', v_count;
    UPDATE room_controllers SET client_type = 'singer' WHERE client_type NOT IN ('singer', 'display');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_controllers' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_controllers_client_type';
  IF v_oid IS NULL THEN
    ALTER TABLE room_controllers ADD CONSTRAINT chk_room_controllers_client_type CHECK (client_type IN ('singer', 'display'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkclient_type=anyarray[''singer'',''display'']' THEN
    RAISE EXCEPTION 'Constraint chk_room_controllers_client_type exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM room_states WHERE variant NOT IN ('original', 'instrumental');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % room_states rows with unexpected variant to instrumental', v_count;
    UPDATE room_states SET variant = 'instrumental' WHERE variant NOT IN ('original', 'instrumental');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_states_variant';
  IF v_oid IS NULL THEN
    ALTER TABLE room_states ADD CONSTRAINT chk_room_states_variant CHECK (variant IN ('original', 'instrumental'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkvariant=anyarray[''original'',''instrumental'']' THEN
    RAISE EXCEPTION 'Constraint chk_room_states_variant exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM room_states WHERE lyrics_format NOT IN ('lrc', 'elrc');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % room_states rows with unexpected lyrics_format to elrc', v_count;
    UPDATE room_states SET lyrics_format = 'elrc' WHERE lyrics_format NOT IN ('lrc', 'elrc');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_states_lyrics_format';
  IF v_oid IS NULL THEN
    ALTER TABLE room_states ADD CONSTRAINT chk_room_states_lyrics_format CHECK (lyrics_format IN ('lrc', 'elrc'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checklyrics_format=anyarray[''lrc'',''elrc'']' THEN
    RAISE EXCEPTION 'Constraint chk_room_states_lyrics_format exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count
    FROM queue_items
   WHERE download_status IS NOT NULL
     AND download_status NOT IN ('queued', 'downloading', 'processing', 'ready', 'failed');
  IF v_count > 0 THEN
    RAISE NOTICE 'Clearing % queue_items rows with unexpected download_status to NULL', v_count;
    UPDATE queue_items
       SET download_status = NULL
     WHERE download_status IS NOT NULL
       AND download_status NOT IN ('queued', 'downloading', 'processing', 'ready', 'failed');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'queue_items' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_queue_items_download_status';
  IF v_oid IS NULL THEN
    ALTER TABLE queue_items ADD CONSTRAINT chk_queue_items_download_status
      CHECK (download_status IS NULL OR download_status IN ('queued', 'downloading', 'processing', 'ready', 'failed'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkdownload_statusisnullordownload_status=anyarray[''queued'',''downloading'',''processing'',''ready'',''failed'']' THEN
    RAISE EXCEPTION 'Constraint chk_queue_items_download_status exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM songs WHERE variant NOT IN ('original', 'instrumental', 'vocal');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % songs rows with unexpected variant to original', v_count;
    UPDATE songs SET variant = 'original' WHERE variant NOT IN ('original', 'instrumental', 'vocal');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'songs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_songs_variant';
  IF v_oid IS NULL THEN
    ALTER TABLE songs ADD CONSTRAINT chk_songs_variant CHECK (variant IN ('original', 'instrumental', 'vocal'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkvariant=anyarray[''original'',''instrumental'',''vocal'']' THEN
    RAISE EXCEPTION 'Constraint chk_songs_variant exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM download_jobs WHERE status NOT IN ('queued', 'downloading', 'processing', 'ready', 'failed', 'cancelled');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % download_jobs rows with unexpected status to failed', v_count;
    UPDATE download_jobs SET status = 'failed' WHERE status NOT IN ('queued', 'downloading', 'processing', 'ready', 'failed', 'cancelled');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_jobs_status';
  IF v_oid IS NULL THEN
    ALTER TABLE download_jobs ADD CONSTRAINT chk_download_jobs_status
      CHECK (status IN ('queued', 'downloading', 'processing', 'ready', 'failed', 'cancelled'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkstatus=anyarray[''queued'',''downloading'',''processing'',''ready'',''failed'',''cancelled'']' THEN
    RAISE EXCEPTION 'Constraint chk_download_jobs_status exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM download_track_jobs WHERE status NOT IN ('queued', 'downloading', 'processing', 'ready', 'failed', 'cancelled');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % download_track_jobs rows with unexpected status to failed', v_count;
    UPDATE download_track_jobs SET status = 'failed' WHERE status NOT IN ('queued', 'downloading', 'processing', 'ready', 'failed', 'cancelled');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_track_jobs_status';
  IF v_oid IS NULL THEN
    ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_status
      CHECK (status IN ('queued', 'downloading', 'processing', 'ready', 'failed', 'cancelled'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkstatus=anyarray[''queued'',''downloading'',''processing'',''ready'',''failed'',''cancelled'']' THEN
    RAISE EXCEPTION 'Constraint chk_download_track_jobs_status exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM replacement_jobs WHERE status NOT IN ('queued', 'downloading', 'processing', 'separating', 'finalising', 'ready', 'completed', 'failed', 'cancelled');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % replacement_jobs rows with unexpected status to failed', v_count;
    UPDATE replacement_jobs SET status = 'failed' WHERE status NOT IN ('queued', 'downloading', 'processing', 'separating', 'finalising', 'ready', 'completed', 'failed', 'cancelled');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'replacement_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_replacement_jobs_status';
  IF v_oid IS NULL THEN
    ALTER TABLE replacement_jobs ADD CONSTRAINT chk_replacement_jobs_status
      CHECK (status IN ('queued', 'downloading', 'processing', 'separating', 'finalising', 'ready', 'completed', 'failed', 'cancelled'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkstatus=anyarray[''queued'',''downloading'',''processing'',''separating'',''finalising'',''ready'',''completed'',''failed'',''cancelled'']' THEN
    RAISE EXCEPTION 'Constraint chk_replacement_jobs_status exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM replacement_jobs WHERE type NOT IN ('replace_audio', 'replace_instrumental');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % replacement_jobs rows with unexpected type to replace_audio', v_count;
    UPDATE replacement_jobs SET type = 'replace_audio' WHERE type NOT IN ('replace_audio', 'replace_instrumental');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'replacement_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_replacement_jobs_type';
  IF v_oid IS NULL THEN
    ALTER TABLE replacement_jobs ADD CONSTRAINT chk_replacement_jobs_type
      CHECK (type IN ('replace_audio', 'replace_instrumental'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checktype=anyarray[''replace_audio'',''replace_instrumental'']' THEN
    RAISE EXCEPTION 'Constraint chk_replacement_jobs_type exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM media_activation_journals WHERE variant NOT IN ('original', 'instrumental');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % media_activation_journals rows with unexpected variant to original', v_count;
    UPDATE media_activation_journals SET variant = 'original' WHERE variant NOT IN ('original', 'instrumental');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'media_activation_journals' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_media_activation_journals_variant';
  IF v_oid IS NULL THEN
    ALTER TABLE media_activation_journals ADD CONSTRAINT chk_media_activation_journals_variant
      CHECK (variant IN ('original', 'instrumental'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkvariant=anyarray[''original'',''instrumental'']' THEN
    RAISE EXCEPTION 'Constraint chk_media_activation_journals_variant exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count
    FROM media_activation_journals
   WHERE status NOT IN ('intent', 'fs_activated', 'pg_committed', 'committed', 'rollback_required', 'rolled_back', 'rollback_failed', 'recovered');
  IF v_count > 0 THEN
    RAISE NOTICE 'Normalizing % media_activation_journals rows with unexpected status to rollback_required', v_count;
    UPDATE media_activation_journals
       SET status = 'rollback_required'
     WHERE status NOT IN ('intent', 'fs_activated', 'pg_committed', 'committed', 'rollback_required', 'rolled_back', 'rollback_failed', 'recovered');
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'media_activation_journals' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_media_activation_journals_status';
  IF v_oid IS NULL THEN
    ALTER TABLE media_activation_journals ADD CONSTRAINT chk_media_activation_journals_status
      CHECK (status IN ('intent', 'fs_activated', 'pg_committed', 'committed', 'rollback_required', 'rolled_back', 'rollback_failed', 'recovered'));
  ELSIF v_contype <> 'c' OR v_norm <> 'checkstatus=anyarray[''intent'',''fs_activated'',''pg_committed'',''committed'',''rollback_required'',''rolled_back'',''rollback_failed'',''recovered'']' THEN
    RAISE EXCEPTION 'Constraint chk_media_activation_journals_status exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

-- ============================================================================
-- 5. Numeric Range CHECK Constraints (lyric offsets intentionally allow negative values)
-- ============================================================================
DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM songs WHERE file_size < 0;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % songs rows with negative file_size to 0', v_count;
    UPDATE songs SET file_size = 0 WHERE file_size < 0;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'songs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_songs_file_size';
  IF v_oid IS NULL THEN
    ALTER TABLE songs ADD CONSTRAINT chk_songs_file_size CHECK (file_size >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkfile_size>=0' THEN
    RAISE EXCEPTION 'Constraint chk_songs_file_size exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;

  SELECT COUNT(*) INTO v_count FROM songs WHERE track_number IS NOT NULL AND track_number <= 0;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clearing % songs rows with non-positive track_number to NULL', v_count;
    UPDATE songs SET track_number = NULL WHERE track_number IS NOT NULL AND track_number <= 0;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'songs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_songs_track_number';
  IF v_oid IS NULL THEN
    ALTER TABLE songs ADD CONSTRAINT chk_songs_track_number CHECK (track_number IS NULL OR track_number > 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checktrack_numberisnullortrack_number>0' THEN
    RAISE EXCEPTION 'Constraint chk_songs_track_number exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;

  SELECT COUNT(*) INTO v_count FROM songs WHERE disc_number IS NOT NULL AND disc_number <= 0;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clearing % songs rows with non-positive disc_number to NULL', v_count;
    UPDATE songs SET disc_number = NULL WHERE disc_number IS NOT NULL AND disc_number <= 0;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'songs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_songs_disc_number';
  IF v_oid IS NULL THEN
    ALTER TABLE songs ADD CONSTRAINT chk_songs_disc_number CHECK (disc_number IS NULL OR disc_number > 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkdisc_numberisnullordisc_number>0' THEN
    RAISE EXCEPTION 'Constraint chk_songs_disc_number exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;

  SELECT COUNT(*) INTO v_count FROM songs WHERE active_asset_version < 1;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % songs rows with active_asset_version < 1 to 1', v_count;
    UPDATE songs SET active_asset_version = 1 WHERE active_asset_version < 1;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'songs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_songs_active_asset_version';
  IF v_oid IS NULL THEN
    ALTER TABLE songs ADD CONSTRAINT chk_songs_active_asset_version CHECK (active_asset_version >= 1);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkactive_asset_version>=1' THEN
    RAISE EXCEPTION 'Constraint chk_songs_active_asset_version exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM song_artists WHERE position < 0;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % song_artists rows with negative position to 0', v_count;
    UPDATE song_artists SET position = 0 WHERE position < 0;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'song_artists' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_song_artists_position';
  IF v_oid IS NULL THEN
    ALTER TABLE song_artists ADD CONSTRAINT chk_song_artists_position CHECK (position >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkposition>=0' THEN
    RAISE EXCEPTION 'Constraint chk_song_artists_position exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;

  SELECT COUNT(*) INTO v_count FROM playlist_songs WHERE position < 0;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % playlist_songs rows with negative position to 0', v_count;
    UPDATE playlist_songs SET position = 0 WHERE position < 0;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'playlist_songs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_playlist_songs_position';
  IF v_oid IS NULL THEN
    ALTER TABLE playlist_songs ADD CONSTRAINT chk_playlist_songs_position CHECK (position >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkposition>=0' THEN
    RAISE EXCEPTION 'Constraint chk_playlist_songs_position exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;

  SELECT COUNT(*) INTO v_count FROM sessions WHERE fence_token < 1;
  IF v_count > 0 THEN
    RAISE NOTICE 'Clamping % sessions rows with fence_token < 1 to 1', v_count;
    UPDATE sessions SET fence_token = 1 WHERE fence_token < 1;
  END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'sessions' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_sessions_fence_token';
  IF v_oid IS NULL THEN
    ALTER TABLE sessions ADD CONSTRAINT chk_sessions_fence_token CHECK (fence_token >= 1);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkfence_token>=1' THEN
    RAISE EXCEPTION 'Constraint chk_sessions_fence_token exists with unexpected definition: %', pg_get_constraintdef(v_oid);
  END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM room_states WHERE playback_epoch < 0;
  IF v_count > 0 THEN UPDATE room_states SET playback_epoch = 0 WHERE playback_epoch < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_states_playback_epoch';
  IF v_oid IS NULL THEN ALTER TABLE room_states ADD CONSTRAINT chk_room_states_playback_epoch CHECK (playback_epoch >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkplayback_epoch>=0' THEN RAISE EXCEPTION 'Unexpected chk_room_states_playback_epoch'; END IF;

  SELECT COUNT(*) INTO v_count FROM room_states WHERE queue_version < 0;
  IF v_count > 0 THEN UPDATE room_states SET queue_version = 0 WHERE queue_version < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_states_queue_version';
  IF v_oid IS NULL THEN ALTER TABLE room_states ADD CONSTRAINT chk_room_states_queue_version CHECK (queue_version >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkqueue_version>=0' THEN RAISE EXCEPTION 'Unexpected chk_room_states_queue_version'; END IF;

  SELECT COUNT(*) INTO v_count FROM room_states WHERE seek_epoch < 0;
  IF v_count > 0 THEN UPDATE room_states SET seek_epoch = 0 WHERE seek_epoch < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_states_seek_epoch';
  IF v_oid IS NULL THEN ALTER TABLE room_states ADD CONSTRAINT chk_room_states_seek_epoch CHECK (seek_epoch >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkseek_epoch>=0' THEN RAISE EXCEPTION 'Unexpected chk_room_states_seek_epoch'; END IF;

  SELECT COUNT(*) INTO v_count FROM room_states WHERE position_seconds < 0;
  IF v_count > 0 THEN UPDATE room_states SET position_seconds = 0 WHERE position_seconds < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_states_position_seconds';
  IF v_oid IS NULL THEN ALTER TABLE room_states ADD CONSTRAINT chk_room_states_position_seconds CHECK (position_seconds >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkposition_seconds>=0' THEN RAISE EXCEPTION 'Unexpected chk_room_states_position_seconds'; END IF;

  SELECT COUNT(*) INTO v_count FROM room_states WHERE position_ms < 0;
  IF v_count > 0 THEN UPDATE room_states SET position_ms = 0 WHERE position_ms < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_states_position_ms';
  IF v_oid IS NULL THEN ALTER TABLE room_states ADD CONSTRAINT chk_room_states_position_ms CHECK (position_ms >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkposition_ms>=0' THEN RAISE EXCEPTION 'Unexpected chk_room_states_position_ms'; END IF;

  SELECT COUNT(*) INTO v_count FROM room_states WHERE duration_seconds < 0;
  IF v_count > 0 THEN UPDATE room_states SET duration_seconds = 0 WHERE duration_seconds < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'room_states' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_room_states_duration_seconds';
  IF v_oid IS NULL THEN ALTER TABLE room_states ADD CONSTRAINT chk_room_states_duration_seconds CHECK (duration_seconds >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkduration_seconds>=0' THEN RAISE EXCEPTION 'Unexpected chk_room_states_duration_seconds'; END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM queue_items WHERE position < 0;
  IF v_count > 0 THEN UPDATE queue_items SET position = 0 WHERE position < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'queue_items' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_queue_items_position';
  IF v_oid IS NULL THEN ALTER TABLE queue_items ADD CONSTRAINT chk_queue_items_position CHECK (position >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkposition>=0' THEN RAISE EXCEPTION 'Unexpected chk_queue_items_position'; END IF;

  SELECT COUNT(*) INTO v_count FROM download_jobs WHERE total_tracks < 0;
  IF v_count > 0 THEN UPDATE download_jobs SET total_tracks = 0 WHERE total_tracks < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_jobs_total_tracks';
  IF v_oid IS NULL THEN ALTER TABLE download_jobs ADD CONSTRAINT chk_download_jobs_total_tracks CHECK (total_tracks >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checktotal_tracks>=0' THEN RAISE EXCEPTION 'Unexpected chk_download_jobs_total_tracks'; END IF;

  SELECT COUNT(*) INTO v_count FROM download_jobs WHERE completed_tracks < 0;
  IF v_count > 0 THEN UPDATE download_jobs SET completed_tracks = 0 WHERE completed_tracks < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_jobs_completed_tracks';
  IF v_oid IS NULL THEN ALTER TABLE download_jobs ADD CONSTRAINT chk_download_jobs_completed_tracks CHECK (completed_tracks >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkcompleted_tracks>=0' THEN RAISE EXCEPTION 'Unexpected chk_download_jobs_completed_tracks'; END IF;

  SELECT COUNT(*) INTO v_count FROM download_jobs WHERE failed_tracks < 0;
  IF v_count > 0 THEN UPDATE download_jobs SET failed_tracks = 0 WHERE failed_tracks < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_jobs_failed_tracks';
  IF v_oid IS NULL THEN ALTER TABLE download_jobs ADD CONSTRAINT chk_download_jobs_failed_tracks CHECK (failed_tracks >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkfailed_tracks>=0' THEN RAISE EXCEPTION 'Unexpected chk_download_jobs_failed_tracks'; END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM download_track_jobs WHERE duration < 0;
  IF v_count > 0 THEN UPDATE download_track_jobs SET duration = 0 WHERE duration < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_track_jobs_duration';
  IF v_oid IS NULL THEN ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_duration CHECK (duration >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkduration>=0' THEN RAISE EXCEPTION 'Unexpected chk_download_track_jobs_duration'; END IF;

  SELECT COUNT(*) INTO v_count FROM download_track_jobs WHERE track_number IS NOT NULL AND track_number <= 0;
  IF v_count > 0 THEN UPDATE download_track_jobs SET track_number = NULL WHERE track_number IS NOT NULL AND track_number <= 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_track_jobs_track_number';
  IF v_oid IS NULL THEN ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_track_number CHECK (track_number IS NULL OR track_number > 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checktrack_numberisnullortrack_number>0' THEN RAISE EXCEPTION 'Unexpected chk_download_track_jobs_track_number'; END IF;

  SELECT COUNT(*) INTO v_count FROM download_track_jobs WHERE disc_number IS NOT NULL AND disc_number <= 0;
  IF v_count > 0 THEN UPDATE download_track_jobs SET disc_number = NULL WHERE disc_number IS NOT NULL AND disc_number <= 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_track_jobs_disc_number';
  IF v_oid IS NULL THEN ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_disc_number CHECK (disc_number IS NULL OR disc_number > 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkdisc_numberisnullordisc_number>0' THEN RAISE EXCEPTION 'Unexpected chk_download_track_jobs_disc_number'; END IF;

  SELECT COUNT(*) INTO v_count FROM download_track_jobs WHERE retry_count < 0;
  IF v_count > 0 THEN UPDATE download_track_jobs SET retry_count = 0 WHERE retry_count < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_track_jobs_retry_count';
  IF v_oid IS NULL THEN ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_retry_count CHECK (retry_count >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkretry_count>=0' THEN RAISE EXCEPTION 'Unexpected chk_download_track_jobs_retry_count'; END IF;

  SELECT COUNT(*) INTO v_count FROM download_track_jobs WHERE position < 0;
  IF v_count > 0 THEN UPDATE download_track_jobs SET position = 0 WHERE position < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_track_jobs_position';
  IF v_oid IS NULL THEN ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_position CHECK (position >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkposition>=0' THEN RAISE EXCEPTION 'Unexpected chk_download_track_jobs_position'; END IF;

  SELECT COUNT(*) INTO v_count FROM download_track_jobs WHERE aggregate_version < 0;
  IF v_count > 0 THEN UPDATE download_track_jobs SET aggregate_version = 0 WHERE aggregate_version < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_download_track_jobs_aggregate_version';
  IF v_oid IS NULL THEN ALTER TABLE download_track_jobs ADD CONSTRAINT chk_download_track_jobs_aggregate_version CHECK (aggregate_version >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkaggregate_version>=0' THEN RAISE EXCEPTION 'Unexpected chk_download_track_jobs_aggregate_version'; END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM media_assets WHERE version < 1;
  IF v_count > 0 THEN UPDATE media_assets SET version = 1 WHERE version < 1; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'media_assets' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_media_assets_version';
  IF v_oid IS NULL THEN ALTER TABLE media_assets ADD CONSTRAINT chk_media_assets_version CHECK (version >= 1);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkversion>=1' THEN RAISE EXCEPTION 'Unexpected chk_media_assets_version'; END IF;

  SELECT COUNT(*) INTO v_count FROM media_activation_journals WHERE previous_version IS NOT NULL AND previous_version < 1;
  IF v_count > 0 THEN UPDATE media_activation_journals SET previous_version = NULL WHERE previous_version IS NOT NULL AND previous_version < 1; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'media_activation_journals' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_media_activation_journals_prev_version';
  IF v_oid IS NULL THEN ALTER TABLE media_activation_journals ADD CONSTRAINT chk_media_activation_journals_prev_version CHECK (previous_version IS NULL OR previous_version >= 1);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkprevious_versionisnullorprevious_version>=1' THEN RAISE EXCEPTION 'Unexpected chk_media_activation_journals_prev_version'; END IF;

  SELECT COUNT(*) INTO v_count FROM media_activation_journals WHERE proposed_version < 1;
  IF v_count > 0 THEN UPDATE media_activation_journals SET proposed_version = 1 WHERE proposed_version < 1; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'media_activation_journals' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_media_activation_journals_prop_version';
  IF v_oid IS NULL THEN ALTER TABLE media_activation_journals ADD CONSTRAINT chk_media_activation_journals_prop_version CHECK (proposed_version >= 1);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkproposed_version>=1' THEN RAISE EXCEPTION 'Unexpected chk_media_activation_journals_prop_version'; END IF;
END $$;

DO $$
DECLARE v_count INTEGER; v_oid OID; v_contype CHAR; v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM outbox_events WHERE aggregate_version < 0;
  IF v_count > 0 THEN UPDATE outbox_events SET aggregate_version = 0 WHERE aggregate_version < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'outbox_events' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_outbox_events_aggregate_version';
  IF v_oid IS NULL THEN ALTER TABLE outbox_events ADD CONSTRAINT chk_outbox_events_aggregate_version CHECK (aggregate_version >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkaggregate_version>=0' THEN RAISE EXCEPTION 'Unexpected chk_outbox_events_aggregate_version'; END IF;

  SELECT COUNT(*) INTO v_count FROM outbox_events WHERE retry_count < 0;
  IF v_count > 0 THEN UPDATE outbox_events SET retry_count = 0 WHERE retry_count < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'outbox_events' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_outbox_events_retry_count';
  IF v_oid IS NULL THEN ALTER TABLE outbox_events ADD CONSTRAINT chk_outbox_events_retry_count CHECK (retry_count >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkretry_count>=0' THEN RAISE EXCEPTION 'Unexpected chk_outbox_events_retry_count'; END IF;

  SELECT COUNT(*) INTO v_count FROM processed_events WHERE aggregate_version < 0;
  IF v_count > 0 THEN UPDATE processed_events SET aggregate_version = 0 WHERE aggregate_version < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'processed_events' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_processed_events_aggregate_version';
  IF v_oid IS NULL THEN ALTER TABLE processed_events ADD CONSTRAINT chk_processed_events_aggregate_version CHECK (aggregate_version >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkaggregate_version>=0' THEN RAISE EXCEPTION 'Unexpected chk_processed_events_aggregate_version'; END IF;

  SELECT COUNT(*) INTO v_count FROM consumer_checkpoints WHERE last_processed_version < 0;
  IF v_count > 0 THEN UPDATE consumer_checkpoints SET last_processed_version = 0 WHERE last_processed_version < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'consumer_checkpoints' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_consumer_checkpoints_last_version';
  IF v_oid IS NULL THEN ALTER TABLE consumer_checkpoints ADD CONSTRAINT chk_consumer_checkpoints_last_version CHECK (last_processed_version >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checklast_processed_version>=0' THEN RAISE EXCEPTION 'Unexpected chk_consumer_checkpoints_last_version'; END IF;

  SELECT COUNT(*) INTO v_count FROM dead_letter_events WHERE aggregate_version < 0;
  IF v_count > 0 THEN UPDATE dead_letter_events SET aggregate_version = 0 WHERE aggregate_version < 0; END IF;
  SELECT c.oid, c.contype, regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'dead_letter_events' AND c.connamespace = current_schema()::regnamespace AND c.conname = 'chk_dead_letter_events_aggregate_version';
  IF v_oid IS NULL THEN ALTER TABLE dead_letter_events ADD CONSTRAINT chk_dead_letter_events_aggregate_version CHECK (aggregate_version >= 0);
  ELSIF v_contype <> 'c' OR v_norm <> 'checkaggregate_version>=0' THEN RAISE EXCEPTION 'Unexpected chk_dead_letter_events_aggregate_version'; END IF;
END $$;
