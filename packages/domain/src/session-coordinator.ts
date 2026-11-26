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
  findActiveSessionByCode(roomCode: string): Promise<SessionRecord | null>;
  findSessionById(sessionId: string): Promise<SessionRecord | null>;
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
  closeSession(sessionId: string, closedAt: Date): Promise<SessionRecord | null>;
  updateHostHeartbeat(sessionId: string, at: Date): Promise<void>;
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
  }): Promise<QueueItemRecord>;
  updateQueueItem(itemId: number, patch: Partial<QueueItemRecord>): Promise<QueueItemRecord | null>;
  deleteQueueItem(itemId: number, sessionId?: string): Promise<void>;
  reorderQueueItems(sessionId: string, orderedIds: number[]): Promise<void>;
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

  private bumpSeekEpoch(sessionId: string): number {
    const next = (this.seekEpochs.get(sessionId) ?? 0) + 1;
    this.seekEpochs.set(sessionId, next);
    return next;
  }

  private bumpPlaybackEpoch(sessionId: string): number {
    const next = (this.playbackEpochs.get(sessionId) ?? 0) + 1;
    this.playbackEpochs.set(sessionId, next);
    return next;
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
  ): Promise<SessionRecord> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async (ctx) => {
      const session = await this.repo.findSessionById(sessionId);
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
      const closed = await this.repo.closeSession(sessionId, new Date());
      await this.repo.updateRoomState(
        sessionId,
        {
          playing: false,
        },
        { expectedFenceToken: ctx.fenceToken },
      );
      this.playbackSyncCache.delete(sessionId);
      this.seekEpochs.delete(sessionId);
      this.playbackEpochs.delete(sessionId);
      this.explicitlyPaused.delete(sessionId);
      return closed!;
    });
    return coordinated.result;
  }

  async recordHostHeartbeat(sessionId: string, fenceToken?: number): Promise<{ fenceToken: number }> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async (ctx) => {
      const session = await this.repo.findSessionById(sessionId);
      if (!session || session.status !== 'active') {
        throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session is not active');
      }
      if (fenceToken !== undefined && fenceToken > 0 && fenceToken < ctx.previousFenceToken) {
        throw new SessionDomainError(409, 'STALE_FENCE_TOKEN', 'Stale host heartbeat fence token');
      }
      await this.repo.updateHostHeartbeat(sessionId, new Date());
      return ctx.fenceToken;
    });
    return { fenceToken: coordinated.fenceToken };
  }

  async updateLyricsSettings(
    sessionId: string,
    settings: Record<string, unknown>,
  ): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async (ctx) => {
      const session = await this.repo.findSessionById(sessionId);
      if (!session || session.status !== 'active') {
        throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session is not active');
      }
      await this.repo.updateRoomState(
        sessionId,
        { lyricsSettings: settings },
        { expectedFenceToken: ctx.fenceToken },
      );
    });
    return this.getSessionState(sessionId, coordinated.degradedCoordination);
  }

  async recordPlaybackSyncPulse(
    pulse: PlaybackSyncPulse,
    nowMs = Date.now(),
  ): Promise<{ persisted: boolean }> {
    const session = await this.repo.findSessionById(pulse.sessionId);
    if (!session || session.status !== 'active') {
      throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session is not active');
    }
    if (pulse.fenceToken < session.fenceToken) {
      throw new SessionDomainError(409, 'STALE_FENCE_TOKEN', 'Playback sync pulse rejected due to stale fenceToken');
    }
    const currentPlaybackEpoch = this.playbackEpochs.get(pulse.sessionId) ?? 0;
    if (pulse.playbackEpoch !== undefined && pulse.playbackEpoch < currentPlaybackEpoch) {
      throw new SessionDomainError(409, 'STALE_PLAYBACK_EPOCH', 'Playback sync pulse rejected due to stale playbackEpoch');
    }

    const prev = this.playbackSyncCache.get(pulse.sessionId);
    if (
      pulse.playbackEpoch === undefined &&
      pulse.playing &&
      (this.explicitlyPaused.has(pulse.sessionId) || (prev && !prev.lastPersistedPlaying))
    ) {
      throw new SessionDomainError(
        409,
        'STALE_PLAYBACK_STATE',
        'Un-epoched playing pulse rejected while session is paused',
      );
    }
    const stateChanged =
      !prev ||
      prev.lastPersistedPlaying !== pulse.playing ||
      prev.lastPersistedSongId !== pulse.songId;
    const elapsedMs = prev ? nowMs - prev.persistedAtMs : Number.POSITIVE_INFINITY;
    const driftedSec = prev ? Math.abs(pulse.positionSeconds - prev.lastPersistedPositionSeconds) : Number.POSITIVE_INFINITY;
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
      this.playbackSyncCache.set(pulse.sessionId, {
        pulse,
        persistedAtMs: nowMs,
        lastPersistedPlaying: pulse.playing,
        lastPersistedSongId: pulse.songId,
        lastPersistedPositionSeconds: pulse.positionSeconds,
      });
      return { persisted: true };
    }

    this.playbackSyncCache.set(pulse.sessionId, {
      pulse,
      persistedAtMs: prev.persistedAtMs,
      lastPersistedPlaying: prev.lastPersistedPlaying,
      lastPersistedSongId: prev.lastPersistedSongId,
      lastPersistedPositionSeconds: prev.lastPersistedPositionSeconds,
    });
    return { persisted: false };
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
    const useCachedPos =
      cachedSync &&
      cachedSync.pulse.songId === activeSongId &&
      cachedSync.pulse.fenceToken >= session.fenceToken;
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
      seekEpoch: this.seekEpochs.get(sessionId) ?? 0,
      playbackEpoch: this.playbackEpochs.get(sessionId) ?? 0,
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
    await this.coordinator.withRoomCoordination(sessionId, async () => {
      await this.authorizeRoomMutationActor(sessionId, actor);
    });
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
      });

      if (!hasPlaying) {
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
          },
          { expectedFenceToken: ctx.fenceToken },
        );
        this.playbackSyncCache.delete(params.sessionId);
        this.bumpSeekEpoch(params.sessionId);
        this.bumpPlaybackEpoch(params.sessionId);
        this.explicitlyPaused.delete(params.sessionId);
      }
      return created;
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
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async () => {
      const authz = await this.authorizeRoomMutationActor(params.sessionId, actor);

      const resolvedUserName = authz.isGuest
        ? (authz.verifiedDisplayName || 'Guest')
        : (params.singerName ?? params.input.singerName ?? authz.verifiedUsername ?? 'Guest');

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
  }): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async (ctx) => {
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

      const wasPlaying = item.status === 'playing';
      await this.repo.deleteQueueItem(item.id, params.sessionId);
      if (wasPlaying) {
        await this.promoteNextReadyInRoom(params.sessionId, ctx.fenceToken);
      }
    });
    return this.getSessionState(params.sessionId, coordinated.degradedCoordination);
  }

  async reorderQueue(
    sessionId: string,
    orderedIds: number[],
    actor: RoomQueueActor,
  ): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async () => {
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

      await this.repo.reorderQueueItems(sessionId, orderedIds);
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
      const session = await this.repo.findSessionById(params.sessionId);
      if (!session || session.status !== 'active') {
        throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not active');
      }

      const cmdFence = 'fenceToken' in params.command ? params.command.fenceToken : undefined;
      if (cmdFence !== undefined && cmdFence > 0 && cmdFence < ctx.previousFenceToken) {
        throw new SessionDomainError(409, 'STALE_FENCE_TOKEN', 'Command rejected due to stale fenceToken');
      }

      const state = await this.repo.getRoomState(params.sessionId);
      const queue = await this.repo.listQueue(params.sessionId);
      const current = queue.find((q) => q.status === 'playing' && q.songId !== null) ?? null;

      const cached = this.playbackSyncCache.get(params.sessionId);

      switch (params.command.command) {
        case 'PLAY':
          if (!current) {
            await this.promoteNextReadyInRoom(params.sessionId, ctx.fenceToken);
          } else {
            const nextEpoch = this.bumpPlaybackEpoch(params.sessionId);
            this.explicitlyPaused.delete(params.sessionId);
            await this.repo.updateRoomState(
              params.sessionId,
              { playing: true },
              { expectedFenceToken: ctx.fenceToken },
            );
            if (cached) {
              cached.pulse = { ...cached.pulse, playing: true, playbackEpoch: nextEpoch };
              cached.lastPersistedPlaying = true;
            }
          }
          break;
        case 'PAUSE': {
          const nextEpoch = this.bumpPlaybackEpoch(params.sessionId);
          this.explicitlyPaused.add(params.sessionId);
          await this.repo.updateRoomState(
            params.sessionId,
            { playing: false },
            { expectedFenceToken: ctx.fenceToken },
          );
          if (cached) {
            cached.pulse = { ...cached.pulse, playing: false, playbackEpoch: nextEpoch };
            cached.lastPersistedPlaying = false;
          }
          break;
        }
        case 'SEEK':
          await this.repo.updateRoomState(
            params.sessionId,
            {
              positionSeconds: Math.max(0, Math.round(params.command.positionSeconds)),
              positionMs: Math.max(0, Math.round(params.command.positionSeconds * 1000)),
            },
            { expectedFenceToken: ctx.fenceToken },
          );
          this.playbackSyncCache.delete(params.sessionId);
          this.bumpSeekEpoch(params.sessionId);
          this.bumpPlaybackEpoch(params.sessionId);
          break;
        case 'RESTART':
          this.explicitlyPaused.delete(params.sessionId);
          await this.repo.updateRoomState(
            params.sessionId,
            {
              positionSeconds: 0,
              positionMs: 0,
              playing: true,
            },
            { expectedFenceToken: ctx.fenceToken },
          );
          this.playbackSyncCache.delete(params.sessionId);
          this.bumpSeekEpoch(params.sessionId);
          this.bumpPlaybackEpoch(params.sessionId);
          break;
        case 'SET_VARIANT': {
          const nextEpoch = this.bumpPlaybackEpoch(params.sessionId);
          const nextPos =
            params.command.positionSeconds !== undefined
              ? Math.max(0, params.command.positionSeconds)
              : cached?.pulse.positionSeconds ??
                (state?.positionMs && state.positionMs > 0
                  ? state.positionMs / 1000
                  : state?.positionSeconds ?? 0);
          const nextPlaying = params.command.playing ?? state?.playing ?? false;
          if (nextPlaying) {
            this.explicitlyPaused.delete(params.sessionId);
          } else {
            this.explicitlyPaused.add(params.sessionId);
          }
          await this.repo.updateRoomState(
            params.sessionId,
            {
              variant: params.command.variant,
              positionSeconds: Math.round(nextPos),
              positionMs: Math.round(nextPos * 1000),
              playing: nextPlaying,
            },
            { expectedFenceToken: ctx.fenceToken },
          );
          if (cached) {
            cached.pulse = {
              ...cached.pulse,
              variant: params.command.variant,
              positionSeconds: nextPos,
              playing: nextPlaying,
              playbackEpoch: nextEpoch,
            };
            cached.lastPersistedPlaying = nextPlaying;
          }
          break;
        }
        case 'SET_LYRICS_FORMAT': {
          const nextEpoch = this.bumpPlaybackEpoch(params.sessionId);
          await this.repo.updateRoomState(
            params.sessionId,
            {
              lyricsFormat: params.command.format,
            },
            { expectedFenceToken: ctx.fenceToken },
          );
          if (cached) {
            cached.pulse = { ...cached.pulse, lyricsFormat: params.command.format, playbackEpoch: nextEpoch };
          }
          break;
        }
        case 'SET_OFFSET': {
          const nextEpoch = this.bumpPlaybackEpoch(params.sessionId);
          await this.repo.updateRoomState(
            params.sessionId,
            {
              lrcOffsetMs:
                params.command.format === 'lrc' ? params.command.offsetMs : state?.lrcOffsetMs ?? 0,
              elrcOffsetMs:
                params.command.format === 'elrc' ? params.command.offsetMs : state?.elrcOffsetMs ?? 0,
            },
            { expectedFenceToken: ctx.fenceToken },
          );
          if (cached) {
            cached.pulse = {
              ...cached.pulse,
              lrcOffsetMs:
                params.command.format === 'lrc' ? params.command.offsetMs : cached.pulse.lrcOffsetMs,
              elrcOffsetMs:
                params.command.format === 'elrc'
                  ? params.command.offsetMs
                  : cached.pulse.elrcOffsetMs,
              playbackEpoch: nextEpoch,
            };
          }
          break;
        }
        case 'SKIP':
        case 'SONG_FINISHED':
          if (current) {
            await this.repo.updateQueueItem(current.id, {
              status: params.command.command === 'SKIP' ? 'skipped' : 'played',
            });
          }
          await this.promoteNextReadyInRoom(params.sessionId, ctx.fenceToken);
          break;
      }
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
          const queue = await this.repo.listQueue(sessionId);
          const hasPlaying = queue.some((q) => q.status === 'playing' && q.songId !== null);
          if (!hasPlaying) {
            await this.promoteNextReadyInRoom(sessionId, ctx.fenceToken);
          }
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

  private async promoteNextReadyInRoom(sessionId: string, expectedFenceToken?: number): Promise<void> {
    const queue = await this.repo.listQueue(sessionId);
    const nextReady = queue.find(
      (q) =>
        q.status === 'queued' &&
        q.songId !== null &&
        (!q.downloadStatus || q.downloadStatus === 'ready'),
    );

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
        },
        expectedFenceToken !== undefined ? { expectedFenceToken } : undefined,
      );
      this.playbackSyncCache.delete(sessionId);
      this.bumpSeekEpoch(sessionId);
      this.bumpPlaybackEpoch(sessionId);
      return;
    }

    await this.repo.updateQueueItem(nextReady.id, { status: 'playing' });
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
      },
      expectedFenceToken !== undefined ? { expectedFenceToken } : undefined,
    );
    this.playbackSyncCache.delete(sessionId);
    this.bumpSeekEpoch(sessionId);
    this.bumpPlaybackEpoch(sessionId);
    this.explicitlyPaused.delete(sessionId);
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
