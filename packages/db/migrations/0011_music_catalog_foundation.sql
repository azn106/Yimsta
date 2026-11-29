-- 0011_music_catalog_foundation.sql
-- Add normalized genre and album-artist relationships without removing legacy
-- song fields or changing existing media paths.

ALTER TABLE albums
  ADD COLUMN IF NOT EXISTS musicbrainz_release_id TEXT,
  ADD COLUMN IF NOT EXISTS musicbrainz_release_group_id TEXT;

ALTER TABLE songs
  ADD COLUMN IF NOT EXISTS musicbrainz_recording_id TEXT;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM artists
    WHERE musicbrainz_id IS NOT NULL AND BTRIM(musicbrainz_id) <> ''
    GROUP BY LOWER(BTRIM(musicbrainz_id))
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce unique MusicBrainz artist identity: duplicate artist IDs exist; reconcile artist records before migration 0011';
  END IF;

  IF EXISTS (
    SELECT 1 FROM albums
    WHERE musicbrainz_release_id IS NOT NULL AND BTRIM(musicbrainz_release_id) <> ''
    GROUP BY LOWER(BTRIM(musicbrainz_release_id))
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce unique MusicBrainz release identity: duplicate album release IDs exist; reconcile album records before migration 0011';
  END IF;
END $$;

DROP INDEX IF EXISTS artists_musicbrainz_idx;
CREATE UNIQUE INDEX IF NOT EXISTS artists_musicbrainz_uidx
  ON artists (LOWER(BTRIM(musicbrainz_id)))
  WHERE musicbrainz_id IS NOT NULL AND BTRIM(musicbrainz_id) <> '';

CREATE UNIQUE INDEX IF NOT EXISTS albums_musicbrainz_release_uidx
  ON albums (LOWER(BTRIM(musicbrainz_release_id)))
  WHERE musicbrainz_release_id IS NOT NULL AND BTRIM(musicbrainz_release_id) <> '';

CREATE INDEX IF NOT EXISTS songs_musicbrainz_recording_idx
  ON songs (musicbrainz_recording_id)
  WHERE musicbrainz_recording_id IS NOT NULL AND BTRIM(musicbrainz_recording_id) <> '';

CREATE TABLE IF NOT EXISTS genres (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT genres_normalized_name_uidx UNIQUE (normalized_name),
  CONSTRAINT genres_name_nonempty_check CHECK (BTRIM(name) <> ''),
  CONSTRAINT genres_normalized_name_nonempty_check CHECK (BTRIM(normalized_name) <> '')
);

CREATE TABLE IF NOT EXISTS album_artists (
  id SERIAL PRIMARY KEY,
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT album_artists_album_artist_uidx UNIQUE (album_id, artist_id),
  CONSTRAINT album_artists_album_position_uidx UNIQUE (album_id, position),
  CONSTRAINT album_artists_position_check CHECK (position >= 0)
);
CREATE INDEX IF NOT EXISTS album_artists_artist_idx ON album_artists(artist_id);

CREATE TABLE IF NOT EXISTS song_genres (
  id SERIAL PRIMARY KEY,
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  genre_id INTEGER NOT NULL REFERENCES genres(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT song_genres_song_genre_uidx UNIQUE (song_id, genre_id),
  CONSTRAINT song_genres_song_position_uidx UNIQUE (song_id, position),
  CONSTRAINT song_genres_position_check CHECK (position >= 0)
);
CREATE INDEX IF NOT EXISTS song_genres_genre_idx ON song_genres(genre_id);

CREATE TABLE IF NOT EXISTS album_genres (
  id SERIAL PRIMARY KEY,
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  genre_id INTEGER NOT NULL REFERENCES genres(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT album_genres_album_genre_uidx UNIQUE (album_id, genre_id),
  CONSTRAINT album_genres_album_position_uidx UNIQUE (album_id, position),
  CONSTRAINT album_genres_position_check CHECK (position >= 0)
);
CREATE INDEX IF NOT EXISTS album_genres_genre_idx ON album_genres(genre_id);

-- Preserve the current primary album artist as position zero.
INSERT INTO album_artists (album_id, artist_id, position)
SELECT id, artist_id, 0 FROM albums
ON CONFLICT (album_id, artist_id) DO NOTHING;

-- Backfill each legacy genre string as one value; commas are not split because
-- historical genre names may themselves contain commas.
INSERT INTO genres (name, normalized_name)
SELECT MIN(BTRIM(genre)),
       LOWER(REGEXP_REPLACE(BTRIM(genre), '[[:space:]]+', ' ', 'g'))
FROM songs
WHERE genre IS NOT NULL AND BTRIM(genre) <> ''
GROUP BY LOWER(REGEXP_REPLACE(BTRIM(genre), '[[:space:]]+', ' ', 'g'))
ON CONFLICT (normalized_name) DO NOTHING;

INSERT INTO song_genres (song_id, genre_id, position)
SELECT s.id, g.id, 0
FROM songs s
JOIN genres g
  ON g.normalized_name = LOWER(REGEXP_REPLACE(BTRIM(s.genre), '[[:space:]]+', ' ', 'g'))
WHERE s.genre IS NOT NULL AND BTRIM(s.genre) <> ''
ON CONFLICT (song_id, genre_id) DO NOTHING;

WITH distinct_album_genres AS (
  SELECT DISTINCT s.album_id, sg.genre_id
  FROM songs s
  JOIN song_genres sg ON sg.song_id = s.id
  WHERE s.album_id IS NOT NULL
),
ranked_album_genres AS (
  SELECT album_id, genre_id,
         ROW_NUMBER() OVER (PARTITION BY album_id ORDER BY genre_id) - 1 AS position
  FROM distinct_album_genres
)
INSERT INTO album_genres (album_id, genre_id, position)
SELECT album_id, genre_id, position FROM ranked_album_genres
ON CONFLICT (album_id, genre_id) DO NOTHING;
