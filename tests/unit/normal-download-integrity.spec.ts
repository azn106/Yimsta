import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@yimsta/config';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  CatalogService,
  InMemoryCatalogRepository,
  InMemoryMediaAssetRepository,
  InMemoryPipelineRepository,
  LyricsService,
  MediaAssetStorage,
  PipelineService,
} from '@yimsta/domain';
import { AudioEngineClient } from '../../apps/worker/src/audio-engine-client.js';
import {
  TrackPipelineProcessor,
  type TrackDownloadExecutor,
} from '../../apps/worker/src/download-processor.js';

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

function createSuccessfulLyricsService(baseDir: string): LyricsService {
  return new LyricsService(
    [{
      id: 'lrclib',
      async fetchLyrics(query) {
        return {
          lrcContent: [
            '[00:01.00]First lyric line',
            '[00:05.00]Second lyric line',
            '[00:09.00]Third lyric line',
          ].join('\n'),
          candTitle: query.title,
          candArtist: query.artist,
          candDurationSec: query.durationSec,
        };
      },
    }],
    path.join(baseDir, 'mxm.txt'),
  );
}

function createFailingLyricsService(baseDir: string): LyricsService {
  return new LyricsService(
    [{
      id: 'lrclib',
      async fetchLyrics() {
        throw new Error('Lyrics provider unavailable');
      },
    }],
    path.join(baseDir, 'mxm.txt'),
  );
}

async function createTestHarness(baseDir: string, options?: {
  autoSeparateInstrumental?: boolean;
  autoFetchLyrics?: boolean;
  lyricsService?: LyricsService;
  audioEngine?: AudioEngineClient;
  mediaStorage?: MediaAssetStorage;
  mediaRepo?: InMemoryMediaAssetRepository;
  executor?: TrackDownloadExecutor;
  fetchFn?: typeof fetch;
  notifyOutbox?: (channel: string, payload: string) => Promise<void>;
}) {
  const libDir = path.join(baseDir, 'library');
  const mediaRoot = path.join(baseDir, 'media');
  const stagingRoot = path.join(baseDir, 'staging');
  const downloadsDir = path.join(baseDir, 'downloads');
  const artworkDir = path.join(baseDir, 'artwork');
  await Promise.all([
    fs.mkdir(libDir, { recursive: true }),
    fs.mkdir(mediaRoot, { recursive: true }),
    fs.mkdir(stagingRoot, { recursive: true }),
    fs.mkdir(downloadsDir, { recursive: true }),
    fs.mkdir(artworkDir, { recursive: true }),
  ]);

  const samplePath = resolveSampleMp3();
  const store = new InMemoryYimstaStore();
  store.data.settings.set('downloader', {
    autoSeparateInstrumental: options?.autoSeparateInstrumental ?? true,
    autoFetchLyrics: options?.autoFetchLyrics ?? false,
    audioBitrateKbps: 320,
    preferInstrumentalOnReady: true,
  });

  const catalogRepo = new InMemoryCatalogRepository(store);
  const mediaRepo = options?.mediaRepo ?? new InMemoryMediaAssetRepository(store);
  const pipelineRepo = new InMemoryPipelineRepository(store);
  const catalogService = new CatalogService(catalogRepo, artworkDir);
  const mediaStorage =
    options?.mediaStorage ?? new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
  const library = await catalogRepo.createLibrary('Test Library', libDir);
  const lyricsService = options?.lyricsService ?? new LyricsService([], path.join(baseDir, 'mxm.txt'));

  const pipelineService = new PipelineService(
    pipelineRepo,
    { resolveQuery: async () => [] },
    {
      enqueueDownloadTrack: async () => {},
      enqueueReplacement: async () => {},
    },
  );

  const executor: TrackDownloadExecutor = options?.executor ?? {
    async downloadAudio({ targetAudioPath }) {
      await fs.mkdir(path.dirname(targetAudioPath), { recursive: true });
      await fs.copyFile(samplePath, targetAudioPath);
    },
  };

  const audioEngine =
    options?.audioEngine ??
    new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input, init) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/separate')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const outPath = String(body.output_instrumental_path);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.copyFile(samplePath, outPath);
        return new Response(
          JSON.stringify({ ok: true, instrumental_mp3_path: outPath }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    });

  const logger = createLogger({ service: 'normal-download-test', level: 'error' });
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
    previewMode: false,
    fetchFn: options?.fetchFn,
    notifyOutbox: options?.notifyOutbox,
  });

  return {
    libDir,
    mediaRoot,
    stagingRoot,
    downloadsDir,
    samplePath,
    store,
    catalogRepo,
    catalogService,
    mediaRepo,
    pipelineRepo,
    mediaStorage,
    library,
    pipelineService,
    audioEngine,
    logger,
    processor,
  };
}

