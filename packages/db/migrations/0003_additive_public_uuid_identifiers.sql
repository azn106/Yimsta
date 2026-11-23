-- Add stable public UUIDs without changing SERIAL primary keys or foreign keys.
-- PostgreSQL's gen_random_uuid() is built in on supported modern PostgreSQL versions.
-- Existing rows receive UUIDs from the column default; internal integer IDs remain authoritative.

ALTER TABLE users ADD COLUMN IF NOT EXISTS public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE libraries ADD COLUMN IF NOT EXISTS public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE artists ADD COLUMN IF NOT EXISTS public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE albums ADD COLUMN IF NOT EXISTS public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE songs ADD COLUMN IF NOT EXISTS public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE playlists ADD COLUMN IF NOT EXISTS public_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE queue_items ADD COLUMN IF NOT EXISTS public_id UUID NOT NULL DEFAULT gen_random_uuid();

CREATE UNIQUE INDEX IF NOT EXISTS users_public_id_uidx ON users(public_id);
CREATE UNIQUE INDEX IF NOT EXISTS libraries_public_id_uidx ON libraries(public_id);
CREATE UNIQUE INDEX IF NOT EXISTS artists_public_id_uidx ON artists(public_id);
CREATE UNIQUE INDEX IF NOT EXISTS albums_public_id_uidx ON albums(public_id);
CREATE UNIQUE INDEX IF NOT EXISTS songs_public_id_uidx ON songs(public_id);
CREATE UNIQUE INDEX IF NOT EXISTS playlists_public_id_uidx ON playlists(public_id);
CREATE UNIQUE INDEX IF NOT EXISTS queue_items_public_id_uidx ON queue_items(public_id);
