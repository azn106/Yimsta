-- Persist revocable user JWT sessions and room playback epochs.
-- Additive changes only; no existing identifiers or rows are rewritten.

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_jti TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  user_agent TEXT,
  ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS user_sessions_user_active_idx ON user_sessions(user_id, expires_at);

ALTER TABLE room_controllers ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE room_controllers ADD COLUMN IF NOT EXISTS guest_name TEXT;
ALTER TABLE room_controllers ADD COLUMN IF NOT EXISTS device TEXT;
ALTER TABLE room_controllers ADD COLUMN IF NOT EXISTS connection_state TEXT NOT NULL DEFAULT 'connected';
CREATE INDEX IF NOT EXISTS room_controllers_user_idx ON room_controllers(user_id);

ALTER TABLE room_states ADD COLUMN IF NOT EXISTS playback_epoch BIGINT NOT NULL DEFAULT 0;
ALTER TABLE room_states ADD COLUMN IF NOT EXISTS queue_version BIGINT NOT NULL DEFAULT 0;
ALTER TABLE room_states ADD COLUMN IF NOT EXISTS seek_epoch BIGINT NOT NULL DEFAULT 0;
ALTER TABLE room_states ADD COLUMN IF NOT EXISTS current_song_started_at TIMESTAMPTZ;
