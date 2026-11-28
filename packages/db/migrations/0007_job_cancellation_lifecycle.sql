-- 0007_job_cancellation_lifecycle.sql
-- Yimsta PostgreSQL Architecture V1.0 — Cancellation State Lifecycle:
--   1. Add 'cancelling' intermediate state to download_jobs, download_track_jobs,
--      and replacement_jobs CHECK constraints so active processing follows
--      RUNNING -> CANCELLING -> CANCELLED cleanly and idempotently.

DO $$
DECLARE
  v_oid OID;
  v_contype CHAR;
  v_norm TEXT;
BEGIN
  -- 1. download_jobs: chk_download_jobs_status
  SELECT c.oid,
         c.contype,
         regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_jobs'
     AND c.connamespace = current_schema()::regnamespace
     AND c.conname = 'chk_download_jobs_status';

  IF v_oid IS NOT NULL AND (
    v_contype <> 'c'
    OR v_norm NOT LIKE '%cancelling%'
  ) THEN
    ALTER TABLE download_jobs DROP CONSTRAINT chk_download_jobs_status;
    v_oid := NULL;
  END IF;

  IF v_oid IS NULL THEN
    ALTER TABLE download_jobs
      ADD CONSTRAINT chk_download_jobs_status
      CHECK (status IN ('queued', 'downloading', 'processing', 'cancelling', 'ready', 'failed', 'cancelled'));
  END IF;

  -- 2. download_track_jobs: chk_download_track_jobs_status
  SELECT c.oid,
         c.contype,
         regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'download_track_jobs'
     AND c.connamespace = current_schema()::regnamespace
     AND c.conname = 'chk_download_track_jobs_status';

  IF v_oid IS NOT NULL AND (
    v_contype <> 'c'
    OR v_norm NOT LIKE '%cancelling%'
  ) THEN
    ALTER TABLE download_track_jobs DROP CONSTRAINT chk_download_track_jobs_status;
    v_oid := NULL;
  END IF;

  IF v_oid IS NULL THEN
    ALTER TABLE download_track_jobs
      ADD CONSTRAINT chk_download_track_jobs_status
      CHECK (status IN ('queued', 'downloading', 'processing', 'cancelling', 'ready', 'failed', 'cancelled'));
  END IF;

  -- 3. replacement_jobs: chk_replacement_jobs_status
  SELECT c.oid,
         c.contype,
         regexp_replace(replace(lower(pg_get_constraintdef(c.oid)), '::text', ''), '[()\s]+', '', 'g')
    INTO v_oid, v_contype, v_norm
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
   WHERE t.relname = 'replacement_jobs'
     AND c.connamespace = current_schema()::regnamespace
     AND c.conname = 'chk_replacement_jobs_status';

  IF v_oid IS NOT NULL AND (
    v_contype <> 'c'
    OR v_norm NOT LIKE '%cancelling%'
  ) THEN
    ALTER TABLE replacement_jobs DROP CONSTRAINT chk_replacement_jobs_status;
    v_oid := NULL;
  END IF;

  IF v_oid IS NULL THEN
    ALTER TABLE replacement_jobs
      ADD CONSTRAINT chk_replacement_jobs_status
      CHECK (status IN ('queued', 'downloading', 'processing', 'separating', 'finalising', 'cancelling', 'ready', 'completed', 'failed', 'cancelled'));
  END IF;
END $$;
