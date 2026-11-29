-- 0008_replacement_job_concurrency.sql
-- Enforce one live replacement per song even when API instances race.
-- Existing conflicts are surfaced instead of silently cancelling or rewriting
-- jobs that may already have been dispatched to a worker.

DO $$
DECLARE
  v_duplicate_songs INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_duplicate_songs
  FROM (
    SELECT song_id
    FROM replacement_jobs
    WHERE status IN ('queued', 'downloading', 'processing', 'separating', 'finalising', 'cancelling')
    GROUP BY song_id
    HAVING COUNT(*) > 1
  ) conflicts;

  IF v_duplicate_songs > 0 THEN
    RAISE EXCEPTION
      'Cannot enforce replacement concurrency: % songs have multiple active replacement jobs; reconcile these jobs before retrying migration 0008',
      v_duplicate_songs;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS replacement_jobs_one_active_per_song_uidx
  ON replacement_jobs(song_id)
  WHERE status IN ('queued', 'downloading', 'processing', 'separating', 'finalising', 'cancelling');
