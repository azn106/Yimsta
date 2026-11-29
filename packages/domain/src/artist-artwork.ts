import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isPathWithinRoot, resolveArtistDirectory } from './library-paths.js';

export const MAX_ARTIST_ARTWORK_BYTES = 10 * 1024 * 1024;

export type ArtistArtworkFormat = 'jpg' | 'png' | 'webp';

export interface SavedArtistArtwork {
  absolutePath: string;
  relativePath: string;
  format: ArtistArtworkFormat;
  sha256: string;
}

export function detectArtistArtworkFormat(data: Buffer): ArtistArtworkFormat | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'jpg';
  }
  if (
    data.length >= 8 &&
    data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

/**
 * Writes a validated artist portrait beside that artist's library tracks.
 * A same-directory temporary file is renamed into place so a failed download/write
 * never truncates the currently referenced portrait.
 */
export async function saveArtistArtworkAtomic(params: {
  libraryRoot: string;
  artistName: string;
  data: Buffer;
}): Promise<SavedArtistArtwork> {
  if (!Buffer.isBuffer(params.data) || params.data.length === 0) {
    throw new Error('Artist artwork is empty');
  }
  if (params.data.length > MAX_ARTIST_ARTWORK_BYTES) {
    throw new Error('Artist artwork exceeds 10 MB');
  }
  const format = detectArtistArtworkFormat(params.data);
  if (!format) {
    throw new Error('Artist artwork must be a valid JPEG, PNG, or WebP image');
  }

  const root = path.resolve(params.libraryRoot);
  const artistDir = await resolveArtistDirectory(root, params.artistName, {
    createIfMissing: true,
  });
  if (!(await isPathWithinRoot(artistDir, root))) {
    throw new Error('Artist artwork directory escapes library root');
  }

  const target = path.join(artistDir, `artist.${format}`);
  if (!(await isPathWithinRoot(target, artistDir))) {
    throw new Error('Artist artwork target escapes artist directory');
  }

  const sha256 = crypto.createHash('sha256').update(params.data).digest('hex');
  const temp = path.join(artistDir, `.artist-${crypto.randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, params.data, { flag: 'wx', mode: 0o644 });
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }

  return {
    absolutePath: target,
    relativePath: path.relative(root, target).split(path.sep).join('/'),
    format,
    sha256,
  };
}
