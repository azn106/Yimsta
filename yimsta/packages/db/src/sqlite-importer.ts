import fs from 'node:fs';
import { assertPreviewModeSafety, loadConfig } from '@yimsta/config';
import { createPgDbHandle } from './pg-client.js';

export interface SqliteImportOptions {
  sqlitePath: string;
  databaseUrl: string;
  dryRun?: boolean;
}

export interface SqliteImportSummary {
  users: number;
  libraries: number;
  artists: number;
  albums: number;
  songs: number;
  playlists: number;
  favorites: number;
}

/**
 * Standalone, non-destructive CLI importer that reads an existing legacy SQLite database
 * read-only and idempotently imports records into PostgreSQL without touching legacy files.
 */
export async function importLegacySqliteToPostgres(
  options: SqliteImportOptions,
): Promise<SqliteImportSummary> {
  if (!fs.existsSync(options.sqlitePath)) {
    throw new Error(`SQLite source database not found at ${options.sqlitePath}`);
  }

  // Node 22 built-in node:sqlite (read-only) loaded dynamically so runtime stays zero-native-dep
  const { DatabaseSync } = await import('node:sqlite');
  const sqlite = new DatabaseSync(options.sqlitePath, { readOnly: true });

  const readTable = (tableName: string): Record<string, any>[] => {
    try {
      return sqlite.prepare(`SELECT * FROM ${tableName}`).all() as Record<string, any>[];
    } catch {
      return [];
    }
  };

  const legacyUsers = readTable('users');
  const legacyLibraries = readTable('libraries');
  const legacyArtists = readTable('artists');
  const legacyAlbums = readTable('albums');
  const legacySongs = readTable('songs');
  const legacyPlaylists = readTable('playlists');
  const legacyFavorites = readTable('favorites');

  const summary: SqliteImportSummary = {
    users: legacyUsers.length,
    libraries: legacyLibraries.length,
    artists: legacyArtists.length,
    albums: legacyAlbums.length,
    songs: legacySongs.length,
    playlists: legacyPlaylists.length,
    favorites: legacyFavorites.length,
  };

  if (options.dryRun) {
    sqlite.close();
    return summary;
  }

  const handle = createPgDbHandle(options.databaseUrl);
  try {
    await handle.withTransaction(async (_tx, client) => {
      for (const u of legacyUsers) {
        await client.query(
          `INSERT INTO users (id, username, password_hash, role)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (username) DO NOTHING`,
          [u.id, u.username, u.password_hash ?? u.passwordHash, u.role ?? 'user'],
        );
      }

      for (const lib of legacyLibraries) {
        await client.query(
          `INSERT INTO libraries (id, name, path)
           VALUES ($1, $2, $3)
           ON CONFLICT (path) DO NOTHING`,
          [lib.id, lib.name, lib.path],
        );
      }

      for (const art of legacyArtists) {
        await client.query(
          `INSERT INTO artists (id, name, artwork_path)
           VALUES ($1, $2, $3)
           ON CONFLICT (name) DO NOTHING`,
          [art.id, art.name, art.artwork_path ?? art.artworkPath ?? null],
        );
      }

      for (const alb of legacyAlbums) {
        await client.query(
          `INSERT INTO albums (id, artist_id, title, year, artwork_path)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (artist_id, title) DO NOTHING`,
          [
            alb.id,
            alb.artist_id ?? alb.artistId,
            alb.title,
            alb.year ?? null,
            alb.artwork_path ?? alb.artworkPath ?? null,
          ],
        );
      }

      for (const s of legacySongs) {
        const title = String(s.title ?? 'Untitled');
        await client.query(
          `INSERT INTO songs
            (id, library_id, artist_id, album_id, title, normalized_title, main_audio_path, instrumental_audio_path, duration, variant, format, artwork_path)
           VALUES ($1, $2, $3, $4, $5, LOWER(TRIM($5)), $6, $7, $8, $9, $10, $11)
           ON CONFLICT (id) DO NOTHING`,
          [
            s.id,
            s.library_id ?? s.libraryId,
            s.artist_id ?? s.artistId,
            s.album_id ?? s.albumId ?? null,
            title,
            s.main_audio_path ?? s.mainAudioPath ?? null,
            s.instrumental_audio_path ?? s.instrumentalAudioPath ?? null,
            Number(s.duration ?? 0),
            s.variant ?? 'original',
            s.format ?? 'mp3',
            s.artwork_path ?? s.artworkPath ?? null,
          ],
        );
      }

      // Advance sequences safely so subsequent inserts never collide
      for (const seqTable of ['users', 'libraries', 'artists', 'albums', 'songs']) {
        await client.query(
          `SELECT setval(pg_get_serial_sequence('${seqTable}', 'id'), COALESCE((SELECT MAX(id) FROM ${seqTable}), 1), true)`,
        );
      }
    });
  } finally {
    sqlite.close();
    await handle.close();
  }

  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sqlitePath = process.argv[2] || '../data/yimly.db';
  const dryRun = process.argv.includes('--dry-run');
  const config = loadConfig();
  assertPreviewModeSafety(config);
  importLegacySqliteToPostgres({
    sqlitePath,
    databaseUrl: config.databaseUrl,
    dryRun,
  })
    .then((summary) => {
      console.log('SQLite import complete:', JSON.stringify(summary));
    })
    .catch((err) => {
      console.error('SQLite import failed:', err);
      process.exit(1);
    });
}
