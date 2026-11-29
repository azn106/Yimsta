-- 0009_download_admission_limits.sql
-- Persist per-user download admission timestamps so rate limits and quotas
-- are shared by every API instance and cannot be bypassed by concurrent requests.

CREATE TABLE IF NOT EXISTS download_job_admissions (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  admitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS download_job_admissions_user_time_idx
  ON download_job_admissions(user_id, admitted_at DESC);

CREATE INDEX IF NOT EXISTS download_job_admissions_expiry_idx
  ON download_job_admissions(admitted_at);
