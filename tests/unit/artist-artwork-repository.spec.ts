import { describe, expect, it, vi } from 'vitest';
import { InMemoryYimstaStore, type DbHandle } from '@yimsta/db';
import { InMemoryCatalogRepository, PgCatalogRepository } from '@yimsta/domain';

const artistRow = {
  id: 42,
  name: 'Verified Artist',
  artwork_path: 'Artist/artist.jpg',
  artwork_source: 'fanart.tv',
  artwork_source_url: 'https://assets.example/artist.jpg',
  artwork_verified: true,
  artwork_fetched_at: new Date('2026-11-30T00:00:00.000Z'),
  artwork_refresh_after: new Date('2026-12-30T00:00:00.000Z'),
  artwork_library_id: 3,
  musicbrainz_id: '11111111-2222-3333-4444-555555555555',
};

describe('artist artwork metadata repositories', () => {
  it('persists artist identity and artwork metadata in the in-memory repository', async () => {
    const repo = new InMemoryCatalogRepository(new InMemoryYimstaStore());
    const artist = await repo.getOrCreateArtist('Verified Artist');

    const updated = await repo.updateArtistMetadata(artist.id, {
      musicbrainzId: artistRow.musicbrainz_id,
      artworkPath: artistRow.artwork_path,
      artworkSource: artistRow.artwork_source,
      artworkSourceUrl: artistRow.artwork_source_url,
      artworkVerified: true,
      artworkFetchedAt: artistRow.artwork_fetched_at,
      artworkRefreshAfter: artistRow.artwork_refresh_after,
      artworkLibraryId: artistRow.artwork_library_id,
    });

    expect(updated).toMatchObject({
      id: artist.id,
      musicbrainzId: artistRow.musicbrainz_id,
      artworkPath: artistRow.artwork_path,
      artworkSource: 'fanart.tv',
      artworkSourceUrl: artistRow.artwork_source_url,
      artworkVerified: true,
    });
    expect(await repo.listArtists()).toEqual([expect.objectContaining(updated!)]);
    await expect(repo.updateArtistMetadata(999, { artworkVerified: true })).resolves.toBeNull();
  });

  it('reads the complete persisted artist metadata from PostgreSQL', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [artistRow], rowCount: 1 });
    const repo = new PgCatalogRepository({ query } as unknown as DbHandle);

    await expect(repo.getOrCreateArtist('Verified Artist')).resolves.toMatchObject({
      id: 42,
      name: 'Verified Artist',
      musicbrainzId: artistRow.musicbrainz_id,
      artworkPath: artistRow.artwork_path,
      artworkSource: 'fanart.tv',
      artworkSourceUrl: artistRow.artwork_source_url,
      artworkVerified: true,
    });
  });

  it('counts both primary-artist and secondary-artist catalogue links', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{ ...artistRow, song_count: 2 }],
      rowCount: 1,
    });
    const repo = new PgCatalogRepository({ query } as unknown as DbHandle);

    await expect(repo.listArtists()).resolves.toMatchObject([{ songCount: 2 }]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SELECT s.id AS song_id FROM songs'));
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SELECT sa.song_id FROM song_artists'));
  });

  it('updates only allow-listed artist metadata columns and returns the saved record', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [artistRow], rowCount: 1 });
    const repo = new PgCatalogRepository({ query } as unknown as DbHandle);

    const updated = await repo.updateArtistMetadata(42, {
      artworkPath: artistRow.artwork_path,
      artworkSource: artistRow.artwork_source,
      artworkSourceUrl: artistRow.artwork_source_url,
      artworkVerified: true,
      artworkFetchedAt: artistRow.artwork_fetched_at,
      artworkRefreshAfter: artistRow.artwork_refresh_after,
      artworkLibraryId: artistRow.artwork_library_id,
      musicbrainzId: artistRow.musicbrainz_id,
    });

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE artists SET artwork_path = $2, artwork_source = $3, artwork_source_url = $4, artwork_verified = $5, artwork_fetched_at = $6, artwork_refresh_after = $7, artwork_library_id = $8, musicbrainz_id = $9 WHERE id = $1 RETURNING *'),
      [42, artistRow.artwork_path, artistRow.artwork_source, artistRow.artwork_source_url, true, artistRow.artwork_fetched_at, artistRow.artwork_refresh_after, artistRow.artwork_library_id, artistRow.musicbrainz_id],
    );
    expect(updated).toMatchObject({
      id: 42,
      musicbrainzId: artistRow.musicbrainz_id,
      artworkPath: artistRow.artwork_path,
      artworkSource: 'fanart.tv',
      artworkSourceUrl: artistRow.artwork_source_url,
      artworkVerified: true,
      artworkFetchedAt: artistRow.artwork_fetched_at,
      artworkRefreshAfter: artistRow.artwork_refresh_after,
      artworkLibraryId: artistRow.artwork_library_id,
    });
  });
});
