import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackSyncPulse, SessionStateDto } from '@yimsta/contracts';
import {
  calculateWordProgress,
  computeActiveFocusIndex,
  computeExtrapolatedPlaybackTime,
  computeLineFadeMetrics,
  computeWordIntervals,
  getLineSingingEndTime,
  getLineSingingStartTime,
  getLyricDisplayStartTime,
  parseLrc,
  reconcileDisplayPulse,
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

describe('Yimly Karaoke Smooth Word-by-Word Highlighting Parity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('eLRC & LRC parsing parity', () => {
    it('skips empty timestamp lines and preserves clean stripped text when format === "lrc"', () => {
      const source = `[ti:Test Track]
[offset:0]
[00:05.00]
[00:10.00] <00:10.00>Hello<00:10.40>, <00:10.80>world
[00:14.00]
[00:15.50] Plain line
[102:05.250] Long track line`;

      const elrcLines = parseLrc(source, 'elrc');
      expect(elrcLines).toHaveLength(3);
      expect(elrcLines[0].words).toHaveLength(3);
      expect(elrcLines[0].words?.[0]).toEqual({ text: 'Hello', start: 10.0 });
      expect(elrcLines[1]).toEqual({ time: 15.5, text: 'Plain line' });
      expect(elrcLines[2].time).toBeCloseTo(102 * 60 + 5.25, 3);

      const lrcLines = parseLrc(source, 'lrc');
      expect(lrcLines).toHaveLength(3);
      expect(lrcLines[0]).toEqual({ time: 10.0, text: 'Hello, world' });
      expect(lrcLines[0].words).toBeUndefined();
      expect(lrcLines[1]).toEqual({ time: 15.5, text: 'Plain line' });
    });

    it('applies [offset:...] shifts clamped cleanly at >= 0', () => {
      const shifted = parseLrc(
        `[offset:-2000]
[00:01.00] <00:01.00>Early <00:03.00>late`,
        'elrc',
      );
      expect(shifted).toHaveLength(1);
      expect(shifted[0].time).toBe(0);
      expect(shifted[0].words?.[0].start).toBe(0);
      expect(shifted[0].words?.[1].start).toBeCloseTo(1.0, 3);
    });

    it('parses real sample SZA eLRC track without phantom empty lines or malformed intervals', async () => {
      const samplePath = path.resolve(process.cwd(), 'sample/SZA/SZA - Snooze.elrc.lrc');
      const raw = await fs.readFile(samplePath, 'utf8');
      const lines = parseLrc(raw, 'elrc');
      expect(lines.length).toBeGreaterThan(20);
      for (const line of lines) {
        expect(line.text.trim().length).toBeGreaterThan(0);
        if (line.words?.length) {
          const intervals = computeWordIntervals(line.words);
          expect(intervals).toHaveLength(line.words.length);
          for (let i = 0; i < intervals.length; i++) {
            expect(intervals[i].end).toBeGreaterThan(intervals[i].start);
            if (i > 0) {
              expect(intervals[i].start).toBeGreaterThanOrEqual(intervals[i - 1].end - 1e-9);
            }
          }
        }
      }
    });
  });

  describe('Continuous word-by-word progress, cadence, seek, and pause stability', () => {
    it('sweeps smoothly 0 -> 100 across words, clusters identical timestamps, and keeps final-word cadence', () => {
      const words = [
        { text: 'I', start: 10.0 },
        { text: 'can', start: 10.5 },
        { text: 'sing', start: 10.5 },
        { text: 'forever', start: 11.5 },
      ];
      const intervals = computeWordIntervals(words);

      // Identical timestamps (10.5s) are sub-partitioned cleanly by length
      expect(intervals[1].start).toBeCloseTo(10.5, 4);
      expect(intervals[1].end).toBeGreaterThan(10.5);
      expect(intervals[1].end).toBeLessThan(11.5);
      expect(intervals[2].start).toBeCloseTo(intervals[1].end, 4);
      expect(intervals[2].end).toBeCloseTo(11.5, 4);
      // Final word extends smoothly via cadence (not snapped to 0ms)
      expect(intervals[3].end).toBeGreaterThan(11.95);

      const start = getLineSingingStartTime({ time: 9.5, words });
      const end = getLineSingingEndTime({ time: 9.5, words });
      expect(start).toBe(10.0);
      expect(end).toBe(intervals[3].end);

      // Before singing start -> all 0
      expect(calculateWordProgress(words, intervals, 9.8, false, false, false)).toEqual([0, 0, 0, 0]);

      // Mid first word -> strictly between 0 and 100, later words 0
      const p1 = calculateWordProgress(words, intervals, 10.25, true, false, false);
      expect(p1[0]).toBeCloseTo(50, 1);
      expect(p1[1]).toBe(0);

      // Mid final word -> earlier words guaranteed 100, final word sweeps smoothly even during next line display lead-in
      const finalMid = (intervals[3].start + intervals[3].end) / 2;
      const pFinal = calculateWordProgress(words, intervals, finalMid, true, false, false);
      expect(pFinal.slice(0, 3)).toEqual([100, 100, 100]);
      expect(pFinal[3]).toBeGreaterThan(40);
      expect(pFinal[3]).toBeLessThan(60);

      // Backward seek rewinds word progress monotonically without sticky 100%
      const pRewind = calculateWordProgress(words, intervals, 10.25, true, false, false);
      expect(pRewind[0]).toBeCloseTo(50, 1);
      expect(pRewind.slice(1)).toEqual([0, 0, 0]);

      // Post-line end -> all 100
      expect(calculateWordProgress(words, intervals, end + 0.1, false, true, false)).toEqual([
        100, 100, 100, 100,
      ]);
    });

    it('uses words[0].start as authoritative transition target in eLRC mode and line.time in LRC mode', () => {
      const lyrics = [
        {
          time: 8.0,
          text: 'Line one',
          words: [
            { text: 'Line', start: 10.0 },
            { text: 'one', start: 11.0 },
          ],
        },
        {
          time: 14.0,
          text: 'Line two',
          words: [
            { text: 'Line', start: 15.0 },
            { text: 'two', start: 16.0 },
          ],
        },
      ];

      expect(getLyricDisplayStartTime(lyrics[0], 'elrc')).toBe(10.0);
      expect(getLyricDisplayStartTime(lyrics[0], 'lrc')).toBe(8.0);

      // At 9.0s (after line.time 8.0s but before words[0].start 10.0s), eLRC is not active yet
      expect(computeActiveFocusIndex(lyrics, 9.0, 'elrc', true)).toEqual({
        activeLyricIndex: -1,
        focusIndex: 0,
        isHighlighted: false,
      });
      // LRC activates at line.time 8.0s
      expect(computeActiveFocusIndex(lyrics, 9.0, 'lrc', true)).toEqual({
        activeLyricIndex: 0,
        focusIndex: 0,
        isHighlighted: true,
      });
      // At 15.2s, eLRC switches cleanly to line 1
      expect(computeActiveFocusIndex(lyrics, 15.2, 'elrc', true)).toEqual({
        activeLyricIndex: 1,
        focusIndex: 1,
        isHighlighted: true,
      });
    });
  });

  describe('Line fade-out parity with Yimly AutoResponsiveLyrics', () => {
    it('fades smoothly from nextLineStartTime to fadeEndTime without collapsing on close lines', () => {
      const lyrics = parseLrc(
        `[00:10.00] <00:10.00>First <00:10.50>line
[00:12.00] <00:12.00>Second <00:12.50>line
[00:14.00] <00:14.00>Third <00:14.50>line`,
        'elrc',
      );
      const lineSingingEndTime = getLineSingingEndTime(lyrics[0]);

      const beforeNext = computeLineFadeMetrics({
        lyrics,
        lineIndex: 0,
        sectionCount: 2,
        adjustedTime: 11.8,
        displayLeadInSec: 1.5,
        lyricsFormat: 'elrc',
        highOpacity: 1,
        lineSingingEndTime,
      });
      expect(beforeNext.fadeStartTime).toBe(12.0);
      expect(beforeNext.fadeDuration).toBeGreaterThan(0.4);
      expect(beforeNext.lineOpacity).toBe(1);

      const midFadeTime = (beforeNext.fadeStartTime + beforeNext.fadeEndTime) / 2;
      const midFade = computeLineFadeMetrics({
        lyrics,
        lineIndex: 0,
        sectionCount: 2,
        adjustedTime: midFadeTime,
        displayLeadInSec: 1.5,
        lyricsFormat: 'elrc',
        highOpacity: 1,
        lineSingingEndTime,
      });
      expect(midFade.lineOpacity).toBeCloseTo(0.5, 2);

      const afterFade = computeLineFadeMetrics({
        lyrics,
        lineIndex: 0,
        sectionCount: 2,
        adjustedTime: beforeNext.fadeEndTime + 0.1,
        displayLeadInSec: 1.5,
        lyricsFormat: 'elrc',
        highOpacity: 1,
        lineSingingEndTime,
      });
      expect(afterFade.lineOpacity).toBe(0);
    });
  });

  describe('Playback sync reconciliation, pause/seek/song-change, and StageAudioEngine clock authority', () => {
    function makeSessionState(overrides: Partial<PlaybackSyncPulse> = {}): SessionStateDto {
      return {
        session: {
          id: 'sess-1',
          roomCode: 'ABC123',
          name: 'Room',
          hostUserId: 1,
          status: 'active',
          lastHostHeartbeatAt: new Date().toISOString(),
          fenceToken: 5,
          createdAt: new Date().toISOString(),
          closedAt: null,
        },
        playback: {
          sessionId: 'sess-1',
          queueItemId: 11,
          songId: 101,
          playing: true,
          positionSeconds: 20,
          durationSeconds: 180,
          variant: 'instrumental',
          lyricsFormat: 'elrc',
          lrcOffsetMs: 0,
          elrcOffsetMs: 0,
          fenceToken: 5,
          sentAtMs: 1000,
          seekEpoch: 1,
          ...overrides,
        },
        queue: [],
        degradedCoordination: false,
      };
    }

    it('rejects stale fenceToken or mismatched songId/queueItemId pulses and reconciles cleanly', () => {
      const pausedState = makeSessionState({ playing: false, positionSeconds: 42 });
      const stalePlayingPulse: PlaybackSyncPulse = {
        ...pausedState.playback,
        playing: true,
        positionSeconds: 43,
        songId: 99,
      };

      expect(shouldAcceptPlaybackSyncPulse(stalePlayingPulse, pausedState)).toBe(false);
      expect(reconcileDisplayPulse(pausedState, stalePlayingPulse)).toEqual(pausedState.playback);

      const staleFencePulse: PlaybackSyncPulse = {
        ...pausedState.playback,
        fenceToken: 4,
      };
      expect(shouldAcceptPlaybackSyncPulse(staleFencePulse, pausedState)).toBe(false);

      const validPulse: PlaybackSyncPulse = {
        ...pausedState.playback,
        positionSeconds: 42.5,
      };
      expect(shouldAcceptPlaybackSyncPulse(validPulse, pausedState)).toBe(true);
      expect(reconcileDisplayPulse(pausedState, validPulse)).toEqual(validPulse);
    });

    it('extrapolates remote display clock smoothly while playing, freezes on pause, and clamps to duration', () => {
      expect(
        computeExtrapolatedPlaybackTime({
          positionSeconds: 12.2,
          playing: true,
          durationSeconds: 180,
          elapsedMs: 250,
        }),
      ).toBeCloseTo(12.45, 3);

      expect(
        computeExtrapolatedPlaybackTime({
          positionSeconds: 12.2,
          playing: false,
          durationSeconds: 180,
          elapsedMs: 5000,
        }),
      ).toBe(12.2);

      expect(
        computeExtrapolatedPlaybackTime({
          positionSeconds: 179.8,
          playing: true,
          durationSeconds: 180,
          elapsedMs: 1000,
        }),
      ).toBe(180);
    });

    it('SessionCoordinatorService immediately reflects PAUSE/PLAY/SEEK/RESTART without stale playbackSyncCache overrides', async () => {
      const store = new InMemoryYimstaStore();
      const userRepo = new InMemoryUserRepository(store);
      const host = await userRepo.createUser({
        username: 'host',
        passwordHash: 'hash',
        role: 'admin',
      });
      const catalogRepo = new InMemoryCatalogRepository(store);
      const lib = await catalogRepo.createLibrary('Lib', '/tmp/lib');
      const artist = await catalogRepo.getOrCreateArtist('Artist');
      const song = await catalogRepo.upsertSongFromScan({
        libraryId: lib.id,
        primaryArtistId: artist.id,
        artistIds: [artist.id],
        albumId: null,
        title: 'Track One',
        normalizedTitle: 'track one',
        audioPath: '/tmp/lib/one.mp3',
        isInstrumental: false,
        duration: 200,
        fileSize: 1000,
        format: 'mp3',
      });

      const sessionRepo = new InMemorySessionRepository(store);
      const coord = new ResilientRoomCoordinator({ inMemoryStore: store, redisUnavailable: true });
      const auth = new AuthService(userRepo, {
        jwtSecret: 'user-secret-32chars-minimum-xxxxxxxx',
        guestJwtSecret: 'guest-secret-32chars-minimum-yyyyyy',
      });
      const svc = new SessionCoordinatorService(sessionRepo, coord, auth);
      const created = await svc.createSession({ hostUserId: host.id, name: 'Karaoke Room' });
      const sid = created.session.id;

      const enqueued = await svc.enqueueSong({
        sessionId: sid,
        input: { songId: song.id },
        userId: host.id,
        singerName: 'Host',
      });
      expect(enqueued.playback.playing).toBe(true);

      // Simulate Stage emitting 500ms playback:sync pulses with playing: true
      await svc.recordPlaybackSyncPulse({
        ...enqueued.playback,
        playing: true,
        positionSeconds: 34.75,
        durationSeconds: 200,
        sentAtMs: Date.now(),
      });

      // Host Remote clicks PAUSE -> returned and subsequent state MUST immediately be playing: false
      const paused = await svc.applyPlaybackCommand({
        sessionId: sid,
        command: { command: 'PAUSE' },
        actorRole: 'host_remote',
      });
      expect(paused.playback.playing).toBe(false);
      expect(paused.playback.positionSeconds).toBeCloseTo(34.75, 2);

      // Format & offset switches preserve live position while updating format/offset cleanly
      const switchedFormat = await svc.applyPlaybackCommand({
        sessionId: sid,
        command: { command: 'SET_LYRICS_FORMAT', format: 'lrc' },
        actorRole: 'stage',
      });
      expect(switchedFormat.playback.lyricsFormat).toBe('lrc');
      expect(switchedFormat.playback.playing).toBe(false);

      const nudgedOffset = await svc.applyPlaybackCommand({
        sessionId: sid,
        command: { command: 'SET_OFFSET', format: 'elrc', offsetMs: -250 },
        actorRole: 'stage',
      });
      expect(nudgedOffset.playback.elrcOffsetMs).toBe(-250);

      // Host Remote performs sub-second SEEK -> cache cleared, sub-second pos preserved, seekEpoch bumped
      const sought = await svc.applyPlaybackCommand({
        sessionId: sid,
        command: { command: 'SEEK', positionSeconds: 12.5 },
        actorRole: 'host_remote',
      });
      expect(sought.playback.positionSeconds).toBeCloseTo(12.5, 2);
      expect(sought.playback.seekEpoch).toBeGreaterThan(paused.playback.seekEpoch ?? 0);

      // Host clicks PLAY -> immediately playing: true
      const resumed = await svc.applyPlaybackCommand({
        sessionId: sid,
        command: { command: 'PLAY' },
        actorRole: 'host_remote',
      });
      expect(resumed.playback.playing).toBe(true);

      // Host clicks RESTART -> immediately resets to 0 and bumps seekEpoch
      const restarted = await svc.applyPlaybackCommand({
        sessionId: sid,
        command: { command: 'RESTART' },
        actorRole: 'stage',
      });
      expect(restarted.playback.positionSeconds).toBe(0);
      expect(restarted.playback.playing).toBe(true);
      expect(restarted.playback.seekEpoch).toBeGreaterThan(resumed.playback.seekEpoch ?? 0);
    });

    it('StageAudioEngine resets time to 0 during async song switch and honors seekEpoch restarts <= 1.5s', async () => {
      class FakeAudio {
        preload = '';
        crossOrigin: string | null = null;
        loop = false;
        volume = 1;
        currentTime = 0;
        duration = 180;
        paused = true;
        readyState = 0;
        src = '';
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
          const a = new FakeAudio();
          createdAudios.push(a);
          return a;
        }),
      );

      let resolveTicket!: (res: Response) => void;
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              resolveTicket = resolve;
            }),
        ),
      );
      vi.stubGlobal('sessionStorage', {
        getItem: () => null,
      });

      const localTimes: number[] = [];
      const emittedPulses: PlaybackSyncPulse[] = [];
      const fakeSocket = {
        emit: (_event: string, payload: PlaybackSyncPulse) => emittedPulses.push(payload),
      } as any;

      const engine = new StageAudioEngine(fakeSocket, {
        onLocalTime: (t) => localTimes.push(t),
      });

      const pulseSong1: PlaybackSyncPulse = {
        sessionId: 'sess-1',
        queueItemId: 1,
        songId: 101,
        playing: true,
        positionSeconds: 0,
        durationSeconds: 180,
        variant: 'instrumental',
        lyricsFormat: 'elrc',
        lrcOffsetMs: 0,
        elrcOffsetMs: 0,
        fenceToken: 1,
        sentAtMs: 1000,
        seekEpoch: 1,
      };

      engine.syncWithServerState(pulseSong1);
      resolveTicket(
        new Response(JSON.stringify({ ticket: 't1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await new Promise((r) => setTimeout(r, 0));

      const primary = createdAudios[0];
      primary.readyState = 1;
      primary.emit('loadedmetadata');
      primary.currentTime = 145;

      // Switch to Song 2 while Song 1 was at 145s and stream-ticket is still pending!
      engine.syncWithServerState({
        ...pulseSong1,
        queueItemId: 2,
        songId: 202,
        positionSeconds: 0,
        seekEpoch: 2,
      });

      // MUST report 0 immediately (NOT 145s from Song 1!)
      expect(engine.getCurrentTime()).toBe(0);
      expect(localTimes[localTimes.length - 1]).toBe(0);

      // Resolve Song 2 ticket and load metadata
      resolveTicket(
        new Response(JSON.stringify({ ticket: 't2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await new Promise((r) => setTimeout(r, 0));
      primary.emit('loadedmetadata');

      // Advance 0.8s into Song 2 and trigger server RESTART (drift 0.8s <= 1.5s) via bumped seekEpoch
      primary.currentTime = 0.8;
      engine.syncWithServerState({
        ...pulseSong1,
        queueItemId: 2,
        songId: 202,
        positionSeconds: 0,
        seekEpoch: 3,
      });
      expect(primary.currentTime).toBe(0);
      expect(engine.getCurrentTime()).toBe(0);

      // Paused manual seek notifies onLocalTime immediately and emits sync pulse
      primary.pause();
      engine.seek(25.4);
      expect(engine.getCurrentTime()).toBe(25.4);
      expect(localTimes[localTimes.length - 1]).toBe(25.4);
      expect(emittedPulses[emittedPulses.length - 1]?.positionSeconds).toBe(25.4);

      engine.destroy();
    });
  });
});
