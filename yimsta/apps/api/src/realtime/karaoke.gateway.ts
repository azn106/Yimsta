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
  ClientRoleSchema,
  PlaybackCommandSchema,
  PlaybackSyncPulseSchema,
  type ClientRole,
  type PlaybackSyncPulse,
  type SessionStateDto,
  type SocketJoinRoomAck,
} from '@yimsta/contracts';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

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
      const query = (client.handshake.query ?? {}) as Record<string, unknown>;
      const authHeader = client.handshake.headers.authorization;

      const userToken =
        (typeof auth.token === 'string' && auth.token) ||
        (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : null);

      if (userToken) {
        try {
          const claims = this.ctx.authService.verifyUserToken(userToken);
          this.socketIdentity.set(client.id, {
            kind: 'user',
            userId: claims.sub,
            username: claims.username,
            userRole: claims.role,
          });
          return;
        } catch {
          // Check guestJwt next
        }
      }

      const guestToken =
        (typeof auth.guestJwt === 'string' && auth.guestJwt) ||
        (typeof auth.token === 'string' && auth.token) ||
        (typeof query.guestJwt === 'string' && query.guestJwt) ||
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

  @SubscribeMessage('room:join')
  async onRoomJoin(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { sessionId: string; role: ClientRole; controllerId?: string },
  ): Promise<SocketJoinRoomAck> {
    const identity = this.socketIdentity.get(client.id);
    if (!identity) {
      return { ok: false, error: 'Unauthenticated socket connection' };
    }

    const parsedRole = ClientRoleSchema.safeParse(payload?.role ?? 'guest');
    if (!parsedRole.success) {
      return { ok: false, error: 'Invalid client role' };
    }
    const requestedRole = parsedRole.data;

    // Enforce strict role security: guests CANNOT claim 'stage' or 'host_remote'
    if (identity.kind === 'guest') {
      if (identity.guestSessionId !== payload.sessionId) {
        return { ok: false, error: 'guestJwt is bound to a different session' };
      }
      if (requestedRole === 'stage' || requestedRole === 'host_remote') {
        return {
          ok: false,
          error: 'Guests cannot join with TV Stage or Host Remote authority',
        };
      }
    }

    try {
      const state = await this.ctx.sessionCoordinator.getSessionState(
        payload.sessionId,
        !this.ctx.coordination.isRedisHealthy(),
      );
      if (state.session.status !== 'active') {
        return { ok: false, error: 'Session is closed' };
      }

      const prev = this.socketRoom.get(client.id);
      if (prev && prev.sessionId !== payload.sessionId) {
        await client.leave(this.roomChannel(prev.sessionId));
      }

      await client.join(this.roomChannel(payload.sessionId));
      this.socketRoom.set(client.id, {
        sessionId: payload.sessionId,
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
    @MessageBody() payload: { sessionId: string },
  ): Promise<void> {
    if (payload?.sessionId) {
      await client.leave(this.roomChannel(payload.sessionId));
    }
    this.socketRoom.delete(client.id);
  }

  @SubscribeMessage('host:heartbeat')
  async onHostHeartbeat(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { sessionId: string; fenceToken?: number },
  ): Promise<{ ok: boolean; fenceToken?: number; error?: string }> {
    const identity = this.socketIdentity.get(client.id);
    const joined = this.socketRoom.get(client.id);
    if (!identity || identity.kind !== 'user' || !joined || (joined.role !== 'stage' && joined.role !== 'host_remote')) {
      return { ok: false, error: 'Only TV Stage or Host Remote can send host heartbeats' };
    }
    try {
      const res = await this.ctx.sessionCoordinator.recordHostHeartbeat(
        payload.sessionId,
        payload.fenceToken,
      );
      return { ok: true, fenceToken: res.fenceToken };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Heartbeat rejected' };
    }
  }

  @SubscribeMessage('playback:command')
  async onPlaybackCommand(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; error?: string; state?: SessionStateDto }> {
    const identity = this.socketIdentity.get(client.id);
    const joined = this.socketRoom.get(client.id);
    if (!identity || !joined) {
      return { ok: false, error: 'Not joined to a room' };
    }
    if (identity.kind === 'guest' || joined.role === 'guest' || joined.role === 'display') {
      return { ok: false, error: 'Guests and displays cannot mutate playback state' };
    }

    const sessionId = String(payload.sessionId ?? joined.sessionId);
    const command = PlaybackCommandSchema.parse(payload);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command,
      actorRole: joined.role,
    });
    await this.broadcastRoomState(sessionId, state);
    return { ok: true, state };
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

    const pulse = PlaybackSyncPulseSchema.parse(payload) as PlaybackSyncPulse;
    await this.ctx.sessionRepo.updateRoomState(pulse.sessionId, {
      positionSeconds: Math.round(pulse.positionSeconds),
      positionMs: Math.round(pulse.positionSeconds * 1000),
      playing: pulse.playing,
      durationSeconds: Math.round(pulse.durationSeconds),
    });

    client.to(this.roomChannel(pulse.sessionId)).emit('playback:sync', pulse);
    return { ok: true };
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
