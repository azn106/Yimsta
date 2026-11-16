import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertPreviewModeSafety, loadConfig } from '@yimsta/config';
import {
  calculateWordProgress,
  computeWordIntervals,
  parseLrc,
  validateAndCanonicalizeYouTubeUrl,
  validateSpotifyUrl,
} from '@yimsta/shared';
import {
  CoordinationUnavailableError,
  InMemoryYimstaStore,
} from '@yimsta/db';
import {
  AuthService,
  DomainAuthError,
  InMemoryMediaAssetRepository,
  InMemoryUserRepository,
  MediaAssetStorage,
  MediaVerificationError,
  ResilientRoomCoordinator,
  type RedisLikeClient,
} from '@yimsta/domain';
import { transformCssForLegacy } from '../../apps/web/vite-plugin-legacy-css.js';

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

  it('transforms Tailwind v4 CSS cleanly for legacy Smart TV WebViews', () => {
    const input = `@property --tw-ring-color { syntax: "*"; }
@layer utilities { .bg-pink { color: oklch(72% 0.19 350); background: color-mix(in oklab, var(--color-white) 20%, transparent); } }`;
    const out = transformCssForLegacy(input);
    expect(out).not.toContain('@layer');
    expect(out).not.toContain('@property');
    expect(out).not.toContain('oklch(');
    expect(out).not.toContain('color-mix(');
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
});
