-- 0006_download_track_jobs_session_integrity.sql
-- Yimsta PostgreSQL Architecture V1.0 — Nullable Composite Reference Integrity:
--   1. Reconcile legacy download_track_jobs rows where session_id IS NULL and queue_item_id IS NOT NULL
--      (backfill session_id from queue_items when present; clear queue_item_id only when orphaned)
--   2. Enforce chk_download_track_jobs_queue_item_requires_session to close MATCH SIMPLE bypass
--   3. Ensure hard DELETE FROM sessions clears download_track_jobs.queue_item_id before
--      fk_download_track_jobs_session sets session_id = NULL regardless of FK trigger ordering

-- ============================================================================
-- 1. Reconcile Legacy Rows Safely & Enforce CHECK Constraint
-- ============================================================================
DO $$
DECLARE
  v_total_legacy INTEGER;
  v_repaired INTEGER;
  v_cleared INTEGER;
  v_oid OID;
  v_contype CHAR;
  v_norm TEXT;
BEGIN
  SELECT COUNT(*) INTO v_total_legacy
    FROM download_track_jobs
   WHERE session_id IS NULL
     AND queue_item_id IS NOT NULL;

  IF v_total_legacy > 0 THEN
    UPDATE download_track_jobs dtj
       SET session_id = qi.session_id
      FROM queue_items qi
     WHERE dtj.session_id IS NULL
       AND dtj.queue_item_id = qi.id;
    GET DIAGNOSTICS v_repaired = ROW_COUNT;

    UPDATE download_track_jobs
       SET queue_item_id = NULL
     WHERE session_id IS NULL
       AND queue_item_id IS NOT NULL;
    GET DIAGNOSTICS v_cleared = ROW_COUNT;

    RAISE NOTICE 'Reconciled % legacy download_track_jobs rows (backfilled session_id: %, cleared orphaned queue_item_id: %)',
      v_total_legacy, v_repaired, v_cleared;
  END IF;

  SELECT c.oid,
         c.contype,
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
    RAISE EXCEPTION 'Constraint chk_download_track_jobs_queue_item_requires_session exists with unexpected definition: %',
      pg_get_constraintdef(v_oid);
  END IF;
END $$;

-- ============================================================================
-- 2. Trigger-Order-Safe Hard Session Deletion Handler
-- ============================================================================
-- Because PostgreSQL CHECK constraints are non-deferrable, if fk_download_track_jobs_session
-- (ON DELETE SET NULL) fires before queue_items' ON DELETE CASCADE in any dump/restore
-- trigger ordering, setting session_id = NULL while queue_item_id is still non-NULL would
-- fail chk_download_track_jobs_queue_item_requires_session. Clearing queue_item_id first in
-- BEFORE DELETE keeps (session_id, queue_item_id) consistent throughout cascade execution
-- without deleting download_track_jobs history or weakening ownership validation.
CREATE OR REPLACE FUNCTION clear_dtj_queue_item_before_session_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE download_track_jobs
     SET queue_item_id = NULL
   WHERE session_id = OLD.id
     AND queue_item_id IS NOT NULL;
  RETURN OLD;
END;
$$;

DO $$
DECLARE
  v_trig_oid OID;
  v_fn_name NAME;
BEGIN
  SELECT tg.oid, p.proname
    INTO v_trig_oid, v_fn_name
    FROM pg_trigger tg
    JOIN pg_class t ON t.oid = tg.tgrelid
    JOIN pg_proc p ON p.oid = tg.tgfoid
   WHERE t.relname = 'sessions'
     AND t.relnamespace = current_schema()::regnamespace
     AND tg.tgname = 'trg_sessions_clear_dtj_queue_item'
     AND NOT tg.tgisinternal;

  IF v_trig_oid IS NULL THEN
    CREATE TRIGGER trg_sessions_clear_dtj_queue_item
      BEFORE DELETE ON sessions
      FOR EACH ROW
      EXECUTE FUNCTION clear_dtj_queue_item_before_session_delete();
  ELSIF v_fn_name <> 'clear_dtj_queue_item_before_session_delete' THEN
    RAISE EXCEPTION 'Trigger trg_sessions_clear_dtj_queue_item exists with unexpected function: %', v_fn_name;
  END IF;
END $$;
