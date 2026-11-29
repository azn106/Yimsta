import crypto from 'node:crypto';
import type {
  ClientRole,
  DownloadTrackFailedPayload,
  DownloadTrackProcessingPayload,
  EnqueueDownloadRequest,
  EnqueueSongRequest,
  JoinSessionRequest,
  MediaTrackReadyPayload,
  PlaybackCommand,
  PlaybackSyncPulse,
  QueueItemDto,
  SessionStateDto,
} from '@yimsta/contracts';
import type {
  QueueItemRecord,
  RoomControllerRecord,
  RoomStateRecord,
  SessionRecord,
  SongRecord,
  StoredOutboxEvent,
} from '@yimsta/db';
import type { RoomCoordinationPort } from './coordination.js';
import { AuthService, DomainAuthError } from './auth-service.js';

export class SessionDomainError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SessionDomainError';
  }
}

export type RoomQueueActor =
  | {
      kind: 'user';
      userId: number;
      userRole: 'admin' | 'user';
      username?: string;
    }
  | {
      kind: 'guest';
      controllerId: string;
      tokenJti: string;
      displayName?: string;
      clientType?: 'singer' | 'display';
    };

export interface SessionRepositoryPort {
  withTransaction<T>(fn: () => Promise<T>): Promise<T>;
  findActiveSessionByCode(roomCode: string): Promise<SessionRecord | null>;
  findSessionById(sessionId: string, options?: { forUpdate?: boolean }): Promise<SessionRecord | null>;
  listActiveSessions(filter?: { hostUserId?: number }): Promise<SessionRecord[]>;
  listStaleActiveSessions(cutoff: Date): Promise<SessionRecord[]>;
  createSession(params: {
    id: string;
    roomCode: string;
    name: string;
    hostUserId: number;
    defaultVariant: 'original' | 'instrumental';
    defaultLyricsFormat: 'lrc' | 'elrc';
  }): Promise<{ session: SessionRecord; state: RoomStateRecord }>;
  advanceSessionFenceToken(sessionId: string, nextFenceToken: number): Promise<SessionRecord>;
  closeSession(
    sessionId: string,
    closedAt: Date,
    options?: { expectedFenceToken?: number },
  ): Promise<SessionRecord | null>;
  updateHostHeartbeat(
    sessionId: string,
    at: Date,
    options?: { expectedFenceToken?: number },
  ): Promise<void>;
  updateSessionHost(
    sessionId: string,
    hostUserId: number,
    options?: { expectedFenceToken?: number },
  ): Promise<SessionRecord | null>;
  upsertRoomController(params: {
    sessionId: string;
    controllerId: string;
    displayName: string;
    clientType: 'singer' | 'display';
    tokenJti: string;
  }): Promise<RoomControllerRecord>;
  findRoomController(
    sessionId: string,
    controllerId: string,
  ): Promise<RoomControllerRecord | null>;
  revokeRoomController(sessionId: string, controllerId: string): Promise<void>;
  getRoomState(sessionId: string): Promise<RoomStateRecord | null>;
  updateRoomState(
    sessionId: string,
    patch: Partial<RoomStateRecord>,
    options?: { expectedFenceToken?: number },
  ): Promise<RoomStateRecord>;
  listQueue(sessionId: string): Promise<QueueItemRecord[]>;
  findQueueItemById(itemId: number): Promise<QueueItemRecord | null>;
  insertQueueItem(params: {
    sessionId: string;
    songId: number | null;
    downloadJobId: string | null;
    downloadStatus: 'queued' | 'downloading' | 'processing' | 'ready' | 'failed' | null;
    songTitle: string;
    artistName: string;
    userId: number | null;
    controllerId: string | null;
    userName: string | null;
    status: 'queued' | 'playing';
    expectedFenceToken?: number;
  }): Promise<QueueItemRecord>;
  updateQueueItem(
    itemId: number,
    patch: Partial<QueueItemRecord>,
    options?: { expectedFenceToken?: number; sessionId?: string },
  ): Promise<QueueItemRecord | null>;
  deleteQueueItem(
    itemId: number,
    sessionId?: string,
    options?: { expectedFenceToken?: number },
  ): Promise<void>;
  reorderQueueItems(
    sessionId: string,
    orderedIds: number[],
    options?: { expectedFenceToken?: number },
  ): Promise<void>;
  findSongSummary(songId: number): Promise<{ song: SongRecord; artistName: string } | null>;
  updateQueueItemsByDownloadJob(
    downloadJobId: string,
    patch: Partial<QueueItemRecord>,
  ): Promise<QueueItemRecord[]>;
}

function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return code;
}

export class SessionCoordinatorService {
  private readonly playbackSyncCache = new Map<
    string,
    {
      pulse: PlaybackSyncPulse;
      persistedAtMs: number;
      lastPersistedPlaying: boolean;
      lastPersistedSongId: number | null;
      lastPersistedPositionSeconds: number;
    }
  >();
  private readonly seekEpochs = new Map<string, number>();
  private readonly playbackEpochs = new Map<string, number>();
  private readonly explicitlyPaused = new Set<string>();
  private onGuestControllerRevoked?: (sessionId: string, controllerId: string) => Promise<void> | void;

  private nextSeekEpochValue(sessionId: string, persistedEpoch = 0): number {
    return Math.max(this.seekEpochs.get(sessionId) ?? 0, persistedEpoch) + 1;
  }

  private nextPlaybackEpochValue(sessionId: string, persistedEpoch = 0): number {
    return Math.max(this.playbackEpochs.get(sessionId) ?? 0, persistedEpoch) + 1;
  }

  private assertNotStaleFenceToken(
    suppliedFenceToken: number | undefined,
    previousFenceToken: number,
    message = 'Mutation rejected due to stale fenceToken',
  ): void {
    if (suppliedFenceToken !== undefined && suppliedFenceToken !== previousFenceToken) {
      const isStale = suppliedFenceToken < previousFenceToken;
      throw new SessionDomainError(
        409,
        isStale ? 'STALE_FENCE_TOKEN' : 'FUTURE_FENCE_TOKEN',
        message,
      );
    }
  }

  constructor(
    private readonly repo: SessionRepositoryPort,
    private readonly coordinator: RoomCoordinationPort,
    private readonly auth: AuthService,
    private readonly defaults: {
      audioMode: 'original' | 'instrumental';
      lyricsMode: 'lrc' | 'elrc';
      heartbeatTimeoutMs: number;
    } = {
      audioMode: 'instrumental',
      lyricsMode: 'elrc',
      heartbeatTimeoutMs: 45_000,
    },
  ) {}

