import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@yimsta/config';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  CatalogService,
  DefaultExternalResolver,
  InMemoryCatalogRepository,
  InMemoryMediaAssetRepository,
  InMemoryPipelineRepository,
  LyricsService,
  MediaAssetStorage,
  PipelineService,
  readMp3Metadata,
  writeMp3Tags,
} from '@yimsta/domain';
import { AudioEngineClient } from '../../apps/worker/src/audio-engine-client.js';
import {
  TrackPipelineProcessor,
  type TrackDownloadExecutor,
} from '../../apps/worker/src/download-processor.js';

const execFileAsync = promisify(execFile);

function resolveSampleMp3(): string {
  const candidates = [
    path.resolve(process.cwd(), 'sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../../sample/SZA/SZA - Snooze.mp3'),
  ];
  for (const c of candidates) {
    if (fsSync.existsSync(c)) return c;
  }
  throw new Error(`Sample MP3 not found in candidates: ${candidates.join(', ')}`);
}

async function generateTestJpeg(targetPath: string): Promise<Buffer> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0xF472B6:s=48x48:d=0.1',
      '-frames:v',
      '1',
      targetPath,
    ],
    { timeout: 15_000 },
  );
  return fs.readFile(targetPath);
}

describe('Phase 3: Download & Instrumental Metadata, Artwork & Lyrics Parity', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-dl-parity-'));
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('DefaultExternalResolver propagates rich canonical metadata on iTunes search results', async () => {
    const resolver = new DefaultExternalResolver(async (input) => {
      const url = String(input);
      if (url.includes('itunes.apple.com/search')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                trackId: 9001,
                trackName: 'Snooze',
                artistName: 'SZA',
                collectionName: 'SOS',
                collectionArtistName: 'SZA',
                trackNumber: 3,
                trackCount: 23,
                discNumber: 1,
                releaseDate: '2022-12-09T08:00:00Z',
                primaryGenreName: 'R&B/Soul',
                trackTimeMillis: 202000,
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/art/100x100bb.jpg',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const tracks = await resolver.resolveQuery('SZA Snooze', 5, 0);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({
      title: 'Snooze',
      artist: 'SZA',
      artists: ['SZA'],
      albumArtist: 'SZA',
      album: 'SOS',
      trackNumber: 3,
      totalTracks: 23,
      discNumber: 1,
      releaseYear: 2022,
      releaseDate: '2022-12-09',
      genre: 'R&B/Soul',
      provenance: 'itunes',
      artworkUrl: 'https://is1-ssl.mzstatic.com/image/thumb/art/600x600bb.jpg',
    });
  });

  it('embeds canonical ID3v2.3 tags, APIC cover art, and original-only USLT lyrics (stripped on instrumental) across disk and immutable assets', async () => {
    const dir = path.join(tmpRoot, 'full-parity-download');
    const libDir = path.join(dir, 'library');
    const mediaRoot = path.join(dir, 'media');
    const stagingRoot = path.join(dir, 'staging');
    const downloadsDir = path.join(dir, 'downloads');
    const artworkDir = path.join(dir, 'artwork');
    await Promise.all([
      fs.mkdir(libDir, { recursive: true }),
      fs.mkdir(mediaRoot, { recursive: true }),
      fs.mkdir(stagingRoot, { recursive: true }),
      fs.mkdir(downloadsDir, { recursive: true }),
      fs.mkdir(artworkDir, { recursive: true }),
    ]);

    const jpegPath = path.join(dir, 'cover.jpg');
    const jpegBuf = await generateTestJpeg(jpegPath);
    const samplePath = resolveSampleMp3();

    // Seed a source MP3 that ALREADY has embedded USLT lyrics to verify instrumental stripping too!
    const preTaggedSource = path.join(dir, 'raw_with_vocals.mp3');
    await fs.copyFile(samplePath, preTaggedSource);
    await writeMp3Tags(preTaggedSource, {
      title: 'Old Title',
      artist: 'Old Artist',
      variant: 'original',
      lyricsText: 'Leaked vocal line that must be stripped from instrumental',
    });

    const store = new InMemoryYimstaStore();
    store.data.settings.set('downloader', {
      autoSeparateInstrumental: true,
      autoFetchLyrics: true,
      audioBitrateKbps: 320,
      preferInstrumentalOnReady: true,
    });

    const catalogRepo = new InMemoryCatalogRepository(store);
    const mediaRepo = new InMemoryMediaAssetRepository(store);
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const catalogService = new CatalogService(catalogRepo, artworkDir);
    const mediaStorage = new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
    const lib = await catalogRepo.createLibrary('Parity Library', libDir);
    const lyricsService = new LyricsService(
      [
        {
          id: 'lrclib',
          async fetchLyrics(q) {
            return {
              lrcContent: [
                '[ar:SZA]',
                '[00:01.00]I cannot lose when I am with you',
                '[00:05.00]How can I snooze and miss the moment',
                '[00:09.00]Nobody gets me like you do',
              ].join('\n'),
              elrcContent: [
                '[00:01.00]<00:01.20>I <00:01.40>cannot <00:01.70>lose',
                '[00:05.00]<00:05.20>How <00:05.40>can <00:05.70>I snooze',
                '[00:09.00]<00:09.20>Nobody <00:09.60>gets me',
              ].join('\n'),
              candTitle: q.title,
              candArtist: q.artist,
              candDurationSec: q.durationSec,
            };
          },
        },
      ],
      path.join(dir, 'mxm.txt'),
    );

    const pipelineService = new PipelineService(
      pipelineRepo,
      { resolveQuery: async () => [] },
      { enqueueDownloadTrack: async () => {}, enqueueReplacement: async () => {} },
    );

    let capturedSeparateBody: Record<string, unknown> | null = null;
    const audioEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input, init) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      if (url.endsWith('/separate')) {
        capturedSeparateBody = JSON.parse(String(init?.body || '{}'));
        const outPath = String(capturedSeparateBody!.output_instrumental_path);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        // Deliberately simulate copying vocal-tagged file from Demucs wrapper to verify worker strips USLT!
        await fs.copyFile(preTaggedSource, outPath);
        return new Response(JSON.stringify({ ok: true, instrumental_mp3_path: outPath }), {
          status: 200,
        });
      }
      return new Response('Not found', { status: 404 });
    });

    const executor: TrackDownloadExecutor = {
      async downloadAudio({ targetAudioPath }) {
        await fs.mkdir(path.dirname(targetAudioPath), { recursive: true });
        await fs.copyFile(samplePath, targetAudioPath);
      },
    };

    const processor = new TrackPipelineProcessor({
      pipelineRepo,
      catalogRepo,
      catalogService,
      mediaStorage,
      lyricsService,
      audioEngine,
      executor,
      downloadsDir,
      defaultLibraryId: lib.id,
      logger: createLogger({ service: 'phase3-parity-test', level: 'error' }),
      previewMode: false,
      fetchFn: async (input) => {
        if (String(input).includes('youtube.com/oembed')) {
          return new Response(
            JSON.stringify({
              thumbnail_url: 'https://i.ytimg.com/vi/good1234567/hqdefault.jpg',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('Not found', { status: 404 });
      },
      fetchArtworkFn: async (url) => {
        expect(url).toBe('https://i.ytimg.com/vi/good1234567/hqdefault.jpg');
        return { buffer: jpegBuf, mime: 'image/jpeg' };
      },
    });

    const created = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: lib.id,
      request: {
        urlOrQuery: 'https://www.youtube.com/watch?v=good1234567',
        tracks: [
          {
            title: 'Snooze',
            artist: 'SZA, Justin Bieber',
            artists: ['SZA', 'Justin Bieber'],
            album: 'SOS',
            albumArtist: 'SZA',
            duration: 202,
            trackNumber: 3,
            totalTracks: 23,
            discNumber: 1,
            releaseYear: 2022,
            releaseDate: '2022-12-09',
            genre: 'R&B',
            isrc: 'USRC12204001',
            spotifyId: '4iZ4pt7kvcaH6Yo8UoZ4s2',
            provenance: 'spotify',
            youtubeUrl: 'https://www.youtube.com/watch?v=good1234567',
            artworkUrl: null,
          },
        ],
      },
    });

    await processor.processTrackJob(created.tracks[0].id);

    const jobState = await pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('ready');

    // Verify Audio Engine received full canonical metadata + artwork_path
    expect(capturedSeparateBody).toMatchObject({
      title: 'Snooze',
      artist: 'SZA, Justin Bieber',
      album: 'SOS',
      album_artist: 'SZA',
      track: '3/23',
      disc: '1',
      date: '2022-12-09',
      genre: 'R&B',
      isrc: 'USRC12204001',
      bitrate: '320k',
    });
    expect(typeof capturedSeparateBody?.artwork_path).toBe('string');

    const song = (await catalogRepo.listSongs())[0];
    expect(song.mainAudioPath).toBe(path.join(libDir, 'SZA', 'SZA, Justin Bieber - Snooze.mp3'));
    expect(song.instrumentalAudioPath).toBe(
      path.join(libDir, 'SZA', 'SZA, Justin Bieber - Snooze (Instrumental).mp3'),
    );
    expect(fsSync.existsSync(path.join(libDir, 'SZA', 'SZA, Justin Bieber - Snooze.lrc'))).toBe(true);
    expect(fsSync.existsSync(path.join(libDir, 'SZA', 'SZA, Justin Bieber - Snooze.elrc.lrc'))).toBe(
      true,
    );

    // 1. Original library & immutable asset MP3 tags + cover art + plain USLT lyrics
    const origAssetPath = mediaStorage.resolveActivePath(song.id, 'original')!;
    for (const origFile of [song.mainAudioPath!, origAssetPath]) {
      const parsedOrig = await readMp3Metadata(origFile);
      expect(parsedOrig.title).toBe('Snooze');
      expect(parsedOrig.artists).toEqual(['SZA', 'Justin Bieber']);
      expect(parsedOrig.album).toBe('SOS');
      expect(parsedOrig.albumArtist).toBe('SZA');
      expect(parsedOrig.trackNumber).toBe(3);
      expect(parsedOrig.totalTracks).toBe(23);
      expect(parsedOrig.discNumber).toBe(1);
      expect(parsedOrig.year).toBe(2022);
      expect(parsedOrig.releaseDate).toBe('2022-12-09');
      expect(parsedOrig.genre).toBe('R&B');
      expect(parsedOrig.isrc).toBe('USRC12204001');
      expect(parsedOrig.spotifyId).toBe('4iZ4pt7kvcaH6Yo8UoZ4s2');
      expect(parsedOrig.provenance).toBe('spotify');
      expect(parsedOrig.frontCover?.data.length).toBeGreaterThan(100);
      expect(parsedOrig.lyricsText).toContain('I cannot lose when I am with you');
      expect(parsedOrig.lyricsText).not.toContain('[00:01.00]');
    }

    // 2. Instrumental library & immutable asset MP3 tags + cover art + ZERO vocal USLT lyrics
    const instAssetPath = mediaStorage.resolveActivePath(song.id, 'instrumental')!;
    for (const instFile of [song.instrumentalAudioPath!, instAssetPath]) {
      const parsedInst = await readMp3Metadata(instFile);
      expect(parsedInst.title).toBe('Snooze (Instrumental)');
      expect(parsedInst.artists).toEqual(['SZA', 'Justin Bieber']);
      expect(parsedInst.album).toBe('SOS');
      expect(parsedInst.albumArtist).toBe('SZA');
      expect(parsedInst.trackNumber).toBe(3);
      expect(parsedInst.discNumber).toBe(1);
      expect(parsedInst.year).toBe(2022);
      expect(parsedInst.genre).toBe('R&B');
      expect(parsedInst.isrc).toBe('USRC12204001');
      expect(parsedInst.frontCover?.data.length).toBeGreaterThan(100);
      expect(parsedInst.lyricsText).toBeUndefined();
    }

    // 3. DTO carries full canonical catalog metadata
    const dto = await catalogService.toSongDto(song);
    expect(dto).toMatchObject({
      title: 'Snooze',
      artist: 'SZA · Justin Bieber',
      album: 'SOS',
      albumArtist: 'SZA',
      year: 2022,
      trackNumber: 3,
      discNumber: 1,
      genre: 'R&B',
      isrc: 'USRC12204001',
      hasOriginal: true,
      hasInstrumental: true,
      hasLrc: true,
      hasElrc: true,
    });
  });
});
