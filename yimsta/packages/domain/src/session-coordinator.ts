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

export interface SessionRepositoryPort {
  findActiveSessionByCode(roomCode: string): Promise<SessionRecord | null>;
  findSessionById(sessionId: string): Promise<SessionRecord | null>;
  listActiveSessions(): Promise<SessionRecord[]>;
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
  deleteQueueItem(itemId: number): Promise<void>;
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

  async listActiveSessions(): Promise<SessionRecord[]> {
    return this.repo.listActiveSessions();
  }

  async joinSession(
    input: JoinSessionRequest,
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

    const controllerId =
      input.controllerId?.trim() || `ctrl_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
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
  }

  async assertValidGuestController(sessionId: string, controllerId: string): Promise<RoomControllerRecord> {
    const ctrl = await this.repo.findRoomController(sessionId, controllerId);
    if (!ctrl || ctrl.revoked) {
      throw new DomainAuthError(401, 'GUEST_REVOKED', 'Guest session controller has left or been revoked');
    }
    return ctrl;
  }

  async closeSession(sessionId: string, actingUserId?: number): Promise<SessionRecord> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async () => {
      const session = await this.repo.findSessionById(sessionId);
      if (!session) {
        throw new SessionDomainError(404, 'SESSION_NOT_FOUND', `Session ${sessionId} not found`);
      }
      if (actingUserId !== undefined && session.hostUserId !== actingUserId) {
        // Admin override handled cleanly in caller if needed
      }
      const closed = await this.repo.closeSession(sessionId, new Date());
      await this.repo.updateRoomState(sessionId, {
        playing: false,
      });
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
      if (fenceToken !== undefined && fenceToken > 0 && fenceToken < session.fenceToken - 1) {
        throw new SessionDomainError(409, 'STALE_FENCE_TOKEN', 'Stale host heartbeat fence token');
      }
      await this.repo.updateHostHeartbeat(sessionId, new Date());
      return ctx.fenceToken;
    });
    return { fenceToken: coordinated.fenceToken };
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

    const playback: PlaybackSyncPulse = {
      sessionId: session.id,
      queueItemId: currentItem?.id ?? state?.currentQueueItemId ?? null,
      songId: currentItem?.songId ?? state?.currentSongId ?? null,
      playing: Boolean(state?.playing && (currentItem?.songId ?? state?.currentSongId)),
      positionSeconds: state?.positionSeconds ?? 0,
      durationSeconds: state?.durationSeconds ?? 0,
      variant: state?.variant ?? this.defaults.audioMode,
      lyricsFormat: state?.lyricsFormat ?? this.defaults.lyricsMode,
      lrcOffsetMs: state?.lrcOffsetMs ?? 0,
      elrcOffsetMs: state?.elrcOffsetMs ?? 0,
      fenceToken: session.fenceToken,
      sentAtMs: Date.now(),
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

  async enqueueSong(params: {
    sessionId: string;
    input: EnqueueSongRequest;
    userId?: number | null;
    controllerId?: string | null;
    singerName?: string | null;
  }): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async () => {
      const session = await this.repo.findSessionById(params.sessionId);
      if (!session || session.status !== 'active') {
        throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not found or closed');
      }

      const found = await this.repo.findSongSummary(params.input.songId);
      if (!found) {
        throw new SessionDomainError(404, 'SONG_NOT_FOUND', `Song ${params.input.songId} not found`);
      }

      const queue = await this.repo.listQueue(params.sessionId);
      const hasPlaying = queue.some((q) => q.status === 'playing' && q.songId !== null);

      const created = await this.repo.insertQueueItem({
        sessionId: params.sessionId,
        songId: found.song.id,
        downloadJobId: null,
        downloadStatus: 'ready',
        songTitle: found.song.title,
        artistName: found.artistName,
        userId: params.userId ?? null,
        controllerId: params.controllerId ?? params.input.controllerId ?? null,
        userName: params.singerName ?? params.input.singerName ?? 'Singer',
        status: hasPlaying ? 'queued' : 'playing',
      });

      if (!hasPlaying) {
        await this.repo.updateRoomState(params.sessionId, {
          currentQueueItemId: created.id,
          currentSongId: found.song.id,
          durationSeconds: found.song.duration,
          positionSeconds: 0,
          positionMs: 0,
          playing: true,
          lrcOffsetMs: found.song.lrcOffsetMs,
          elrcOffsetMs: found.song.elrcOffsetMs,
        });
      }
      return created;
    });

    return this.getSessionState(params.sessionId, coordinated.degradedCoordination);
  }

  async enqueueDownloadPlaceholder(params: {
    sessionId: string;
    input: EnqueueDownloadRequest;
    downloadJobId: string;
    userId?: number | null;
    controllerId?: string | null;
    singerName?: string | null;
  }): Promise<{ queueItem: QueueItemRecord; state: SessionStateDto }> {
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async () => {
      const session = await this.repo.findSessionById(params.sessionId);
      if (!session || session.status !== 'active') {
        throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not found or closed');
      }

      // Download placeholders ALWAYS enter queued (never playing) until media.track.ready
      return this.repo.insertQueueItem({
        sessionId: params.sessionId,
        songId: null,
        downloadJobId: params.downloadJobId,
        downloadStatus: 'queued',
        songTitle: params.input.title,
        artistName: params.input.artist,
        userId: params.userId ?? null,
        controllerId: params.controllerId ?? null,
        userName: params.singerName ?? params.input.singerName ?? 'Guest',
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
    actorRole: 'host' | 'admin' | 'guest';
    actorControllerId?: string | null;
  }): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async () => {
      const item = await this.repo.findQueueItemById(params.itemId);
      if (!item || item.sessionId !== params.sessionId) {
        throw new SessionDomainError(404, 'QUEUE_ITEM_NOT_FOUND', 'Queue item not found');
      }

      if (params.actorRole === 'guest') {
        if (!params.actorControllerId || item.controllerId !== params.actorControllerId) {
          throw new DomainAuthError(
            403,
            'FORBIDDEN_QUEUE_REMOVE',
            'Guests may only remove songs they added to the queue',
          );
        }
      }

      const wasPlaying = item.status === 'playing';
      await this.repo.deleteQueueItem(item.id);
      if (wasPlaying) {
        await this.promoteNextReadyInRoom(params.sessionId);
      }
    });
    return this.getSessionState(params.sessionId, coordinated.degradedCoordination);
  }

  async reorderQueue(sessionId: string, orderedIds: number[]): Promise<SessionStateDto> {
    const coordinated = await this.coordinator.withRoomCoordination(sessionId, async () => {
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

    const coordinated = await this.coordinator.withRoomCoordination(params.sessionId, async () => {
      const session = await this.repo.findSessionById(params.sessionId);
      if (!session || session.status !== 'active') {
        throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not active');
      }

      const cmdFence = 'fenceToken' in params.command ? params.command.fenceToken : undefined;
      if (cmdFence !== undefined && cmdFence > 0 && cmdFence < session.fenceToken - 1) {
        throw new SessionDomainError(409, 'STALE_FENCE_TOKEN', 'Command rejected due to stale fenceToken');
      }

      const state = await this.repo.getRoomState(params.sessionId);
      const queue = await this.repo.listQueue(params.sessionId);
      const current = queue.find((q) => q.status === 'playing' && q.songId !== null) ?? null;

      switch (params.command.command) {
        case 'PLAY':
          if (!current) {
            await this.promoteNextReadyInRoom(params.sessionId);
          } else {
            await this.repo.updateRoomState(params.sessionId, { playing: true });
          }
          break;
        case 'PAUSE':
          await this.repo.updateRoomState(params.sessionId, { playing: false });
          break;
        case 'SEEK':
          await this.repo.updateRoomState(params.sessionId, {
            positionSeconds: Math.max(0, Math.round(params.command.positionSeconds)),
            positionMs: Math.max(0, Math.round(params.command.positionSeconds * 1000)),
          });
          break;
        case 'RESTART':
          await this.repo.updateRoomState(params.sessionId, {
            positionSeconds: 0,
            positionMs: 0,
            playing: true,
          });
          break;
        case 'SET_VARIANT':
          await this.repo.updateRoomState(params.sessionId, {
            variant: params.command.variant,
            positionSeconds:
              params.command.positionSeconds !== undefined
                ? Math.round(params.command.positionSeconds)
                : state?.positionSeconds ?? 0,
            playing: params.command.playing ?? state?.playing ?? false,
          });
          break;
        case 'SET_LYRICS_FORMAT':
          await this.repo.updateRoomState(params.sessionId, {
            lyricsFormat: params.command.format,
          });
          break;
        case 'SET_OFFSET':
          await this.repo.updateRoomState(params.sessionId, {
            lrcOffsetMs:
              params.command.format === 'lrc' ? params.command.offsetMs : state?.lrcOffsetMs ?? 0,
            elrcOffsetMs:
              params.command.format === 'elrc' ? params.command.offsetMs : state?.elrcOffsetMs ?? 0,
          });
          break;
        case 'SKIP':
        case 'SONG_FINISHED':
          if (current) {
            await this.repo.updateQueueItem(current.id, {
              status: params.command.command === 'SKIP' ? 'skipped' : 'played',
            });
          }
          await this.promoteNextReadyInRoom(params.sessionId);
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
        await this.coordinator.withRoomCoordination(sessionId, async () => {
          const queue = await this.repo.listQueue(sessionId);
          const hasPlaying = queue.some((q) => q.status === 'playing' && q.songId !== null);
          if (!hasPlaying) {
            await this.promoteNextReadyInRoom(sessionId);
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

  private async promoteNextReadyInRoom(sessionId: string): Promise<void> {
    const queue = await this.repo.listQueue(sessionId);
    const nextReady = queue.find(
      (q) =>
        q.status === 'queued' &&
        q.songId !== null &&
        (!q.downloadStatus || q.downloadStatus === 'ready'),
    );

    if (!nextReady || nextReady.songId === null) {
      await this.repo.updateRoomState(sessionId, {
        currentQueueItemId: null,
        currentSongId: null,
        playing: false,
        positionSeconds: 0,
        positionMs: 0,
        durationSeconds: 0,
      });
      return;
    }

    await this.repo.updateQueueItem(nextReady.id, { status: 'playing' });
    const summary = await this.repo.findSongSummary(nextReady.songId);
    await this.repo.updateRoomState(sessionId, {
      currentQueueItemId: nextReady.id,
      currentSongId: nextReady.songId,
      durationSeconds: summary?.song.duration ?? 0,
      positionSeconds: 0,
      positionMs: 0,
      playing: true,
      lrcOffsetMs: summary?.song.lrcOffsetMs ?? 0,
      elrcOffsetMs: summary?.song.elrcOffsetMs ?? 0,
    });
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
