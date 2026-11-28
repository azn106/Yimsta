import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@yimsta/config';
import { ResolveQuerySchema } from '@yimsta/contracts';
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
  matchSpotifyTrackToYouTube,
  normalizeCanonicalMetadata,
  normalizeTopicTrackMetadata,
  resetSpotifyResolverCaches,
  resolveReplacementDownloadFormat,
  resolveSpotifyPlaylist,
  scoreCandidate,
  validateOriginalRecordingFile,
  verifyValidMp3File,
} from '@yimsta/domain';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';
import { AudioEngineClient } from '../../apps/worker/src/audio-engine-client.js';
import {
  TrackPipelineProcessor,
  YtDlpTrackExecutor,
  type TrackDownloadExecutor,
} from '../../apps/worker/src/download-processor.js';
import { dispatchDownloadWorkerJob, reEnqueueQueuedJobs } from '../../apps/worker/src/main.js';

function resolveRealSampleMp3(): string {
  const candidates = [
    path.resolve(process.cwd(), 'sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../sample/SZA/SZA - Snooze.mp3'),
    path.resolve(process.cwd(), '../../sample/SZA/SZA - Snooze.mp3'),
  ];
  for (const cand of candidates) {
    if (fsSync.existsSync(cand)) return cand;
  }
  throw new Error(`Sample MP3 not found in candidates: ${candidates.join(', ')}`);
}

