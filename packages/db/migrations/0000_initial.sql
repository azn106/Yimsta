-- Yimsta Architecture V1.0 Initial PostgreSQL Migration

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS libraries (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  last_scanned_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS artists (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  artwork_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS albums (
  id SERIAL PRIMARY KEY,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  year INTEGER,
  artwork_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT albums_artist_title_uidx UNIQUE (artist_id, title)
);

CREATE TABLE IF NOT EXISTS songs (
  id SERIAL PRIMARY KEY,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  main_audio_path TEXT,
  instrumental_audio_path TEXT,
  duration INTEGER NOT NULL DEFAULT 0,
  track_number INTEGER,
  disc_number INTEGER,
  genre TEXT,
  year INTEGER,
  variant TEXT NOT NULL DEFAULT 'original',
  file_size BIGINT NOT NULL DEFAULT 0,
  format TEXT NOT NULL DEFAULT 'mp3',
  artwork_path TEXT,
  lyric_offset_ms INTEGER NOT NULL DEFAULT 0,
  lrc_offset_ms INTEGER NOT NULL DEFAULT 0,
  elrc_offset_ms INTEGER NOT NULL DEFAULT 0,
  active_asset_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS songs_library_idx ON songs(library_id);
CREATE INDEX IF NOT EXISTS songs_norm_title_idx ON songs(normalized_title);
ALTER TABLE songs ADD COLUMN IF NOT EXISTS album_artist TEXT;
ALTER TABLE songs ADD COLUMN IF NOT EXISTS release_date TEXT;
ALTER TABLE songs ADD COLUMN IF NOT EXISTS isrc TEXT;
ALTER TABLE songs ADD COLUMN IF NOT EXISTS metadata_provenance TEXT;

CREATE TABLE IF NOT EXISTS song_artists (
  id SERIAL PRIMARY KEY,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT song_artists_song_artist_uidx UNIQUE (song_id, artist_id)
);

CREATE TABLE IF NOT EXISTS lyrics (
  id SERIAL PRIMARY KEY,
  song_id INTEGER NOT NULL UNIQUE REFERENCES songs(id) ON DELETE CASCADE,
  lrc_path TEXT NOT NULL DEFAULT '',
  elrc_path TEXT,
  source TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS playlists (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS playlist_songs (
  id SERIAL PRIMARY KEY,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT playlist_songs_uidx UNIQUE (playlist_id, song_id)
);

CREATE TABLE IF NOT EXISTS playlist_shares (
  id SERIAL PRIMARY KEY,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT playlist_shares_uidx UNIQUE (playlist_id, user_id)
);

CREATE TABLE IF NOT EXISTS favorites (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT favorites_user_song_uidx UNIQUE (user_id, song_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  room_code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  host_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active',
  fence_token BIGINT NOT NULL DEFAULT 1,
  last_host_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS sessions_status_heartbeat_idx ON sessions(status, last_host_heartbeat_at);

CREATE TABLE IF NOT EXISTS room_controllers (
  id SERIAL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  controller_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'singer',
  token_jti TEXT NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT room_controllers_session_ctrl_uidx UNIQUE (session_id, controller_id)
);

CREATE TABLE IF NOT EXISTS room_states (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  current_queue_item_id INTEGER,
  current_song_id INTEGER,
  playing BOOLEAN NOT NULL DEFAULT FALSE,
  position_seconds INTEGER NOT NULL DEFAULT 0,
  position_ms INTEGER NOT NULL DEFAULT 0,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  variant TEXT NOT NULL DEFAULT 'instrumental',
  lyrics_format TEXT NOT NULL DEFAULT 'elrc',
  lrc_offset_ms INTEGER NOT NULL DEFAULT 0,
  elrc_offset_ms INTEGER NOT NULL DEFAULT 0,
  lyrics_settings JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS queue_items (
  id SERIAL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  song_id INTEGER REFERENCES songs(id) ON DELETE SET NULL,
  download_job_id TEXT,
  download_status TEXT,
  song_title TEXT NOT NULL,
  artist_name TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  controller_id TEXT,
  user_name TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS queue_items_session_pos_idx ON queue_items(session_id, position);
CREATE INDEX IF NOT EXISTS queue_items_download_job_idx ON queue_items(download_job_id);

CREATE TABLE IF NOT EXISTS download_jobs (
  id TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  library_id INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
  source_url_or_query TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  total_tracks INTEGER NOT NULL DEFAULT 1,
  completed_tracks INTEGER NOT NULL DEFAULT 0,
  failed_tracks INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS download_track_jobs (
  id TEXT PRIMARY KEY,
  download_job_id TEXT NOT NULL REFERENCES download_jobs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT,
  duration INTEGER NOT NULL DEFAULT 0,
  spotify_url TEXT,
  youtube_url TEXT,
  artwork_url TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  song_id INTEGER REFERENCES songs(id) ON DELETE SET NULL,
  session_id TEXT,
  queue_item_id INTEGER,
  error TEXT,
  aggregate_version INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS download_track_jobs_job_idx ON download_track_jobs(download_job_id);
ALTER TABLE download_track_jobs ADD COLUMN IF NOT EXISTS metadata JSONB;

CREATE TABLE IF NOT EXISTS replacement_jobs (
  id TEXT PRIMARY KEY,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'replace_audio',
  youtube_url TEXT,
  re_separate_instrumental BOOLEAN NOT NULL DEFAULT TRUE,
  refetch_lyrics BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'queued',
  progress INTEGER NOT NULL DEFAULT 0,
  message TEXT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE replacement_jobs ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'replace_audio';
ALTER TABLE replacement_jobs ALTER COLUMN youtube_url DROP NOT NULL;
ALTER TABLE replacement_jobs ADD COLUMN IF NOT EXISTS progress INTEGER NOT NULL DEFAULT 0;
ALTER TABLE replacement_jobs ADD COLUMN IF NOT EXISTS message TEXT;
ALTER TABLE replacement_jobs ADD COLUMN IF NOT EXISTS rollback_error TEXT;
ALTER TABLE replacement_jobs ADD COLUMN IF NOT EXISTS post_commit_error TEXT;

CREATE TABLE IF NOT EXISTS song_verified_sources (
  id SERIAL PRIMARY KEY,
  song_id INTEGER NOT NULL UNIQUE REFERENCES songs(id) ON DELETE CASCADE,
  youtube_url TEXT NOT NULL,
  video_id TEXT,
  source_title TEXT,
  source_artist TEXT,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE song_verified_sources ADD COLUMN IF NOT EXISTS video_id TEXT;
ALTER TABLE song_verified_sources ADD COLUMN IF NOT EXISTS source_title TEXT;
ALTER TABLE song_verified_sources ADD COLUMN IF NOT EXISTS source_artist TEXT;

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  variant TEXT NOT NULL,
  version INTEGER NOT NULL,
  relative_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size BIGINT NOT NULL,
  state TEXT NOT NULL DEFAULT 'staged',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ,
  CONSTRAINT media_assets_song_var_ver_uidx UNIQUE (song_id, variant, version)
);
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS replacement_job_id TEXT;

CREATE TABLE IF NOT EXISTS media_activation_journals (
  id TEXT PRIMARY KEY,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  replacement_job_id TEXT,
  variant TEXT NOT NULL,
  previous_asset_id TEXT,
  previous_version INTEGER,
  previous_audio_path TEXT,
  proposed_asset_id TEXT NOT NULL,
  proposed_version INTEGER NOT NULL,
  fs_activated BOOLEAN NOT NULL DEFAULT FALSE,
  pg_committed BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'intent',
  recovery_required BOOLEAN NOT NULL DEFAULT FALSE,
  recovery_completed BOOLEAN NOT NULL DEFAULT FALSE,
  failure_reason TEXT,
  rollback_error TEXT,
  post_commit_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS media_activation_journals_song_idx ON media_activation_journals(song_id, variant, status);
CREATE INDEX IF NOT EXISTS media_activation_journals_job_idx ON media_activation_journals(replacement_job_id);

CREATE TABLE IF NOT EXISTS outbox_events (
  event_id TEXT PRIMARY KEY,
  sequence_no SERIAL,
  event_type TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL,
  trace_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT outbox_agg_ver_uidx UNIQUE (aggregate_type, aggregate_id, aggregate_version)
);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox_events(status, next_attempt_at, sequence_no);

CREATE TABLE IF NOT EXISTS processed_events (
  consumer_name TEXT NOT NULL,
  event_id TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (consumer_name, event_id)
);

CREATE TABLE IF NOT EXISTS consumer_checkpoints (
  consumer_name TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  last_processed_version INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (consumer_name, aggregate_type, aggregate_id)
);

CREATE TABLE IF NOT EXISTS dead_letter_events (
  id SERIAL PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  consumer_name TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL,
  reason TEXT NOT NULL,
  consistency_verified BOOLEAN NOT NULL DEFAULT FALSE,
  verifier_notes TEXT NOT NULL,
  payload JSONB NOT NULL,
  dead_lettered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
