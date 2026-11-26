import { describe, expect, it, vi } from 'vitest';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  AuthService,
  DomainAuthError,
  InMemoryCatalogRepository,
  InMemoryPipelineRepository,
  InMemorySessionRepository,
  InMemoryUserRepository,
  PgPipelineRepository,
  PgSessionRepository,
  PipelineService,
  ResilientRoomCoordinator,
  SessionCoordinatorService,
  SessionDomainError,
} from '@yimsta/domain';
import { KaraokeGateway } from '../../apps/api/src/realtime/karaoke.gateway.js';

async function createDomainFixture() {
  const store = new InMemoryYimstaStore();
  const userRepo = new InMemoryUserRepository(store);
  const catalogRepo = new InMemoryCatalogRepository(store);
  const sessionRepo = new InMemorySessionRepository(store);
  const coordinator = new ResilientRoomCoordinator({
    inMemoryStore: store,
    redisUnavailable: true,
  });
  const auth = new AuthService(userRepo, {
    jwtSecret: 'rm2-unit-user-secret-32-chars-minimum',
    guestJwtSecret: 'rm2-unit-guest-secret-32-chars-minimum',
  });

  const admin = await userRepo.createUser({
    username: 'admin1',
    passwordHash: 'hash',
    role: 'admin',
  });
  const hostA = await userRepo.createUser({
    username: 'hostA',
    passwordHash: 'hash',
    role: 'user',
  });
  const otherUser = await userRepo.createUser({
    username: 'otherUser',
    passwordHash: 'hash',
    role: 'user',
  });

  const lib = await catalogRepo.createLibrary('Main', '/tmp/rm2-unit-lib');
  const artist = await catalogRepo.getOrCreateArtist('Test Artist');
  const song1 = await catalogRepo.upsertSongFromScan({
    libraryId: lib.id,
    primaryArtistId: artist.id,
    artistIds: [artist.id],
    albumId: null,
    title: 'Song One',
    normalizedTitle: 'song one',
    audioPath: '/tmp/rm2-unit-lib/one.mp3',
    isInstrumental: false,
    duration: 180,
    fileSize: 1000,
    format: 'mp3',
  });
  const song2 = await catalogRepo.upsertSongFromScan({
    libraryId: lib.id,
    primaryArtistId: artist.id,
    artistIds: [artist.id],
    albumId: null,
    title: 'Song Two',
    normalizedTitle: 'song two',
    audioPath: '/tmp/rm2-unit-lib/two.mp3',
    isInstrumental: false,
    duration: 190,
    fileSize: 1000,
    format: 'mp3',
  });

  const svc = new SessionCoordinatorService(sessionRepo, coordinator, auth);
  const roomA = await svc.createSession({ hostUserId: hostA.id, name: 'Room A' });
  const roomB = await svc.createSession({ hostUserId: admin.id, name: 'Room B' });

  return {
    store,
    sessionRepo,
    svc,
    admin,
    hostA,
    otherUser,
    song1,
    song2,
    roomAId: roomA.session.id,
    roomACode: roomA.session.roomCode,
    roomBId: roomB.session.id,
    roomBCode: roomB.session.roomCode,
  };
}