describe('Stages 3/4/5/7: Pipeline Consolidation Regression Suite', () => {
  let tmpRoot: string;
  let realSamplePath: string;
  const logger = createLogger({ service: 'pipeline-test', level: 'error' });

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-pipe-reg-'));
    realSamplePath = resolveRealSampleMp3();
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('Stage 3: validates audio files strictly and normalizes replacement formats', async () => {
    await expect(verifyValidMp3File(realSamplePath)).resolves.toBeUndefined();
    const meta = await validateOriginalRecordingFile(realSamplePath);
    expect(meta.format.duration).toBeGreaterThan(0);

    const tinyPath = path.join(tmpRoot, 'tiny.mp3');
    await fs.writeFile(tinyPath, Buffer.alloc(128, 0x41));
    await expect(validateOriginalRecordingFile(tinyPath)).rejects.toThrow(/too small/i);
    await expect(verifyValidMp3File(tinyPath)).rejects.toThrow(/too small/i);

    const fakeMp3Path = path.join(tmpRoot, 'not-audio.mp3');
    await fs.writeFile(fakeMp3Path, Buffer.alloc(4096, 0x20));
    await expect(validateOriginalRecordingFile(fakeMp3Path)).rejects.toThrow();
    await expect(verifyValidMp3File(fakeMp3Path)).rejects.toThrow(/valid MP3 audio/i);

    expect(resolveReplacementDownloadFormat('M4A/isom/iso2', null)).toBe('m4a');
    expect(resolveReplacementDownloadFormat('MPEG', '/lib/Song.mp3')).toBe('mp3');
  });

  it('Stage 3: normalizes metadata, protects Spotify playlist track albums/artwork, and scores YouTube candidates', async () => {
    const clean = normalizeCanonicalMetadata({
      title: 'Snooze',
      artist: 'SZA',
      album: 'Spotify Playlist',
      duration: 202000,
      artworkUrl: 'https://i.scdn.co/image/abc',
    });
    expect(clean.album).toBeUndefined();
    expect(clean.duration).toBe(202);
    expect(clean.artworkUrl).toBe('https://i.scdn.co/image/abc');

    const topic = normalizeTopicTrackMetadata('SZA - Snooze (Official Audio)', 'SZA - Topic');
    expect(topic.artist).toBe('SZA');
    expect(topic.title).toBe('Snooze');

    resetSpotifyResolverCaches();
    const spotifyFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/api/token')) {
        return new Response(
          JSON.stringify({
            accessToken: 'sp-token-1',
            accessTokenExpirationTimestampMs: Date.now() + 600_000,
          }),
        );
      }
      if (url.includes('open.spotify.com/playlist/')) {
        return new Response(
          '<html><head><title>Chill Mix - playlist by User | Spotify</title>' +
            '<meta property="og:image" content="https://i.scdn.co/image/PLAYLIST_COVER_DO_NOT_USE" /></head></html>',
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            playlistV2: {
              name: 'Chill Mix',
              images: { items: [{ sources: [{ url: 'https://i.scdn.co/image/PLAYLIST_COVER_DO_NOT_USE', width: 640 }] }] },
              content: {
                totalCount: 2,
                pagingInfo: { offset: 0, limit: 100 },
                items: [
                  {
                    uid: 'u1',
                    itemV2: {
                      data: {
                        __typename: 'Track',
                        uri: 'spotify:track:t1',
                        name: 'Snooze',
                        trackDuration: { totalMilliseconds: 202000 },
                        artists: { items: [{ profile: { name: 'SZA' } }] },
                        albumOfTrack: {
                          name: 'SOS',
                          date: { isoString: '2022-12-09T00:00:00Z' },
                          coverArt: { sources: [{ url: 'https://i.scdn.co/image/TRACK_SOS_COVER', width: 640 }] },
                        },
                      },
                    },
                  },
                  {
                    uid: 'u1', // duplicate uid should be deduplicated
                    itemV2: {
                      data: {
                        __typename: 'Track',
                        uri: 'spotify:track:t1',
                        name: 'Snooze',
                        trackDuration: { totalMilliseconds: 202000 },
                        artists: { items: [{ profile: { name: 'SZA' } }] },
                        albumOfTrack: { name: 'SOS' },
                      },
                    },
                  },
                ],
              },
            },
          },
        }),
      );
    }) as typeof fetch;

    const playlist = await resolveSpotifyPlaylist('pl123', spotifyFetch);
    expect(playlist.tracks).toHaveLength(1);
    expect(playlist.tracks[0].album).toBe('SOS');
    expect(playlist.tracks[0].artworkUrl).toBe('https://i.scdn.co/image/TRACK_SOS_COVER');
    expect(playlist.tracks[0].album).not.toBe('Chill Mix');

    const studio = scoreCandidate(
      { title: 'Snooze', artist: 'SZA', album: 'SOS', duration: 202 },
      {
        id: 'vidStudio',
        url: 'https://www.youtube.com/watch?v=vidStudio11',
        title: 'Snooze',
        artist: 'SZA - Topic',
        duration: 202,
        isTopic: true,
        isOfficial: true,
        album: 'SOS',
      },
    );
    const liveCover = scoreCandidate(
      { title: 'Snooze', artist: 'SZA', album: 'SOS', duration: 202 },
      {
        id: 'vidBad',
        url: 'https://www.youtube.com/watch?v=vidBad11111',
        title: 'Snooze (Karaoke Cover Live Slowed + Reverb)',
        artist: 'Random Cover Channel',
        duration: 260,
        isTopic: false,
        isOfficial: false,
      },
    );
    expect(studio.score).toBeGreaterThan(150);
    expect(liveCover.score).toBeLessThan(0);

    // Matcher rejects pure low-score garbage (< 40)
    const ytMatchFetch = (async () =>
      new Response(
        JSON.stringify({
          contents: {
            twoColumnSearchResultsRenderer: {
              primaryContents: {
                sectionListRenderer: {
                  contents: [
                    {
                      itemSectionRenderer: {
                        contents: [
                          {
                            videoRenderer: {
                              videoId: 'bad12345678',
                              title: { runs: [{ text: 'Completely Unrelated Song (Karaoke Version)' }] },
                              longBylineText: { runs: [{ text: 'Other Band' }] },
                              lengthText: { simpleText: '1:00' },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      )) as typeof fetch;
    const noMatch = await matchSpotifyTrackToYouTube(
      { title: 'Snooze', artist: 'SZA', duration: 202 },
      { fetchFn: ytMatchFetch },
    );
    expect(noMatch).toBeNull();

    // DefaultExternalResolver uses injected fetch for text search
    const searchResolver = new DefaultExternalResolver((async (input: string | URL) => {
      if (String(input).includes('itunes.apple.com')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                trackId: 77,
                trackName: 'Snooze',
                artistName: 'SZA',
                collectionName: 'SOS',
                trackTimeMillis: 202000,
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
              },
            ],
          }),
        );
      }
      return new Response('{}');
    }) as typeof fetch);
    const resolved = await searchResolver.resolveQuery('SZA Snooze', 5, 0);
    expect(resolved[0]).toMatchObject({
      title: 'Snooze',
      artist: 'SZA',
      album: 'SOS',
      duration: 202,
      artworkUrl: 'https://is1-ssl.mzstatic.com/image/thumb/600x600bb.jpg',
    });
  });

  it('Stage 3: YtDlpTrackExecutor retries transient errors up to 3 times with mapped quality', async () => {
    const execDir = path.join(tmpRoot, 'ytdlp-retry');
    await fs.mkdir(execDir, { recursive: true });
    const countFile = path.join(execDir, 'attempts.txt');
    const argsFile = path.join(execDir, 'args.txt');
    const fakeBin = path.join(execDir, 'fake-ytdlp.cjs');
    await fs.writeFile(
      fakeBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--dump-single-json')) {
  process.stdout.write(JSON.stringify({
    track: 'Snooze',
    artist: 'SZA',
    channel: 'SZA - Topic',
    duration: 202,
  }));
  process.exit(0);
}
const c = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0;
fs.writeFileSync(${JSON.stringify(countFile)}, String(c + 1));
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
if (c < 2) {
  console.error('HTTP Error 503');
  process.exit(1);
}
const outIdx = args.indexOf('-o');
const outTpl = args[outIdx + 1];
const target = outTpl.replace('.%(ext)s', '.mp3');
fs.copyFileSync(${JSON.stringify(realSamplePath)}, target);
`,
      { mode: 0o755 },
    );

    const executor = new YtDlpTrackExecutor(
      process.platform === 'win32' ? process.execPath : fakeBin,
      false,
      3,
      1200,
      process.platform === 'win32' ? [fakeBin] : [],
    );
    const targetAudio = path.join(execDir, 'downloaded.mp3');
    await executor.downloadAudio({
      track: {
        id: 'trk-retry',
        downloadJobId: 'job-retry',
        title: 'Snooze',
        artist: 'SZA',
        album: 'SOS',
        duration: 202,
        spotifyUrl: null,
        youtubeUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
        artworkUrl: null,
        status: 'queued',
        songId: null,
        sessionId: null,
        queueItemId: null,
        error: null,
        aggregateVersion: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      targetAudioPath: targetAudio,
      format: 'mp3',
      bitrateKbps: 192,
      youtubeUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
    });

    expect(Number(await fs.readFile(countFile, 'utf8'))).toBe(3);
    expect(fsSync.existsSync(targetAudio)).toBe(true);
    const capturedArgs = JSON.parse(await fs.readFile(argsFile, 'utf8')) as string[];
    expect(capturedArgs).toContain('--audio-quality');
    expect(capturedArgs[capturedArgs.indexOf('--audio-quality') + 1]).toBe('2');
  });

  it('Stage 3: rejects YouTube sources whose artist/channel metadata does not match', async () => {
    const execDir = path.join(tmpRoot, 'ytdlp-reject-mismatch');
    await fs.mkdir(execDir, { recursive: true });
    const fakeBin = path.join(execDir, 'bad-ytdlp.cjs');
    await fs.writeFile(
      fakeBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--dump-single-json')) {
  process.stdout.write(JSON.stringify({
    track: 'Snooze',
    artist: 'SZA',
    channel: 'RandomUploader',
    duration: 202,
  }));
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const executor = new YtDlpTrackExecutor(
      process.platform === 'win32' ? process.execPath : fakeBin,
      false,
      1,
      1,
      process.platform === 'win32' ? [fakeBin] : [],
    );
    await expect(
      executor.downloadAudio({
        track: {
          id: 'trk-bad-source',
          downloadJobId: 'job-bad-source',
          title: 'Snooze',
          artist: 'SZA',
          album: 'SOS',
          duration: 202,
          spotifyUrl: null,
          youtubeUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
          artworkUrl: null,
          status: 'queued',
          songId: null,
          sessionId: null,
          queueItemId: null,
          error: null,
          aggregateVersion: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        targetAudioPath: path.join(execDir, 'rejected.mp3'),
        youtubeUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
      }),
    ).rejects.toThrow(/artist does not match its uploader\/channel or requested artist/i);
    expect(fsSync.existsSync(path.join(execDir, 'rejected.mp3'))).toBe(false);
  });

  it('Stage 3: refuses an unselected YouTube source instead of running raw ytsearch', async () => {
    const executor = new YtDlpTrackExecutor('yt-dlp-not-needed', false);
    await expect(
      executor.downloadAudio({
        track: {
          id: 'trk-no-source',
          downloadJobId: 'job-no-source',
          title: 'Snooze',
          artist: 'SZA',
          album: 'SOS',
          duration: 202,
          spotifyUrl: null,
          youtubeUrl: null,
          artworkUrl: null,
          status: 'queued',
          songId: null,
          sessionId: null,
          queueItemId: null,
          error: null,
          aggregateVersion: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        targetAudioPath: path.join(tmpRoot, 'no-source', 'download.mp3'),
      }),
    ).rejects.toThrow(/No verified YouTube source/i);
  });

  it('Stage 3: text search returns only iTunes catalogue results and supports more than 20 results', async () => {
    expect(ResolveQuerySchema.parse({ query: 'SZA' }).limit).toBe(50);
    const requestedUrls: string[] = [];
    const catalogueResults = Array.from({ length: 30 }, (_, index) => ({
      trackId: index + 1,
      trackName: 'SZA Song ' + (index + 1),
      artistName: 'SZA',
      collectionName: 'Album ' + (index + 1),
      trackTimeMillis: 200_000,
      artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
    }));
    catalogueResults.push({
      trackId: 99,
      trackName: 'SZA Song Karaoke Cover',
      artistName: 'SZA',
      collectionName: 'Unofficial',
      trackTimeMillis: 200_000,
      artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
    });

    const resolver = new DefaultExternalResolver((async (input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (!url.includes('itunes.apple.com')) {
        throw new Error('Text search must not query YouTube');
      }
      return new Response(JSON.stringify({ results: catalogueResults }));
    }) as typeof fetch);

    const results = await resolver.resolveQuery('SZA', 50, 0);
    expect(results).toHaveLength(30);
    expect(results.every((track) => track.source === 'itunes')).toBe(true);
    expect(results.every((track) => track.provenance === 'itunes' && !track.youtubeUrl)).toBe(true);
    expect(requestedUrls.every((url) => url.includes('itunes.apple.com'))).toBe(true);
    expect(requestedUrls[0]).toContain('limit=50');
    expect(requestedUrls[0]).toContain('offset=0');

    requestedUrls.length = 0;
    await resolver.resolveQuery('SZA Snooze', 30, 25);
    expect(requestedUrls.some((url) => url.includes('term=SZA%20Snooze'))).toBe(true);
    expect(requestedUrls.some((url) => url.includes('term=Snooze%20SZA'))).toBe(true);
    expect(requestedUrls.every((url) => url.includes('offset=0'))).toBe(true);
    expect(requestedUrls.every((url) => url.includes('limit=55'))).toBe(true);
  });

  it('Stages 3/4/5/7: processes normal download, duplicate guard, corrupt rejection, replace-audio + rollback + conflict + cancel, and replace-instrumental', async () => {
    const pipeDir = path.join(tmpRoot, 'full-pipe');
    const libDir = path.join(pipeDir, 'library');
    const mediaRoot = path.join(pipeDir, 'media');
    const stagingRoot = path.join(pipeDir, 'staging');
    const downloadsDir = path.join(pipeDir, 'downloads');
    const artworkDir = path.join(pipeDir, 'artwork');
    await Promise.all([
      fs.mkdir(libDir, { recursive: true }),
      fs.mkdir(mediaRoot, { recursive: true }),
      fs.mkdir(stagingRoot, { recursive: true }),
      fs.mkdir(downloadsDir, { recursive: true }),
      fs.mkdir(artworkDir, { recursive: true }),
    ]);

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const mediaRepo = new InMemoryMediaAssetRepository(store);
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const catalogService = new CatalogService(catalogRepo, artworkDir);
    const mediaStorage = new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
    const library = await catalogRepo.createLibrary('Main', libDir);

    const enqueuedReplacements: Array<{ id: string; type?: string }> = [];
    const pipelineService = new PipelineService(
      pipelineRepo,
      { resolveQuery: async () => [] },
      {
        enqueueDownloadTrack: async () => {},
        enqueueReplacement: async (id, type) => {
          enqueuedReplacements.push({ id, type });
        },
      },
    );

    const lyricsService = new LyricsService(
      [
        {
          id: 'netease',
          async fetchLyrics() {
            return {
              elrcContent:
                '[00:01.00] <00:01.50>Alpha <00:02.00>one\n' +
                '[00:04.00] <00:04.50>Beta <00:05.00>two\n' +
                '[00:07.00] <00:07.50>Gamma <00:08.00>three',
              lrcContent: '[00:01.50]Alpha one\n[00:04.50]Beta two\n[00:07.50]Gamma three',
              candTitle: 'Snooze',
              candArtist: 'SZA',
              candDurationSec: 202,
            };
          },
        },
      ],
      path.join(pipeDir, 'mxm_token.txt'),
    );

    let executorDownloadCalls = 0;
    let shouldWriteCorruptDownload = false;
    const executor: TrackDownloadExecutor = {
      async downloadAudio({ targetAudioPath }) {
        executorDownloadCalls++;
        await fs.mkdir(path.dirname(targetAudioPath), { recursive: true });
        if (shouldWriteCorruptDownload) {
          await fs.writeFile(targetAudioPath, Buffer.alloc(64, 0x00));
          return;
        }
        await fs.copyFile(realSamplePath, targetAudioPath);
      },
    };

    const audioEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000);

    const processor = new TrackPipelineProcessor({
      pipelineRepo,
      catalogRepo,
      catalogService,
      mediaStorage,
      lyricsService,
      audioEngine,
      executor,
      downloadsDir,
      defaultLibraryId: library.id,
      logger,
      previewMode: true,
      sampleAudioPath: realSamplePath,
    });

    // 1. Corrupt download must fail before catalog import
    shouldWriteCorruptDownload = true;
    const badCreated = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: library.id,
      request: {
        urlOrQuery: 'https://www.youtube.com/watch?v=bad12345678',
        tracks: [
          {
            title: 'Corrupt Song',
            artist: 'Bad Artist',
            duration: 120,
            youtubeUrl: 'https://www.youtube.com/watch?v=bad12345678',
          },
        ],
      },
    });
    await processor.processTrackJob(badCreated.tracks[0].id);
    const badStatus = (await pipelineRepo.listDownloadJobs()).find(
      (j) => j.job.id === badCreated.job.id,
    );
    expect(badStatus?.tracks[0].status).toBe('failed');
    expect(await catalogRepo.listSongs()).toHaveLength(0);
    shouldWriteCorruptDownload = false;

    // 2. Normal song download -> original + instrumental + verified source + dual sidecars
    const created = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: library.id,
      request: {
        urlOrQuery: 'https://www.youtube.com/watch?v=good1234567',
        tracks: [
          {
            title: 'Snooze',
            artist: 'SZA',
            album: 'SOS',
            duration: 202,
            youtubeUrl: 'https://www.youtube.com/watch?v=good1234567',
          },
        ],
      },
    });
    const downloadsBefore = executorDownloadCalls;
    await processor.processTrackJob(created.tracks[0].id);
    expect(executorDownloadCalls).toBe(downloadsBefore + 1);

    const songsAfterNormal = await catalogRepo.listSongs();
    expect(songsAfterNormal).toHaveLength(1);
    const song = songsAfterNormal[0];
    expect(song.mainAudioPath && fsSync.existsSync(song.mainAudioPath)).toBe(true);
    expect(song.instrumentalAudioPath && fsSync.existsSync(song.instrumentalAudioPath)).toBe(true);

    const verified = await pipelineRepo.getSongVerifiedSource(song.id);
    expect(verified?.videoId).toBe('good1234567');

    const lyricsRec = await catalogRepo.getLyricsBySongId(song.id);
    expect(lyricsRec?.elrcPath && fsSync.existsSync(lyricsRec.elrcPath)).toBe(true);
    expect(lyricsRec?.lrcPath && fsSync.existsSync(lyricsRec.lrcPath)).toBe(true);

    // 3. Duplicate guard reuses existing valid MP3 file without calling executor
    const dupCreated = await pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: library.id,
      request: {
        urlOrQuery: 'https://www.youtube.com/watch?v=good1234567',
        tracks: [
          {
            title: 'Snooze',
            artist: 'SZA',
            album: 'SOS',
            duration: 202,
            youtubeUrl: 'https://www.youtube.com/watch?v=good1234567',
          },
        ],
      },
    });
    const beforeDup = executorDownloadCalls;
    await processor.processTrackJob(dupCreated.tracks[0].id);
    expect(executorDownloadCalls).toBe(beforeDup);

    // 4. Stage 4 Replace Audio + 409 Conflict + Atomic Rollback on Failure

    const v1OriginalAsset = (await mediaRepo.listAssetsBySong(song.id)).find(
      (a) => a.variant === 'original' && a.state === 'active',
    );
    const v1OrigPath = song.mainAudioPath!;
    const v1HashBefore = crypto.createHash('sha256').update(await fs.readFile(v1OrigPath)).digest('hex');

    // Attempt failing replacement -> corrupt download fails validation -> rollback preserves v1
    shouldWriteCorruptDownload = true;
    const failRepJob = await pipelineService.scheduleReplacement(song.id, {
      youtubeUrl: 'https://www.youtube.com/watch?v=repFail1234',
      refetchLyrics: false,
    });
    expect(failRepJob.reSeparateInstrumental).toBe(true);
    // Per-song conflict while active
    await expect(
      pipelineService.scheduleReplacement(song.id, {
        youtubeUrl: 'https://www.youtube.com/watch?v=repFail9999',
        refetchLyrics: false,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'REPLACEMENT_CONFLICT' });

    await processor.processReplaceAudioJob(failRepJob.id);
    const failedRepAfter = await pipelineRepo.findReplacementJob(failRepJob.id);
    expect(failedRepAfter?.status).toBe('failed');
    const songAfterFailedRep = (await catalogRepo.findSongById(song.id))!;
    expect(songAfterFailedRep.mainAudioPath).toBe(v1OrigPath);
    const activeAfterFailed = (await mediaRepo.listAssetsBySong(song.id)).find(
      (a) => a.variant === 'original' && a.state === 'active',
    );
    expect(activeAfterFailed?.id).toBe(v1OriginalAsset?.id);
    expect(
      crypto.createHash('sha256').update(await fs.readFile(songAfterFailedRep.mainAudioPath!)).digest('hex'),
    ).toBe(v1HashBefore);
    shouldWriteCorruptDownload = false;

    // Successful replacement audio -> bumps version to v2 while preserving v1 folder
    const okRepJob = await pipelineService.scheduleReplacement(song.id, {
      youtubeUrl: 'https://www.youtube.com/watch?v=repOk123456',
      refetchLyrics: false,
    });
    expect(okRepJob.reSeparateInstrumental).toBe(true);
    await processor.processReplaceAudioJob(okRepJob.id);
    const okRepAfter = await pipelineRepo.findReplacementJob(okRepJob.id);
    expect(okRepAfter?.status).toBe('completed');
    const v2OrigAsset = (await mediaRepo.listAssetsBySong(song.id)).find(
      (a) => a.variant === 'original' && a.state === 'active',
    );
    expect(v2OrigAsset?.version).toBe((v1OriginalAsset?.version ?? 1) + 1);
    expect(fsSync.existsSync(path.join(mediaRoot, v1OriginalAsset!.relativePath))).toBe(true);
    expect((await pipelineRepo.getSongVerifiedSource(song.id))?.videoId).toBe('repOk123456');

    // 5. Stage 5 Replace Instrumental: must NEVER call download executor or alter mainAudioPath
    const beforeInstOnlyDownloads = executorDownloadCalls;
    const origPathBeforeInst = (await catalogRepo.findSongById(song.id))!.mainAudioPath;
    const instJob = await pipelineService.scheduleInstrumentalReplacement(song.id, {
      refetchLyrics: false,
    });
    expect(enqueuedReplacements.at(-1)).toEqual({
      id: instJob.id,
      type: 'replace_instrumental',
    });
    await processor.processReplaceInstrumentalJob(instJob.id);
    expect(executorDownloadCalls).toBe(beforeInstOnlyDownloads);
    const instJobAfter = await pipelineRepo.findReplacementJob(instJob.id);
    expect(instJobAfter?.status).toBe('completed');
    const songAfterInst = (await catalogRepo.findSongById(song.id))!;
    expect(songAfterInst.mainAudioPath).toBe(origPathBeforeInst);

    // 6. Stage 7 Worker dispatcher + startup recovery + re-enqueue + boundary isolation
    const dispatched: string[] = [];
    const stubProc = {
      processTrackJob: async (id: string) => {
        dispatched.push(`track:${id}`);
      },
      processReplaceAudioJob: async (id: string) => {
        dispatched.push(`rep-audio:${id}`);
      },
      processReplaceInstrumentalJob: async (id: string) => {
        dispatched.push(`rep-inst:${id}`);
      },
    };
    await dispatchDownloadWorkerJob(stubProc, { name: 'process-track', data: { trackJobId: 't1' } });
    await dispatchDownloadWorkerJob(stubProc, { name: 'replace-audio', data: { replacementJobId: 'r1' } });
    await dispatchDownloadWorkerJob(stubProc, {
      name: 'replace-instrumental',
      data: { replacementJobId: 'r2' },
    });
    expect(dispatched).toEqual(['track:t1', 'rep-audio:r1', 'rep-inst:r2']);
    await expect(
      dispatchDownloadWorkerJob(stubProc, { name: 'unknown-job', data: {} }),
    ).rejects.toThrow(/Unsupported/);

    // Interrupted replacement job + tmp_* cleanup on startup reconciliation
    const interruptedRep = await pipelineRepo.createReplacementJob({
      id: 'rep-interrupted',
      songId: song.id,
      type: 'replace_audio',
      youtubeUrl: 'https://www.youtube.com/watch?v=interrupted1',
      refetchLyrics: false,
      status: 'downloading',
    });
    const staleTmpDir = path.join(downloadsDir, 'tmp_stale_dir');
    await fs.mkdir(staleTmpDir, { recursive: true });
    const reconSummary = await processor.reconcileInterruptedJobsOnStartup();
    expect(reconSummary.reconciledReplacements).toBeGreaterThanOrEqual(1);
    expect(reconSummary.cleanedTempFiles).toBeGreaterThanOrEqual(1);
    expect(fsSync.existsSync(staleTmpDir)).toBe(false);
    expect((await pipelineRepo.findReplacementJob(interruptedRep.id))?.status).toBe('failed');

    // Queued replacement job recovery skips already-present BullMQ jobs
    await pipelineRepo.createReplacementJob({
      id: 'rep-queued-1',
      songId: song.id,
      type: 'replace_instrumental',
      youtubeUrl: null,
      refetchLyrics: false,
      status: 'queued',
    });
    const addedToQueue: Array<{ name: string; data: unknown; opts: unknown }> = [];
    const reEnqueueRes = await reEnqueueQueuedJobs({
      pipelineRepo: pipelineRepo as any,
      downloadQueue: {
        getJob: async () => undefined,
        add: async (name: string, data: unknown, opts: unknown) => {
          addedToQueue.push({ name, data, opts });
          return {} as any;
        },
      },
    });
    expect(reEnqueueRes.reEnqueuedReplacements).toBeGreaterThanOrEqual(1);
    expect(
      addedToQueue.some(
        (j) => j.name === 'replace-instrumental' && (j.data as any).replacementJobId === 'rep-queued-1',
      ),
    ).toBe(true);

    // Recovery must rebuild one FIFO across tracks and both replacement types.
    const fifoOrder: string[] = [];
    await reEnqueueQueuedJobs({
      pipelineRepo: {
        listQueuedDownloadTracks: async () => [
          { id: 'track-late', downloadJobId: 'dl-late', createdAt: new Date('2026-01-01T00:03:00Z') },
          { id: 'track-early', downloadJobId: 'dl-early', createdAt: new Date('2026-01-01T00:01:00Z') },
        ],
        listQueuedReplacementJobs: async () => [
          { id: 'rep-middle', type: 'replace_audio', createdAt: new Date('2026-01-01T00:02:00Z') },
        ],
      } as any,
      downloadQueue: {
        getJob: async () => undefined,
        add: async (name: string, data: any) => {
          fifoOrder.push(data.trackJobId ?? data.replacementJobId);
          return {} as any;
        },
      },
    });
    expect(fifoOrder).toEqual(['track-early', 'rep-middle', 'track-late']);

    // A terminal BullMQ record must not strand a DB job that is still queued.
    const removedTerminalJobs: string[] = [];
    const readdedTerminalJobs: string[] = [];
    await reEnqueueQueuedJobs({
      pipelineRepo: {
        listQueuedDownloadTracks: async () => [
          { id: 'track-after-crash', downloadJobId: 'dl-crash', createdAt: new Date('2026-01-01T00:01:00Z') },
        ],
        listQueuedReplacementJobs: async () => [
          { id: 'rep-after-crash', type: 'replace_audio', createdAt: new Date('2026-01-01T00:02:00Z') },
        ],
      } as any,
      downloadQueue: {
        getJob: async (id: string) => ({
          getState: async () => (id === 'track-after-crash' ? 'failed' : 'completed'),
          remove: async () => { removedTerminalJobs.push(id); },
        }) as any,
        add: async (_name: string, data: any) => {
          readdedTerminalJobs.push(data.trackJobId ?? data.replacementJobId);
          return {} as any;
        },
      },
    });
    expect(removedTerminalJobs).toEqual(['track-after-crash', 'rep-after-crash']);
    expect(readdedTerminalJobs).toEqual(['track-after-crash', 'rep-after-crash']);

    // Worker architecture boundary: zero socket.io or queue_items coupling
    const workerSrcDir = path.resolve(path.dirname(fileURLToPathSafe()), '../../apps/worker/src');
    for (const file of await fs.readdir(workerSrcDir)) {
      if (!file.endsWith('.ts')) continue;
      const content = await fs.readFile(path.join(workerSrcDir, file), 'utf8');
      expect(content).not.toContain('socket.io');
      expect(content).not.toContain('queueItems');
      expect(content).not.toContain('queue_items');
    }
  });

  it('API Routes: exposes replace-audio, replace-instrumental, get replacement job, and cancel replacement job', async () => {
    const apiDir = path.join(tmpRoot, 'api-rep');
    const libDir = path.join(apiDir, 'library');
    await fs.mkdir(libDir, { recursive: true });
    await fs.copyFile(realSamplePath, path.join(libDir, 'SZA - Snooze.mp3'));

    const handle: YimstaNestHandle = await createYimstaNestApp({
      mode: 'memory',
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        YIMSTA_DATA_DIR: path.join(apiDir, 'data'),
        JWT_SECRET: 'pipeline-test-secret',
        GUEST_JWT_SECRET: 'pipeline-test-guest',
        PREVIEW_MODE: 'true',
      },
    });

    try {
      await handle.app.listen(0);
      const httpServer = handle.app.getHttpServer();

      const setupRes = await request(httpServer)
        .post('/api/setup')
        .send({
          username: 'adminpipe',
          password: 'supersecretpassword',
          libraryName: 'Pipe Library',
          libraryPath: libDir,
        })
        .expect(201);
      const setupCookie = setupRes.headers['set-cookie']?.[0] as string | undefined;
      const adminToken = decodeURIComponent(setupCookie?.match(/yimsta_token=([^;]+)/)?.[1] ?? '');
      expect(adminToken).toBeTruthy();

      const songsRes = await request(httpServer)
        .get('/api/songs')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      const songId = songsRes.body.items[0].id;

      // Replace instrumental
      const instRes = await request(httpServer)
        .post(`/api/songs/${songId}/replace-instrumental`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ refetchLyrics: false })
        .expect(201);
      const instJobId = instRes.body.job.id;
      expect(instRes.body.job.type).toBe('replace_instrumental');

      // Conflict while active
      await request(httpServer)
        .post(`/api/songs/${songId}/replace-audio`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
        .expect(409);

      // Get replacement job by id
      const getJob = await request(httpServer)
        .get(`/api/replacement-jobs/${instJobId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      expect(getJob.body.job.id).toBe(instJobId);

      // Cancel replacement job
      await request(httpServer)
        .delete(`/api/songs/${songId}/replacement-jobs/${instJobId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);

      // Verify cancelled job no longer blocks new replace-audio
      const repAudioRes = await request(httpServer)
        .post(`/api/songs/${songId}/replace-audio`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
        .expect(201);
      expect(repAudioRes.body.job.type).toBe('replace_audio');
    } finally {
      await handle.close();
    }
  });

  it('Fix 2: Replace Audio catalogue failure rolls back activation & preserves v1; Replace Instrumental failure preserves previous instrumental', async () => {
    const dir = path.join(tmpRoot, 'fix-2-rep-failures');
    const libDir = path.join(dir, 'library');
    const mediaRoot = path.join(dir, 'media');
    const stagingRoot = path.join(dir, 'staging');
    await Promise.all([
      fs.mkdir(libDir, { recursive: true }),
      fs.mkdir(mediaRoot, { recursive: true }),
      fs.mkdir(stagingRoot, { recursive: true }),
    ]);

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const mediaRepo = new InMemoryMediaAssetRepository(store);
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const catalogService = new CatalogService(catalogRepo, path.join(dir, 'art'));
    const mediaStorage = new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
    const library = await catalogRepo.createLibrary('Fix 2 Lib', libDir);

    const samplePath = realSamplePath;
    const mainPath = path.join(libDir, 'SZA - Snooze.mp3');
    const instPath = path.join(libDir, 'SZA - Snooze (Instrumental).mp3');
    await fs.copyFile(samplePath, mainPath);
    await fs.copyFile(samplePath, instPath);

    const song = await catalogRepo.upsertSongFromScan({
      libraryId: library.id,
      primaryArtistId: (await catalogRepo.getOrCreateArtist('SZA')).id,
      artistIds: [(await catalogRepo.getOrCreateArtist('SZA')).id],
      albumId: null,
      title: 'Snooze',
      normalizedTitle: 'snooze',
      audioPath: mainPath,
      isInstrumental: false,
      duration: 202,
      fileSize: 10000,
      format: 'mp3',
    });
    await catalogRepo.updateSongPathsAndVersion(song.id, {
      instrumentalAudioPath: instPath,
    });
    const v1Orig = await mediaStorage.stageAndActivate({
      songId: song.id,
      variant: 'original',
      sourceFilePath: mainPath,
    });
    const v1Inst = await mediaStorage.stageAndActivate({
      songId: song.id,
      variant: 'instrumental',
      sourceFilePath: instPath,
    });

    const pipelineService = new PipelineService(
      pipelineRepo,
      { resolveQuery: async () => [] },
      {
        enqueueDownloadTrack: async () => {},
        enqueueReplacement: async () => {},
      },
    );

    const processor = new TrackPipelineProcessor({
      pipelineRepo,
      catalogRepo,
      catalogService,
      mediaStorage,
      lyricsService: new LyricsService([], path.join(dir, 'mm.tok')),
      audioEngine: new AudioEngineClient('http://127.0.0.1:9999', 5000, async () => new Response(JSON.stringify({ ok: true, instrumental_mp3_path: instPath }), { status: 200, headers: { 'content-type': 'application/json' } })),
      executor: {
        async downloadAudio({ targetAudioPath }) {
          await fs.copyFile(samplePath, targetAudioPath);
        },
      },
      downloadsDir: path.join(dir, 'downloads'),
      defaultLibraryId: library.id,
      logger: createLogger({ service: 'fix-2-test', level: 'error' }),
      previewMode: false,
    });

    // 1. Replace Audio catalogue update failure -> rolls back activation and preserves v1
    vi.spyOn(catalogRepo, 'updateSongPathsAndVersion').mockRejectedValueOnce(
      new Error('Simulated DB error during replace-audio commit'),
    );

    const repJob = await pipelineService.scheduleReplacement(song.id, {
      youtubeUrl: 'https://www.youtube.com/watch?v=repFail1234',
      refetchLyrics: false,
    });
    await processor.processReplaceAudioJob(repJob.id);

    const repJobState = await pipelineRepo.findReplacementJob(repJob.id);
    expect(repJobState?.status).toBe('failed');
    expect(mediaStorage.resolveActivePath(song.id, 'original')).toBe(v1Orig.activePath);
    expect(mediaStorage.resolveActivePath(song.id, 'instrumental')).toBe(v1Inst.activePath);

    // 2. Replace Instrumental catalogue update failure -> rolls back instrumental activation
    vi.spyOn(catalogRepo, 'updateSongPathsAndVersion').mockRejectedValueOnce(
      new Error('Simulated DB error during replace-instrumental commit'),
    );

    const instRepJob = await pipelineService.scheduleInstrumentalReplacement(song.id, {
      refetchLyrics: false,
    });
    await processor.processReplaceInstrumentalJob(instRepJob.id);

    const instRepState = await pipelineRepo.findReplacementJob(instRepJob.id);
    expect(instRepState?.status).toBe('failed');
    expect(mediaStorage.resolveActivePath(song.id, 'instrumental')).toBe(v1Inst.activePath);
  });

  it('Fix 2.1: Crash-safe activation intent, post-commit separation, stale prevention, and startup reconciliation', async () => {
    const dir = path.join(tmpRoot, 'fix-2-1-crash-safe');
    const libDir = path.join(dir, 'library');
    const mediaRoot = path.join(dir, 'media');
    const stagingRoot = path.join(dir, 'staging');
    await Promise.all([
      fs.mkdir(libDir, { recursive: true }),
      fs.mkdir(mediaRoot, { recursive: true }),
      fs.mkdir(stagingRoot, { recursive: true }),
    ]);

    const store = new InMemoryYimstaStore();
    const catalogRepo = new InMemoryCatalogRepository(store);
    const mediaRepo = new InMemoryMediaAssetRepository(store);
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const catalogService = new CatalogService(catalogRepo, path.join(dir, 'art'));
    const mediaStorage = new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
    const library = await catalogRepo.createLibrary('Fix 2.1 Lib', libDir);

    const samplePath = realSamplePath;
    const mainPath = path.join(libDir, 'SZA - Snooze.mp3');
    await fs.copyFile(samplePath, mainPath);

    const song = await catalogRepo.upsertSongFromScan({
      libraryId: library.id,
      primaryArtistId: (await catalogRepo.getOrCreateArtist('SZA')).id,
      artistIds: [(await catalogRepo.getOrCreateArtist('SZA')).id],
      albumId: null,
      title: 'Snooze',
      normalizedTitle: 'snooze',
      audioPath: mainPath,
      isInstrumental: false,
      duration: 202,
      fileSize: 10000,
      format: 'mp3',
    });

    const pipelineService = new PipelineService(
      pipelineRepo,
      { resolveQuery: async () => [] },
      {
        enqueueDownloadTrack: async () => {},
        enqueueReplacement: async () => {},
      },
    );

    const processor = new TrackPipelineProcessor({
      pipelineRepo,
      catalogRepo,
      catalogService,
      mediaStorage,
      lyricsService: new LyricsService([], path.join(dir, 'mm.tok')),
      audioEngine: new AudioEngineClient('http://127.0.0.1:9999', 5000, async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
      executor: {
        async downloadAudio({ targetAudioPath }) {
          await fs.copyFile(samplePath, targetAudioPath);
        },
      },
      downloadsDir: path.join(dir, 'downloads'),
      defaultLibraryId: library.id,
      logger: createLogger({ service: 'fix-2-1-test', level: 'error' }),
      previewMode: true,
      sampleAudioPath: samplePath,
    });

    const repJob = await pipelineService.scheduleReplacement(song.id, {
      youtubeUrl: 'https://www.youtube.com/watch?v=crashSafe11',
      refetchLyrics: false,
    });

    // Successful replacement job completes and records activation
    await processor.processReplaceAudioJob(repJob.id);
    const completedJob = await pipelineRepo.findReplacementJob(repJob.id);
    expect(completedJob?.status).toBe('completed');
    const activeAssets = await mediaRepo.listAssetsBySong(song.id);
    expect(activeAssets.some((a) => a.state === 'active' && a.replacementJobId === repJob.id)).toBe(true);

    // Test startup reconciliation of stranded 'activating' asset state
    const strandedAssetId = `asset_${song.id}_original_v99_stranded`;
    await mediaRepo.insertAsset({
      id: strandedAssetId,
      songId: song.id,
      variant: 'original',
      version: 99,
      relativePath: 'songs/1/original/v99/audio.mp3',
      sha256: 'abc123sha',
      byteSize: 1234,
      state: 'activating',
      replacementJobId: 'job-crashed',
      createdAt: new Date(),
      activatedAt: null,
    });

    const recon = await mediaStorage.reconcileOnStartup();
    expect(recon.markedFailedAssets).toBeGreaterThanOrEqual(1);
    const stranded = (await mediaRepo.listAssetsBySong(song.id)).find((a) => a.id === strandedAssetId);
    expect(stranded?.state).toBe('failed');
  });
});

function fileURLToPathSafe(): string {
  return fileURLToPath(import.meta.url);
}