async function enqueueSingleTrack(
  harness: Awaited<ReturnType<typeof createTestHarness>>,
  title = 'Snooze',
  artist = 'SZA',
) {
  return harness.pipelineService.createDownloadJob({
    userId: 1,
    defaultLibraryId: harness.library.id,
    request: {
      urlOrQuery: 'https://www.youtube.com/watch?v=good1234567',
      tracks: [
        {
          title,
          artist,
          album: 'SOS',
          duration: 202,
          youtubeUrl: 'https://www.youtube.com/watch?v=good1234567',
        },
      ],
    },
  });
}

async function seedExistingSong(
  harness: Awaited<ReturnType<typeof createTestHarness>>,
  instrumental: 'valid' | 'corrupt',
) {
  const artistDir = path.join(harness.libDir, 'SZA');
  await fs.mkdir(artistDir, { recursive: true });
  const originalPath = path.join(artistDir, 'Snooze.mp3');
  const instrumentalPath = path.join(artistDir, 'Snooze - Instrumental.mp3');
  await fs.copyFile(harness.samplePath, originalPath);
  if (instrumental === 'valid') {
    await fs.copyFile(harness.samplePath, instrumentalPath);
  } else {
    await fs.writeFile(instrumentalPath, Buffer.from('CORRUPT_SHORT_INST'));
  }
  const song = await harness.catalogService.importAudioFile(harness.library.id, originalPath, {
    title: 'Snooze',
    artist: 'SZA',
    album: 'SOS',
    duration: 202,
  });
  await harness.catalogRepo.updateSongPathsAndVersion(song.id, {
    instrumentalAudioPath: instrumentalPath,
  });
  return { song, originalPath, instrumentalPath };
}

