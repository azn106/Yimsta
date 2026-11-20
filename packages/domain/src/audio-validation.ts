import fsSync from 'node:fs';
import path from 'node:path';
import * as mm from 'music-metadata';

/**
 * Validates that a downloaded or staged original recording file exists,
 * has non-trivial size (> 1024 bytes), and contains readable audio stream metadata.
 */
export async function validateOriginalRecordingFile(audioPath: string): Promise<mm.IAudioMetadata> {
  if (!audioPath || !fsSync.existsSync(audioPath)) {
    throw new Error(`Original audio file does not exist: ${audioPath}`);
  }
  const stats = fsSync.statSync(audioPath);
  if (stats.size <= 1024) {
    throw new Error(`Original audio file is empty or too small (${stats.size} bytes): ${audioPath}`);
  }

  let parsed: mm.IAudioMetadata;
  try {
    parsed = await mm.parseFile(audioPath, { duration: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Original audio file is unreadable or corrupt: ${message}`);
  }

  const hasAudioInfo = Boolean(
    parsed.format?.codec ||
      parsed.format?.container ||
      parsed.format?.sampleRate ||
      parsed.format?.numberOfChannels,
  );
  if (!hasAudioInfo) {
    throw new Error(`Original audio file does not contain valid audio stream metadata: ${audioPath}`);
  }
  if (parsed.format?.duration !== undefined && parsed.format.duration <= 0) {
    throw new Error(`Original audio file has zero duration: ${audioPath}`);
  }

  return parsed;
}

/**
 * Verifies that an instrumental output file exists, is > 1024 bytes,
 * and actually contains valid MP3 audio (via music-metadata or ID3v2 / MPEG frame sync).
 */
export async function verifyValidMp3File(filePath: string): Promise<void> {
  if (!filePath || !fsSync.existsSync(filePath)) {
    throw new Error(`Instrumental MP3 file does not exist: ${filePath}`);
  }
  const stats = fsSync.statSync(filePath);
  if (stats.size <= 1024) {
    throw new Error(`Instrumental MP3 file is empty or too small (${stats.size} bytes): ${filePath}`);
  }

  let isMp3 = false;
  try {
    const metadata = await mm.parseFile(filePath, { duration: true });
    const container = (metadata.format.container || '').toUpperCase();
    const codec = (metadata.format.codec || '').toUpperCase();
    if (container === 'MPEG' || codec.includes('MPEG') || codec.includes('MP3')) {
      isMp3 = true;
    }
  } catch {
    // Fall through to byte header inspection
  }

  if (!isMp3) {
    const fd = fsSync.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16);
      const bytesRead = fsSync.readSync(fd, buf, 0, 16, 0);
      if (bytesRead >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
        isMp3 = true; // ID3v2 header
      } else if (bytesRead >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
        isMp3 = true; // Raw MPEG frame sync
      }
    } finally {
      fsSync.closeSync(fd);
    }
  }

  if (!isMp3) {
    throw new Error(`Generated instrumental file does not contain valid MP3 audio: ${filePath}`);
  }
}

/**
 * Resolves a yt-dlp-compatible audio format for Replace Audio downloads
 * without breaking on container labels like "M4A/isom/iso2" or "MPEG".
 */
export function resolveReplacementDownloadFormat(
  dbFormat?: string | null,
  mainAudioPath?: string | null,
): string {
  const pathExt = mainAudioPath
    ? path.extname(mainAudioPath).replace('.', '').trim().toLowerCase()
    : '';
  if (pathExt && /^[a-z0-9]{2,5}$/.test(pathExt)) {
    return pathExt;
  }
  const raw = (dbFormat || '').trim().toLowerCase();
  if (!raw) return 'mp3';
  if (raw.includes('mpeg')) return 'mp3';
  if (raw.startsWith('m4a') || raw.startsWith('mp4')) return 'm4a';
  if (raw.startsWith('ogg') || raw === 'oga') return 'ogg';
  const beforeSlash = raw.split('/')[0].trim();
  return /^[a-z0-9]{2,5}$/.test(beforeSlash) ? beforeSlash : 'mp3';
}

export function sanitizeMediaFilename(name: string): string {
  return (name || 'unknown')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
}
