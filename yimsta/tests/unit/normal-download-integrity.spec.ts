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

async function createTestHarness(baseDir: string, options?: {
  autoSeparateInstrumental?: boolean;
  audioEngine?: AudioEngineClient;
  mediaStorage?: MediaAssetStorage;
  mediaRepo?: InMemoryMediaAssetRepository;
  executor?: TrackDownloadExecutor;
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
    autoFetchLyrics: false,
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
  const lyricsService = new LyricsService([], path.join(baseDir, 'mxm.txt'));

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
    logger: createLogger({ service: 'normal-download-test', level: 'error' }),
    previewMode: false,
  });

  return {
    libDir,
    mediaRoot,
    stagingRoot,
    downloadsDir,
    samplePath,
    store,
    catalogRepo,
    mediaRepo,
    pipelineRepo,
    mediaStorage,
    library,
    pipelineService,
    audioEngine,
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
    const h = await createTestHarness(dir, { autoSeparateInstrumental: true });
    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;

    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('ready');
    expect(jobState?.tracks[0].error).toBeNull();

    const songs = await h.catalogRepo.listSongs();
    expect(songs).toHaveLength(1);
    const song = songs[0];
    expect(song.mainAudioPath && fsSync.existsSync(song.mainAudioPath)).toBe(true);
    expect(song.instrumentalAudioPath && fsSync.existsSync(song.instrumentalAudioPath)).toBe(true);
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

  it('2. Original succeeds but Demucs fails: track becomes failed (never ready), original recording preserved, no false instrumental', async () => {
    const dir = path.join(tmpRoot, 'case-2-demucs-fail');
    const failingEngine = new AudioEngineClient('http://127.0.0.1:9999', 5000, async (input) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ detail: 'Demucs CUDA OOM' }), { status: 500 });
    });

    const h = await createTestHarness(dir, {
      autoSeparateInstrumental: true,
      audioEngine: failingEngine,
    });
    const created = await enqueueSingleTrack(h);
    const trackId = created.tracks[0].id;

    await h.processor.processTrackJob(trackId);

    const jobState = await h.pipelineRepo.findDownloadJob(created.job.id);
    expect(jobState?.tracks[0].status).toBe('failed');
    expect(jobState?.tracks[0].error).toContain('Demucs CUDA OOM');

    const songs = await h.catalogRepo.listSongs();
    expect(songs).toHaveLength(1);
    const song = songs[0];
    expect(song.mainAudioPath && fsSync.existsSync(song.mainAudioPath)).toBe(true);
    expect(song.instrumentalAudioPath).toBeNull();
    expect(h.mediaStorage.resolveActivePath(song.id, 'original')).toBeTruthy();
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeNull();

    const events = h.store.data.outboxEvents
      .filter((e) => e.aggregateId === trackId)
      .map((e) => e.eventType);
    expect(events).not.toContain('media.track.ready');
    expect(events.filter((t) => t === 'download.track.failed')).toHaveLength(1);
  });

  it('3. Demucs returns an invalid or empty MP3: track fails and leaves no invalid instrumental', async () => {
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

    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.instrumentalAudioPath).toBeNull();
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeNull();
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA - Snooze (Instrumental).mp3'))).toBe(false);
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
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA - Snooze (Instrumental).mp3'))).toBe(false);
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
    const instDest = path.join(h.libDir, 'SZA - Snooze (Instrumental).mp3');
    await fs.copyFile(h.samplePath, instDest);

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
    const instDest = path.join(h.libDir, 'SZA - Snooze (Instrumental).mp3');
    await fs.writeFile(instDest, Buffer.from('CORRUPT_SHORT_INST'));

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

  it('8. Cancellation during separation keeps track cancelled without emitting ready or failed', async () => {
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

    const song = (await h.catalogRepo.listSongs())[0];
    expect(song.instrumentalAudioPath).toBeNull();
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeNull();
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA - Snooze (Instrumental).mp3'))).toBe(false);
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
    expect(fsSync.existsSync(path.join(h.libDir, 'SZA - Snooze (Instrumental).mp3'))).toBe(false);

    const song = (await h.catalogRepo.listSongs())[0];
    expect(h.mediaStorage.resolveActivePath(song.id, 'instrumental')).toBeNull();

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
});
