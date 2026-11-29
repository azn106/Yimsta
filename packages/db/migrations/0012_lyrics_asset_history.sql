-- 0012_lyrics_asset_history.sql
-- Add a revisioned, language-aware lyric asset catalogue while preserving the
-- legacy one-row-per-song lyrics table and all existing sidecar files.

CREATE TABLE IF NOT EXISTS lyric_assets (
  id SERIAL PRIMARY KEY,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'und',
  file_path TEXT NOT NULL,
  source TEXT,
  source_url TEXT,
  checksum TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT lyric_assets_format_check CHECK (format IN ('lrc', 'elrc', 'txt')),
  CONSTRAINT lyric_assets_language_nonempty_check CHECK (BTRIM(language) <> ''),
  CONSTRAINT lyric_assets_file_path_nonempty_check CHECK (BTRIM(file_path) <> ''),
  CONSTRAINT lyric_assets_revision_positive_check CHECK (revision > 0),
  CONSTRAINT lyric_assets_song_format_language_revision_uidx
    UNIQUE (song_id, format, language, revision)
);

CREATE UNIQUE INDEX IF NOT EXISTS lyric_assets_one_active_variant_uidx
  ON lyric_assets (song_id, format, language)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS lyric_assets_song_active_idx
  ON lyric_assets (song_id, is_active, format);

-- Preserve existing paths and provider/local provenance exactly as recorded.
-- A missing file is still represented: reconciliation is a later runtime item.
INSERT INTO lyric_assets (song_id, format, language, file_path, source, revision, is_active)
SELECT song_id, 'lrc', 'und', lrc_path, source, 1, TRUE
FROM lyrics
WHERE BTRIM(lrc_path) <> ''
ON CONFLICT (song_id, format, language, revision) DO NOTHING;

INSERT INTO lyric_assets (song_id, format, language, file_path, source, revision, is_active)
SELECT song_id, 'elrc', 'und', elrc_path, source, 1, TRUE
FROM lyrics
WHERE elrc_path IS NOT NULL AND BTRIM(elrc_path) <> ''
ON CONFLICT (song_id, format, language, revision) DO NOTHING;
