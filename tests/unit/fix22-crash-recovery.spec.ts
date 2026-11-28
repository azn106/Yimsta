import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@yimsta/config';
import { InMemoryYimstaStore, type DbHandle } from '@yimsta/db';
import {
  CatalogService,
  InMemoryCatalogRepository,
  InMemoryMediaAssetRepository,
  InMemoryPipelineRepository,
  LyricsService,
  MediaAssetStorage,
  MediaRollbackError,
  PgMediaAssetRepository,
  PgPipelineRepository,
  PipelineService,
  StaleReplacementError,
} from '@yimsta/domain';
import { AudioEngineClient } from '../../apps/worker/src/audio-engine-client.js';
import {
  TrackPipelineProcessor,
  type TrackDownloadExecutor,
} from '../../apps/worker/src/download-processor.js';

function resolveRealSampleMp3(): string {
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

async function createCrashHarness(baseDir: string, options?: {
  notifyReplacement?: (job: any) => Promise<void> | void;
  failingLyrics?: boolean;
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

  const samplePath = resolveRealSampleMp3();
  const store = new InMemoryYimstaStore();
  const catalogRepo = new InMemoryCatalogRepository(store);
  const mediaRepo = new InMemoryMediaAssetRepository(store);
  const pipelineRepo = new InMemoryPipelineRepository(store);
  const catalogService = new CatalogService(catalogRepo, artworkDir);
  const mediaStorage = new MediaAssetStorage(mediaRoot, stagingRoot, mediaRepo);
  const library = await catalogRepo.createLibrary('Crash Recovery Lib', libDir);

  const mainPath = path.join(libDir, 'SZA - Snooze.mp3');
  const instPath = path.join(libDir, 'SZA - Snooze (Instrumental).mp3');
  await fs.copyFile(samplePath, mainPath);
  await fs.copyFile(samplePath, instPath);

  const artist = await catalogRepo.getOrCreateArtist('SZA');
  const song = await catalogRepo.upsertSongFromScan({
    libraryId: library.id,
    primaryArtistId: artist.id,
    artistIds: [artist.id],
    albumId: null,
    title: 'Snooze',
    normalizedTitle: 'snooze',
    audioPath: mainPath,
    isInstrumental: false,
    duration: 202,
    fileSize: (await fs.stat(mainPath)).size,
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

  const lyricsService = new LyricsService([], path.join(baseDir, 'mxm.tok'));
  if (options?.failingLyrics) {
    vi.spyOn(lyricsService, 'runProviderCascade').mockRejectedValue(
      new Error('Lyrics upstream HTTP 503'),
    );
  }

  const audioEngine = new AudioEngineClient(
    'http://127.0.0.1:9999',
    5000,
    async (input, init) => {
      if (String(input).endsWith('/health')) {
        return new Response(JSON.stringify({ ok: true, cuda_available: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      const outPath = String(body.output_instrumental_path);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.copyFile(samplePath, outPath);
      return new Response(JSON.stringify({ ok: true, instrumental_mp3_path: outPath }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  );

  const executor: TrackDownloadExecutor = {
    async downloadAudio({ targetAudioPath }) {
      await fs.mkdir(path.dirname(targetAudioPath), { recursive: true });
      await fs.copyFile(samplePath, targetAudioPath);
    },
  };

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
    lyricsService,
    audioEngine,
    executor,
    downloadsDir,
    defaultLibraryId: library.id,
    logger: createLogger({ service: 'fix22-test', level: 'error' }),
    previewMode: false,
    notifyReplacement: options?.notifyReplacement,
  });

  return {
    libDir,
    mediaRoot,
    stagingRoot,
    downloadsDir,
    samplePath,
    mainPath,
    instPath,
    store,
    catalogRepo,
    mediaRepo,
    pipelineRepo,
    mediaStorage,
    pipelineService,
    processor,
    songId: song.id,
    v1Orig,
    v1Inst,
  };
}

describe('Fix 2.2: Complete Replacement Crash-Recovery Integrity', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-fix22-'));
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('1. Durable activation intent is recorded in journal BEFORE changing filesystem pointer', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-1-intent-before-pointer'));
    const pointerPath = path.join(h.mediaRoot, 'songs', String(h.songId), 'original', 'active.json');
    let pointerVersionWhenIntentRecorded: number | null = null;

    const origRecordIntent = h.mediaRepo.recordActivationIntent.bind(h.mediaRepo);
    vi.spyOn(h.mediaRepo, 'recordActivationIntent').mockImplementation(async (params) => {
      const ptr = JSON.parse(await fs.readFile(pointerPath, 'utf8'));
      pointerVersionWhenIntentRecorded = ptr.version;
      return origRecordIntent(params);
    });

    const v2Orig = await h.mediaStorage.stageAndActivate({
      songId: h.songId,
      variant: 'original',
      sourceFilePath: h.mainPath,
      replacementJobId: 'rep-intent-order',
      deferPgCommit: true,
    });

    expect(pointerVersionWhenIntentRecorded).toBe(1);
    const journal = await h.mediaRepo.getJournal(v2Orig.journalId!);
    expect(journal).toMatchObject({
      songId: h.songId,
      replacementJobId: 'rep-intent-order',
      variant: 'original',
      previousAssetId: h.v1Orig.asset.id,
      previousVersion: 1,
      proposedAssetId: v2Orig.asset.id,
      proposedVersion: 2,
      fsActivated: true,
      pgCommitted: false,
      status: 'fs_activated',
    });
  });

  it('2. Crash after FS pointer swap BEFORE PG commit: reconcileOnStartup repairs FS pointer back to v1, fails v2, cleans v2 file, closes journal, and fails interrupted job', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-2-crash-fs-before-pg'));
    const repJob = await h.pipelineService.scheduleReplacement(h.songId, {
      youtubeUrl: 'https://www.youtube.com/watch?v=crashBfrPg1',
      reSeparateInstrumental: false,
      refetchLyrics: false,
    });
    await h.pipelineRepo.updateReplacementJob(repJob.id, { status: 'finalising', progress: 85 });

    // Simulate crash right after FS activation (before PG commit)
    const v2Orig = await h.mediaStorage.stageAndActivate({
      songId: h.songId,
      variant: 'original',
      sourceFilePath: h.mainPath,
      replacementJobId: repJob.id,
      previousAudioPath: h.mainPath,
      deferPgCommit: true,
    });
    // Also simulate partial songs table update before crash
    await h.catalogRepo.updateSongPathsAndVersion(h.songId, {
      mainAudioPath: path.join(h.libDir, 'SZA - Snooze (partial).mp3'),
    });

    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(v2Orig.activePath);

    const jobRecon = await h.processor.reconcileInterruptedJobsOnStartup();
    expect(jobRecon.reconciledReplacements).toBe(1);

    // FS pointer restored to v1, v2 marked failed & unreferenced v2 file deleted, v1 preserved
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(h.v1Orig.activePath);
    expect(fsSync.existsSync(h.v1Orig.activePath)).toBe(true);
    expect(fsSync.existsSync(v2Orig.activePath)).toBe(false);

    const assets = await h.mediaRepo.listAssetsBySong(h.songId);
    expect(assets.find((a) => a.id === h.v1Orig.asset.id)?.state).toBe('active');
    expect(assets.find((a) => a.id === v2Orig.asset.id)?.state).toBe('failed');

    const songAfter = (await h.catalogRepo.findSongById(h.songId))!;
    expect(songAfter.mainAudioPath).toBe(h.mainPath);
    expect(songAfter.activeAssetVersion).toBe(1);

    const journalAfter = await h.mediaRepo.getJournal(v2Orig.journalId!);
    expect(journalAfter?.status).toBe('recovered');
    expect(journalAfter?.recoveryCompleted).toBe(true);
    expect(journalAfter?.recoveryRequired).toBe(false);

    const repAfter = await h.pipelineRepo.findReplacementJob(repJob.id);
    expect(repAfter?.status).toBe('failed');
  });

  it('3. Crash AFTER PG commit before job completion/pointer alignment: startup reconciliation converges FS to v2 and marks interrupted job completed', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-3-crash-after-pg-commit'));
    const repJob = await h.pipelineService.scheduleReplacement(h.songId, {
      youtubeUrl: 'https://www.youtube.com/watch?v=crashAftPg1',
      reSeparateInstrumental: false,
      refetchLyrics: false,
    });
    await h.pipelineRepo.updateReplacementJob(repJob.id, { status: 'finalising', progress: 85 });

    const v2Orig = await h.mediaStorage.stageAndActivate({
      songId: h.songId,
      variant: 'original',
      sourceFilePath: h.mainPath,
      replacementJobId: repJob.id,
      previousAudioPath: h.mainPath,
      deferPgCommit: true,
    });
    await h.mediaStorage.commitActivation({
      songId: h.songId,
      activations: [v2Orig],
      expectedPreviousVersion: 1,
      songUpdate: {
        mainAudioPath: h.mainPath,
        activeAssetVersion: 2,
      },
    });
    // Simulate unresolved journal & stale pointer left on disk at moment of crash
    await h.mediaRepo.updateJournal(v2Orig.journalId!, {
      status: 'pg_committed',
      recoveryRequired: true,
      recoveryCompleted: false,
    });
    await fs.writeFile(v2Orig.pointerPath, h.v1Orig.previousPointerContent ?? '{}', 'utf8');

    const recon = await h.processor.reconcileInterruptedJobsOnStartup();
    expect(recon.reconciledReplacements).toBe(1);

    // FS converged to committed v2, never reverted!
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(v2Orig.activePath);
    const repAfter = await h.pipelineRepo.findReplacementJob(repJob.id);
    expect(repAfter?.status).toBe('completed');
    expect(repAfter?.postCommitError).toContain('Worker restarted');
    const jAfter = await h.mediaRepo.getJournal(v2Orig.journalId!);
    expect(jAfter?.status).toBe('recovered');
    expect(jAfter?.pgCommitted).toBe(true);
  });

  it('4. rollbackActivation DB failure stops BEFORE mutating FS pointer or deleting files and records rollback_failed journal', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-4-pg-rollback-fail'));
    const v2Orig = await h.mediaStorage.stageAndActivate({
      songId: h.songId,
      variant: 'original',
      sourceFilePath: h.mainPath,
      replacementJobId: 'rep-pg-rb-fail',
      deferPgCommit: true,
    });

    vi.spyOn(h.mediaRepo, 'deactivateAndRestoreAsset').mockRejectedValueOnce(
      new Error('PG deadlock during rollback'),
    );

    await expect(
      h.mediaStorage.rollbackActivation(v2Orig, {
        previousSongActiveVersion: 1,
        failureReason: 'Catalog failure',
      }),
    ).rejects.toThrow(MediaRollbackError);

    // FS pointer must NOT be downgraded while PG state is unresolved; v2 file and v1 file must both still exist
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(v2Orig.activePath);
    expect(fsSync.existsSync(v2Orig.activePath)).toBe(true);
    expect(fsSync.existsSync(h.v1Orig.activePath)).toBe(true);

    const j = await h.mediaRepo.getJournal(v2Orig.journalId!);
    expect(j?.status).toBe('rollback_failed');
    expect(j?.recoveryRequired).toBe(true);
    expect(j?.recoveryCompleted).toBe(false);
    expect(j?.failureReason).toBe('Catalog failure');
    expect(j?.rollbackError).toContain('PG deadlock during rollback');

    // Startup reconciliation subsequently resolves the rollback failure cleanly
    const recon = await h.mediaStorage.reconcileOnStartup();
    expect(recon.rollbackFailuresResolved).toBe(1);
    expect(recon.recoveredJournals).toBe(1);
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(h.v1Orig.activePath);
    expect(fsSync.existsSync(v2Orig.activePath)).toBe(false);
  });

  it('5. rollbackActivation refuses to revert already-committed replacement assets', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-5-refuse-committed-rollback'));
    const v2Orig = await h.mediaStorage.stageAndActivate({
      songId: h.songId,
      variant: 'original',
      sourceFilePath: h.mainPath,
      replacementJobId: 'rep-committed',
      deferPgCommit: true,
    });
    await h.mediaStorage.commitActivation({
      songId: h.songId,
      activations: [v2Orig],
      expectedPreviousVersion: 1,
      songUpdate: { mainAudioPath: h.mainPath, activeAssetVersion: 2 },
    });

    await expect(
      h.mediaStorage.rollbackActivation(v2Orig, { previousSongActiveVersion: 1 }),
    ).rejects.toThrow(MediaRollbackError);

    // Asset, pointer, and journal remain committed
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(v2Orig.activePath);
    const active = (await h.mediaRepo.listAssetsBySong(h.songId)).find(
      (a) => a.variant === 'original' && a.state === 'active',
    );
    expect(active?.id).toBe(v2Orig.asset.id);
  });

  it('6. Replace Audio commitActivation failure rolls back both original and instrumental and preserves v1', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-6-replace-audio-commit-fail'));
    vi.spyOn(h.mediaRepo, 'commitReplacementActivations').mockRejectedValueOnce(
      new Error('PG commitActivation failure'),
    );

    const job = await h.pipelineService.scheduleReplacement(h.songId, {
      youtubeUrl: 'https://www.youtube.com/watch?v=commitFail1',
      reSeparateInstrumental: true,
      refetchLyrics: false,
    });
    await h.processor.processReplaceAudioJob(job.id);

    const jobAfter = await h.pipelineRepo.findReplacementJob(job.id);
    expect(jobAfter?.status).toBe('failed');
    expect(jobAfter?.error).toContain('PG commitActivation failure');
    expect(jobAfter?.rollbackError).toBeNull();

    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(h.v1Orig.activePath);
    expect(h.mediaStorage.resolveActivePath(h.songId, 'instrumental')).toBe(h.v1Inst.activePath);
    const song = (await h.catalogRepo.findSongById(h.songId))!;
    expect(song.activeAssetVersion).toBe(1);
    expect(song.mainAudioPath).toBe(h.mainPath);
    expect(song.instrumentalAudioPath).toBe(h.instPath);
  });

  it('7. Replace Audio post-commit failures (verified-source, lyrics, notification, job completion) NEVER trigger rollback', async () => {
    const notifyReplacement = vi.fn(async () => {
      throw new Error('Redis notify failed');
    });
    const h = await createCrashHarness(path.join(tmpRoot, 'case-7-audio-post-commit-fails'), {
      failingLyrics: true,
      notifyReplacement,
    });

    vi.spyOn(h.pipelineRepo, 'upsertSongVerifiedSource').mockRejectedValueOnce(
      new Error('Verified source DB timeout'),
    );
    const origUpdJob = h.pipelineRepo.updateReplacementJob.bind(h.pipelineRepo);
    let completionAttempts = 0;
    vi.spyOn(h.pipelineRepo, 'updateReplacementJob').mockImplementation(async (id, patch) => {
      if (patch.status === 'completed') {
        completionAttempts++;
        throw new Error('Replacement job completion row update failed');
      }
      return origUpdJob(id, patch);
    });

    const rollbackSpy = vi.spyOn(h.mediaStorage, 'rollbackActivation');
    const job = await h.pipelineService.scheduleReplacement(h.songId, {
      youtubeUrl: 'https://www.youtube.com/watch?v=postCmtOk11',
      reSeparateInstrumental: true,
      refetchLyrics: true,
    });
    await h.processor.processReplaceAudioJob(job.id);

    expect(completionAttempts).toBe(1);
    expect(rollbackSpy).not.toHaveBeenCalled();

    // Media v2 remains committed & active in DB and filesystem
    const song = (await h.catalogRepo.findSongById(h.songId))!;
    expect(song.activeAssetVersion).toBe(2);
    const activeOrig = (await h.mediaRepo.listAssetsBySong(h.songId)).find(
      (a) => a.variant === 'original' && a.state === 'active',
    );
    expect(activeOrig?.version).toBe(2);
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toMatch(/[\\/]v2[\\/]/);
    expect(h.mediaStorage.resolveActivePath(h.songId, 'instrumental')).toMatch(/[\\/]v2[\\/]/);

    // Post-commit errors recorded durably on journal
    const journals = await h.mediaRepo.listJournals({ replacementJobId: job.id });
    expect(journals.length).toBe(2);
    for (const j of journals) {
      expect(j.pgCommitted).toBe(true);
      expect(j.status).toBe('committed');
      expect(j.postCommitError).toContain('verified-source');
      expect(j.postCommitError).toContain('lyrics');
      expect(j.postCommitError).toContain('notify');
      expect(j.postCommitError).toContain('job-completion');
    }
  });

  it('8. Replace Instrumental post-commit failures NEVER roll back committed instrumental or alter original audio', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-8-inst-post-commit-fails'), {
      failingLyrics: true,
      notifyReplacement: async () => {
        throw new Error('SSE notify error');
      },
    });
    const rollbackSpy = vi.spyOn(h.mediaStorage, 'rollbackActivation');

    const job = await h.pipelineService.scheduleInstrumentalReplacement(h.songId, {
      refetchLyrics: true,
    });
    await h.processor.processReplaceInstrumentalJob(job.id);

    expect(rollbackSpy).not.toHaveBeenCalled();
    const jobAfter = await h.pipelineRepo.findReplacementJob(job.id);
    expect(jobAfter?.status).toBe('completed');
    expect(jobAfter?.postCommitError).toContain('lyrics');
    expect(jobAfter?.postCommitError).toContain('notify');

    // Original stays v1, instrumental committed at v2
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(h.v1Orig.activePath);
    expect(h.mediaStorage.resolveActivePath(h.songId, 'instrumental')).toMatch(/[\\/]v2[\\/]/);
  });

  it('9. Replace Instrumental pre-commit failure rolls back only instrumental and leaves original intact', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-9-inst-pre-commit-fail'));
    vi.spyOn(h.mediaRepo, 'commitReplacementActivations').mockRejectedValueOnce(
      new Error('Inst PG commit failure'),
    );

    const job = await h.pipelineService.scheduleInstrumentalReplacement(h.songId, {
      refetchLyrics: false,
    });
    await h.processor.processReplaceInstrumentalJob(job.id);

    const jobAfter = await h.pipelineRepo.findReplacementJob(job.id);
    expect(jobAfter?.status).toBe('failed');
    expect(jobAfter?.error).toContain('Inst PG commit failure');

    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(h.v1Orig.activePath);
    expect(h.mediaStorage.resolveActivePath(h.songId, 'instrumental')).toBe(h.v1Inst.activePath);
    expect((await h.catalogRepo.findSongById(h.songId))?.activeAssetVersion).toBe(1);
  });

  it('10. When compensating rollback itself fails, original error is preserved, rollbackError is recorded separately, and backup directory is preserved', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-10-rollback-failure-preserves-backups'));

    vi.spyOn(h.mediaRepo, 'commitReplacementActivations').mockRejectedValueOnce(
      new Error('Primary commit failure reason'),
    );
    vi.spyOn(h.mediaRepo, 'deactivateAndRestoreAsset').mockRejectedValueOnce(
      new Error('Secondary rollback DB outage'),
    );

    const job = await h.pipelineService.scheduleReplacement(h.songId, {
      youtubeUrl: 'https://www.youtube.com/watch?v=rbFailBak11',
      reSeparateInstrumental: false,
      refetchLyrics: false,
    });
    await h.processor.processReplaceAudioJob(job.id);

    const jobAfter = await h.pipelineRepo.findReplacementJob(job.id);
    expect(jobAfter?.status).toBe('failed');
    expect(jobAfter?.error).toBe('Primary commit failure reason');
    expect(jobAfter?.rollbackError).toContain('Secondary rollback DB outage');

    // Backups & previous valid asset version remain preserved while recovery is unresolved
    const dlEntries = await fs.readdir(h.downloadsDir);
    const bakDirs = dlEntries.filter((e) => e.startsWith('tmp_bak_'));
    expect(bakDirs.length).toBeGreaterThanOrEqual(1);
    expect(fsSync.existsSync(h.v1Orig.activePath)).toBe(true);

    // Running startup reconciliation now resolves the unresolved journal
    const recon = await h.processor.reconcileInterruptedJobsOnStartup();
    expect(recon).toBeDefined();
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(h.v1Orig.activePath);
  });

  it('11 & 12 & 13. Startup reconciliation is idempotent and concurrency-safe under simultaneous calls', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-11-13-concurrent-idempotent-recon'));

    // Seed two stranded assets and a pending FS-only journal
    const v2 = await h.mediaStorage.stageAndActivate({
      songId: h.songId,
      variant: 'original',
      sourceFilePath: h.mainPath,
      replacementJobId: 'rep-concurrent-recon',
      deferPgCommit: true,
    });
    const abandonedStage = path.join(h.stagingRoot, 'abandoned_stage_dir');
    await fs.mkdir(abandonedStage, { recursive: true });
    await fs.writeFile(path.join(abandonedStage, 'partial.mp3'), 'partial');

    const lockCalls: number[] = [];
    const origWithLock = h.mediaRepo.withRecoveryLock.bind(h.mediaRepo);
    vi.spyOn(h.mediaRepo, 'withRecoveryLock').mockImplementation(async (fn) => {
      lockCalls.push(Date.now());
      return origWithLock(fn);
    });

    const [r1, r2] = await Promise.all([
      h.mediaStorage.reconcileOnStartup(),
      h.mediaStorage.reconcileOnStartup(),
    ]);

    expect(lockCalls).toHaveLength(2);
    expect(r1.recoveredJournals + r2.recoveredJournals).toBe(1);
    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(h.v1Orig.activePath);
    expect(fsSync.existsSync(v2.activePath)).toBe(false);
    expect(fsSync.existsSync(abandonedStage)).toBe(false);

    // Repeat call is a clean no-op
    const r3 = await h.mediaStorage.reconcileOnStartup();
    expect(r3).toEqual({
      removedStagingEntries: 0,
      repairedPointers: 0,
      markedFailedAssets: 0,
      corruptedAssets: 0,
      recoveredJournals: 0,
      rollbackFailuresResolved: 0,
    });
  });

  it('14. Stale/superseded replacement throws StaleReplacementError and does NOT downgrade newer committed asset', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-14-stale-protection'));

    // Staged replacement based on v1
    const staleV2 = await h.mediaStorage.stageAndActivate({
      songId: h.songId,
      variant: 'original',
      sourceFilePath: h.mainPath,
      replacementJobId: 'rep-stale',
      deferPgCommit: true,
    });

    // Meanwhile a newer replacement v3 is committed
    const newerV3 = await h.mediaStorage.stageAndActivate({
      songId: h.songId,
      variant: 'original',
      sourceFilePath: h.mainPath,
      replacementJobId: 'rep-newer',
      deferPgCommit: true,
    });
    await h.mediaStorage.commitActivation({
      songId: h.songId,
      activations: [newerV3],
      expectedPreviousVersion: 1,
      songUpdate: { mainAudioPath: h.mainPath, activeAssetVersion: newerV3.asset.version },
    });

    // Attempting to commit stale v2 against expectedPreviousVersion=1 rejects with StaleReplacementError
    await expect(
      h.mediaStorage.commitActivation({
        songId: h.songId,
        activations: [staleV2],
        expectedPreviousVersion: 1,
      }),
    ).rejects.toThrow(StaleReplacementError);

    // Rolling back staleV2 fails only staleV2 and aligns pointer with committed newerV3 (NOT v1!)
    await h.mediaStorage.rollbackActivation(staleV2, {
      previousSongActiveVersion: 1,
      failureReason: 'Stale replacement',
    });

    expect(h.mediaStorage.resolveActivePath(h.songId, 'original')).toBe(newerV3.activePath);
    const assets = await h.mediaRepo.listAssetsBySong(h.songId);
    expect(assets.find((a) => a.id === newerV3.asset.id)?.state).toBe('active');
    expect(assets.find((a) => a.id === staleV2.asset.id)?.state).toBe('failed');
  });

  it('15. PostgreSQL migration SQL and PgMediaAssetRepository/PgPipelineRepository issue expected SQL, advisory locks, and columns (mock DbHandle)', async () => {
    const sqlPath = path.resolve(process.cwd(), 'packages/db/migrations/0000_initial.sql');
    const migrationSql = await fs.readFile(sqlPath, 'utf8');
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS media_activation_journals');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS rollback_error TEXT');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS post_commit_error TEXT');

    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const fakeClient = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        if (sql.includes('FROM songs WHERE id = $1')) {
          return {
            rows: [{ id: 1, active_asset_version: 1, main_audio_path: '/a.mp3', instrumental_audio_path: '/b.mp3' }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
    };
    const fakeDb: DbHandle = {
      pool: {} as any,
      db: {} as any,
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        if (sql.includes('INSERT INTO replacement_jobs') || sql.includes('UPDATE replacement_jobs')) {
          return {
            rows: [
              {
                id: 'rep-sql-1',
                song_id: 1,
                type: 'replace_audio',
                youtube_url: 'https://www.youtube.com/watch?v=sql12345678',
                re_separate_instrumental: true,
                refetch_lyrics: false,
                status: 'failed',
                progress: 0,
                message: 'err',
                error: 'orig err',
                rollback_error: 'rb err',
                post_commit_error: null,
                created_at: new Date(),
                updated_at: new Date(),
              },
            ],
            rowCount: 1,
          } as any;
        }
        return { rows: [], rowCount: 1 } as any;
      },
      async ping() {
        return true;
      },
      async withTransaction(fn) {
        return fn({} as any, fakeClient as any);
      },
      async close() {},
    };

    const pgMedia = new PgMediaAssetRepository(fakeDb);
    await pgMedia.recordActivationIntent({
      assetId: 'asset-2',
      songId: 1,
      variant: 'original',
      version: 2,
      replacementJobId: 'rep-sql-1',
      journal: {
        id: 'jrnl-1',
        songId: 1,
        replacementJobId: 'rep-sql-1',
        variant: 'original',
        previousAssetId: 'asset-1',
        previousVersion: 1,
        previousAudioPath: '/a.mp3',
        proposedAssetId: 'asset-2',
        proposedVersion: 2,
        fsActivated: false,
        pgCommitted: false,
        status: 'intent',
        recoveryRequired: true,
        recoveryCompleted: false,
        failureReason: null,
        rollbackError: null,
        postCommitError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await pgMedia.commitReplacementActivations({
      songId: 1,
      activations: [{ assetId: 'asset-2', variant: 'original', version: 2, journalId: 'jrnl-1' }],
      expectedPreviousVersion: 1,
      songUpdate: { mainAudioPath: '/new.mp3', activeAssetVersion: 2 },
    });
    await pgMedia.withRecoveryLock(async () => 'locked');

    const pgPipeline = new PgPipelineRepository(fakeDb);
    const updatedJob = await pgPipeline.updateReplacementJob('rep-sql-1', {
      status: 'failed',
      error: 'orig err',
      rollbackError: 'rb err',
    });
    expect(updatedJob?.rollbackError).toBe('rb err');
    expect(updatedJob?.error).toBe('orig err');

    expect(queries.some((q) => q.sql.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO media_activation_journals'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('UPDATE media_activation_journals SET pg_committed = TRUE'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('rollback_error = CASE WHEN'))).toBe(true);
  });

  it('14. Fails closed when unresolved-journal inspection fails and preserves recovery backups', async () => {
    const h = await createCrashHarness(path.join(tmpRoot, 'case-14-journal-read-failure'));
    const backupDir = path.join(h.downloadsDir, 'tmp_bak_preserve_on_journal_error');
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(path.join(backupDir, 'original.mp3'), Buffer.from('recovery-backup'));

    vi.spyOn(h.mediaStorage, 'hasUnresolvedJournals').mockRejectedValue(
      new Error('journal database unavailable'),
    );

    await expect(h.processor.reconcileInterruptedJobsOnStartup()).rejects.toThrow(
      'journal database unavailable',
    );
    expect(fsSync.existsSync(path.join(backupDir, 'original.mp3'))).toBe(true);
  });

});
