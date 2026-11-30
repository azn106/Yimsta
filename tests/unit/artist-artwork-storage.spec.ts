import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectArtistArtworkFormat,
  MAX_ARTIST_ARTWORK_BYTES,
  saveArtistArtworkAtomic,
} from '@yimsta/domain';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP = Buffer.from('RIFFxxxxWEBP');

describe('Artist artwork safe persistence', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  async function makeRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-artist-art-'));
    roots.push(root);
    return root;
  }

  it('detects only supported image signatures', () => {
    expect(detectArtistArtworkFormat(JPEG)).toBe('jpg');
    expect(detectArtistArtworkFormat(PNG)).toBe('png');
    expect(detectArtistArtworkFormat(WEBP)).toBe('webp');
    expect(detectArtistArtworkFormat(Buffer.from('<svg/>'))).toBeNull();
    expect(detectArtistArtworkFormat(Buffer.alloc(0))).toBeNull();
  });

  it('stores the portrait inside the existing artist folder with the real image extension', async () => {
    const libraryRoot = await makeRoot();
    const saved = await saveArtistArtworkAtomic({
      libraryRoot,
      artistName: 'SZA',
      data: WEBP,
    });

    expect(saved.relativePath).toBe('SZA/artist.webp');
    expect(saved.absolutePath).toBe(path.join(libraryRoot, 'SZA', 'artist.webp'));
    expect(saved.format).toBe('webp');
    expect(await fs.readFile(saved.absolutePath)).toEqual(WEBP);
  });

  it('sanitizes artist names and does not allow traversal outside the library root', async () => {
    const libraryRoot = await makeRoot();
    const saved = await saveArtistArtworkAtomic({
      libraryRoot,
      artistName: '../../outside/Artist',
      data: JPEG,
    });

    expect(saved.relativePath.startsWith('../')).toBe(false);
    expect(path.resolve(saved.absolutePath).startsWith(path.resolve(libraryRoot) + path.sep)).toBe(true);
    expect(await fs.readFile(saved.absolutePath)).toEqual(JPEG);
  });

  it('preserves the currently saved portrait when replacement bytes are invalid', async () => {
    const libraryRoot = await makeRoot();
    const first = await saveArtistArtworkAtomic({
      libraryRoot,
      artistName: 'Adele',
      data: JPEG,
    });

    await expect(
      saveArtistArtworkAtomic({
        libraryRoot,
        artistName: 'Adele',
        data: Buffer.from('not an image'),
      }),
    ).rejects.toThrow(/valid JPEG, PNG, or WebP/i);

    expect(await fs.readFile(first.absolutePath)).toEqual(JPEG);
  });

  it('rejects empty and oversized images before creating artist files', async () => {
    const libraryRoot = await makeRoot();
    await expect(
      saveArtistArtworkAtomic({ libraryRoot, artistName: 'Empty', data: Buffer.alloc(0) }),
    ).rejects.toThrow(/empty/i);
    await expect(
      saveArtistArtworkAtomic({
        libraryRoot,
        artistName: 'Large',
        data: Buffer.alloc(MAX_ARTIST_ARTWORK_BYTES + 1, 1),
      }),
    ).rejects.toThrow(/10 MB/i);
    expect(await fs.readdir(libraryRoot)).toEqual([]);
  });
});
