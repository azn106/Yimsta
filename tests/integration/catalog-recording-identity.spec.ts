import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgDbHandle, runInitialSqlMigration, type DbHandle } from '@yimsta/db';
import { PgCatalogRepository } from '@yimsta/domain';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('PostgreSQL catalogue recording identity', () => {
  let handle: DbHandle | null = null;

  beforeAll(async () => {
    handle = createPgDbHandle(databaseUrl!);
    await runInitialSqlMigration(handle.pool);
  });

  afterAll(async () => {
    if (handle) await handle.close();
  });

  it('keeps same-title recordings with different albums and ISRCs separate', async () => {
    const repo = new PgCatalogRepository(handle!);
    const suffix = randomUUID();
    const artistName = 'Integration Artist ' + suffix;
    const library = await repo.createLibrary('Recording identity ' + suffix, '/tmp/yimsta-' + suffix);
    const artist = await repo.getOrCreateArtist(artistName);
    const albumA = await repo.getOrCreateAlbum({ artistId: artist.id, title: 'Album A ' + suffix });
    const albumB = await repo.getOrCreateAlbum({ artistId: artist.id, title: 'Album B ' + suffix });
    const firstPath = '/tmp/yimsta-' + suffix + '/Intro.mp3';
    const secondPath = '/tmp/yimsta-' + suffix + '/Intro (2).mp3';

    try {
      const first = await repo.upsertSongFromScan({
        libraryId: library.id,
        primaryArtistId: artist.id,
        artistIds: [artist.id],
        albumId: albumA.id,
        title: 'Intro',
        normalizedTitle: 'intro',
        audioPath: firstPath,
        isInstrumental: false,
        duration: 180,
        fileSize: 1024,
        format: 'mp3',
        trackNumber: 1,
        isrc: 'USAAA2600001',
        metadataProvenance: 'integration-test',
      });
      const second = await repo.upsertSongFromScan({
        libraryId: library.id,
        primaryArtistId: artist.id,
        artistIds: [artist.id],
        albumId: albumB.id,
        title: 'Intro',
        normalizedTitle: 'intro',
        audioPath: secondPath,
        isInstrumental: false,
        duration: 180,
        fileSize: 1024,
        format: 'mp3',
        trackNumber: 1,
        isrc: 'USBBB2600002',
        metadataProvenance: 'integration-test',
      });
      const firstAgain = await repo.upsertSongFromScan({
        libraryId: library.id,
        primaryArtistId: artist.id,
        artistIds: [artist.id],
        albumId: albumA.id,
        title: 'Intro',
        normalizedTitle: 'intro',
        audioPath: firstPath,
        isInstrumental: false,
        duration: 180,
        fileSize: 1024,
        format: 'mp3',
        trackNumber: 1,
        isrc: 'USAAA2600001',
        metadataProvenance: 'integration-test',
      });

      expect(second.id).not.toBe(first.id);
      expect(firstAgain.id).toBe(first.id);
      expect(firstAgain.albumId).toBe(albumA.id);
      expect(second.albumId).toBe(albumB.id);
    } finally {
      await handle!.query(
        'DELETE FROM song_artists WHERE song_id IN (SELECT id FROM songs WHERE library_id = $1)',
        [library.id],
      );
      await handle!.query('DELETE FROM songs WHERE library_id = $1', [library.id]);
      await handle!.query('DELETE FROM albums WHERE artist_id = $1', [artist.id]);
      await handle!.query('DELETE FROM artists WHERE id = $1', [artist.id]);
      await handle!.query('DELETE FROM libraries WHERE id = $1', [library.id]);
    }
  });
});