describe('RM2 Domain Room Queue Authorisation Unit Invariants', () => {
  it('enforces non-host user blocking, guest ownership, queued-only delete, and display read-only rules in SessionCoordinatorService', async () => {
    const f = await createDomainFixture();

    const singerJoin = await f.svc.joinSession({
      roomCode: f.roomACode,
      displayName: 'VerifiedSinger',
      clientType: 'singer',
      audioOutput: false,
    });
    const singer2Join = await f.svc.joinSession({
      roomCode: f.roomACode,
      displayName: 'SecondSinger',
      clientType: 'singer',
      audioOutput: false,
    });
    const displayJoin = await f.svc.joinSession({
      roomCode: f.roomACode,
      displayName: 'WallScreen',
      clientType: 'display',
      audioOutput: false,
    });

    const hostActor = {
      kind: 'user' as const,
      userId: f.hostA.id,
      userRole: f.hostA.role,
      username: f.hostA.username,
    };
    const adminActor = {
      kind: 'user' as const,
      userId: f.admin.id,
      userRole: f.admin.role,
      username: f.admin.username,
    };
    const otherUserActor = {
      kind: 'user' as const,
      userId: f.otherUser.id,
      userRole: f.otherUser.role,
      username: f.otherUser.username,
    };
    const singerCtrl = await f.sessionRepo.findRoomController(f.roomAId, singerJoin.controllerId);
    const singer2Ctrl = await f.sessionRepo.findRoomController(f.roomAId, singer2Join.controllerId);
    const displayCtrl = await f.sessionRepo.findRoomController(f.roomAId, displayJoin.controllerId);

    const singerActor = {
      kind: 'guest' as const,
      controllerId: singerJoin.controllerId,
      tokenJti: singerCtrl!.tokenJti,
      clientType: 'singer' as const,
    };
    const singer2Actor = {
      kind: 'guest' as const,
      controllerId: singer2Join.controllerId,
      tokenJti: singer2Ctrl!.tokenJti,
      clientType: 'singer' as const,
    };
    const displayActor = {
      kind: 'guest' as const,
      controllerId: displayJoin.controllerId,
      tokenJti: displayCtrl!.tokenJti,
      clientType: 'display' as const,
    };

    // Explicit negative tests for guest JTI validation (missing, forged, cross-room, legacy bare controllerId)
    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomAId,
        input: { songId: f.song1.id },
        actor: { kind: 'guest', controllerId: singerJoin.controllerId, tokenJti: '', clientType: 'singer' },
      }),
    ).rejects.toThrow();

    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomAId,
        input: { songId: f.song1.id },
        controllerId: singerJoin.controllerId,
      }),
    ).rejects.toThrow(/tokenJti/i);

    await expect(
      f.svc.enqueueDownloadPlaceholder({
        sessionId: f.roomAId,
        input: { title: 'DL', artist: 'Artist' },
        downloadJobId: 'dl_legacy_missing_jti',
        controllerId: singerJoin.controllerId,
      }),
    ).rejects.toThrow(/tokenJti/i);

    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomAId,
        input: { songId: f.song1.id },
        actor: { kind: 'guest', controllerId: singerJoin.controllerId, tokenJti: 'forged_jti_999', clientType: 'singer' },
      }),
    ).rejects.toThrow(/superseded/i);

    await expect(
      f.svc.removeQueueItem({
        sessionId: f.roomAId,
        itemId: 1,
        actor: { kind: 'guest', controllerId: singerJoin.controllerId, tokenJti: '', clientType: 'singer' },
      }),
    ).rejects.toThrow(/missing required JTI/i);

    await expect(
      f.svc.removeQueueItem({
        sessionId: f.roomAId,
        itemId: 1,
        actor: { kind: 'guest', controllerId: singerJoin.controllerId, tokenJti: 'forged_jti_999', clientType: 'singer' },
      }),
    ).rejects.toThrow(/superseded/i);

    await expect(
      f.svc.reorderQueue(
        f.roomAId,
        [1],
        { kind: 'guest', controllerId: singerJoin.controllerId, tokenJti: 'forged_jti_999', clientType: 'singer' },
      ),
    ).rejects.toThrow(/superseded/i);

    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomAId,
        input: { songId: f.song1.id },
        actor: { kind: 'guest', controllerId: 'ctrl_forged_nonexistent', tokenJti: 'jti_1', clientType: 'singer' },
      }),
    ).rejects.toThrow(/not registered/i);

    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomBId,
        input: { songId: f.song1.id },
        actor: singerActor,
      }),
    ).rejects.toThrow(/not registered/i);



    // listActiveSessions scopes non-admins to rooms they host
    const hostSessions = await f.svc.listActiveSessions({ userId: f.hostA.id, role: 'user' });
    expect(hostSessions.map((s) => s.id)).toEqual([f.roomAId]);
    const otherUserSessions = await f.svc.listActiveSessions({
      userId: f.otherUser.id,
      role: 'user',
    });
    expect(otherUserSessions).toHaveLength(0);
    const adminSessions = await f.svc.listActiveSessions({ userId: f.admin.id, role: 'admin' });
    expect(adminSessions.map((s) => s.id).sort()).toEqual([f.roomAId, f.roomBId].sort());

    // Non-host user is blocked from enqueue even directly via domain service
    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomAId,
        input: { songId: f.song1.id },
        actor: otherUserActor,
      }),
    ).rejects.toThrow(DomainAuthError);

    // Display controller is blocked from enqueueSong & enqueueDownloadPlaceholder
    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomAId,
        input: { songId: f.song1.id },
        actor: displayActor,
      }),
    ).rejects.toThrow(/read-only/i);
    await expect(
      f.svc.enqueueDownloadPlaceholder({
        sessionId: f.roomAId,
        input: { title: 'DL', artist: 'Artist' },
        downloadJobId: 'dl_1',
        actor: displayActor,
      }),
    ).rejects.toThrow(/read-only/i);

    // Singer adds Song 1 -> becomes 'playing'
    const afterSinger1 = await f.svc.enqueueSong({
      sessionId: f.roomAId,
      input: { songId: f.song1.id, singerName: 'SpoofedName' },
      actor: singerActor,
    });
    expect(afterSinger1.queue).toHaveLength(1);
    const playingItem = afterSinger1.queue[0];
    expect(playingItem.status).toBe('playing');
    expect(playingItem.userName).toBe('VerifiedSinger');

    // Singer CANNOT delete their own currently 'playing' item (RM2-04)
    await expect(
      f.svc.removeQueueItem({
        sessionId: f.roomAId,
        itemId: playingItem.id,
        actor: singerActor,
      }),
    ).rejects.toThrow(/upcoming queued items/i);

    // Singer adds Song 2 ('queued'), Singer 2 adds Song 2 ('queued')
    const afterSinger2 = await f.svc.enqueueSong({
      sessionId: f.roomAId,
      input: { songId: f.song2.id },
      actor: singerActor,
    });
    const singerQueuedItem = afterSinger2.queue[1];
    expect(singerQueuedItem.status).toBe('queued');

    const afterSecondSinger = await f.svc.enqueueSong({
      sessionId: f.roomAId,
      input: { songId: f.song2.id },
      actor: singer2Actor,
    });
    const otherGuestItem = afterSecondSinger.queue[2];

    // Unjoined non-host user cannot delete any queue item
    await expect(
      f.svc.removeQueueItem({
        sessionId: f.roomAId,
        itemId: singerQueuedItem.id,
        actor: otherUserActor,
      }),
    ).rejects.toThrow(DomainAuthError);

    // Display controller cannot delete any queue item
    await expect(
      f.svc.removeQueueItem({
        sessionId: f.roomAId,
        itemId: singerQueuedItem.id,
        actor: displayActor,
      }),
    ).rejects.toThrow(/read-only/i);

    // Singer cannot delete another guest's queued item
    await expect(
      f.svc.removeQueueItem({
        sessionId: f.roomAId,
        itemId: otherGuestItem.id,
        actor: singerActor,
      }),
    ).rejects.toThrow(/only remove songs they added/i);

    // Reorder validation (RM2-06): guests/otherUser blocked; duplicates/foreign/playing/partial rejected
    await expect(
      f.svc.reorderQueue(f.roomAId, [otherGuestItem.id, singerQueuedItem.id], singerActor),
    ).rejects.toThrow(DomainAuthError);
    await expect(
      f.svc.reorderQueue(f.roomAId, [otherGuestItem.id, singerQueuedItem.id], otherUserActor),
    ).rejects.toThrow(DomainAuthError);
    await expect(
      f.svc.reorderQueue(f.roomAId, [singerQueuedItem.id, singerQueuedItem.id], hostActor),
    ).rejects.toThrow(SessionDomainError);
    await expect(
      f.svc.reorderQueue(f.roomAId, [playingItem.id, singerQueuedItem.id], hostActor),
    ).rejects.toThrow(SessionDomainError);
    await expect(
      f.svc.reorderQueue(f.roomAId, [singerQueuedItem.id], hostActor),
    ).rejects.toThrow(SessionDomainError);

    // Room B item ID must be rejected as foreign to Room A
    const roomBState = await f.svc.enqueueSong({
      sessionId: f.roomBId,
      input: { songId: f.song1.id },
      actor: adminActor,
    });
    const roomBItem = roomBState.queue[0];
    await expect(
      f.svc.reorderQueue(f.roomAId, [roomBItem.id, otherGuestItem.id], hostActor),
    ).rejects.toThrow(SessionDomainError);

    // Valid reorder succeeds for host
    const reordered = await f.svc.reorderQueue(
      f.roomAId,
      [otherGuestItem.id, singerQueuedItem.id],
      hostActor,
    );
    expect(reordered.queue.filter((q) => q.status === 'queued').map((q) => q.id)).toEqual([
      otherGuestItem.id,
      singerQueuedItem.id,
    ]);

    // Singer CAN delete their own upcoming 'queued' item
    const afterSingerDelete = await f.svc.removeQueueItem({
      sessionId: f.roomAId,
      itemId: singerQueuedItem.id,
      actor: singerActor,
    });
    expect(afterSingerDelete.queue.map((q) => q.id)).toEqual([playingItem.id, otherGuestItem.id]);

    // Skip current playing item so it transitions to 'skipped', and verify singer cannot delete it
    await f.svc.applyPlaybackCommand({
      sessionId: f.roomAId,
      command: { command: 'SKIP' },
      actorRole: 'host_remote',
    });
    await expect(
      f.svc.removeQueueItem({
        sessionId: f.roomAId,
        itemId: playingItem.id,
        actor: singerActor,
      }),
    ).rejects.toThrow(/upcoming queued items/i);

    // Admin can still remove any item (including Room A's now-playing item)
    const afterAdminRemove = await f.svc.removeQueueItem({
      sessionId: f.roomAId,
      itemId: otherGuestItem.id,
      actor: adminActor,
    });
    expect(afterAdminRemove.queue).toHaveLength(0);

    // Negative test: Revoked controller cannot mutate queue
    await f.svc.leaveSession(f.roomAId, singer2Join.controllerId);
    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomAId,
        input: { songId: f.song2.id },
        actor: singer2Actor,
      }),
    ).rejects.toThrow(/revoked/i);

    // Closed room blocks queue mutations (RM2-03) and revoked controller blocks inside lock
    await f.svc.closeSession(f.roomAId, f.hostA.id, f.hostA.role);
    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomAId,
        input: { songId: f.song1.id },
        actor: hostActor,
      }),
    ).rejects.toThrow(SessionDomainError);
    await expect(
      f.svc.reorderQueue(f.roomAId, [1], hostActor),
    ).rejects.toThrow(SessionDomainError);

    // Re-test in-lock controller revocation/supersession on Room B
    const bSinger = await f.svc.joinSession({
      roomCode: f.roomBCode,
      displayName: 'BSinger',
      clientType: 'singer',
      audioOutput: false,
    });
    const decoded = f['store'];
    const ctrlRec = decoded.data.roomControllers.find((c) => c.controllerId === bSinger.controllerId)!;
    const staleJtiActor = {
      kind: 'guest' as const,
      controllerId: bSinger.controllerId,
      tokenJti: ctrlRec.tokenJti,
      clientType: 'singer' as const,
    };
    await f.svc.joinSession(
      {
        roomCode: f.roomBCode,
        controllerId: bSinger.controllerId,
        displayName: 'BSinger',
        clientType: 'singer',
        audioOutput: false,
      },
      { guestJwt: bSinger.guestJwt },
    );
    await expect(
      f.svc.enqueueSong({
        sessionId: f.roomBId,
        input: { songId: f.song1.id },
        actor: staleJtiActor,
      }),
    ).rejects.toThrow(/superseded/i);
  });

  it('aborts unqueued download jobs cleanly and scopes PostgreSQL repository SQL statements by session_id and queued status', async () => {
    const store = new InMemoryYimstaStore();
    const pipelineRepo = new InMemoryPipelineRepository(store);
    const enqueueSpy = vi.fn(async () => {});
    const pipelineService = new PipelineService(pipelineRepo, undefined, {
      enqueueDownloadTrack: enqueueSpy,
      enqueueReplacement: vi.fn(async () => {}),
    });

    const { job, tracks } = await pipelineService.createDownloadJob({
      userId: null,
      defaultLibraryId: 1,
      deferQueueDispatch: true,
      request: {
        libraryId: 1,
        tracks: [
          {
            title: 'Deferred Song',
            artist: 'Artist',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            sessionId: 'sess-abort',
          },
        ],
      },
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(store.data.downloadJobs).toHaveLength(1);
    expect(store.data.downloadTrackJobs).toHaveLength(1);
    expect(store.data.outboxEvents).toHaveLength(1);

    await pipelineService.abortUnqueuedDownloadJob(job.id);
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(store.data.downloadJobs).toHaveLength(0);
    expect(store.data.downloadTrackJobs).toHaveLength(0);
    expect(store.data.outboxEvents).toHaveLength(0);
    expect(tracks).toHaveLength(1);

    // Verify PostgreSQL repository SQL query contracts directly
    const pgQueries: Array<{ sql: string; params?: unknown[] }> = [];
    const fakeClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        pgQueries.push({ sql, params });
        return { rows: [], rowCount: sql.includes('UPDATE queue_items') ? 0 : 1 };
      }),
    };
    const fakeDb = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        pgQueries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }),
      withTransaction: vi.fn(async (fn: any) => fn({}, fakeClient)),
    };

    const pgSessionRepo = new PgSessionRepository(fakeDb as any);
    await pgSessionRepo.deleteQueueItem(42, 'sess-1');
    expect(pgQueries[0]).toEqual({
      sql: 'DELETE FROM queue_items WHERE id = $1 AND session_id = $2',
      params: [42, 'sess-1'],
    });

    await expect(pgSessionRepo.reorderQueueItems('sess-1', [99])).rejects.toThrow(SessionDomainError);
    expect(pgQueries[1].sql).toContain(`status = 'queued'`);

    const pgPipelineRepo = new PgPipelineRepository(fakeDb as any);
    await pgPipelineRepo.deleteDownloadJobArtifacts('dl_123');
    expect(pgQueries.slice(2).map((q) => q.sql)).toEqual([
      'DELETE FROM outbox_events WHERE trace_id = $1',
      'DELETE FROM download_track_jobs WHERE download_job_id = $1',
      'DELETE FROM download_jobs WHERE id = $1',
    ]);
  });

  it('authenticates Socket.IO explicit auth.guestJwt over background yimsta_token cookie without fallback on invalid guestJwt', async () => {
    const f = await createDomainFixture();
    const join = await f.svc.joinSession({
      roomCode: f.roomACode,
      displayName: 'SocketGuest',
      clientType: 'singer',
      audioOutput: false,
    });
    const ctx = {
      authService: (f.svc as any).auth,
      usersRepo: {
        findById: vi.fn().mockResolvedValue(f.otherUser),
      },
      sessionRepo: f.sessionRepo,
      sessionCoordinator: f.svc,
      coordination: { isRedisHealthy: () => true },
      onSessionStateChanged: null,
    };
    const gateway = new KaraokeGateway(ctx as any);
    const plainJwt = (f.svc as any).auth.signUserToken({
      id: f.otherUser.id,
      username: f.otherUser.username,
      role: f.otherUser.role,
    });

    // 1. Both cookie AND auth.guestJwt -> authenticates as guest, joins guest, rejects stage
    const dualSocket = {
      id: 'sock-dual',
      data: {} as Record<string, unknown>,
      handshake: {
        auth: { guestJwt: join.guestJwt },
        headers: { cookie: `yimsta_token=${encodeURIComponent(plainJwt)}` },
      },
      join: vi.fn(),
      leave: vi.fn(),
      emit: vi.fn(),
      disconnect: vi.fn(),
    };
    await gateway.handleConnection(dualSocket as any);
    expect(dualSocket.disconnect).not.toHaveBeenCalled();

    const guestJoinAck = await gateway.onRoomJoin(dualSocket as any, {
      sessionId: f.roomAId,
      role: 'guest',
    });
    expect(guestJoinAck.ok).toBe(true);

    const stageJoinAck = await gateway.onRoomJoin(dualSocket as any, {
      sessionId: f.roomAId,
      role: 'stage',
    });
    expect(stageJoinAck.ok).toBe(false);

    // 2. Both cookie AND invalid auth.guestJwt -> rejects handshake, does NOT fall back to yimsta_token cookie
    const badGuestSocket = {
      id: 'sock-bad-guest',
      handshake: {
        auth: { guestJwt: 'invalid.guest.jwt' },
        headers: { cookie: `yimsta_token=${encodeURIComponent(plainJwt)}` },
      },
      emit: vi.fn(),
      disconnect: vi.fn(),
    };
    await gateway.handleConnection(badGuestSocket as any);
    expect(badGuestSocket.disconnect).toHaveBeenCalledWith(true);
  });
});
