import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertPreviewModeSafety, loadConfig, redactSensitiveUrl } from '@yimsta/config';
import {
  calculateWordProgress,
  computeWordIntervals,
  parseLrc,
  validateAndCanonicalizeYouTubeUrl,
  validateSpotifyUrl,
} from '@yimsta/shared';
import {
  CoordinationUnavailableError,
  DeadLetterConsistencyError,
  InMemoryYimstaStore,
  OutOfOrderEventError,
  OutboxDispatcher,
  createOutboxEnvelope,
} from '@yimsta/db';
import {
  AuthService,
  CatalogService,
  DomainAuthError,
  InMemoryCatalogRepository,
  InMemoryMediaAssetRepository,
  InMemoryPipelineRepository,
  InMemorySessionRepository,
  InMemoryUserRepository,
  LyricsService,
  MediaAssetStorage,
  MediaVerificationError,
  ResilientRoomCoordinator,
  SessionCoordinatorService,
  SessionDomainError,
  type RedisLikeClient,
} from '@yimsta/domain';
import { createYimstaContext } from '../../apps/api/src/runtime/yimsta-context.js';
import { AudioEngineClient } from '../../apps/worker/src/audio-engine-client.js';
import { TrackPipelineProcessor } from '../../apps/worker/src/download-processor.js';
import { withGlobalGpuLock } from '../../apps/worker/src/gpu-lock.js';

