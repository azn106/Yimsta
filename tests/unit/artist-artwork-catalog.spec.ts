import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatalogRepositoryPort } from '@yimsta/domain';
import { CatalogService } from '@yimsta/domain';

describe('CatalogService artist artwork resolution', () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it('serves the artist-relative path only from its registered library root', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-artist-api-'));
    const artwork = path.join(root, 'Artist Name', 'artist.webp');
    await fs.mkdir(path.dirname(artwork), { recursive: true });
    await fs.writeFile(artwork, Buffer.from('image'));

    const repo = {
      findLibraryById: vi.fn(async () => ({ id: 4, name: 'Music', path: root! })),
    } as unknown as CatalogRepositoryPort;
    const service = new CatalogService(repo, path.join(root, 'shared-artwork'));

    await expect(service.resolveArtistArtworkFile({
      id: 7,
      name: 'Artist Name',
      artworkPath: 'Artist Name/artist.webp',
      artworkLibraryId: 4,
    })).resolves.toBe(artwork);

    await expect(service.resolveArtistArtworkFile({
      id: 7,
      name: 'Artist Name',
      artworkPath: '../outside.jpg',
      artworkLibraryId: 4,
    })).resolves.toBeNull();
  });

  it('retains resolution for legacy shared artwork paths', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-artist-api-'));
    const shared = path.join(root, 'shared-artwork');
    await fs.mkdir(shared, { recursive: true });
    await fs.writeFile(path.join(shared, 'legacy.jpg'), Buffer.from('image'));

    const repo = {} as CatalogRepositoryPort;
    const service = new CatalogService(repo, shared);
    await expect(service.resolveArtistArtworkFile({
      id: 7,
      name: 'Legacy Artist',
      artworkPath: 'legacy.jpg',
    })).resolves.toBe(path.join(shared, 'legacy.jpg'));
  });
});
