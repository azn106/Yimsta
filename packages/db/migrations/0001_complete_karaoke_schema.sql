-- Complete karaoke feature-parity fields missing from the initial PostgreSQL schema.
-- Additive only: existing rows and identifiers are preserved.

ALTER TABLE artists ADD COLUMN IF NOT EXISTS artwork_source TEXT;
ALTER TABLE artists ADD COLUMN IF NOT EXISTS artwork_source_url TEXT;
ALTER TABLE artists ADD COLUMN IF NOT EXISTS artwork_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE artists ADD COLUMN IF NOT EXISTS musicbrainz_id TEXT;

ALTER TABLE playlists ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE playlists ADD COLUMN IF NOT EXISTS cover_path TEXT;
ALTER TABLE playlists ADD COLUMN IF NOT EXISTS source_type TEXT;
ALTER TABLE playlists ADD COLUMN IF NOT EXISTS source_id TEXT;

ALTER TABLE playlist_shares ADD COLUMN IF NOT EXISTS permission TEXT NOT NULL DEFAULT 'view';
ALTER TABLE playlist_shares ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE playlist_shares DROP CONSTRAINT IF EXISTS playlist_shares_permission_check;
ALTER TABLE playlist_shares ADD CONSTRAINT playlist_shares_permission_check
  CHECK (permission IN ('view', 'edit'));

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS host_device TEXT;

ALTER TABLE queue_items ADD COLUMN IF NOT EXISTS guest_name TEXT;
ALTER TABLE queue_items ADD COLUMN IF NOT EXISTS temp_artwork_url TEXT;
ALTER TABLE queue_items ADD COLUMN IF NOT EXISTS download_track_id TEXT;

ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS playlist_name TEXT;
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS playlist_id INTEGER REFERENCES playlists(id) ON DELETE SET NULL;
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'playlist';
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS library_path TEXT;
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS format TEXT NOT NULL DEFAULT 'mp3';
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS quality TEXT NOT NULL DEFAULT '320k';
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS embed_metadata BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS embed_artwork BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS download_lyrics BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS lyrics_providers TEXT;
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS folder_structure TEXT NOT NULL DEFAULT 'artist/album';
ALTER TABLE download_jobs ADD COLUMN IF NOT EXISTS playlist_folder BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS track_number INTEGER;
ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS disc_number INTEGER;
ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS release_year INTEGER;
ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS progress INTEGER NOT NULL DEFAULT 0;
ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS source_url TEXT;
ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS output_path TEXT;
ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS position INTEGER NOT NULL DEFAULT 0;

ALTER TABLE song_verified_sources ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE song_verified_sources ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS artists_musicbrainz_idx ON artists(musicbrainz_id);
CREATE INDEX IF NOT EXISTS playlists_owner_updated_idx ON playlists(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS playlists_public_updated_idx ON playlists(is_public, updated_at DESC) WHERE is_public = TRUE;
CREATE INDEX IF NOT EXISTS download_jobs_user_created_idx ON download_jobs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS download_track_jobs_status_idx ON download_track_jobs(status, updated_at);
CREATE INDEX IF NOT EXISTS queue_items_session_status_pos_idx ON queue_items(session_id, status, position);
