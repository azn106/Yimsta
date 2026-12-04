import { describe, expect, it } from 'vitest';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  AuthService,
  InMemoryCatalogRepository,
  InMemorySessionRepository,
  InMemoryUserRepository,
  ResilientRoomCoordinator,
  SessionCoordinatorService,
} from '@yimsta/domain';
import { shouldAcceptPlaybackSyncPulse } from '@yimsta/shared';
import type { PlaybackSyncPulse, SessionStateDto } from '@yimsta/contracts';

async function createFixture() {
  const store = new InMemoryYimstaStore();
  const users = new InMemoryUserRepository(store);
  const catalog = new InMemoryCatalogRepository(store);
  const sessions = new InMemorySessionRepository(store);
  const auth = new AuthService(users, {
    jwtSecret: 'rm6-user-secret-32-characters-min',
    guestJwtSecret: 'rm6-guest-secret-32-characters-min',
  });
  const host = await users.createUser({ username: 'rm6-host', passwordHash: 'hash', role: 'admin' });
  const nextHost = await users.createUser({ username: 'rm6-next-host', passwordHash: 'hash', role: 'user' });
  const library = await catalog.createLibrary('RM6', '/tmp/rm6');
  const artist = await catalog.getOrCreateArtist('RM6 Artist');
  const song = await catalog.upsertSongFromScan({
    libraryId: library.id,
    primaryArtistId: artist.id,
    artistIds: [artist.id],
    albumId: null,
    title: 'RM6 Track',
    normalizedTitle: 'rm6 track',
    audioPath: '/tmp/rm6/track.mp3',
    isInstrumental: false,
    duration: 180,
    fileSize: 1024,
    format: 'mp3',
  });
  const coordinator = new ResilientRoomCoordinator({
    inMemoryStore: store,
    redisUnavailable: true,
  });
  const service = new SessionCoordinatorService(sessions, coordinator, auth);
  const created = await service.createSession({ hostUserId: host.id, name: 'RM6 Room' });
  const state = await service.enqueueSong({
    sessionId: created.session.id,
    input: { songId: song.id },
    userId: host.id,
  });
  return { service, sessionId: created.session.id, host, nextHost, songId: song.id, state };
}

