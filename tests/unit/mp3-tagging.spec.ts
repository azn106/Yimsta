import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  InMemoryPipelineRepository,
  PipelineService,
  extractPlainLyricsText,
  readMp3Metadata,
  verifyValidMp3File,
  writeMp3Tags,
} from '@yimsta/domain';

const execFileAsync = promisify(execFile);

function resolveSampleMp3(): string {
  const candidates = [
    path.resolve(process.cwd(), 'sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../sample/SZA/SZA - Snooze.mp3'),
  ];
  for (const c of candidates) {
    if (fsSync.existsSync(c)) return c;
  }
  throw new Error('Sample MP3 not found for unit test');
}

describe('Phase 1: Canonical Metadata & MP3 ID3 Tagging Service', () => {
  let tmpDir: string;
  let sampleJpgBuffer: Buffer;
  let sampleWebpBuffer: Buffer;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-phase1-tag-'));
    const jpgPath = path.join(tmpDir, 'cover.jpg');
    const webpPath = path.join(tmpDir, 'cover.webp');
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=hotpink:s=64x64',
      '-frames:v',
      '1',
      jpgPath,
    ]);
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=cyan:s=64x64',
      '-frames:v',
      '1',
      '-c:v',
      'libwebp',
      webpPath,
    ]);
    sampleJpgBuffer = await fs.readFile(jpgPath);
    sampleWebpBuffer = await fs.readFile(webpPath);
  });

  afterAll(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('strips LRC and eLRC timestamps into clean plain lyrics for USLT', () => {
    const raw = [
      '[ar:SZA]',
      '[ti:Snooze]',
      '[00:12.34] I cannot lose when I am with you',
      '[00:16.50] <00:16.50>How <00:17.10>can <00:17.40>I <00:17.80>snooze',
    ].join('\n');
    expect(extractPlainLyricsText(raw)).toBe(
      'I cannot lose when I am with you\nHow can I snooze',
    );
  });

  it('writes complete ID3v2.3 tags, APIC front cover, and USLT lyrics to original MP3', async () => {
    const target = path.join(tmpDir, 'original.mp3');
    await fs.copyFile(resolveSampleMp3(), target);

    await writeMp3Tags(target, {
      title: 'Snooze',
      artist: 'SZA',
      artists: ['SZA', 'Justin Bieber'],
      album: 'SOS (Deluxe)',
      albumArtist: 'SZA',
      trackNumber: 2,
      totalTracks: 23,
      discNumber: 1,
      year: 2022,
      releaseDate: '2022-12-09',
      genre: 'R&B',
      isrc: 'USRC12204567',
      spotifyId: '4iZ4pt7kvcaH6Yo8UoZ4s2',
      provenance: 'spotify+youtube',
      variant: 'original',
      artworkBuffer: sampleJpgBuffer,
      artworkMime: 'image/jpeg',
      lyricsText: '[00:01.00]I cannot lose when I am with you\n[00:05.00]How can I snooze',
    });

    await verifyValidMp3File(target);
    const meta = await readMp3Metadata(target);
    expect(meta.title).toBe('Snooze');
    expect(meta.artists).toEqual(['SZA', 'Justin Bieber']);
    expect(meta.featuredArtists).toEqual(['Justin Bieber']);
    expect(meta.album).toBe('SOS (Deluxe)');
    expect(meta.albumArtist).toBe('SZA');
    expect(meta.trackNumber).toBe(2);
    expect(meta.totalTracks).toBe(23);
    expect(meta.discNumber).toBe(1);
    expect(meta.year).toBe(2022);
    expect(meta.releaseDate).toBe('2022-12-09');
    expect(meta.genre).toBe('R&B');
    expect(meta.isrc).toBe('USRC12204567');
    expect(meta.spotifyId).toBe('4iZ4pt7kvcaH6Yo8UoZ4s2');
    expect(meta.provenance).toBe('spotify+youtube');
    expect(meta.frontCover).toBeDefined();
    expect(meta.frontCover!.data.length).toBeGreaterThan(100);
    expect(meta.lyricsText).toContain('I cannot lose when I am with you');
    expect(meta.lyricsText).not.toContain('[00:01.00]');
  });

  it('writes instrumental MP3 tags with cover art and strips vocal USLT lyrics cleanly', async () => {
    const instTarget = path.join(tmpDir, 'instrumental.mp3');
    // Seed from tagged original containing USLT lyrics to verify stripping!
    const seededOrig = path.join(tmpDir, 'seeded-for-inst.mp3');
    await fs.copyFile(resolveSampleMp3(), seededOrig);
    await writeMp3Tags(seededOrig, {
      title: 'Snooze',
      artist: 'SZA',
      variant: 'original',
      lyricsText: 'Secret vocal lyric that must not remain in instrumental',
      artworkBuffer: sampleJpgBuffer,
    });
    await fs.copyFile(seededOrig, instTarget);

    await writeMp3Tags(instTarget, {
      title: 'Snooze',
      artist: 'SZA',
      artists: ['SZA', 'Justin Bieber'],
      album: 'SOS',
      albumArtist: 'SZA',
      trackNumber: 2,
      totalTracks: 23,
      discNumber: 1,
      year: 2022,
      genre: 'R&B',
      isrc: 'USRC12204567',
      provenance: 'spotify+demucs',
      variant: 'instrumental',
      artworkBuffer: sampleWebpBuffer,
      artworkMime: 'image/webp',
      lyricsText: 'Even if caller accidentally passes vocal lyrics, writer must exclude them',
    });

    await verifyValidMp3File(instTarget);
    const meta = await readMp3Metadata(instTarget);
    expect(meta.title).toBe('Snooze (Instrumental)');
    expect(meta.artists).toEqual(['SZA', 'Justin Bieber']);
    expect(meta.album).toBe('SOS');
    expect(meta.isrc).toBe('USRC12204567');
    expect(meta.frontCover).toBeDefined();
    expect(meta.frontCover!.data.length).toBeGreaterThan(100);
    expect(meta.lyricsText).toBeUndefined();
  });

  it('propagates canonical track metadata through PipelineService.createDownloadJob', async () => {
    const store = new InMemoryYimstaStore();
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const pipelineService = new PipelineService(
      pipelineRepo,
      {
        async resolveQuery() {
          return [
            {
              id: 'sp_123',
              title: 'Kill Bill',
              artist: 'SZA',
              artists: ['SZA', 'Doja Cat'],
              album: 'SOS',
              albumArtist: 'SZA',
              duration: 153,
              trackNumber: 3,
              totalTracks: 23,
              discNumber: 1,
              releaseYear: 2022,
              releaseDate: '2022-12-09',
              genre: 'R&B',
              isrc: 'USRC12209999',
              spotifyId: 'spotify_kill_bill',
              provenance: 'spotify',
              source: 'spotify',
              spotifyUrl: 'https://open.spotify.com/track/1y4eb6hmAvsqlDOl3fx9M8',
              artworkUrl: null,
            },
          ];
        },
      },
      {
        enqueueDownloadTrack: async () => {},
        enqueueReplacement: async () => {},
      },
    );

    const { tracks } = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: 1,
      request: { urlOrQuery: 'SZA Kill Bill' },
    });

    expect(tracks).toHaveLength(1);
    expect(tracks[0].metadata).toEqual({
      artists: ['SZA', 'Doja Cat'],
      albumArtist: 'SZA',
      trackNumber: 3,
      totalTracks: 23,
      discNumber: 1,
      releaseYear: 2022,
      releaseDate: '2022-12-09',
      genre: 'R&B',
      isrc: 'USRC12209999',
      spotifyId: 'spotify_kill_bill',
      provenance: 'spotify',
    });
  });
});
