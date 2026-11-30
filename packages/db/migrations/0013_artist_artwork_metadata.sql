-- 0013_artist_artwork_metadata.sql
-- Add provider provenance, refresh scheduling, and library-scoped artist artwork.
-- Existing artist artwork paths are retained; this migration does not move media.

ALTER TABLE artists
  ADD COLUMN IF NOT EXISTS artwork_source TEXT,
  ADD COLUMN IF NOT EXISTS artwork_source_url TEXT,
  ADD COLUMN IF NOT EXISTS artwork_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS artwork_fetched_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS artwork_refresh_after TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS artwork_library_id INTEGER REFERENCES libraries(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS artists_artwork_refresh_idx
  ON artists (artwork_refresh_after)
  WHERE artwork_refresh_after IS NOT NULL;
