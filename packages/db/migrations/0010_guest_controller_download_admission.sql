-- 0010_guest_controller_download_admission.sql
-- Extend the shared admission identity from signed-in users to authenticated
-- guest controllers. The controller identity is scoped to its room/session.

ALTER TABLE download_jobs
  ADD COLUMN IF NOT EXISTS admission_key TEXT;

UPDATE download_jobs
SET admission_key = 'user:' || user_id::TEXT
WHERE admission_key IS NULL AND user_id IS NOT NULL;

-- Attribute legacy guest room downloads when the originating controller is
-- still represented by its queue placeholder.
WITH guest_owners AS (
  SELECT
    download_job_id,
    MIN('guest:' || session_id || ':' || controller_id) AS admission_key
  FROM queue_items
  WHERE download_job_id IS NOT NULL
    AND controller_id IS NOT NULL
  GROUP BY download_job_id
  HAVING COUNT(DISTINCT session_id || ':' || controller_id) = 1
)
UPDATE download_jobs j
SET admission_key = guest_owners.admission_key
FROM guest_owners
WHERE j.id = guest_owners.download_job_id
  AND j.user_id IS NULL
  AND j.admission_key IS NULL;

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
