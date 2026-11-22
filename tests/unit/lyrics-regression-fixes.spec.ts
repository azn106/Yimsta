import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackSyncPulse, SessionStateDto } from '@yimsta/contracts';
import {
  DEFAULT_LYRICS_SETTINGS,
  reconcileDisplayPulse,
  resolveLyricsSettings,
  shouldAcceptPlaybackSyncPulse,
} from '@yimsta/shared';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  AuthService,
  InMemoryCatalogRepository,
  InMemorySessionRepository,
  InMemoryUserRepository,
  ResilientRoomCoordinator,
  SessionCoordinatorService,
} from '@yimsta/domain';
import { StageAudioEngine } from '../../apps/web/src/engines/stage/StageAudioEngine.js';

function setupFakeStageAudioEnv() {
  class FakeAudio {
    src = '';
    preload = '';
    crossOrigin: string | null = null;
    loop = false;
    volume = 1;
    currentTime = 0;
    duration = 200;
    paused = true;
    readyState = 0;
    private listeners = new Map<string, Set<() => void>>();

    addEventListener(ev: string, fn: () => void, opts?: { once?: boolean }) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, new Set());
      const wrapper = opts?.once
        ? () => {
            this.listeners.get(ev)?.delete(wrapper);
            fn();
          }
        : fn;
      this.listeners.get(ev)!.add(wrapper);
    }

    removeAttribute(attr: string) {
      if (attr === 'src') this.src = '';
    }

    load() {}

    async play() {
      this.paused = false;
    }

    pause() {
      this.paused = true;
    }

    emit(ev: string) {
      for (const fn of [...(this.listeners.get(ev) ?? [])]) fn();
    }
  }

  const createdAudios: FakeAudio[] = [];
  vi.stubGlobal(
    'Audio',
    vi.fn(() => {
      const audio = new FakeAudio();
      createdAudios.push(audio);
      return audio;
    }),
  );

  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify({ ticket: 'stage-ticket' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );

  vi.stubGlobal('sessionStorage', { getItem: () => null });

  return { createdAudios };
}

async function createCoordinatorFixture() {
  const store = new InMemoryYimstaStore();
  const userRepo = new InMemoryUserRepository(store);
  const catalogRepo = new InMemoryCatalogRepository(store);
  const sessionRepo = new InMemorySessionRepository(store);
  const auth = new AuthService(userRepo, {
    jwtSecret: 'test-jwt-secret-1234567890-abcdef',
    guestJwtSecret: 'test-guest-secret-1234567890-abcdef',
  });
  const host = await userRepo.createUser({
    username: 'host',
    passwordHash: 'hash',
    role: 'admin',
  });
  const lib = await catalogRepo.createLibrary('Main', '/tmp/lib');
  const artist = await catalogRepo.getOrCreateArtist('Test Artist');
  const song = await catalogRepo.upsertSongFromScan({
    libraryId: lib.id,
    primaryArtistId: artist.id,
    artistIds: [artist.id],
    albumId: null,
    title: 'Test Track',
    normalizedTitle: 'test track',
    audioPath: '/tmp/lib/song.mp3',
    isInstrumental: false,
    duration: 210,
    fileSize: 1000,
    format: 'mp3',
  });

  const coordinator = new ResilientRoomCoordinator({ inMemoryStore: store, redisUnavailable: true });
  const service = new SessionCoordinatorService(sessionRepo, coordinator, auth);
  const created = await service.createSession({ hostUserId: host.id, name: 'Test Room' });
  await service.enqueueSong({
    sessionId: created.session.id,
    input: { songId: song.id },
    userId: host.id,
    singerName: 'Host',
  });

  return { service, sessionId: created.session.id, songId: song.id };
}