  setOnGuestControllerRevoked(
    handler: (sessionId: string, controllerId: string) => Promise<void> | void,
  ): void {
    this.onGuestControllerRevoked = handler;
  }

  async createSession(params: {
    hostUserId: number;
    name: string;
  }): Promise<SessionStateDto> {
    const id = crypto.randomUUID();
    let roomCode = generateRoomCode();
    for (let i = 0; i < 5; i++) {
      const existing = await this.repo.findActiveSessionByCode(roomCode);
      if (!existing) break;
      roomCode = generateRoomCode();
    }

    await this.repo.createSession({
      id,
      roomCode,
      name: params.name.trim() || 'Yimsta Room',
      hostUserId: params.hostUserId,
      defaultVariant: this.defaults.audioMode,
      defaultLyricsFormat: this.defaults.lyricsMode,
    });

    return this.getSessionState(id);
  }

  async listActiveSessions(actor?: { userId: number; role: 'admin' | 'user' }): Promise<SessionRecord[]> {
    if (actor && actor.role !== 'admin') {
      return this.repo.listActiveSessions({ hostUserId: actor.userId });
    }
    return this.repo.listActiveSessions();
  }

  async joinSession(
    input: JoinSessionRequest,
    proof?: { guestJwt?: string },
  ): Promise<{
    sessionId: string;
    roomCode: string;
    controllerId: string;
    displayName: string;
    clientType: 'singer' | 'display';
    guestJwt: string;
    expiresAt: string;
  }> {
    const session = await this.repo.findActiveSessionByCode(input.roomCode.trim().toUpperCase());
    if (!session || session.status !== 'active') {
      throw new SessionDomainError(404, 'ROOM_NOT_FOUND', 'Room code is invalid or session has closed');
    }

    const requestedControllerId = input.controllerId?.trim() || undefined;
    const candidateGuestJwt = proof?.guestJwt?.trim() || input.guestJwt?.trim() || undefined;
    const isReclaim = Boolean(candidateGuestJwt);

    let controllerId: string;
    if (requestedControllerId && !candidateGuestJwt) {
      throw new DomainAuthError(
        403,
        'GUEST_PROOF_REQUIRED',
        'A valid guestJwt for this active room is required to reconnect with an existing controllerId',
      );
    }

    if (candidateGuestJwt) {
      const verified = this.auth.verifyGuestToken(candidateGuestJwt, session.id);
      if (requestedControllerId && requestedControllerId !== verified.controllerId) {
        throw new DomainAuthError(
          403,
          'GUEST_IDENTITY_MISMATCH',
          'guestJwt does not match the requested controllerId',
        );
      }
      const existingCtrl = await this.repo.findRoomController(session.id, verified.controllerId);
      if (!existingCtrl) {
        throw new DomainAuthError(401, 'GUEST_NOT_FOUND', 'Guest session controller is not registered');
      }
      if (existingCtrl.revoked) {
        throw new DomainAuthError(
          403,
          'GUEST_REVOKED',
          'Guest session controller has been revoked and cannot be restored',
        );
      }
      if (existingCtrl.tokenJti !== verified.jti) {
        throw new DomainAuthError(
          401,
          'GUEST_TOKEN_SUPERSEDED',
          'Guest token has been superseded by a newer session',
        );
      }
      controllerId = verified.controllerId;
    } else {
      controllerId = `ctrl_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }

    const jti = crypto.randomUUID();

    const { guestJwt, claims } = this.auth.issueGuestToken({
      sessionId: session.id,
      controllerId,
      displayName: input.displayName,
      clientType: input.clientType,
      jti,
    });

    await this.repo.upsertRoomController({
      sessionId: session.id,
      controllerId,
      displayName: input.displayName,
      clientType: input.clientType,
      tokenJti: jti,
    });

    if (isReclaim) {
      await this.onGuestControllerRevoked?.(session.id, controllerId);
    }

    return {
      sessionId: session.id,
      roomCode: session.roomCode,
      controllerId,
      displayName: input.displayName,
      clientType: input.clientType,
      guestJwt,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    };
  }

  async leaveSession(sessionId: string, controllerId: string): Promise<void> {
    await this.repo.revokeRoomController(sessionId, controllerId);
    await this.onGuestControllerRevoked?.(sessionId, controllerId);
  }

  async assertValidGuestController(
    sessionId: string,
    controllerId: string,
    expectedTokenJti?: string,
  ): Promise<RoomControllerRecord> {
    const session = await this.repo.findSessionById(sessionId);
    if (!session || session.status !== 'active') {
      throw new DomainAuthError(
        403,
        'GUEST_SESSION_CLOSED',
        'Room session is closed or no longer active',
      );
    }
    const ctrl = await this.repo.findRoomController(sessionId, controllerId);
    if (!ctrl) {
      throw new DomainAuthError(401, 'GUEST_NOT_FOUND', 'Guest session controller is not registered');
    }
    if (ctrl.revoked) {
      throw new DomainAuthError(403, 'GUEST_REVOKED', 'Guest session controller has left or been revoked');
    }
    if (expectedTokenJti && ctrl.tokenJti !== expectedTokenJti) {
      throw new DomainAuthError(
        401,
        'GUEST_TOKEN_SUPERSEDED',
        'Guest token has been superseded by a newer session',
      );
    }
    return ctrl;
  }

  async closeSession(
    sessionId: string,
    actingUserId?: number,
    actingUserRole?: 'admin' | 'user',
    expectedFenceToken?: number,
  ): Promise<SessionRecord> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async (ctx) => {
      this.assertNotStaleFenceToken(
        expectedFenceToken,
        ctx.previousFenceToken,
        'Session close rejected due to stale fenceToken',
      );
      const closed = await this.repo.withTransaction(async () => {
        const session = await this.repo.findSessionById(sessionId, { forUpdate: true });
        if (!session) {
          throw new SessionDomainError(404, 'SESSION_NOT_FOUND', `Session ${sessionId} not found`);
        }
        if (
          actingUserId !== undefined &&
          actingUserRole !== 'admin' &&
          session.hostUserId !== actingUserId
        ) {
          throw new DomainAuthError(
            403,
            'FORBIDDEN_HOST_ONLY',
            'Only the room host or an administrator may close this session',
          );
        }
        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(sessionId, ctx.fenceToken);
        const closedSession = await this.repo.closeSession(sessionId, new Date(), {
          expectedFenceToken: ctx.fenceToken,
        });
        await this.repo.updateRoomState(
          sessionId,
          {
            playing: false,
          },
          { expectedFenceToken: ctx.fenceToken },
        );
        return closedSession!;
      });

      this.playbackSyncCache.delete(sessionId);
      this.seekEpochs.delete(sessionId);
      this.playbackEpochs.delete(sessionId);
      this.explicitlyPaused.delete(sessionId);
      return closed;
    });
    return coordinated.result;
  }

  async transferHost(params: {
    sessionId: string;
    newHostUserId: number;
    actingUserId?: number;
    actingUserRole?: 'admin' | 'user';
    expectedFenceToken?: number;
  }): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async (ctx) => {
      this.assertNotStaleFenceToken(
        params.expectedFenceToken,
        ctx.previousFenceToken,
        'Host transfer rejected due to stale fenceToken',
      );

      const postCommit = await this.repo.withTransaction(async () => {
        const session = await this.repo.findSessionById(params.sessionId, { forUpdate: true });
        if (!session || session.status !== 'active') {
          throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not found or closed');
        }
        if (
          params.actingUserId !== undefined &&
          params.actingUserRole !== 'admin' &&
          session.hostUserId !== params.actingUserId
        ) {
          throw new DomainAuthError(
            403,
            'FORBIDDEN_HOST_ONLY',
            'Only the room host or an administrator may transfer host authority',
          );
        }
        const state = await this.repo.getRoomState(params.sessionId);
        const nextPlaybackEpoch = this.nextPlaybackEpochValue(
          params.sessionId,
          state?.playbackEpoch ?? 0,
        );
        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(params.sessionId, ctx.fenceToken);
        const updatedSession = await this.repo.updateSessionHost(
          params.sessionId,
          params.newHostUserId,
          { expectedFenceToken: ctx.fenceToken },
        );
        if (!updatedSession) {
          throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not found or closed');
        }
        await this.repo.updateRoomState(
          params.sessionId,
          { playbackEpoch: nextPlaybackEpoch },
          { expectedFenceToken: ctx.fenceToken },
        );
        return () => {
          this.playbackSyncCache.delete(params.sessionId);
          this.playbackEpochs.set(params.sessionId, nextPlaybackEpoch);
        };
      });

      postCommit();
    });
    return this.getSessionState(params.sessionId, coordinated.degradedCoordination);
  }

  async recordHostHeartbeat(sessionId: string, fenceToken?: number): Promise<{ fenceToken: number }> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async (ctx) => {
      this.assertNotStaleFenceToken(
        fenceToken,
        ctx.previousFenceToken,
        'Stale host heartbeat fence token',
      );
      return this.repo.withTransaction(async () => {
        const session = await this.repo.findSessionById(sessionId, { forUpdate: true });
        if (!session || session.status !== 'active') {
          throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session is not active');
        }
        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(sessionId, ctx.fenceToken);
        await this.repo.updateHostHeartbeat(sessionId, new Date(), {
          expectedFenceToken: ctx.fenceToken,
        });
        return ctx.fenceToken;
      });
    });
    return { fenceToken: coordinated.fenceToken };
  }

  async updateLyricsSettings(
    sessionId: string,
    settings: Record<string, unknown>,
    expectedFenceToken?: number,
  ): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async (ctx) => {
      this.assertNotStaleFenceToken(
        expectedFenceToken,
        ctx.previousFenceToken,
        'Lyrics settings update rejected due to stale fenceToken',
      );
      await this.repo.withTransaction(async () => {
        const session = await this.repo.findSessionById(sessionId, { forUpdate: true });
        if (!session || session.status !== 'active') {
          throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session is not active');
        }
        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(sessionId, ctx.fenceToken);
        await this.repo.updateRoomState(
          sessionId,
          { lyricsSettings: settings },
          { expectedFenceToken: ctx.fenceToken },
        );
      });
    });
    return this.getSessionState(sessionId, coordinated.degradedCoordination);
  }

  async recordPlaybackSyncPulse(
    pulse: PlaybackSyncPulse,
    nowMs = Date.now(),
  ): Promise<{ persisted: boolean }> {
    const outcome = await this.repo.withTransaction(async () => {
      const session = await this.repo.findSessionById(pulse.sessionId, { forUpdate: true });
      if (!session || session.status !== 'active') {
        throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session is not active');
      }
      if (pulse.fenceToken !== session.fenceToken) {
        const isStale = pulse.fenceToken < session.fenceToken;
        throw new SessionDomainError(
          409,
          isStale ? 'STALE_FENCE_TOKEN' : 'FUTURE_FENCE_TOKEN',
          isStale
            ? 'Playback sync pulse rejected due to stale fenceToken'
            : 'Playback sync pulse rejected due to a future fenceToken',
        );
      }
      const roomState = await this.repo.getRoomState(pulse.sessionId);
      const cached = this.playbackSyncCache.get(pulse.sessionId);
      if (
        pulse.playbackEpoch === undefined &&
        pulse.playing &&
        (this.explicitlyPaused.has(pulse.sessionId) || (cached && !cached.lastPersistedPlaying))
      ) {
        throw new SessionDomainError(
          409,
          'STALE_PLAYBACK_STATE',
          'Un-epoched playing pulse rejected while session is paused',
        );
      }
      const currentPlaybackEpoch = Math.max(
        this.playbackEpochs.get(pulse.sessionId) ?? 0,
        roomState?.playbackEpoch ?? 0,
      );
      const suppliedPlaybackEpoch = pulse.playbackEpoch ?? 0;
      if (suppliedPlaybackEpoch !== currentPlaybackEpoch) {
        const isStale = suppliedPlaybackEpoch < currentPlaybackEpoch;
        throw new SessionDomainError(
          409,
          isStale ? 'STALE_PLAYBACK_EPOCH' : 'FUTURE_PLAYBACK_EPOCH',
          isStale
            ? 'Playback sync pulse rejected due to stale playbackEpoch'
            : 'Playback sync pulse rejected due to a future playbackEpoch',
        );
      }
      const currentSeekEpoch = Math.max(
        this.seekEpochs.get(pulse.sessionId) ?? 0,
        roomState?.seekEpoch ?? 0,
      );
      const suppliedSeekEpoch = pulse.seekEpoch ?? 0;
      if (suppliedSeekEpoch !== currentSeekEpoch) {
        const isStale = suppliedSeekEpoch < currentSeekEpoch;
        throw new SessionDomainError(
          409,
          isStale ? 'STALE_SEEK_EPOCH' : 'FUTURE_SEEK_EPOCH',
          isStale
            ? 'Playback sync pulse rejected due to stale seekEpoch'
            : 'Playback sync pulse rejected due to a future seekEpoch',
        );
      }

      const prev =
        cached &&
        cached.pulse.fenceToken === session.fenceToken &&
        (cached.pulse.playbackEpoch ?? 0) === currentPlaybackEpoch &&
        (cached.pulse.seekEpoch ?? 0) === currentSeekEpoch
          ? cached
          : undefined;

      const stateChanged =
        !prev ||
        prev.lastPersistedPlaying !== pulse.playing ||
        prev.lastPersistedSongId !== pulse.songId;
      const elapsedMs = prev ? nowMs - prev.persistedAtMs : Number.POSITIVE_INFINITY;
      const driftedSec = prev
        ? Math.abs(pulse.positionSeconds - prev.lastPersistedPositionSeconds)
        : Number.POSITIVE_INFINITY;
      const shouldPersist = stateChanged || (elapsedMs >= 5000 && driftedSec >= 5);

      if (shouldPersist) {
        await this.repo.updateRoomState(
          pulse.sessionId,
          {
            positionSeconds: Math.round(pulse.positionSeconds),
            positionMs: Math.round(pulse.positionSeconds * 1000),
            playing: pulse.playing,
            durationSeconds: Math.round(pulse.durationSeconds),
          },
          { expectedFenceToken: session.fenceToken },
        );
        return {
          persisted: true,
          cacheEntry: {
            pulse,
            persistedAtMs: nowMs,
            lastPersistedPlaying: pulse.playing,
            lastPersistedSongId: pulse.songId,
            lastPersistedPositionSeconds: pulse.positionSeconds,
          },
        };
      }

      return {
        persisted: false,
        cacheEntry: {
          pulse,
          persistedAtMs: prev.persistedAtMs,
          lastPersistedPlaying: prev.lastPersistedPlaying,
          lastPersistedSongId: prev.lastPersistedSongId,
          lastPersistedPositionSeconds: prev.lastPersistedPositionSeconds,
        },
      };
    });

    this.playbackSyncCache.set(pulse.sessionId, outcome.cacheEntry);
    return { persisted: outcome.persisted };
  }

  /**
   * Reaps only genuinely stale active sessions whose persisted lastHostHeartbeatAt
   * predates `now - heartbeatTimeoutMs`. Safe across API restarts because timestamps
   * live in PostgreSQL.
   */
  async sweepStaleSessions(now = new Date()): Promise<string[]> {
    const cutoff = new Date(now.getTime() - this.defaults.heartbeatTimeoutMs);
    const stale = await this.repo.listStaleActiveSessions(cutoff);
    const closedIds: string[] = [];

    for (const s of stale) {
      if (s.lastHostHeartbeatAt.getTime() <= cutoff.getTime()) {
        await this.closeSession(s.id);
        closedIds.push(s.id);
      }
    }
    return closedIds;
  }

  async getSessionState(sessionId: string, degradedCoordination = false): Promise<SessionStateDto> {
    const session = await this.repo.findSessionById(sessionId);
    if (!session) {
      throw new SessionDomainError(404, 'SESSION_NOT_FOUND', `Session ${sessionId} not found`);
    }
    const state = await this.repo.getRoomState(sessionId);
    const queue = await this.repo.listQueue(sessionId);
    const currentItem = queue.find((q) => q.status === 'playing' && q.songId !== null) ?? null;
    const activeSongId = currentItem?.songId ?? state?.currentSongId ?? null;
    const cachedSync = this.playbackSyncCache.get(sessionId);
    const currentSeekEpoch = Math.max(this.seekEpochs.get(sessionId) ?? 0, state?.seekEpoch ?? 0);
    const currentPlaybackEpoch = Math.max(
      this.playbackEpochs.get(sessionId) ?? 0,
      state?.playbackEpoch ?? 0,
    );
    const activeQueueItemId = currentItem?.id ?? state?.currentQueueItemId ?? null;
    const useCachedPos =
      cachedSync &&
      cachedSync.pulse.songId === activeSongId &&
      cachedSync.pulse.queueItemId === activeQueueItemId &&
      cachedSync.pulse.fenceToken === session.fenceToken &&
      (cachedSync.pulse.seekEpoch ?? 0) === currentSeekEpoch &&
      (cachedSync.pulse.playbackEpoch ?? 0) === currentPlaybackEpoch;
    const dbPositionSeconds =
      state?.positionMs && state.positionMs > 0
        ? state.positionMs / 1000
        : (state?.positionSeconds ?? 0);

    const playback: PlaybackSyncPulse = {
      sessionId: session.id,
      queueItemId: currentItem?.id ?? state?.currentQueueItemId ?? null,
      songId: activeSongId,
      playing: session.status === 'active' && Boolean(state?.playing && activeSongId),
      positionSeconds: useCachedPos ? cachedSync!.pulse.positionSeconds : dbPositionSeconds,
      durationSeconds: useCachedPos ? cachedSync!.pulse.durationSeconds : (state?.durationSeconds ?? 0),
      variant: state?.variant ?? this.defaults.audioMode,
      lyricsFormat: state?.lyricsFormat ?? this.defaults.lyricsMode,
      lrcOffsetMs: state?.lrcOffsetMs ?? 0,
      elrcOffsetMs: state?.elrcOffsetMs ?? 0,
      fenceToken: session.fenceToken,
      sentAtMs: Date.now(),
      seekEpoch: currentSeekEpoch,
      playbackEpoch: currentPlaybackEpoch,
    };

    return {
      session: {
        id: session.id,
        roomCode: session.roomCode,
        name: session.name,
        hostUserId: session.hostUserId,
        status: session.status,
        lastHostHeartbeatAt: session.lastHostHeartbeatAt.toISOString(),
        fenceToken: session.fenceToken,
        createdAt: session.createdAt.toISOString(),
        closedAt: session.closedAt ? session.closedAt.toISOString() : null,
      },
      playback,
      queue: queue.map((q) => this.toQueueDto(q)),
      degradedCoordination,
    };
  }

  private resolveQueueActor(params: {
    actor?: RoomQueueActor;
    userId?: number | null;
    controllerId?: string | null;
    tokenJti?: string | null;
  }): RoomQueueActor {
    if (params.actor) {
      if (params.actor.kind === 'guest' && !params.actor.tokenJti) {
        throw new DomainAuthError(401, 'GUEST_TOKEN_REQUIRED', 'Guest actor requires a valid tokenJti');
      }
      return params.actor;
    }
    if (params.controllerId) {
      if (!params.tokenJti) {
        throw new DomainAuthError(401, 'GUEST_TOKEN_REQUIRED', 'Guest controller requires a valid tokenJti');
      }
      return {
        kind: 'guest',
        controllerId: params.controllerId,
        tokenJti: params.tokenJti,
      };
    }
    if (params.userId !== undefined && params.userId !== null) {
      return {
        kind: 'user',
        userId: params.userId,
        userRole: 'user',
      };
    }
    throw new DomainAuthError(401, 'UNAUTHORIZED', 'Authenticated room host or bound guest required');
  }

  private async authorizeRoomMutationActor(
    sessionId: string,
    actor: RoomQueueActor,
  ): Promise<{
    session: SessionRecord;
    userId: number | null;
    controllerId: string | null;
    verifiedDisplayName: string | null;
    verifiedUsername: string | null;
    isGuest: boolean;
  }> {
    const session = await this.repo.findSessionById(sessionId);
    if (!session || session.status !== 'active') {
      throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not found or closed');
    }

    if (actor.kind === 'user') {
      if (actor.userRole !== 'admin' && session.hostUserId !== actor.userId) {
        throw new DomainAuthError(
          403,
          'FORBIDDEN_ROOM_MEMBERSHIP',
          'Only the room host, an administrator, or a joined room guest may perform this action',
        );
      }
      return {
        session,
        userId: actor.userId,
        controllerId: null,
        verifiedDisplayName: null,
        verifiedUsername: actor.username ?? null,
        isGuest: false,
      };
    }

    const ctrl = await this.repo.findRoomController(sessionId, actor.controllerId);
    if (!ctrl) {
      throw new DomainAuthError(401, 'GUEST_NOT_FOUND', 'Guest session controller is not registered');
    }
    if (ctrl.revoked) {
      throw new DomainAuthError(
        403,
        'GUEST_REVOKED',
        'Guest session controller has left or been revoked',
      );
    }
    if (!actor.tokenJti || ctrl.tokenJti !== actor.tokenJti) {
      throw new DomainAuthError(
        401,
        'GUEST_TOKEN_SUPERSEDED',
        'Guest token has been superseded or missing required JTI',
      );
    }
    if (ctrl.clientType === 'display' || actor.clientType === 'display') {
      throw new DomainAuthError(
        403,
        'FORBIDDEN_DISPLAY_READONLY',
        'Display controllers are read-only and cannot modify the room queue',
      );
    }

    return {
      session,
      userId: null,
      controllerId: ctrl.controllerId,
      verifiedDisplayName: ctrl.displayName,
      verifiedUsername: null,
      isGuest: true,
    };
  }

  async assertCanMutateQueue(sessionId: string, actor: RoomQueueActor): Promise<void> {
    await this.coordinator.withRoomCoordination(
      sessionId,
      async () => {
        await this.authorizeRoomMutationActor(sessionId, actor);
      },
      { readOnly: true },
    );
  }

  async enqueueSong(params: {
    sessionId: string;
    input: EnqueueSongRequest;
    actor?: RoomQueueActor;
    userId?: number | null;
    controllerId?: string | null;
    singerName?: string | null;
  }): Promise<SessionStateDto> {
    const actor = this.resolveQueueActor(params);
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async (ctx) => {
      this.assertNotStaleFenceToken(
        params.input.fenceToken,
        ctx.previousFenceToken,
        'Enqueue song rejected due to stale fenceToken',
      );
      const txOutcome = await this.repo.withTransaction(async () => {
        const authz = await this.authorizeRoomMutationActor(params.sessionId, actor);

        const found = await this.repo.findSongSummary(params.input.songId);
        if (!found) {
          throw new SessionDomainError(404, 'SONG_NOT_FOUND', `Song ${params.input.songId} not found`);
        }

        const queue = await this.repo.listQueue(params.sessionId);
        const hasPlaying = queue.some((q) => q.status === 'playing' && q.songId !== null);

        const resolvedUserName = authz.isGuest
          ? (authz.verifiedDisplayName || 'Guest')
          : (params.singerName ?? params.input.singerName ?? authz.verifiedUsername ?? 'Singer');

        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(params.sessionId, ctx.fenceToken);

        const created = await this.repo.insertQueueItem({
          sessionId: params.sessionId,
          songId: found.song.id,
          downloadJobId: null,
          downloadStatus: 'ready',
          songTitle: found.song.title,
          artistName: found.artistName,
          userId: authz.userId,
          controllerId: authz.controllerId,
          userName: resolvedUserName,
          status: hasPlaying ? 'queued' : 'playing',
          expectedFenceToken: ctx.fenceToken,
        });

        let postCommit: (() => void) | null = null;
        if (!hasPlaying) {
          const state = await this.repo.getRoomState(params.sessionId);
          const nextSeekEpoch = this.nextSeekEpochValue(params.sessionId, state?.seekEpoch ?? 0);
          const nextPlaybackEpoch = this.nextPlaybackEpochValue(
            params.sessionId,
            state?.playbackEpoch ?? 0,
          );
          await this.repo.updateRoomState(
            params.sessionId,
            {
              currentQueueItemId: created.id,
              currentSongId: found.song.id,
              durationSeconds: found.song.duration,
              positionSeconds: 0,
              positionMs: 0,
              playing: true,
              lrcOffsetMs: found.song.lrcOffsetMs,
              elrcOffsetMs: found.song.elrcOffsetMs,
              seekEpoch: nextSeekEpoch,
              playbackEpoch: nextPlaybackEpoch,
            },
            { expectedFenceToken: ctx.fenceToken },
          );
          postCommit = () => {
            this.playbackSyncCache.delete(params.sessionId);
            this.seekEpochs.set(params.sessionId, nextSeekEpoch);
            this.playbackEpochs.set(params.sessionId, nextPlaybackEpoch);
            this.explicitlyPaused.delete(params.sessionId);
          };
        }

        return { created, postCommit };
      });

      txOutcome.postCommit?.();
      return txOutcome.created;
    });

    return this.getSessionState(params.sessionId, coordinated.degradedCoordination);
  }

  async enqueueDownloadPlaceholder(params: {
    sessionId: string;
    input: EnqueueDownloadRequest;
    downloadJobId: string;
    actor?: RoomQueueActor;
    userId?: number | null;
    controllerId?: string | null;
    singerName?: string | null;
  }): Promise<{ queueItem: QueueItemRecord; state: SessionStateDto }> {
    const actor = this.resolveQueueActor(params);
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async (ctx) => {
      this.assertNotStaleFenceToken(
        params.input.fenceToken,
        ctx.previousFenceToken,
        'Enqueue download rejected due to stale fenceToken',
      );
      return this.repo.withTransaction(async () => {
        const authz = await this.authorizeRoomMutationActor(params.sessionId, actor);

        const resolvedUserName = authz.isGuest
          ? (authz.verifiedDisplayName || 'Guest')
          : (params.singerName ?? params.input.singerName ?? authz.verifiedUsername ?? 'Guest');

        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(params.sessionId, ctx.fenceToken);

        // Download placeholders ALWAYS enter queued (never playing) until media.track.ready
        return this.repo.insertQueueItem({
          sessionId: params.sessionId,
          songId: null,
          downloadJobId: params.downloadJobId,
          downloadStatus: 'queued',
          songTitle: params.input.title,
          artistName: params.input.artist,
          userId: authz.userId,
          controllerId: authz.controllerId,
          userName: resolvedUserName,
          status: 'queued',
          expectedFenceToken: ctx.fenceToken,
        });
      });
    });

    return {
      queueItem: coordinated.result,
      state: await this.getSessionState(params.sessionId, coordinated.degradedCoordination),
    };
  }

  async removeQueueItem(params: {
    sessionId: string;
    itemId: number;
    actor: RoomQueueActor;
    expectedFenceToken?: number;
  }): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async (ctx) => {
      this.assertNotStaleFenceToken(
        params.expectedFenceToken,
        ctx.previousFenceToken,
        'Queue item removal rejected due to stale fenceToken',
      );
      const postCommit = await this.repo.withTransaction(async () => {
        const authz = await this.authorizeRoomMutationActor(params.sessionId, params.actor);
        const item = await this.repo.findQueueItemById(params.itemId);
        if (!item || item.sessionId !== params.sessionId) {
          throw new SessionDomainError(404, 'QUEUE_ITEM_NOT_FOUND', 'Queue item not found');
        }

        if (authz.isGuest) {
          if (!authz.controllerId || item.controllerId !== authz.controllerId) {
            throw new DomainAuthError(
              403,
              'FORBIDDEN_QUEUE_REMOVE',
              'Guests may only remove songs they added to the queue',
            );
          }
          if (item.status !== 'queued') {
            throw new DomainAuthError(
              403,
              'FORBIDDEN_QUEUE_REMOVE_STATUS',
              'Guests may only remove upcoming queued items before playback',
            );
          }
        }

        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(params.sessionId, ctx.fenceToken);

        const wasPlaying = item.status === 'playing';
        await this.repo.deleteQueueItem(item.id, params.sessionId, {
          expectedFenceToken: ctx.fenceToken,
        });
        if (wasPlaying) {
          return this.promoteNextReadyInRoom(params.sessionId, ctx.fenceToken);
        }
        return null;
      });

      postCommit?.();
    });
    return this.getSessionState(params.sessionId, coordinated.degradedCoordination);
  }

  async reorderQueue(
    sessionId: string,
    orderedIds: number[],
    actor: RoomQueueActor,
    expectedFenceToken?: number,
  ): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async (ctx) => {
      this.assertNotStaleFenceToken(
        expectedFenceToken,
        ctx.previousFenceToken,
        'Queue reorder rejected due to stale fenceToken',
      );
      await this.repo.withTransaction(async () => {
        const authz = await this.authorizeRoomMutationActor(sessionId, actor);
        if (authz.isGuest) {
          throw new DomainAuthError(
            403,
            'FORBIDDEN_HOST_OR_ADMIN',
            'Only the room host or an administrator can reorder the queue',
          );
        }

        if (orderedIds.length === 0) {
          throw new SessionDomainError(
            400,
            'INVALID_REORDER_IDS',
            'orderedItemIds must contain at least one queue item ID',
          );
        }

        const uniqueIds = new Set(orderedIds);
        if (uniqueIds.size !== orderedIds.length) {
          throw new SessionDomainError(
            400,
            'INVALID_REORDER_IDS',
            'orderedItemIds must not contain duplicate queue item IDs',
          );
        }

        const queue = await this.repo.listQueue(sessionId);
        const queuedIdSet = new Set(queue.filter((q) => q.status === 'queued').map((q) => q.id));

        for (const id of orderedIds) {
          if (!queuedIdSet.has(id)) {
            throw new SessionDomainError(
              400,
              'INVALID_REORDER_IDS',
              'orderedItemIds may only reference upcoming queued items belonging to this session',
            );
          }
        }

        if (orderedIds.length !== queuedIdSet.size) {
          throw new SessionDomainError(
            400,
            'INVALID_REORDER_IDS',
            'orderedItemIds must include every upcoming queued item in the session',
          );
        }

        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(sessionId, ctx.fenceToken);
        await this.repo.reorderQueueItems(sessionId, orderedIds, {
          expectedFenceToken: ctx.fenceToken,
        });
      });
    });
    return this.getSessionState(sessionId, coordinated.degradedCoordination);
  }

  async applyPlaybackCommand(params: {
    sessionId: string;
    command: PlaybackCommand;
    actorRole: ClientRole;
  }): Promise<SessionStateDto> {
    if (params.actorRole === 'guest' || params.actorRole === 'display') {
      throw new DomainAuthError(
        403,
        'FORBIDDEN_PLAYBACK_COMMAND',
        'Guests and displays cannot mutate room playback state',
      );
    }

    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async (ctx) => {
      const cmdFence = 'fenceToken' in params.command ? params.command.fenceToken : undefined;
      this.assertNotStaleFenceToken(
        cmdFence,
        ctx.previousFenceToken,
        'Command rejected due to stale fenceToken',
      );

      const postCommit = await this.repo.withTransaction(async () => {
        const session = await this.repo.findSessionById(params.sessionId, { forUpdate: true });
        if (!session || session.status !== 'active') {
          throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not active');
        }

        const state = await this.repo.getRoomState(params.sessionId);
        const queue = await this.repo.listQueue(params.sessionId);
        const current = queue.find((q) => q.status === 'playing' && q.songId !== null) ?? null;
        const cached = this.playbackSyncCache.get(params.sessionId);

        await ctx.assertLeaseValid?.({ verifyRemote: true });
        await this.repo.advanceSessionFenceToken(params.sessionId, ctx.fenceToken);

        switch (params.command.command) {
          case 'PLAY':
            if (!current) {
              return this.promoteNextReadyInRoom(params.sessionId, ctx.fenceToken);
            } else {
              const nextEpoch = this.nextPlaybackEpochValue(
                params.sessionId,
                state?.playbackEpoch ?? 0,
              );
              await this.repo.updateRoomState(
                params.sessionId,
                { playing: true, playbackEpoch: nextEpoch },
                { expectedFenceToken: ctx.fenceToken },
              );
              return () => {
                this.playbackEpochs.set(params.sessionId, nextEpoch);
                this.explicitlyPaused.delete(params.sessionId);
                if (cached) {
                  cached.pulse = { ...cached.pulse, playing: true, playbackEpoch: nextEpoch };
                  cached.lastPersistedPlaying = true;
                }
              };
            }
          case 'PAUSE': {
            const nextEpoch = this.nextPlaybackEpochValue(
              params.sessionId,
              state?.playbackEpoch ?? 0,
            );
            await this.repo.updateRoomState(
              params.sessionId,
              { playing: false, playbackEpoch: nextEpoch },
              { expectedFenceToken: ctx.fenceToken },
            );
            return () => {
              this.playbackEpochs.set(params.sessionId, nextEpoch);
              this.explicitlyPaused.add(params.sessionId);
              if (cached) {
                cached.pulse = { ...cached.pulse, playing: false, playbackEpoch: nextEpoch };
                cached.lastPersistedPlaying = false;
              }
            };
          }
          case 'SEEK': {
            const nextSeekEpoch = this.nextSeekEpochValue(params.sessionId, state?.seekEpoch ?? 0);
            const nextPlaybackEpoch = this.nextPlaybackEpochValue(
              params.sessionId,
              state?.playbackEpoch ?? 0,
            );
            await this.repo.updateRoomState(
              params.sessionId,
              {
                positionSeconds: Math.max(0, Math.round(params.command.positionSeconds)),
                positionMs: Math.max(0, Math.round(params.command.positionSeconds * 1000)),
                seekEpoch: nextSeekEpoch,
                playbackEpoch: nextPlaybackEpoch,
              },
              { expectedFenceToken: ctx.fenceToken },
            );
            return () => {
              this.playbackSyncCache.delete(params.sessionId);
              this.seekEpochs.set(params.sessionId, nextSeekEpoch);
              this.playbackEpochs.set(params.sessionId, nextPlaybackEpoch);
            };
          }
          case 'RESTART': {
            const nextSeekEpoch = this.nextSeekEpochValue(params.sessionId, state?.seekEpoch ?? 0);
            const nextPlaybackEpoch = this.nextPlaybackEpochValue(
              params.sessionId,
              state?.playbackEpoch ?? 0,
            );
            await this.repo.updateRoomState(
              params.sessionId,
              {
                positionSeconds: 0,
                positionMs: 0,
                playing: true,
                seekEpoch: nextSeekEpoch,
                playbackEpoch: nextPlaybackEpoch,
              },
              { expectedFenceToken: ctx.fenceToken },
            );
            return () => {
              this.explicitlyPaused.delete(params.sessionId);
              this.playbackSyncCache.delete(params.sessionId);
              this.seekEpochs.set(params.sessionId, nextSeekEpoch);
              this.playbackEpochs.set(params.sessionId, nextPlaybackEpoch);
            };
          }
          case 'SET_VARIANT': {
            const cmdVariant = params.command.variant;
            const nextEpoch = this.nextPlaybackEpochValue(
              params.sessionId,
              state?.playbackEpoch ?? 0,
            );
            const nextPos =
              params.command.positionSeconds !== undefined
                ? Math.max(0, params.command.positionSeconds)
                : cached?.pulse.positionSeconds ??
                  (state?.positionMs && state.positionMs > 0
                    ? state.positionMs / 1000
                    : state?.positionSeconds ?? 0);
            const nextPlaying = params.command.playing ?? state?.playing ?? false;
            await this.repo.updateRoomState(
              params.sessionId,
              {
                variant: cmdVariant,
                positionSeconds: Math.round(nextPos),
                positionMs: Math.round(nextPos * 1000),
                playing: nextPlaying,
                playbackEpoch: nextEpoch,
              },
              { expectedFenceToken: ctx.fenceToken },
            );
            return () => {
              this.playbackEpochs.set(params.sessionId, nextEpoch);
              if (nextPlaying) {
                this.explicitlyPaused.delete(params.sessionId);
              } else {
                this.explicitlyPaused.add(params.sessionId);
              }
              if (cached) {
                cached.pulse = {
                  ...cached.pulse,
                  variant: cmdVariant,
                  positionSeconds: nextPos,
                  playing: nextPlaying,
                  playbackEpoch: nextEpoch,
                };
                cached.lastPersistedPlaying = nextPlaying;
              }
            };
          }
          case 'SET_LYRICS_FORMAT': {
            const cmdFormat = params.command.format;
            const nextEpoch = this.nextPlaybackEpochValue(
              params.sessionId,
              state?.playbackEpoch ?? 0,
            );
            await this.repo.updateRoomState(
              params.sessionId,
              {
                lyricsFormat: cmdFormat,
                playbackEpoch: nextEpoch,
              },
              { expectedFenceToken: ctx.fenceToken },
            );
            return () => {
              this.playbackEpochs.set(params.sessionId, nextEpoch);
              if (cached) {
                cached.pulse = {
                  ...cached.pulse,
                  lyricsFormat: cmdFormat,
                  playbackEpoch: nextEpoch,
                };
              }
            };
          }
          case 'SET_OFFSET': {
            const cmdFormat = params.command.format;
            const cmdOffsetMs = params.command.offsetMs;
            const nextEpoch = this.nextPlaybackEpochValue(
              params.sessionId,
              state?.playbackEpoch ?? 0,
            );
            await this.repo.updateRoomState(
              params.sessionId,
              {
                lrcOffsetMs: cmdFormat === 'lrc' ? cmdOffsetMs : state?.lrcOffsetMs ?? 0,
                elrcOffsetMs: cmdFormat === 'elrc' ? cmdOffsetMs : state?.elrcOffsetMs ?? 0,
                playbackEpoch: nextEpoch,
              },
              { expectedFenceToken: ctx.fenceToken },
            );
            return () => {
              this.playbackEpochs.set(params.sessionId, nextEpoch);
              if (cached) {
                cached.pulse = {
                  ...cached.pulse,
                  lrcOffsetMs: cmdFormat === 'lrc' ? cmdOffsetMs : cached.pulse.lrcOffsetMs,
                  elrcOffsetMs: cmdFormat === 'elrc' ? cmdOffsetMs : cached.pulse.elrcOffsetMs,
                  playbackEpoch: nextEpoch,
                };
              }
            };
          }
          case 'SKIP':
          case 'SONG_FINISHED': {
            if (current) {
              await this.repo.updateQueueItem(
                current.id,
                {
                  status: params.command.command === 'SKIP' ? 'skipped' : 'played',
                },
                { expectedFenceToken: ctx.fenceToken, sessionId: params.sessionId },
              );
            }
            return this.promoteNextReadyInRoom(params.sessionId, ctx.fenceToken);
          }
        }
      });

      postCommit?.();
    });

    return this.getSessionState(params.sessionId, coordinated.degradedCoordination);
  }

  /**
   * Sole owner of `queue_items` state transitions from outbox worker events.
   * Workers NEVER directly mutate queue_items or sessions.
   */
  async handleOutboxEvent(event: StoredOutboxEvent): Promise<string[]> {
    const affectedSessions = new Set<string>();

    if (
      event.eventType === 'download.track.queued' ||
      event.eventType === 'download.track.downloading' ||
      event.eventType === 'download.track.processing'
    ) {
      const payload = event.payload as unknown as DownloadTrackProcessingPayload;
      const status =
        event.eventType === 'download.track.queued'
          ? 'queued'
          : event.eventType === 'download.track.downloading'
            ? 'downloading'
            : payload.status ?? 'processing';

      const updated = await this.repo.updateQueueItemsByDownloadJob(payload.downloadJobId, {
        downloadStatus: status,
      });
      for (const item of updated) {
        affectedSessions.add(item.sessionId);
      }
    } else if (event.eventType === 'media.track.ready') {
      const payload = event.payload as unknown as MediaTrackReadyPayload;
      const updated = await this.repo.updateQueueItemsByDownloadJob(payload.downloadJobId, {
        songId: payload.songId,
        downloadStatus: 'ready',
      });

      for (const item of updated) {
        affectedSessions.add(item.sessionId);
      }

      for (const sessionId of affectedSessions) {
        await this.coordinator.withRoomCoordination(sessionId, async (ctx) => {
          const postCommit = await this.repo.withTransaction(async () => {
            const queue = await this.repo.listQueue(sessionId);
            const hasPlaying = queue.some((q) => q.status === 'playing' && q.songId !== null);
            if (!hasPlaying) {
              await ctx.assertLeaseValid?.({ verifyRemote: true });
              await this.repo.advanceSessionFenceToken(sessionId, ctx.fenceToken);
              return this.promoteNextReadyInRoom(sessionId, ctx.fenceToken);
            }
            return null;
          });
          postCommit?.();
        });
      }
    } else if (event.eventType === 'download.track.failed') {
      const payload = event.payload as unknown as DownloadTrackFailedPayload;
      const updated = await this.repo.updateQueueItemsByDownloadJob(payload.downloadJobId, {
        downloadStatus: 'failed',
      });
      for (const item of updated) {
        affectedSessions.add(item.sessionId);
      }
    }

    return Array.from(affectedSessions);
  }

  private async promoteNextReadyInRoom(
    sessionId: string,
    expectedFenceToken?: number,
  ): Promise<() => void> {
    const queue = await this.repo.listQueue(sessionId);
    const state = await this.repo.getRoomState(sessionId);
    const nextReady = queue.find(
      (q) =>
        q.status === 'queued' &&
        q.songId !== null &&
        (!q.downloadStatus || q.downloadStatus === 'ready'),
    );
    const nextSeekEpoch = this.nextSeekEpochValue(sessionId, state?.seekEpoch ?? 0);
    const nextPlaybackEpoch = this.nextPlaybackEpochValue(sessionId, state?.playbackEpoch ?? 0);

    if (!nextReady || nextReady.songId === null) {
      await this.repo.updateRoomState(
        sessionId,
        {
          currentQueueItemId: null,
          currentSongId: null,
          playing: false,
          positionSeconds: 0,
          positionMs: 0,
          durationSeconds: 0,
          seekEpoch: nextSeekEpoch,
          playbackEpoch: nextPlaybackEpoch,
        },
        expectedFenceToken !== undefined ? { expectedFenceToken } : undefined,
      );
      return () => {
        this.playbackSyncCache.delete(sessionId);
        this.seekEpochs.set(sessionId, nextSeekEpoch);
        this.playbackEpochs.set(sessionId, nextPlaybackEpoch);
      };
    }

    await this.repo.updateQueueItem(
      nextReady.id,
      { status: 'playing' },
      expectedFenceToken !== undefined ? { expectedFenceToken, sessionId } : { sessionId },
    );
    const summary = await this.repo.findSongSummary(nextReady.songId);
    await this.repo.updateRoomState(
      sessionId,
      {
        currentQueueItemId: nextReady.id,
        currentSongId: nextReady.songId,
        durationSeconds: summary?.song.duration ?? 0,
        positionSeconds: 0,
        positionMs: 0,
        playing: true,
        lrcOffsetMs: summary?.song.lrcOffsetMs ?? 0,
        elrcOffsetMs: summary?.song.elrcOffsetMs ?? 0,
        seekEpoch: nextSeekEpoch,
        playbackEpoch: nextPlaybackEpoch,
      },
      expectedFenceToken !== undefined ? { expectedFenceToken } : undefined,
    );
    return () => {
      this.playbackSyncCache.delete(sessionId);
      this.seekEpochs.set(sessionId, nextSeekEpoch);
      this.playbackEpochs.set(sessionId, nextPlaybackEpoch);
      this.explicitlyPaused.delete(sessionId);
    };
  }

  private toQueueDto(item: QueueItemRecord): QueueItemDto {
    return {
      id: item.id,
      sessionId: item.sessionId,
      songId: item.songId,
      downloadJobId: item.downloadJobId,
      downloadStatus: item.downloadStatus,
      songTitle: item.songTitle,
      artistName: item.artistName,
      userId: item.userId,
      controllerId: item.controllerId,
      userName: item.userName,
      position: item.position,
      status: item.status,
      createdAt: item.createdAt.toISOString(),
    };
  }
}