describe('Architecture V1.0 Unit Invariants', () => {
  it('parses LRC & eLRC and computes word-level karaoke progress accurately', () => {
    const eLrc = `[00:01.00]<00:01.00>Hello <00:02.00>world`;
    const lines = parseLrc(eLrc, 'elrc');
    expect(lines).toHaveLength(1);
    expect(lines[0].words).toHaveLength(2);

    const intervals = computeWordIntervals(lines[0].words!);
    expect(intervals[0].start).toBeCloseTo(1, 2);
    expect(intervals[0].end).toBeCloseTo(2, 2);

    const progress = calculateWordProgress(lines[0].words!, intervals, 1.5, true, false, false);
    expect(progress[0]).toBeGreaterThan(40);
    expect(progress[0]).toBeLessThan(60);
    expect(progress[1]).toBe(0);
  });

  it('rejects private network & arbitrary SSRF URLs while accepting valid YouTube and Spotify URLs', () => {
    expect(validateAndCanonicalizeYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toMatchObject({
      valid: true,
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    expect(validateAndCanonicalizeYouTubeUrl('http://127.0.0.1:8080/watch?v=dQw4w9WgXcQ').valid).toBe(false);
    expect(validateAndCanonicalizeYouTubeUrl('https://169.254.169.254/latest/meta-data').valid).toBe(false);
    expect(validateAndCanonicalizeYouTubeUrl('https://evil.example.com/watch?v=dQw4w9WgXcQ').valid).toBe(false);

    expect(validateSpotifyUrl('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC')).toMatchObject({
      valid: true,
      canonicalUrl: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
    });
    expect(validateSpotifyUrl('https://spotify.com.evil.org/track/123').valid).toBe(false);
  });

  it('enforces Preview Mode fail-closed safety guardrails', () => {
    const cfg = loadConfig({ ...process.env, NODE_ENV: 'test', PREVIEW_MODE: 'true', LEGACY_SQLITE_ENABLED: 'true' });
    expect(() => assertPreviewModeSafety(cfg)).toThrow(/LEGACY_SQLITE_ENABLED/);
  });

  it('protects the last remaining administrator from deletion or demotion', async () => {
    const store = new InMemoryYimstaStore();
    const auth = new AuthService(new InMemoryUserRepository(store), {
      jwtSecret: 'test-user-secret',
      guestJwtSecret: 'test-guest-secret',
    });

    await auth.completeSetup({
      username: 'rootadmin',
      password: 'password123',
      libraryName: 'Main',
      libraryPath: '/tmp/yimsta-test-lib',
    });

    const users = await auth.listUsers();
    expect(users).toHaveLength(1);
    await expect(auth.updateUser(users[0].id, { role: 'user' })).rejects.toThrow(DomainAuthError);
    await expect(auth.deleteUser(users[0].id)).rejects.toThrow(DomainAuthError);
  });

  it('rejects unsupported JWT headers and malformed guest claim relationships', async () => {
    const store = new InMemoryYimstaStore();
    const auth = new AuthService(new InMemoryUserRepository(store), {
      jwtSecret: 'test-user-secret-32-characters-long',
      guestJwtSecret: 'test-guest-secret-32-characters-long',
    });
    const issued = auth.issueGuestToken({
      sessionId: 'sess-1',
      controllerId: 'ctrl-1',
      displayName: 'Alex',
      clientType: 'singer',
    });
    const parts = issued.token.split('.');
    const invalidHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(() => auth.verifyGuestToken([invalidHeader, parts[1], parts[2]].join('.'))
    ).toThrow('Unsupported JWT header');

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    payload.sub = 'guest:another-controller';
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const crypto = await import('node:crypto');
    const signingInput = `${parts[0]}.${body}`;
    const signature = crypto.createHmac('sha256', 'test-guest-secret-32-characters-long')
      .update(signingInput).digest('base64url');
    expect(() => auth.verifyGuestToken(`${signingInput}.${signature}`))
      .toThrow('Malformed guest JWT claims');
  });

  it('does not swallow persistent logout revocation failures', async () => {
    const store = new InMemoryYimstaStore();
    const usersRepo = new InMemoryUserRepository(store);
    const auth = new AuthService(usersRepo, {
      jwtSecret: 'test-user-secret-32-characters-long',
      guestJwtSecret: 'test-guest-secret-32-characters-long',
    });
    const user = await usersRepo.createUser({
      username: 'logout-user',
      passwordHash: 'hash',
      role: 'user',
    });
    const issued = await auth.issueAndPersistUserSession(user);
    vi.spyOn(usersRepo, 'revokeUserSessionByJti').mockRejectedValueOnce(new Error('database unavailable'));
    await expect(auth.logout(issued.token)).rejects.toThrow('database unavailable');
    expect(await auth.logout('not-a-valid-token')).toEqual({ revoked: false });
  });

  it('signs guestJwt with dedicated guest secret distinct from user secret', async () => {
    const store = new InMemoryYimstaStore();
    const auth = new AuthService(new InMemoryUserRepository(store), {
      jwtSecret: 'user-secret-A',
      guestJwtSecret: 'guest-secret-B',
    });

    const issued = auth.issueGuestToken({
      sessionId: 'sess-1',
      controllerId: 'ctrl-1',
      displayName: 'Alex',
      clientType: 'singer',
    });

    const claims = auth.verifyGuestToken(issued.token);
    expect(claims.sessionId).toBe('sess-1');
    expect(() => auth.verifyUserToken(issued.token)).toThrow();
  });

  it('coordinates room locks via Redis fencing, falls back to PG/store advisory lock, and fails closed if both down', async () => {
    const store = new InMemoryYimstaStore();
    const kv = new Map<string, string>();
    let seq = 0;

    const fakeRedis: RedisLikeClient = {
      async eval(_s, _k, lockKey, owner) {
        if (kv.get(String(lockKey)) === String(owner)) kv.delete(String(lockKey));
        return 1;
      },
      async incr(k) {
        seq += 1;
        kv.set(k, String(seq));
        return seq;
      },
      async get(k) {
        return kv.get(k) ?? null;
      },
      async set(k, v) {
        kv.set(k, v);
        return 'OK';
      },
      async del(k) {
        return kv.delete(k) ? 1 : 0;
      },
      async ping() {
        return 'PONG';
      },
    };

    const coord = new ResilientRoomCoordinator({ redis: fakeRedis, inMemoryStore: store });
    const res1 = await coord.withRoomCoordination('room-1', async ({ fenceToken, degradedCoordination }) => ({
      fenceToken,
      degradedCoordination,
    }));
    expect(res1.degradedCoordination).toBe(false);
    expect(res1.fenceToken).toBe(1);

    // Simulate Redis failure -> advisory fallback
    coord.setRedisAvailable(false);
    const res2 = await coord.withRoomCoordination('room-1', async ({ degradedCoordination }) => ({
      degradedCoordination,
    }));
    expect(res2.degradedCoordination).toBe(true);

    // Simulate PG + Redis both unavailable -> MUST fail closed!
    const failClosed = new ResilientRoomCoordinator({ redisUnavailable: true, pgUnavailable: true });
    await expect(
      failClosed.withRoomCoordination('room-1', async () => 'unreachable'),
    ).rejects.toThrow(CoordinationUnavailableError);
  });

  it('stages, SHA-256 verifies, promotes versioned media atomically, and reconciles crash artifacts', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-media-test-'));
    const store = new InMemoryYimstaStore();
    const repo = new InMemoryMediaAssetRepository(store);
    const mediaRoot = path.join(tmp, 'media');
    const stagingRoot = path.join(tmp, 'staging');
    const storage = new MediaAssetStorage(mediaRoot, stagingRoot, repo);

    const srcV1 = path.join(tmp, 'v1.mp3');
    await fs.writeFile(srcV1, Buffer.from('FAKE_MP3_V1_DATA'));

    const resV1 = await storage.stageAndActivate({
      songId: 42,
      variant: 'original',
      sourceFilePath: srcV1,
    });
    expect(resV1.asset.version).toBe(1);
    expect(storage.resolveActivePath(42, 'original')).toBe(resV1.activePath);

    // Bad SHA fails closed before activation
    await expect(
      storage.stageAndActivate({
        songId: 42,
        variant: 'original',
        sourceFilePath: srcV1,
        expectedSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow(MediaVerificationError);

    // Leave stray staging artifact and delete pointer to test reconcileOnStartup
    await fs.mkdir(path.join(stagingRoot, 'crashed_job'), { recursive: true });
    await fs.rm(resV1.pointerPath, { force: true });

    const summary = await storage.reconcileOnStartup();
    expect(summary.removedStagingEntries).toBe(1);
    expect(summary.repairedPointers).toBe(1);
    expect(storage.resolveActivePath(42, 'original')).toBe(resV1.activePath);

    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('enforces worker boundary isolation (no socket.io imports or queue_items direct mutations)', async () => {
    const workerDir = path.resolve(process.cwd(), 'apps/worker/src');
    const files = await fs.readdir(workerDir);
    for (const file of files) {
      if (!file.endsWith('.ts')) continue;
      const content = await fs.readFile(path.join(workerDir, file), 'utf8');
      expect(content).not.toMatch(/socket\.io/);
      expect(content).not.toMatch(/queueItems|queue_items/);
    }
  });

  it('issues scoped short-lived media tickets, enforces song/expiry checks, and redacts sensitive URLs', async () => {
    const store = new InMemoryYimstaStore();
    const auth = new AuthService(new InMemoryUserRepository(store), {
      jwtSecret: 'user-secret-A-32chars-minimum-value',
      guestJwtSecret: 'guest-secret-B-32chars-minimum-value',
    });

    const issued = auth.issueMediaTicket({
      songId: 10,
      actorKind: 'user',
      sub: 1,
      ttlSeconds: 60,
    });
    const verified = auth.verifyMediaTicket(issued.ticket, 10);
    expect(verified.songId).toBe(10);
    expect(verified.purpose).toBe('media:stream');

    expect(() => auth.verifyMediaTicket(issued.ticket, 99)).toThrow(DomainAuthError);

    const expired = auth.issueMediaTicket({
      songId: 10,
      actorKind: 'user',
      sub: 1,
      ttlSeconds: -1,
    });
    expect(() => auth.verifyMediaTicket(expired.ticket, 10)).toThrow(/expired/i);

    const userJwt = auth.signUserToken({ id: 1, username: 'host', role: 'admin' });
    expect(() => auth.verifyMediaTicket(userJwt, 10)).toThrow(DomainAuthError);

    expect(
      redactSensitiveUrl('/api/songs/1/audio?variant=original&token=secretjwt&ticket=abc123'),
    ).toBe('/api/songs/1/audio?variant=original&token=[REDACTED]&ticket=[REDACTED]');
  });

  it('isolates PREVIEW_MODE paths/databases and registers real sample/SZA songs idempotently', async () => {
    expect(() =>
      assertPreviewModeSafety({
        nodeEnv: 'production',
        previewMode: true,
        legacySqliteEnabled: false,
        prodDataDir: './storage',
        previewDataDir: './storage-preview',
        databaseUrl: 'postgresql://a/prod',
        effectiveDatabaseUrl: 'postgresql://a/prev',
      }),
    ).toThrow(/production/i);

    expect(() =>
      assertPreviewModeSafety({
        nodeEnv: 'development',
        previewMode: true,
        legacySqliteEnabled: false,
        prodDataDir: '/tmp/yimsta-prod',
        previewDataDir: '/tmp/yimsta-prod/preview',
        databaseUrl: 'postgresql://a/prod',
        effectiveDatabaseUrl: 'postgresql://a/prev',
      }),
    ).toThrow(/isolated/i);

    expect(() =>
      assertPreviewModeSafety({
        nodeEnv: 'development',
        previewMode: true,
        legacySqliteEnabled: false,
        prodDataDir: '/tmp/yimsta-prod',
        previewDataDir: '/tmp/yimsta-prev',
        databaseUrl: 'postgresql://a/prod',
        effectiveDatabaseUrl: 'postgresql://a/prod',
      }),
    ).toThrow(/PREVIEW_DATABASE_URL/i);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-preview-ctx-'));
    const cfg = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      PREVIEW_MODE: 'true',
      AUTO_REGISTER_SAMPLE_LIBRARY: 'true',
      DATA_DIR: path.join(tmp, 'prod-data'),
      PREVIEW_DATA_DIR: path.join(tmp, 'preview-data'),
      JWT_SECRET: 'preview-test-user-secret-32-chars-minimum',
      GUEST_JWT_SECRET: 'preview-test-guest-secret-32-chars-min',
    });

    const ctx = await createYimstaContext({ mode: 'memory', config: cfg });
    const libs = await ctx.catalogRepo.listLibraries();
    expect(libs.length).toBe(1);
    const songs1 = await ctx.catalogRepo.listSongs();
    expect(songs1.length).toBeGreaterThanOrEqual(2);

    const titles = songs1.map((s) => s.title.toLowerCase());
    expect(titles.some((t) => t.includes('love galore'))).toBe(true);
    expect(titles.some((t) => t.includes('snooze'))).toBe(true);

    for (const s of songs1) {
      expect(s.mainAudioPath).toBeTruthy();
      expect(s.instrumentalAudioPath).toBeTruthy();
      const lyr = await ctx.catalogRepo.getLyricsBySongId(s.id);
      expect(lyr?.lrcPath || lyr?.elrcPath).toBeTruthy();
    }

    // Repeated scan/startup stays idempotent (zero duplicates)
    await ctx.catalogService.scanLibrary(libs[0].id);
    const songs2 = await ctx.catalogRepo.listSongs();
    expect(songs2.length).toBe(songs1.length);

    await ctx.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('imports revisioned LRC/eLRC/TXT sidecars idempotently and retires missing local assets', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-lyric-assets-'));
    const artistDir = path.join(tmp, 'library', 'Artist');
    await fs.mkdir(artistDir, { recursive: true });
    await fs.writeFile(path.join(artistDir, 'Artist - Example Song.mp3'), Buffer.from('not-a-real-mp3'));
    await fs.writeFile(path.join(artistDir, 'Artist - Example Song (Instrumental).mp3'), Buffer.from('not-a-real-mp3-inst'));
    const lrcPath = path.join(artistDir, 'Artist - Example Song.lrc');
    const elrcPath = path.join(artistDir, 'Artist - Example Song.elrc.lrc');
    const txtPath = path.join(artistDir, 'Artist - Example Song.txt');
    const lrcV1 = '[00:01.00]First line\n[00:02.00]Second line\n[00:03.00]Third line\n';
    const elrc = '[00:01.00]First line\n[00:02.00]Second line\n[00:03.00]Third line\n';
    await fs.writeFile(lrcPath, lrcV1);
    await fs.writeFile(elrcPath, elrc);
    await fs.writeFile(txtPath, 'Plain text lyrics\n');

    const store = new InMemoryYimstaStore();
    const repo = new InMemoryCatalogRepository(store);
    const library = await repo.createLibrary('Test', path.join(tmp, 'library'));
    const catalog = new CatalogService(repo, path.join(tmp, 'artwork'));

    await catalog.scanLibrary(library.id);
    const songs = await repo.findSongsByLibrary(library.id);
    expect(songs).toHaveLength(1);
    let assets = await repo.listLyricAssets(songs[0].id);
    expect(assets.map((asset) => asset.format).sort()).toEqual(['elrc', 'lrc', 'txt']);
    expect(assets.every((asset) => asset.revision === 1 && asset.isActive)).toBe(true);

    // Repeated scans do not create duplicate revisions for unchanged content.
    await catalog.scanLibrary(library.id);
    assets = await repo.listLyricAssets(songs[0].id);
    expect(assets).toHaveLength(3);

    // An empty sidecar is invalid and must retire its previously active asset.
    await fs.writeFile(txtPath, '');
    await catalog.scanLibrary(library.id);
    assets = await repo.listLyricAssets(songs[0].id);
    expect(assets.filter((asset) => asset.format === 'txt').every((asset) => !asset.isActive)).toBe(true);

    // Restoring valid content creates a new revision rather than reactivating history.
    await fs.writeFile(txtPath, 'Plain text lyrics restored\n');
    await catalog.scanLibrary(library.id);
    assets = await repo.listLyricAssets(songs[0].id);
    expect(assets.filter((asset) => asset.format === 'txt')).toHaveLength(2);
    expect(assets.find((asset) => asset.format === 'txt' && asset.revision === 2)?.isActive).toBe(true);

    // Changed content creates a new active revision and preserves the old one.
    await fs.writeFile(lrcPath, '[00:01.00]Changed one\n[00:02.00]Changed two\n[00:03.00]Changed three\n');
    await fs.rm(txtPath);
    await catalog.scanLibrary(library.id);
    assets = await repo.listLyricAssets(songs[0].id);
    const lrcRevisions = assets.filter((asset) => asset.format === 'lrc');
    expect(lrcRevisions).toHaveLength(2);
    expect(lrcRevisions.find((asset) => asset.revision === 1)?.isActive).toBe(false);
    expect(lrcRevisions.find((asset) => asset.revision === 2)?.isActive).toBe(true);
    expect(assets.filter((asset) => asset.format === 'txt').every((asset) => !asset.isActive)).toBe(true);
    expect(assets.find((asset) => asset.format === 'elrc')?.isActive).toBe(true);
    let legacyLyrics = await repo.getLyricsBySongId(songs[0].id);
    expect(legacyLyrics?.lrcPath).toBe(lrcPath);
    expect(legacyLyrics?.elrcPath).toBe(elrcPath);

    // Removing the LRC clears the legacy playback path as well as retiring its asset.
    await fs.rm(lrcPath);
    await catalog.scanLibrary(library.id);
    assets = await repo.listLyricAssets(songs[0].id);
    expect(assets.filter((asset) => asset.format === 'lrc').every((asset) => !asset.isActive)).toBe(true);
    legacyLyrics = await repo.getLyricsBySongId(songs[0].id);
    expect(legacyLyrics?.lrcPath).toBe('');
    expect(legacyLyrics?.elrcPath).toBe(elrcPath);

    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('enforces monotonic fencing across Redis/fallback and throttles playback:sync DB writes', async () => {
    const store = new InMemoryYimstaStore();
    const userRepo = new InMemoryUserRepository(store);
    const host = await userRepo.createUser({
      username: 'host',
      passwordHash: 'hash',
      role: 'admin',
    });

    const sessionRepo = new InMemorySessionRepository(store);
    const coord = new ResilientRoomCoordinator({ inMemoryStore: store, redisUnavailable: true });
    const auth = new AuthService(userRepo, {
      jwtSecret: 'user-secret-32chars-minimum-xxxxxxxx',
      guestJwtSecret: 'guest-secret-32chars-minimum-yyyyyy',
    });
    const svc = new SessionCoordinatorService(sessionRepo, coord, auth);
    const created = await svc.createSession({ hostUserId: host.id, name: 'Fence Room' });
    const sid = created.session.id;

    // Advance fence token via heartbeat
    const hb1 = await svc.recordHostHeartbeat(sid);
    expect(hb1.fenceToken).toBeGreaterThan(1);

    // Reject stale fenceToken strictly
    await expect(svc.recordHostHeartbeat(sid, 1)).rejects.toThrow(SessionDomainError);
    await expect(
      svc.applyPlaybackCommand({
        sessionId: sid,
        command: { command: 'PAUSE', fenceToken: 1 },
        actorRole: 'stage',
      }),
    ).rejects.toThrow(SessionDomainError);

    // Spy on updateRoomState during 10 rapid playback:sync pulses
    const updateSpy = vi.spyOn(sessionRepo, 'updateRoomState');
    const latestState = await svc.getSessionState(sid, true);
    const currentFence = latestState.session.fenceToken;

    for (let i = 0; i < 10; i++) {
      await svc.recordPlaybackSyncPulse({
        sessionId: sid,
        queueItemId: null,
        songId: null,
        playing: true,
        positionSeconds: i * 0.5,
        durationSeconds: 180,
        variant: 'instrumental',
        lyricsFormat: 'elrc',
        lrcOffsetMs: 0,
        elrcOffsetMs: 0,
        fenceToken: currentFence,
        sentAtMs: Date.now() + i * 500,
      });
    }

    // 10 ticks at 500ms MUST NOT trigger 10 DB writes (only initial transition write)
    expect(updateSpy.mock.calls.length).toBeLessThanOrEqual(2);
    const liveState = await svc.getSessionState(sid, true);
    expect(liveState.playback.positionSeconds).toBeCloseTo(4.5, 1);

    // Stale pulse fenceToken rejected
    await expect(
      svc.recordPlaybackSyncPulse({
        sessionId: sid,
        queueItemId: null,
        songId: null,
        playing: true,
        positionSeconds: 5,
        durationSeconds: 180,
        variant: 'instrumental',
        lyricsFormat: 'elrc',
        lrcOffsetMs: 0,
        elrcOffsetMs: 0,
        fenceToken: currentFence - 1,
        sentAtMs: Date.now(),
      }),
    ).rejects.toThrow(SessionDomainError);
  });

  it('handles outbox out-of-order rejection, retry backoff, and refuses unverified dead-letter abandonment', async () => {
    const store = new InMemoryYimstaStore();
    await store.appendOutboxEvent(
      createOutboxEnvelope({
        eventId: 'ev-v2',
        eventType: 'download.track.processing',
        aggregateType: 'download_track',
        aggregateId: 'track-1',
        aggregateVersion: 2,
        traceId: 'job-1',
        payload: { downloadJobId: 'job-1', trackJobId: 'track-1', status: 'processing' },
      }),
    );

    const dispatcher = new OutboxDispatcher(store, 'test-consumer', 2);
    const handler = vi.fn(async () => {});

    // Out-of-order v2 arrives before v1 -> fails cleanly and schedules retry with backoff
    const res1 = await dispatcher.dispatchBatch(handler, async () => ({
      verified: false,
      notes: 'Aggregate still live',
    }));
    expect(res1.retried).toBe(1);
    expect(handler).not.toHaveBeenCalled();

    const evAfterRetry = (await store.listOutboxEvents())[0];
    expect(evAfterRetry.retryCount).toBe(1);
    expect(evAfterRetry.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() - 1000);

    // Force immediate eligibility for second attempt -> verifier returns verified: false -> MUST throw DeadLetterConsistencyError!
    store.data.outboxEvents[0].nextAttemptAt = new Date(0);
    await expect(
      dispatcher.dispatchBatch(handler, async () => ({
        verified: false,
        notes: 'Aggregate still live',
      })),
    ).rejects.toThrow(DeadLetterConsistencyError);

    // Once verifier returns verified: true, dead-letter completes cleanly
    store.data.outboxEvents[0].nextAttemptAt = new Date(0);
    store.data.outboxEvents[0].retryCount = 1;
    const res3 = await dispatcher.dispatchBatch(handler, async () => ({
      verified: true,
      notes: 'Cancelled terminal track',
    }));
    expect(res3.deadLettered).toBe(1);
    expect(await store.listDeadLetters()).toHaveLength(1);
  });

  it('enforces AudioEngineClient error checks, worker cancellation/temp cleanup, startup recovery, and GPU lock exclusivity', async () => {
    // 1. AudioEngineClient HTTP error handling
    const badClient = new AudioEngineClient('http://127.0.0.1:9999', 2000, async () =>
      new Response(JSON.stringify({ detail: 'Demucs OOM' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const sepErr = await badClient.separateInstrumental({
      inputPath: '/tmp/in.mp3',
      outputInstrumentalPath: '/tmp/out.mp3',
    });
    expect(sepErr.ok).toBe(false);
    expect(sepErr.error).toContain('Demucs OOM');

    // 2. Global GPU lock concurrency = 1
    const lockMap = new Map<string, string>();
    const fakeRedis = {
      async set(k: string, v: string, ...args: any[]) {
        if (args.includes('NX') && lockMap.has(k)) return null;
        lockMap.set(k, v);
        return 'OK';
      },
      async eval(_s: string, _n: number, k: string, v: string) {
        if (lockMap.get(k) === v) {
          lockMap.delete(k);
          return 1;
        }
        return 0;
      },
    };
    await withGlobalGpuLock(fakeRedis as any, 5000, async () => {
      await expect(
        withGlobalGpuLock(fakeRedis as any, 5000, async () => 'blocked', { maxWaitMs: 0 }),
      ).rejects.toThrow(/timed out waiting/i);
    });
    expect(lockMap.size).toBe(0);

    // 3. Worker cancellation + temp cleanup + startup interrupted-job recovery
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-worker-test-'));
    const downloadsDir = path.join(tmp, 'downloads');
    const libDir = path.join(tmp, 'lib');
    await fs.mkdir(downloadsDir, { recursive: true });
    await fs.mkdir(libDir, { recursive: true });

    const store = new InMemoryYimstaStore();
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const catalogRepo = new InMemoryCatalogRepository(store);
    const mediaRepo = new InMemoryMediaAssetRepository(store);
    const lib = await catalogRepo.createLibrary('Worker Lib', libDir);
    const mediaStorage = new MediaAssetStorage(path.join(tmp, 'media'), path.join(tmp, 'staging'), mediaRepo);
    const catalogService = new CatalogService(catalogRepo, path.join(tmp, 'art'));
    const lyricsService = new LyricsService([], path.join(tmp, 'mm.tok'));

    const jobId = 'dl-job-1';
    const trackId = 'dl-track-1';
    await pipelineRepo.createDownloadJobWithTracksAndOutbox({
      job: {
        id: jobId,
        userId: null,
        libraryId: lib.id,
        status: 'queued',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      tracks: [
        {
          id: trackId,
          downloadJobId: jobId,
          title: 'Cancel Me',
          artist: 'Artist',
          album: null,
          duration: 120,
          spotifyUrl: null,
          youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          artworkUrl: null,
          sessionId: null,
          queueItemId: null,
          status: 'queued',
          songId: null,
          error: null,
          aggregateVersion: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      outboxEvents: [],
    });

    const processor = new TrackPipelineProcessor({
      pipelineRepo,
      catalogRepo,
      catalogService,
      mediaStorage,
      lyricsService,
      audioEngine: new AudioEngineClient('http://127.0.0.1:9999'),
      executor: {
        async downloadAudio({ targetAudioPath }) {
          await fs.writeFile(targetAudioPath, Buffer.from('PARTIAL_TEMP_AUDIO'));
          await pipelineRepo.cancelDownloadJob(jobId);
        },
      },
      downloadsDir,
      defaultLibraryId: lib.id,
      logger: { info: () => {}, warn: () => {}, error: () => {} } as any,
    });

    await processor.processTrackJob(trackId);
    // Temp file MUST be deleted in finally and song MUST NOT be imported after cancellation
    expect(await fs.readdir(downloadsDir)).toHaveLength(0);
    expect(await catalogRepo.listSongs()).toHaveLength(0);

    // Startup reconciliation handles crashed 'processing' track + orphaned temp file
    const orphanTrackId = 'dl-track-2';
    await pipelineRepo.createDownloadJobWithTracksAndOutbox({
      job: {
        id: 'dl-job-2',
        userId: null,
        libraryId: lib.id,
        status: 'processing',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      tracks: [
        {
          id: orphanTrackId,
          downloadJobId: 'dl-job-2',
          title: 'Crashed Track',
          artist: 'Artist',
          album: null,
          duration: 120,
          spotifyUrl: null,
          youtubeUrl: null,
          artworkUrl: null,
          sessionId: null,
          queueItemId: null,
          status: 'processing',
          songId: null,
          error: null,
          aggregateVersion: 2,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      outboxEvents: [],
    });
    await fs.writeFile(path.join(downloadsDir, `${orphanTrackId}-Artist - Crashed Track.mp3`), 'orphan');
    const recon = await processor.reconcileInterruptedJobsOnStartup();
    expect(recon.reconciledTracks).toBe(1);
    expect(recon.cleanedTempFiles).toBe(1);
    expect(await fs.readdir(downloadsDir)).toHaveLength(0);

    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('preserves v1 active media on failed v2 replacement and quarantines corrupt active files on reconciliation', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-media-replace-'));
    const store = new InMemoryYimstaStore();
    const repo = new InMemoryMediaAssetRepository(store);
    const mediaRoot = path.join(tmp, 'media');
    const stagingRoot = path.join(tmp, 'staging');
    const storage = new MediaAssetStorage(mediaRoot, stagingRoot, repo);

    const srcV1 = path.join(tmp, 'v1.mp3');
    const srcV2 = path.join(tmp, 'v2.mp3');
    await fs.writeFile(srcV1, Buffer.from('VALID_MP3_V1_CONTENT'));
    await fs.writeFile(srcV2, Buffer.from('VALID_MP3_V2_CONTENT'));

    const resV1 = await storage.stageAndActivate({
      songId: 77,
      variant: 'original',
      sourceFilePath: srcV1,
    });

    // Failed replacement with bad SHA keeps v1 active and unharmed
    await expect(
      storage.stageAndActivate({
        songId: 77,
        variant: 'original',
        sourceFilePath: srcV2,
        expectedSha256: 'f'.repeat(64),
      }),
    ).rejects.toThrow(MediaVerificationError);
    expect(storage.resolveActivePath(77, 'original')).toBe(resV1.activePath);

    // Valid replacement activates v2
    const resV2 = await storage.stageAndActivate({
      songId: 77,
      variant: 'original',
      sourceFilePath: srcV2,
    });
    expect(resV2.asset.version).toBe(2);
    expect(storage.resolveActivePath(77, 'original')).toBe(resV2.activePath);

    // Corrupt v2 on disk + leave stray pointer tmp artifact -> reconcileOnStartup flags corruption & clears broken pointer
    await fs.writeFile(resV2.activePath, Buffer.from('CORRUPTED_BYTES'));
    await fs.writeFile(path.join(path.dirname(resV2.pointerPath), 'active.json.tmp-999'), '{}');
    const recon = await storage.reconcileOnStartup();
    expect(recon.corruptedAssets).toBe(1);
    expect(recon.removedStagingEntries).toBeGreaterThanOrEqual(1);
    expect(storage.resolveActivePath(77, 'original')).toBeNull();

    await fs.rm(tmp, { recursive: true, force: true });
  });
});