describe('Targeted Pipeline Fix 1: Normal Download Integrity', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-dl-integrity-'));
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('1. Original download + Demucs instrumental generation succeed: activates both variants and marks track ready', async () => {
    const dir = path.join(tmpRoot, 'case-1-success');
    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      autoFetchLyrics: true,
      lyricsService: createSuccessfulLyricsService(dir),
    });
    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;

    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('ready');
    expect(jobState?.tracks[0].error).toBeNull();
    expect(jobState?.tracks[0].youtubeUrl).toBe('https://www.youtube.com/watch?v=good1234567');

    const songs = await h.catalogRepo.listSongs();
    expect(songs).toHaveLength(1);
    const song = songs[0];
    expect(song.mainAudioPath && fsSync.existsSync(song.mainAudioPath)).toBe(true);
    expect(song.instrumentalAudioPath && fsSync.existsSync(song.instrumentalAudioPath)).toBe(true);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.lrc'))).toBe(true);
    expect(h.mediaStorage.resolveActivePath(song.id, 'original')).toBeTruthy();
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeTruthy();

    const events = h.store.data.outboxEvents
      .filter((e) => e.aggregateId === trackId)
      .map((e) => e.eventType);
    expect(events).toEqual([
      'download.track.queued',
      'download.track.downloading',
      'download.track.processing',
      'media.track.ready',
    ]);
    expect(await fs.readdir(h.downloadsDir)).toHaveLength(0);
  });

  it('2. Demucs fails before catalogue registration: track fails without a partial library song', async () => {
    const dir = path.join(tmpRoot, 'case-2-demucs-fail');
    const failingEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ detail: 'Demucs CUDA OOM' }), { status: 500 });
    });

    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      autoFetchLyrics: true,
      lyricsService: createSuccessfulLyricsService(dir),
      audioEngine: failingEngine,
    });
    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;

    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('failed');
    expect(jobState?.tracks[0].error).toContain('Demucs CUDA OOM');

    expect(await h.catalogRepo.listSongs()).toHaveLength(0);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.mp3'))).toBe(true);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.lrc'))).toBe(false);
    expect(await fs.readdir(h.downloadsDir)).toHaveLength(0);

    const events = h.store.data.outboxEvents
      .filter((e) => e.aggregateId === trackId)
      .map((e) => e.eventType);
    expect(events).not.toContain('media.track.ready');
    expect(events.filter((t) => t === 'download.track.failed')).toHaveLength(1);
  });

  it('3. Demucs returns an invalid MP3: original remains available but no song or instrumental is registered', async () => {
    const dir = path.join(tmpRoot, 'case-3-invalid-mp3');
    const invalidMp3Engine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input, init) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      const outPath = String(body.output_instrumental_path);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      // Write non-MP3 garbage payload > 1024 bytes
      await fs.writeFile(outPath, Buffer.alloc(4096, 0x00));
      return new Response(
        JSON.stringify({ ok: true, instrumental_mp3_path: outPath }),
        { status: 200 },
      );
    });

    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      audioEngine: invalidMp3Engine,
    });
    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;

    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('failed');
    expect(jobState?.tracks[0].error).toMatch(/valid MP3 audio/i);

    expect(await h.catalogRepo.listSongs()).toHaveLength(0);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.mp3'))).toBe(true);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze - Instrumental.mp3'))).toBe(false);
    expect(await fs.readdir(h.downloadsDir)).toHaveLength(0);
  });

  it('4. Instrumental activation fails: track fails cleanly and rolls back partial activation artifacts', async () => {
    const dir = path.join(tmpRoot, 'case-4-activation-fail');
    const store = new InMemoryYimstaStore();
    const realMediaRepo = new InMemoryMediaAssetRepository(store);

    // Fail markAssetActivated strictly for instrumental variant AFTER pointer write
    const origMarkActivated = realMediaRepo.markAssetActivated.bind(realMediaRepo);
    vi.spyOn(realMediaRepo, 'markAssetActivated').mockImplementation(
      async (assetId, songId, variant, version) => {
        if (variant === 'instrumental') {
          throw new Error('Simulated DB failure during instrumental asset activation');
        }
        return origMarkActivated(assetId, songId, variant, version);
      },
    );

    const mediaStorage = new MediaAssetStorage(
      path.join(dir, 'media'),
      path.join(dir, 'staging'),
      realMediaRepo,
    );
    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      mediaRepo: realMediaRepo,
      mediaStorage,
    });
    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;

    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('failed');
    expect(jobState?.tracks[0].error).toContain('Simulated DB failure');

    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.instrumentalAudioPath).toBeNull();
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeNull();
    const instAssets = (await realMediaRepo.listAssetsBySong(song.id)).filter(
      (a) => a.variant === 'instrumental',
    );
    expect(instAssets.every((a) => a.state === 'failed')).toBe(true);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze - Instrumental.mp3'))).toBe(false);
    expect(await fs.readdir(h.stagingRoot)).toHaveLength(0);
    expect(await fs.readdir(h.downloadsDir)).toHaveLength(0);
  });

  it('5. Existing valid instrumental is reused and activated without invoking separation', async () => {
    const dir = path.join(tmpRoot, 'case-5-reuse-valid');
    const sepSpy = vi.fn(async () => new Response('{}', { status: 500 }));
    const spyEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, sepSpy);

    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      audioEngine: spyEngine,
    });
    const seeded = await seedExistingSong(h, 'valid');
    const instDest = seeded.instrumentalPath;

    const created = await enqueueSingleTrack(h);
    await h.processor.processTrackJob(created.tracks[0].id);

    expect(sepSpy).not.toHaveBeenCalled();
    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('ready');

    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.instrumentalAudioPath).toBe(instDest);
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeTruthy();
  });

  it('6. Existing corrupt instrumental is rejected and regenerated via Demucs', async () => {
    const dir = path.join(tmpRoot, 'case-6-corrupt-reuse-rejected');
    const sample = resolveSampleMp3();
    const sepCalls: string[] = [];
    const regenEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input, init) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      const outPath = String(body.output_instrumental_path);
      sepCalls.push(outPath);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.copyFile(sample, outPath);
      return new Response(JSON.stringify({ ok: true, instrumental_mp3_path: outPath }), {
        status: 200,
      });
    });

    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      audioEngine: regenEngine,
    });
    const seeded = await seedExistingSong(h, 'corrupt');
    const instDest = seeded.instrumentalPath;

    const created = await enqueueSingleTrack(h);
    await h.processor.processTrackJob(created.tracks[0].id);

    expect(sepCalls).toHaveLength(1);
    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('ready');

    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.instrumentalAudioPath).toBe(instDest);
    expect((await fs.stat(instDest)).size).toBeGreaterThan(1024);
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeTruthy();
  });

  it('7. autoSeparateInstrumental = false: completes track as ready with original only and never invokes audio engine', async () => {
    const dir = path.join(tmpRoot, 'case-7-disabled');
    const engineFetch = vi.fn(async () => new Response('{}', { status: 500 }));
    const engine = new AudioEngineClient('http://127.0.0.1:9999', 5000, engineFetch);

    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: false,
      audioEngine: engine,
    });

    const created = await enqueueSingleTrack(h);
    await h.processor.processTrackJob(created.tracks[0].id);

    expect(engineFetch).not.toHaveBeenCalled();
    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('ready');

    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.mainAudioPath && fsSync.existsSync(song.mainAudioPath)).toBe(true);
    expect(song.instrumentalAudioPath).toBeNull();
    expect(h.mediaStorage.resolveActivePath(song.id, 'original')).toBeTruthy();
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeNull();
  });

  it('8. Cancellation during separation keeps track cancelled and leaves no catalogue or library assets', async () => {
    const dir = path.join(tmpRoot, 'case-8-cancel-during-sep');
    const sample = resolveSampleMp3();
    let jobIdToCancel = '';
    let pipelineRepoRef: InMemoryPipelineRepository;

    const cancellingEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input, init) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      const outPath = String(body.output_instrumental_path);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.copyFile(sample, outPath);
      await pipelineRepoRef.cancelDownloadJob(jobIdToCancel);
      return new Response(JSON.stringify({ ok: true, instrumental_mp3_path: outPath }), {
        status: 200,
      });
    });

    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      autoFetchLyrics: true,
      lyricsService: createSuccessfulLyricsService(dir),
      audioEngine: cancellingEngine,
    });
    pipelineRepoRef = h.pipelineRepo;

    const created = await enqueueSingleTrack(h);
    jobIdToCancel = created.job.id;
    const trackId = created.tracks[0].id;

    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('cancelled');

    const events = h.store.data.outboxEvents
      .filter((e) => e.aggregateId === trackId)
      .map((e) => e.eventType);
    expect(events).not.toContain('media.track.ready');
    expect(events).not.toContain('download.track.failed');

    expect(await h.catalogRepo.listSongs()).toHaveLength(0);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.mp3'))).toBe(false);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze - Instrumental.mp3'))).toBe(false);
    expect(await fs.readdir(h.downloadsDir)).toHaveLength(0);
  });

  it('9 & 10. Failure cleans all temporary/partial instrumental files and never emits both ready and failed events', async () => {
    const dir = path.join(tmpRoot, 'case-9-10-cleanup-and-single-terminal-event');
    const partialFailEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input, init) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      const outPath = String(body.output_instrumental_path);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      // Write partial temp output before failing
      await fs.writeFile(outPath, Buffer.from('PARTIAL_STALLED_OUTPUT'));
      return new Response(
        JSON.stringify({ ok: false, error: 'FFmpeg muxing aborted' }),
        { status: 500 },
      );
    });

    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      audioEngine: partialFailEngine,
    });
    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;

    await h.processor.processTrackJob(trackId);

    // No temp or partial instrumental files remain
    expect(await fs.readdir(h.downloadsDir)).toHaveLength(0);
    expect(await fs.readdir(h.stagingRoot)).toHaveLength(0);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze - Instrumental.mp3'))).toBe(false);

    expect(await h.catalogRepo.listSongs()).toHaveLength(0);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.mp3'))).toBe(true);

    // Lifecycle transitions & single terminal event check
    const trackEvents = h.store.data.outboxEvents.filter((e) => e.aggregateId === trackId);
    expect(trackEvents.map((e) => e.eventType)).toEqual([
      'download.track.queued',
      'download.track.downloading',
      'download.track.processing',
      'download.track.failed',
    ]);
    expect(trackEvents.map((e) => e.aggregateVersion)).toEqual([1, 2, 3, 4]);
    expect(trackEvents.some((e) => e.eventType === 'media.track.ready')).toBe(false);
    expect(trackEvents.filter((e) => e.eventType === 'download.track.failed')).toHaveLength(1);
  });

  it('11. Fix 1.1: Generated instrumental catalogue update failure rolls back active pointer, media asset, song version, and library file', async () => {
    const dir = path.join(tmpRoot, 'case-11-generated-catalog-fail-rollback');
    const h = await createTestHarness(dir, { autoSeparateInstrumental: true });

    const stageSpy = vi.spyOn(h.mediaStorage, 'stageAndActivate');
    vi.spyOn(h.catalogRepo, 'updateSongPathsAndVersion').mockRejectedValue(
      new Error('Simulated DB error during catalogue update'),
    );

    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;
    await h.processor.processTrackJob(trackId);

    // Ensure instrumental stageAndActivate actually succeeded before the catalogue failure
    expect(stageSpy).toHaveBeenCalledTimes(2);
    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('failed');
    expect(jobState?.tracks[0].error).toContain('Simulated DB error during catalogue update');

    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.instrumentalAudioPath).toBeNull();
    expect(song.activeAssetVersion).toBe(1);
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeNull();

    const instPointer = path.join(h.mediaRoot, 'songs', String(song.id), 'instrumental', 'active.json');
    expect(fsSync.existsSync(instPointer)).toBe(false);

    const instAssets = (await h.mediaRepo.listAssetsBySong(song.id)).filter(
      (a) => a.variant === 'instrumental',
    );
    expect(instAssets).toHaveLength(1);
    expect(instAssets[0].state).toBe('failed');
    expect(fsSync.existsSync(path.join(h.mediaRoot, instAssets[0].relativePath))).toBe(false);

    // Library must not retain an unreferenced instrumental file from the failed attempt
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze - Instrumental.mp3'))).toBe(false);
    expect(await fs.readdir(h.downloadsDir)).toHaveLength(0);
    expect(await fs.readdir(h.stagingRoot)).toHaveLength(0);

    const trackEvents = h.store.data.outboxEvents.filter((e) => e.aggregateId === trackId);
    expect(trackEvents.map((e) => e.eventType)).toEqual([
      'download.track.queued',
      'download.track.downloading',
      'download.track.processing',
      'download.track.failed',
    ]);
    expect(trackEvents.map((e) => e.aggregateVersion)).toEqual([1, 2, 3, 4]);
  });

  it('12. Fix 1.1: Reused instrumental catalogue update failure rolls back activation without deleting pre-existing library file', async () => {
    const dir = path.join(tmpRoot, 'case-12-reused-catalog-fail-rollback');
    const h = await createTestHarness(dir, { autoSeparateInstrumental: true });

    const seeded = await seedExistingSong(h, 'valid');
    const instDest = seeded.instrumentalPath;

    vi.spyOn(h.catalogRepo, 'updateSongPathsAndVersion').mockRejectedValue(
      new Error('Simulated DB error on reused instrumental catalogue update'),
    );

    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;
    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('failed');
    expect(jobState?.tracks[0].error).toContain('Simulated DB error on reused instrumental');

    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.instrumentalAudioPath).toBe(instDest);
    expect(fsSync.existsSync(instDest)).toBe(true);
    expect(song.activeAssetVersion).toBe(1);
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeNull();
    expect(
      fsSync.existsSync(path.join(h.mediaRoot, 'songs', String(song.id), 'instrumental', 'active.json')),
    ).toBe(false);

    const instAssets = (await h.mediaRepo.listAssetsBySong(song.id)).filter(
      (a) => a.variant === 'instrumental',
    );
    expect(instAssets).toHaveLength(1);
    expect(instAssets[0].state).toBe('failed');

    // Pre-existing valid library file must not be deleted
    expect(fsSync.existsSync(instDest)).toBe(true);
  });

  it('13. Fix 1.1: Pre-existing working v1 instrumental asset, pointer, and file are preserved when v2 catalogue update fails', async () => {
    const dir = path.join(tmpRoot, 'case-13-preserve-prior-v1-on-rollback');
    const h = await createTestHarness(dir, { autoSeparateInstrumental: true });

    // First download succeeds and installs v1 original + v1 instrumental
    const first = await enqueueSingleTrack(h);
    await h.processor.processTrackJob(first.tracks[0].id);

    const songAfterV1 = (await h.catalogRepo.listSongs())[0];
    const v1ActivePath = h.mediaStorage.resolveActivePath(songAfterV1.id, 'instrumental');
    expect(v1ActivePath && fsSync.existsSync(v1ActivePath)).toBe(true);
    const instAssetsAfterV1 = (await h.mediaRepo.listAssetsBySong(songAfterV1.id)).filter(
      (a) => a.variant === 'instrumental',
    );
    expect(instAssetsAfterV1).toHaveLength(1);
    expect(instAssetsAfterV1[0].state).toBe('active');
    const instDest = path.join(h.libDir, 'SZA', 'Snooze - Instrumental.mp3');
    expect(songAfterV1.instrumentalAudioPath).toBe(instDest);

    // Second download activates instrumental v2 then fails in catalogue update
    vi.spyOn(h.catalogRepo, 'updateSongPathsAndVersion').mockRejectedValueOnce(
      new Error('Simulated v2 catalogue update failure'),
    );

    const second = await enqueueSingleTrack(h);
    await h.processor.processTrackJob(second.tracks[0].id);

    const secondState = await h.pipelineRepo.findDownloadJob(second.job.id);
    expect(secondState?.tracks[0].status).toBe('failed');

    // Prior v1 instrumental pointer, v1 active asset, v1 media file, and library file are preserved
    expect(h.mediaStorage.resolveActivePath(songAfterV1.id, 'instrumental')).toBe(v1ActivePath);
    expect(fsSync.existsSync(v1ActivePath!)).toBe(true);
    expect(fsSync.existsSync(instDest)).toBe(true);

    const songAfterRollback = await h.catalogRepo.findSongById(songAfterV1.id);
    expect(songAfterRollback?.instrumentalAudioPath).toBe(instDest);

    const instAssetsAfterRollback = (await h.mediaRepo.listAssetsBySong(songAfterV1.id))
      .filter((a) => a.variant === 'instrumental')
      .sort((a, b) => a.version - b.version);
    expect(instAssetsAfterRollback).toHaveLength(2);
    expect(instAssetsAfterRollback[0].state).toBe('active');
    expect(instAssetsAfterRollback[1].state).toBe('failed');
    expect(
      fsSync.existsSync(path.join(h.mediaRoot, instAssetsAfterRollback[1].relativePath)),
    ).toBe(false);
  });

  it('14. Fix 1.1: Ready-event persistence failure transitions track cleanly to failed at contiguous aggregateVersion', async () => {
    const dir = path.join(tmpRoot, 'case-14-ready-persistence-failure');
    const h = await createTestHarness(dir, { autoSeparateInstrumental: false });

    const origUpdate = h.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(h.pipelineRepo);
    vi.spyOn(h.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(async (params) => {
      if (params.status === 'ready') {
        throw new Error('Simulated outbox commit failure on media.track.ready');
      }
      return origUpdate(params);
    });

    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;
    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('failed');
    expect(jobState?.tracks[0].error).toContain('Simulated outbox commit failure on media.track.ready');

    const trackEvents = h.store.data.outboxEvents
      .filter((e) => e.aggregateId === trackId)
      .sort((a, b) => a.aggregateVersion - b.aggregateVersion);
    expect(trackEvents.map((e) => e.eventType)).toEqual([
      'download.track.queued',
      'download.track.downloading',
      'download.track.processing',
      'download.track.failed',
    ]);
    expect(trackEvents.map((e) => e.aggregateVersion)).toEqual([1, 2, 3, 4]);

    // Verify Outbox consumer processes all 4 events in order without version gap errors
    for (const ev of trackEvents) {
      const res = await h.store.runAtomicConsume('test-consumer', ev, async () => true);
      expect(res.status).toBe('applied');
    }
  });

  it('15. Fix 1.1: Notification failure after ready-event persistence keeps track ready with no duplicate terminal events', async () => {
    const dir = path.join(tmpRoot, 'case-15-notify-failure-after-ready-persist');
    const notifyOutbox = vi.fn(async () => {
      throw new Error('Redis publish failed');
    });
    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: false,
      notifyOutbox,
    });

    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;
    await h.processor.processTrackJob(trackId);

    expect(notifyOutbox).toHaveBeenCalled();
    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('ready');
    expect(jobState?.tracks[0].error).toBeNull();

    const trackEvents = h.store.data.outboxEvents
      .filter((e) => e.aggregateId === trackId)
      .sort((a, b) => a.aggregateVersion - b.aggregateVersion);
    expect(trackEvents.map((e) => e.eventType)).toEqual([
      'download.track.queued',
      'download.track.downloading',
      'download.track.processing',
      'media.track.ready',
    ]);
    expect(trackEvents.map((e) => e.aggregateVersion)).toEqual([1, 2, 3, 4]);
    expect(trackEvents.some((e) => e.eventType === 'download.track.failed')).toBe(false);
  });

  it('16. Lyrics provider failure does not prevent successful instrumental processing', async () => {
    const dir = path.join(tmpRoot, 'case-16-lyrics-provider-failure');
    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      autoFetchLyrics: true,
      lyricsService: createFailingLyricsService(dir),
    });
    const created = await enqueueSingleTrack(h);
    await h.processor.processTrackJob(created.tracks[0].id);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('ready');
    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.mainAudioPath && fsSync.existsSync(song.mainAudioPath)).toBe(true);
    expect(song.instrumentalAudioPath && fsSync.existsSync(song.instrumentalAudioPath)).toBe(true);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.lrc'))).toBe(false);
  });

  it('17. Lyrics and instrumental failures fail the track without registering partial library assets', async () => {
    const dir = path.join(tmpRoot, 'case-17-lyrics-and-instrumental-failure');
    const failingEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ detail: 'Demucs CUDA OOM' }), { status: 500 });
    });
    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      autoFetchLyrics: true,
      lyricsService: createFailingLyricsService(dir),
      audioEngine: failingEngine,
    });
    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;
    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('failed');
    expect(jobState?.tracks[0].error).toContain('Demucs CUDA OOM');
    expect(await h.catalogRepo.listSongs()).toHaveLength(0);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.mp3'))).toBe(true);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze - Instrumental.mp3'))).toBe(false);
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA', 'Snooze.lrc'))).toBe(false);
  });

  it('18. Fix A: Non-cancellation conflict at ready boundary logs diagnostic error, skips outbox notify, and does not misclassify as cancellation', async () => {
    const dir = path.join(tmpRoot, 'case-18-ready-non-cancel-conflict');
    const notifyOutbox = vi.fn(async () => {});
    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: false,
      notifyOutbox,
    });
    const infoSpy = vi.spyOn(h.logger, 'info');
    const errorSpy = vi.spyOn(h.logger, 'error');

    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;
    const origUpdate = h.pipelineRepo.updateDownloadTrackStatusWithOutbox.bind(h.pipelineRepo);
    vi.spyOn(h.pipelineRepo, 'updateDownloadTrackStatusWithOutbox').mockImplementation(
      async (params) => {
        if (params.status === 'ready') {
          await origUpdate({
            trackJobId: trackId,
            status: 'failed',
            error: 'external reaper failure',
            outboxEvent: {
              eventId: 'ev-case18-ext-fail',
              eventType: 'download.track.failed',
              aggregateType: 'download_track',
              aggregateId: trackId,
              aggregateVersion: 99,
              occurredAt: new Date().toISOString(),
              traceId: created.job.id,
              payload: { downloadJobId: created.job.id, trackJobId: trackId, reason: 'external' },
            },
          });
        }
        return origUpdate(params);
      },
    );

    await expect(h.processor.processTrackJob(trackId)).rejects.toThrow(/rejected \(conflict\)/);
    expect(
      infoSpy.mock.calls.some((call) => String(call[1] ?? '').includes('Cancelled track pipeline')),
    ).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
    expect(notifyOutbox).toHaveBeenCalledTimes(2);
    expect(await fs.readdir(h.downloadsDir)).toHaveLength(0);
  });
  it('19. fails a track when no credible YouTube match exists instead of downloading the first search result', async () => {
    const dir = path.join(tmpRoot, 'case-19-no-verified-youtube-match');
    const executor: TrackDownloadExecutor = {
      downloadAudio: vi.fn(async () => {
        throw new Error('Executor must not be called without a verified source');
      }),
    };
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          contents: {
            twoColumnSearchResultsRenderer: {
              primaryContents: {
                sectionListRenderer: { contents: [] },
              },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: false,
      executor,
      fetchFn,
    });
    const created = await h.pipelineService.createDownloadJob({
      userId: 1,
      defaultLibraryId: h.library.id,
      request: {
        tracks: [
          {
            title: 'Very Obscure Track',
            artist: 'Unheard Artist',
            duration: 180,
          },
        ],
      },
    });

    await h.processor.processTrackJob(created.tracks[0].id);
    const state = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(state?.tracks[0].status).toBe('failed');
    expect(state?.tracks[0].error).toContain('No credible matching official YouTube audio source');
    expect(executor.downloadAudio).not.toHaveBeenCalled();
  });

});