describe('Lyrics Port Minimal Regression Fixes (Sync, StageAudioEngine, Settings)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('Fix 2 — Stale playback:sync pulses cannot un-pause remote displays or server state', () => {
    it('rejects delayed pre-PAUSE playback:sync pulses with older playbackEpoch on server and keeps room paused', async () => {
      const { service, sessionId, songId } = await createCoordinatorFixture();
      const playingState = await service.getSessionState(sessionId);
      expect(playingState.playback.playing).toBe(true);
      const playingEpoch = playingState.playback.playbackEpoch ?? 0;
      expect(playingEpoch).toBeGreaterThan(0);

      await service.recordPlaybackSyncPulse({
        ...playingState.playback,
        positionSeconds: 24.5,
        sentAtMs: Date.now(),
      });

      const pausedState = await service.applyPlaybackCommand({
        sessionId,
        command: { command: 'PAUSE', fenceToken: playingState.session.fenceToken },
        actorRole: 'host_remote',
      });
      expect(pausedState.playback.playing).toBe(false);
      expect(pausedState.playback.playbackEpoch).toBeGreaterThan(playingEpoch);

      // Delayed Stage pulse from before PAUSE (current fenceToken, but older playbackEpoch = playingEpoch)
      await expect(
        service.recordPlaybackSyncPulse({
          ...playingState.playback,
          fenceToken: pausedState.session.fenceToken,
          playing: true,
          positionSeconds: 25.0,
          playbackEpoch: playingEpoch,
          sentAtMs: Date.now(),
        }),
      ).rejects.toMatchObject({ code: 'STALE_PLAYBACK_EPOCH' });

      // Epochless delayed playing pulse while paused must also be rejected
      const epochlessPulse: PlaybackSyncPulse = {
        sessionId,
        queueItemId: pausedState.playback.queueItemId,
        songId,
        playing: true,
        positionSeconds: 25.0,
        durationSeconds: 210,
        variant: 'instrumental',
        lyricsFormat: 'elrc',
        lrcOffsetMs: 0,
        elrcOffsetMs: 0,
        fenceToken: pausedState.session.fenceToken,
        sentAtMs: Date.now(),
      };
      await expect(service.recordPlaybackSyncPulse(epochlessPulse)).rejects.toMatchObject({
        code: 'STALE_PLAYBACK_STATE',
      });

      const persistedAfter = await service.getSessionState(sessionId);
      expect(persistedAfter.playback.playing).toBe(false);
      expect(persistedAfter.playback.positionSeconds).toBeCloseTo(24.5, 1);

      // Resuming bumps playbackEpoch again and allows new pulses cleanly
      const resumedState = await service.applyPlaybackCommand({
        sessionId,
        command: { command: 'PLAY', fenceToken: persistedAfter.session.fenceToken },
        actorRole: 'host_remote',
      });
      expect(resumedState.playback.playing).toBe(true);
      expect(resumedState.playback.playbackEpoch).toBeGreaterThan(
        pausedState.playback.playbackEpoch ?? 0,
      );

      await expect(
        service.recordPlaybackSyncPulse({
          ...resumedState.playback,
          playing: true,
          positionSeconds: 25.1,
          sentAtMs: Date.now(),
        }),
      ).resolves.toEqual({ persisted: expect.any(Boolean) });

      const afterResumePulse = await service.getSessionState(sessionId);
      expect(afterResumePulse.playback.playing).toBe(true);
      expect(afterResumePulse.playback.positionSeconds).toBeCloseTo(25.1, 1);
    });

    it('reconcileDisplayPulse rejects delayed pre-pause playback:sync pulses and stays paused', () => {
      const pausedRoomState: SessionStateDto = {
        session: {
          id: 'sess-pause',
          roomCode: 'PAUSE1',
          name: 'Pause Test',
          hostUserId: 1,
          status: 'active',
          lastHostHeartbeatAt: new Date().toISOString(),
          fenceToken: 2,
          createdAt: new Date().toISOString(),
          closedAt: null,
        },
        playback: {
          sessionId: 'sess-pause',
          queueItemId: 10,
          songId: 55,
          playing: false,
          positionSeconds: 31.2,
          durationSeconds: 180,
          variant: 'instrumental',
          lyricsFormat: 'elrc',
          lrcOffsetMs: 0,
          elrcOffsetMs: 0,
          fenceToken: 2,
          sentAtMs: 2000,
          seekEpoch: 1,
          playbackEpoch: 2,
        },
        queue: [],
        degradedCoordination: false,
      };

      const stalePulseWithOldEpoch: PlaybackSyncPulse = {
        ...pausedRoomState.playback,
        playing: true,
        positionSeconds: 31.6,
        playbackEpoch: 1,
        sentAtMs: 2100,
      };
      expect(shouldAcceptPlaybackSyncPulse(stalePulseWithOldEpoch, pausedRoomState)).toBe(false);
      expect(reconcileDisplayPulse(pausedRoomState, stalePulseWithOldEpoch).playing).toBe(false);

      const staleEpochlessPlayingPulse: PlaybackSyncPulse = {
        sessionId: 'sess-pause',
        queueItemId: 10,
        songId: 55,
        playing: true,
        positionSeconds: 31.6,
        durationSeconds: 180,
        variant: 'instrumental',
        lyricsFormat: 'elrc',
        lrcOffsetMs: 0,
        elrcOffsetMs: 0,
        fenceToken: 2,
        sentAtMs: 2100,
      };
      expect(shouldAcceptPlaybackSyncPulse(staleEpochlessPlayingPulse, pausedRoomState)).toBe(false);
      expect(reconcileDisplayPulse(pausedRoomState, staleEpochlessPlayingPulse).playing).toBe(false);

      // Fresh resume sync pulse matching playbackEpoch is accepted
      const resumedRoomState: SessionStateDto = {
        ...pausedRoomState,
        playback: {
          ...pausedRoomState.playback,
          playing: true,
          playbackEpoch: 3,
        },
      };
      const resumedPulse: PlaybackSyncPulse = {
        ...resumedRoomState.playback,
        playing: true,
        positionSeconds: 32.0,
        sentAtMs: 2600,
      };
      expect(shouldAcceptPlaybackSyncPulse(resumedPulse, resumedRoomState)).toBe(true);
      expect(reconcileDisplayPulse(resumedRoomState, resumedPulse).positionSeconds).toBe(32.0);
    });
  });

  describe('Fix 3 — StageAudioEngine prevents self-seek micro-rewinds and handles out-of-order seekEpochs', () => {
    it('does not rewind playing audio when delayed self-seek or restart responses arrive', async () => {
      const { createdAudios } = setupFakeStageAudioEnv();
      const engine = new StageAudioEngine(null);

      const basePulse: PlaybackSyncPulse = {
        sessionId: 'sess-seek',
        queueItemId: 1,
        songId: 101,
        playing: true,
        positionSeconds: 0,
        durationSeconds: 200,
        variant: 'instrumental',
        lyricsFormat: 'elrc',
        lrcOffsetMs: 0,
        elrcOffsetMs: 0,
        fenceToken: 1,
        sentAtMs: 1000,
        seekEpoch: 1,
        playbackEpoch: 1,
      };

      engine.syncWithServerState(basePulse);
      await new Promise((r) => setTimeout(r, 0));
      const primary = createdAudios[0];
      primary.readyState = 1;
      primary.emit('loadedmetadata');

      // 1. Stage user drags seek slider -> local audio immediately seeks & keeps advancing during RTT
      engine.seek(42.0);
      expect(primary.currentTime).toBe(42.0);
      primary.currentTime = 42.35; // 350ms elapsed while HTTP POST command is in flight

      // Delayed SEEK response arrives with positionSeconds=42.0, seekEpoch=2
      engine.syncWithServerState({
        ...basePulse,
        positionSeconds: 42.0,
        seekEpoch: 2,
        playbackEpoch: 2,
      });
      // MUST preserve 42.35 without micro-rewinding back to 42.0
      expect(primary.currentTime).toBeCloseTo(42.35, 3);

      // 2. Stage user clicks RESTART -> local seek(0), audio advances to 0.28 during HTTP RTT
      engine.seek(0);
      expect(primary.currentTime).toBe(0);
      primary.currentTime = 0.28;

      engine.syncWithServerState({
        ...basePulse,
        positionSeconds: 0,
        seekEpoch: 3,
        playbackEpoch: 3,
      });
      expect(primary.currentTime).toBeCloseTo(0.28, 3);

      // 3. Genuine external seek (e.g. Host Remote) IS applied even for small drift (<= 1.5s)
      engine.syncWithServerState({
        ...basePulse,
        positionSeconds: 1.0,
        seekEpoch: 4,
        playbackEpoch: 4,
      });
      expect(primary.currentTime).toBe(1.0);

      // 4. Out-of-order older seekEpoch response must NOT rewind audio or downgrade epoch
      engine.syncWithServerState({
        ...basePulse,
        positionSeconds: 95.0,
        seekEpoch: 6,
        playbackEpoch: 6,
      });
      expect(primary.currentTime).toBe(95.0);

      engine.syncWithServerState({
        ...basePulse,
        positionSeconds: 12.0,
        seekEpoch: 5,
        playbackEpoch: 5,
      });
      expect(primary.currentTime).toBe(95.0);

      // Next valid higher epoch applies normally
      engine.syncWithServerState({
        ...basePulse,
        positionSeconds: 110.0,
        seekEpoch: 7,
        playbackEpoch: 7,
      });
      expect(primary.currentTime).toBe(110.0);

      engine.destroy();
    });
  });

  describe('Fix 4 — Shared lyrics settings cleanup & legacy custom font migration', () => {
    it('removes retired fade fields while ignoring legacy payloads and derives customFontUrl from customFontFileName', () => {
      expect('elrcFadeDurationMs' in DEFAULT_LYRICS_SETTINGS).toBe(false);
      expect('elrcFadeOverlapMs' in DEFAULT_LYRICS_SETTINGS).toBe(false);

      const migrated = resolveLyricsSettings({
        highlighted: { font: 'custom', size: 52 },
        unhighlighted: { font: 'custom', size: 22 },
        elrcDisplayLeadInMs: 2200,
        elrcFadeDurationMs: 2500,
        elrcFadeOverlapMs: 600,
        customFontName: 'MyPartyFont',
        customFontFileName: 'MyPartyFont.woff2',
      }) as Record<string, unknown>;

      expect('elrcFadeDurationMs' in migrated).toBe(false);
      expect('elrcFadeOverlapMs' in migrated).toBe(false);
      expect(migrated.elrcDisplayLeadInMs).toBe(2200);
      expect(migrated.customFontName).toBe('MyPartyFont');
      expect(migrated.customFontFileName).toBe('MyPartyFont.woff2');
      expect(migrated.customFontUrl).toBe('/api/fonts/MyPartyFont.woff2');

      const missingUrlLegacy = resolveLyricsSettings({
        highlighted: { font: 'custom' },
        customFontName: 'OrphanFont',
      });
      expect(missingUrlLegacy.customFontName).toBe('OrphanFont');
      expect(missingUrlLegacy.customFontUrl).toBeNull();
    });
  });
});
