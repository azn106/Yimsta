-- 0010_guest_controller_download_admission.sql
-- Extend the shared admission identity from signed-in users to authenticated
-- guest controllers. The controller identity is scoped to its room/session.

ALTER TABLE download_jobs
  ADD COLUMN IF NOT EXISTS admission_key TEXT;

UPDATE download_jobs
SET admission_key = 'user:' || user_id::TEXT
WHERE admission_key IS NULL AND user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS download_jobs_admission_status_idx
  ON download_jobs(admission_key, status);

ALTER TABLE download_job_admissions
  ADD COLUMN IF NOT EXISTS admission_key TEXT;

UPDATE download_job_admissions
SET admission_key = 'user:' || user_id::TEXT
WHERE admission_key IS NULL AND user_id IS NOT NULL;

ALTER TABLE download_job_admissions
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE download_job_admissions
  ALTER COLUMN admission_key SET NOT NULL;

DROP INDEX IF EXISTS download_job_admissions_user_time_idx;

CREATE INDEX IF NOT EXISTS download_job_admissions_user_time_idx
  ON download_job_admissions(admission_key, admitted_at);
