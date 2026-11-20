import { Inject } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import {
  PlaybackCommandSchema,
  PlaybackSyncPulseSchema,
  SocketHostHeartbeatSchema,
  SocketRoomJoinSchema,
  SocketRoomLeaveSchema,
  type ClientRole,
  type PlaybackSyncPulse,
  type SessionStateDto,
  type SocketJoinRoomAck,
} from '@yimsta/contracts';
import { SlidingWindowRateLimiter } from '@yimsta/domain';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    if (key !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

interface SocketIdentity {
  kind: 'user' | 'guest';
  userId?: number;
  username?: string;
  userRole?: 'admin' | 'user';
  guestSessionId?: string;
  controllerId?: string;
  clientType?: 'singer' | 'display';
}

interface JoinedRoomContext {
  sessionId: string;
  role: ClientRole;
}

@WebSocketGateway({
  namespace: '/karaoke',
  cors: { origin: true, credentials: true },
})
export class KaraokeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  public server!: Server;

  private readonly socketIdentity = new Map<string, SocketIdentity>();
  private readonly socketRoom = new Map<string, JoinedRoomContext>();
  private readonly socketRateLimiter = new SlidingWindowRateLimiter(120, 10_000);

  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {
    this.ctx.onSessionStateChanged = async (sessionId: string) => {
      await this.broadcastRoomState(sessionId);
    };
  }

  private roomChannel(sessionId: string): string {
    return `room:${sessionId}`;
  }

  async handleConnection(client: Socket): Promise<void> {
    try {
      const auth = (client.handshake.auth ?? {}) as Record<string, unknown>;
      const authHeader = client.handshake.headers.authorization;

      const userToken =
        (typeof auth.token === 'string' && auth.token) ||
        (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : null) ||
        readCookieValue(client.handshake.headers.cookie, 'yimsta_token');

      if (userToken) {
        try {
          const claims = this.ctx.authService.verifyUserToken(userToken);
          const user = await this.ctx.usersRepo.findById(claims.sub);
          if (user) {
            this.socketIdentity.set(client.id, {
              kind: 'user',
              userId: claims.sub,
              username: claims.username,
              userRole: claims.role,
            });
            return;
          }
        } catch {
          // Check guestJwt next
        }
      }

      const guestToken =
        (typeof auth.guestJwt === 'string' && auth.guestJwt) ||
        (typeof auth.token === 'string' && auth.token) ||
        null;

      if (!guestToken) {
        client.emit('room:error', { code: 'UNAUTHORIZED', message: 'Missing authentication token' });
        client.disconnect(true);
        return;
      }

      const claims = this.ctx.authService.verifyGuestToken(guestToken);
      await this.ctx.sessionCoordinator.assertValidGuestController(
        claims.sessionId,
        claims.controllerId,
      );

      this.socketIdentity.set(client.id, {
        kind: 'guest',
        guestSessionId: claims.sessionId,
        controllerId: claims.controllerId,
        clientType: claims.clientType,
      });
    } catch (err) {
      client.emit('room:error', {
        code: 'UNAUTHORIZED',
        message: err instanceof Error ? err.message : 'Socket authentication failed',
      });
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    this.socketIdentity.delete(client.id);
    this.socketRoom.delete(client.id);
  }

  private checkSocketRateLimit(clientId: string): boolean {
    return this.socketRateLimiter.consume(`ws:${clientId}`).allowed;
  }

  @SubscribeMessage('room:join')
  async onRoomJoin(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): Promise<SocketJoinRoomAck> {
    const identity = this.socketIdentity.get(client.id);
    if (!identity) {
      return { ok: false, error: 'Unauthenticated socket connection' };
    }
    if (!this.checkSocketRateLimit(client.id)) {
      return { ok: false, error: 'Socket rate limit exceeded' };
    }

    const parsed = SocketRoomJoinSchema.safeParse(payload);
    if (!parsed.success) {
      return { ok: false, error: 'Invalid room:join payload' };
    }
    const { sessionId, role: requestedRole } = parsed.data;

    // Enforce strict role security: guests CANNOT claim 'stage' or 'host_remote'
    if (identity.kind === 'guest') {
      if (identity.guestSessionId !== sessionId) {
        return { ok: false, error: 'guestJwt is bound to a different session' };
      }
      if (requestedRole === 'stage' || requestedRole === 'host_remote') {
        return {
          ok: false,
          error: 'Guests cannot join with TV Stage or Host Remote authority',
        };
      }
      try {
        await this.ctx.sessionCoordinator.assertValidGuestController(
          sessionId,
          identity.controllerId!,
        );
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Guest revoked' };
      }
    }

    try {
      const state = await this.ctx.sessionCoordinator.getSessionState(
        sessionId,
        !this.ctx.coordination.isRedisHealthy(),
      );
      if (state.session.status !== 'active') {
        return { ok: false, error: 'Session is closed' };
      }

      if (
        identity.kind === 'user' &&
        (requestedRole === 'stage' || requestedRole === 'host_remote') &&
        state.session.hostUserId !== identity.userId &&
        identity.userRole !== 'admin'
      ) {
        return {
          ok: false,
          error: 'Only the room host or an administrator can join with stage/host_remote authority',
        };
      }

      const prev = this.socketRoom.get(client.id);
      if (prev && prev.sessionId !== sessionId) {
        await client.leave(this.roomChannel(prev.sessionId));
      }

      await client.join(this.roomChannel(sessionId));
      this.socketRoom.set(client.id, {
        sessionId,
        role: requestedRole,
      });

      return {
        ok: true,
        fenceToken: state.session.fenceToken,
        state,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to join room',
      };
    }
  }

  @SubscribeMessage('room:leave')
  async onRoomLeave(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): Promise<void> {
    const parsed = SocketRoomLeaveSchema.safeParse(payload);
    if (parsed.success) {
      await client.leave(this.roomChannel(parsed.data.sessionId));
    }
    this.socketRoom.delete(client.id);
  }

  @SubscribeMessage('host:heartbeat')
  async onHostHeartbeat(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): Promise<{ ok: boolean; fenceToken?: number; error?: string }> {
    const identity = this.socketIdentity.get(client.id);
    const joined = this.socketRoom.get(client.id);
    if (!identity || identity.kind !== 'user' || !joined || (joined.role !== 'stage' && joined.role !== 'host_remote')) {
      return { ok: false, error: 'Only TV Stage or Host Remote can send host heartbeats' };
    }
    if (!this.checkSocketRateLimit(client.id)) {
      return { ok: false, error: 'Socket rate limit exceeded' };
    }

    const parsed = SocketHostHeartbeatSchema.safeParse(payload);
    if (!parsed.success) {
      return { ok: false, error: 'Invalid host:heartbeat payload' };
    }
    const targetSessionId = parsed.data.sessionId ?? joined.sessionId;
    if (targetSessionId !== joined.sessionId) {
      return { ok: false, error: 'Cannot send heartbeat for a different room' };
    }

    try {
      const session = await this.ctx.sessionRepo.findSessionById(targetSessionId);
      if (!session || (session.hostUserId !== identity.userId && identity.userRole !== 'admin')) {
        return { ok: false, error: 'Only room host or administrator can send host heartbeats' };
      }
      const res = await this.ctx.sessionCoordinator.recordHostHeartbeat(
        targetSessionId,
        parsed.data.fenceToken,
      );
      return { ok: true, fenceToken: res.fenceToken };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Heartbeat rejected' };
    }
  }

  @SubscribeMessage('playback:command')
  async onPlaybackCommand(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): Promise<{ ok: boolean; error?: string; state?: SessionStateDto }> {
    const identity = this.socketIdentity.get(client.id);
    const joined = this.socketRoom.get(client.id);
    if (!identity || !joined) {
      return { ok: false, error: 'Not joined to a room' };
    }
    if (identity.kind === 'guest' || joined.role === 'guest' || joined.role === 'display') {
      return { ok: false, error: 'Guests and displays cannot mutate playback state' };
    }
    if (!this.checkSocketRateLimit(client.id)) {
      return { ok: false, error: 'Socket rate limit exceeded' };
    }

    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    if (typeof raw.sessionId === 'string' && raw.sessionId !== joined.sessionId) {
      return { ok: false, error: 'Cannot mutate playback state of a different room' };
    }

    const parsedCmd = PlaybackCommandSchema.safeParse(raw);
    if (!parsedCmd.success) {
      return { ok: false, error: 'Invalid playback:command payload' };
    }

    try {
      const session = await this.ctx.sessionRepo.findSessionById(joined.sessionId);
      if (!session || (session.hostUserId !== identity.userId && identity.userRole !== 'admin')) {
        return { ok: false, error: 'Only room host or administrator can mutate playback state' };
      }
      const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
        sessionId: joined.sessionId,
        command: parsedCmd.data,
        actorRole: joined.role,
      });
      await this.broadcastRoomState(joined.sessionId, state);
      return { ok: true, state };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Playback command rejected' };
    }
  }

  @SubscribeMessage('playback:sync')
  async onPlaybackSync(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): Promise<{ ok: boolean; error?: string }> {
    const identity = this.socketIdentity.get(client.id);
    const joined = this.socketRoom.get(client.id);
    if (!identity || identity.kind !== 'user' || !joined || joined.role !== 'stage') {
      return { ok: false, error: 'Only TV Stage audio authority may emit playback:sync pulses' };
    }
    if (!this.checkSocketRateLimit(client.id)) {
      return { ok: false, error: 'Socket rate limit exceeded' };
    }

    const parsedPulse = PlaybackSyncPulseSchema.safeParse(payload);
    if (!parsedPulse.success) {
      return { ok: false, error: 'Invalid playback:sync payload' };
    }
    const pulse = parsedPulse.data as PlaybackSyncPulse;
    if (pulse.sessionId !== joined.sessionId) {
      return { ok: false, error: 'Cannot emit playback:sync for a different room' };
    }

    try {
      const session = await this.ctx.sessionRepo.findSessionById(pulse.sessionId);
      if (!session || (session.hostUserId !== identity.userId && identity.userRole !== 'admin')) {
        return { ok: false, error: 'Only room host or administrator may emit playback:sync pulses' };
      }
      await this.ctx.sessionCoordinator.recordPlaybackSyncPulse(pulse);
      client.to(this.roomChannel(pulse.sessionId)).emit('playback:sync', pulse);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Playback sync rejected' };
    }
  }

  async broadcastRoomState(sessionId: string, existingState?: SessionStateDto): Promise<void> {
    if (!this.server) return;
    try {
      const state =
        existingState ??
        (await this.ctx.sessionCoordinator.getSessionState(
          sessionId,
          !this.ctx.coordination.isRedisHealthy(),
        ));
      if (state.session.status === 'closed') {
        this.server.to(this.roomChannel(sessionId)).emit('room:closed', {
          sessionId,
          reason: 'Session closed',
        });
      }
      this.server.to(this.roomChannel(sessionId)).emit('room:state', state);
    } catch {
      // Room may no longer exist
    }
  }

  broadcastPipelineUpdate(payload: {
    jobId: string;
    status: string;
    progress?: number;
    songId?: number;
  }): void {
    if (!this.server) return;
    this.server.emit('pipeline:job-updated', payload);
  }
}