describe('RM6 exact playback fencing and synchronisation authority', () => {
  it('rejects future fence tokens and future playback/seek epochs', async () => {
    const f = await createFixture();
    const state = await f.service.getSessionState(f.sessionId);
    const basePulse: PlaybackSyncPulse = {
      ...state.playback,
      positionSeconds: 12,
      sentAtMs: Date.now(),
    };

    await expect(
      f.service.recordPlaybackSyncPulse({
        ...basePulse,
        fenceToken: state.session.fenceToken + 1,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'FUTURE_FENCE_TOKEN' });

    const epochlessPulse = { ...basePulse };
    delete epochlessPulse.playbackEpoch;
    delete epochlessPulse.seekEpoch;
    await expect(
      f.service.recordPlaybackSyncPulse(epochlessPulse),
    ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_PLAYBACK_EPOCH' });

    await expect(
      f.service.recordPlaybackSyncPulse({
        ...basePulse,
        playbackEpoch: (state.playback.playbackEpoch ?? 0) + 1,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'FUTURE_PLAYBACK_EPOCH' });

    await expect(
      f.service.recordPlaybackSyncPulse({
        ...basePulse,
        seekEpoch: (state.playback.seekEpoch ?? 0) + 1,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'FUTURE_SEEK_EPOCH' });

    await expect(
      f.service.applyPlaybackCommand({
        sessionId: f.sessionId,
        command: { command: 'PAUSE', fenceToken: state.session.fenceToken + 1 },
        actorRole: 'host_remote',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'FUTURE_FENCE_TOKEN' });
  });

  it('prevents overlapping seeks and delayed pre-seek pulses from rewinding newer playback', async () => {
    const f = await createFixture();
    const beforeSeek = await f.service.getSessionState(f.sessionId);

    const firstSeek = await f.service.applyPlaybackCommand({
      sessionId: f.sessionId,
      command: {
        command: 'SEEK',
        positionSeconds: 35,
        fenceToken: beforeSeek.session.fenceToken,
      },
      actorRole: 'stage',
    });
    const secondSeek = await f.service.applyPlaybackCommand({
      sessionId: f.sessionId,
      command: {
        command: 'SEEK',
        positionSeconds: 72,
        fenceToken: firstSeek.session.fenceToken,
      },
      actorRole: 'stage',
    });

    expect(secondSeek.playback.positionSeconds).toBe(72);
    expect(secondSeek.playback.seekEpoch).toBeGreaterThan(firstSeek.playback.seekEpoch ?? 0);
    expect(secondSeek.playback.playbackEpoch).toBeGreaterThan(firstSeek.playback.playbackEpoch ?? 0);

    await expect(
      f.service.recordPlaybackSyncPulse({
        ...beforeSeek.playback,
        fenceToken: secondSeek.session.fenceToken,
        playing: true,
        positionSeconds: 4,
        sentAtMs: Date.now(),
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_PLAYBACK_EPOCH' });

    await expect(
      f.service.recordPlaybackSyncPulse({
        ...beforeSeek.playback,
        fenceToken: secondSeek.session.fenceToken,
        playbackEpoch: secondSeek.playback.playbackEpoch,
        seekEpoch: beforeSeek.playback.seekEpoch,
        positionSeconds: 4,
        sentAtMs: Date.now(),
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_SEEK_EPOCH' });

    const latest = await f.service.getSessionState(f.sessionId);
    expect(latest.playback.positionSeconds).toBe(72);
    expect(latest.playback.seekEpoch).toBe(secondSeek.playback.seekEpoch);
  });

  it('invalidates old playback authority on host transfer and never serves stale cache', async () => {
    const f = await createFixture();
    const before = await f.service.getSessionState(f.sessionId);
    await f.service.recordPlaybackSyncPulse({
      ...before.playback,
      positionSeconds: 48,
      sentAtMs: Date.now(),
    });
    // This second pulse is cached but deliberately below the five-second DB persistence cadence.
    await f.service.recordPlaybackSyncPulse({
      ...before.playback,
      positionSeconds: 60,
      sentAtMs: Date.now(),
    });

    const cached = await f.service.getSessionState(f.sessionId);
    expect(cached.playback.positionSeconds).toBe(60);

    const transferred = await f.service.transferHost({
      sessionId: f.sessionId,
      newHostUserId: f.nextHost.id,
      actingUserId: f.host.id,
      actingUserRole: f.host.role,
      expectedFenceToken: cached.session.fenceToken,
    });

    await expect(
      f.service.recordPlaybackSyncPulse({
        ...before.playback,
        positionSeconds: 2,
        sentAtMs: Date.now(),
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_FENCE_TOKEN' });

    await expect(
      f.service.recordPlaybackSyncPulse({
        ...before.playback,
        fenceToken: transferred.session.fenceToken,
        positionSeconds: 2,
        sentAtMs: Date.now(),
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'STALE_PLAYBACK_EPOCH' });

    const latest = await f.service.getSessionState(f.sessionId);
    expect(latest.session.hostUserId).toBe(f.nextHost.id);
    expect(latest.playback.positionSeconds).toBe(48);
  });

  it('display reconciliation rejects future authority instead of accepting it as newer', () => {
    const state: SessionStateDto = {
      session: {
        id: 'rm6-room',
        roomCode: 'RM6001',
        name: 'RM6',
        hostUserId: 1,
        status: 'active',
        lastHostHeartbeatAt: new Date().toISOString(),
        fenceToken: 7,
        createdAt: new Date().toISOString(),
        closedAt: null,
      },
      playback: {
        sessionId: 'rm6-room',
        queueItemId: 1,
        songId: 1,
        playing: true,
        positionSeconds: 20,
        durationSeconds: 180,
        variant: 'instrumental',
        lyricsFormat: 'elrc',
        lrcOffsetMs: 0,
        elrcOffsetMs: 0,
        fenceToken: 7,
        sentAtMs: 1000,
        seekEpoch: 2,
        playbackEpoch: 3,
      },
      queue: [],
      degradedCoordination: false,
    };
    const futurePulse: PlaybackSyncPulse = {
      ...state.playback,
      fenceToken: 8,
      playbackEpoch: 4,
      seekEpoch: 3,
      positionSeconds: 99,
    };

    expect(shouldAcceptPlaybackSyncPulse(futurePulse, state)).toBe(false);
    expect(shouldAcceptPlaybackSyncPulse({ ...futurePulse, fenceToken: 7 }, state)).toBe(false);
  });
});
