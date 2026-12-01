import { Inject } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Namespace, Server, Socket } from 'socket.io';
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
import { DomainAuthError, SlidingWindowRateLimiter } from '@yimsta/domain';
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
  tokenJti?: string;
}

interface JoinedRoomContext {
  sessionId: string;
  role: ClientRole;
}

@WebSocketGateway({
  namespace: '/karaoke',
})
export class KaraokeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  public server!: Namespace | Server;

  private readonly connectedSockets = new Map<string, Socket>();
  private readonly socketIdentity = new Map<string, SocketIdentity>();
  private readonly socketRoom = new Map<string, JoinedRoomContext>();
  private readonly socketRateLimiter = new SlidingWindowRateLimiter(120, 10_000);
  private readonly authenticatedServers = new WeakSet<object>();

  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {
    this.ctx.onSessionStateChanged = async (sessionId: string) => {
      await this.broadcastRoomState(sessionId);
    };
    this.ctx.onUserSessionRevoked = async (event) => {
      await this.invalidateUserSockets(event);
    };
    this.ctx.onGuestControllerRevoked = async (sessionId, controllerId) => {
      await this.invalidateGuestControllerSockets(sessionId, controllerId);
    };
  }

  private roomChannel(sessionId: string): string {
    return `room:${sessionId}`;
  }

  private async disconnectSocketWithError(
    client: Socket,
    code: string,
    message: string,
  ): Promise<void> {
    const joined = this.socketRoom.get(client.id);
    if (joined && typeof client.leave === 'function') {
      await Promise.resolve(client.leave(this.roomChannel(joined.sessionId))).catch(() => {});
    }
    this.socketRoom.delete(client.id);
    this.socketIdentity.delete(client.id);
    this.connectedSockets.delete(client.id);
    client.emit('room:error', { code, message });
    client.disconnect(true);
  }

  async invalidateAllSockets(
    code = 'AUTH_REVALIDATION_REQUIRED',
    message = 'Authentication state could not be verified; reconnect to continue',
  ): Promise<void> {
    for (const client of Array.from(this.connectedSockets.values())) {
      await this.disconnectSocketWithError(client, code, message);
    }
    this.socketIdentity.clear();
    this.socketRoom.clear();
    this.connectedSockets.clear();
  }

  async invalidateUserSockets(event: { userId: number; tokenJti?: string }): Promise<void> {
    const entries = Array.from(this.socketIdentity.entries());
    for (const [clientId, identity] of entries) {
      if (identity.kind !== 'user' || identity.userId !== event.userId) continue;
      if (event.tokenJti && identity.tokenJti !== event.tokenJti) continue;
      const client = this.connectedSockets.get(clientId);
      if (client) {
        await this.disconnectSocketWithError(
          client,
          'SESSION_REVOKED',
          'User session has been revoked or invalidated',
        );
      } else {
        this.socketRoom.delete(clientId);
        this.socketIdentity.delete(clientId);
      }
    }
  }

  async invalidateGuestControllerSockets(sessionId: string, controllerId: string): Promise<void> {
    let activeTokenJti: string | null = null;
    let revoked = true;
    if (typeof this.ctx.sessionRepo?.findRoomController === 'function') {
      try {
        const ctrl = await this.ctx.sessionRepo.findRoomController(sessionId, controllerId);
        if (ctrl && !ctrl.revoked) {
          revoked = false;
          activeTokenJti = ctrl.tokenJti;
        }
      } catch {
        // Fail closed and disconnect all sockets for this controller if lookup fails
      }
    }

    const entries = Array.from(this.socketIdentity.entries());
    for (const [clientId, identity] of entries) {
      if (
        identity.kind !== 'guest' ||
        identity.guestSessionId !== sessionId ||
        identity.controllerId !== controllerId
      ) {
        continue;
      }
      if (!revoked && activeTokenJti && identity.tokenJti === activeTokenJti) {
        continue;
      }
      const client = this.connectedSockets.get(clientId);
      if (client) {
        await this.disconnectSocketWithError(
          client,
          revoked ? 'GUEST_REVOKED' : 'GUEST_TOKEN_SUPERSEDED',
          revoked
            ? 'Guest session controller has been revoked'
            : 'Guest session token has been superseded by a newer session',
        );
      } else {
        this.socketRoom.delete(clientId);
        this.socketIdentity.delete(clientId);
      }
    }
  }

  private async validateLiveSocketIdentity(client: Socket): Promise<SocketIdentity | null> {
    let identity = this.socketIdentity.get(client.id);
    if (!identity) {
      const preAuthenticated = (client.data as { yimstaIdentity?: SocketIdentity } | undefined)
        ?.yimstaIdentity;
      if (preAuthenticated) {
        identity = preAuthenticated;
        this.connectedSockets.set(client.id, client);
        this.socketIdentity.set(client.id, identity);
      }
    }
    if (!identity) return null;

    if (identity.kind === 'user') {
      if (!identity.userId) {
        await this.disconnectSocketWithError(client, 'UNAUTHORIZED', 'Invalid user socket identity');
        return null;
      }
      if (
        identity.tokenJti &&
        this.ctx.usersRepo &&
        typeof this.ctx.usersRepo.findUserSessionByJti === 'function'
      ) {
        const session = await this.ctx.usersRepo.findUserSessionByJti(identity.tokenJti);
        if (!session || session.revokedAt !== null || session.expiresAt.getTime() <= Date.now()) {
          await this.disconnectSocketWithError(
            client,
            'SESSION_REVOKED',
            'User session has been revoked or expired',
          );
          return null;
        }
      }
      const user = await this.ctx.usersRepo.findById(identity.userId);
      if (!user) {
        await this.disconnectSocketWithError(
          client,
          'USER_NOT_FOUND',
          'User account no longer exists',
        );
        return null;
      }
      identity.username = user.username;
      identity.userRole = user.role;
      return identity;
    }

    if (!identity.guestSessionId || !identity.controllerId) {
      await this.disconnectSocketWithError(client, 'UNAUTHORIZED', 'Invalid guest socket identity');
      return null;
    }

    try {
      await this.ctx.sessionCoordinator.assertValidGuestController(
        identity.guestSessionId,
        identity.controllerId,
        identity.tokenJti,
      );
      return identity;
    } catch (err) {
      await this.disconnectSocketWithError(
        client,
        err instanceof DomainAuthError ? err.code : 'GUEST_REVOKED',
        err instanceof Error ? err.message : 'Guest session is no longer valid',
      );
      return null;
    }
  }

  afterInit(server: Namespace | Server): void {
    if (!server || typeof (server as { use?: unknown }).use !== 'function') return;
    if (this.authenticatedServers.has(server)) return;
    this.authenticatedServers.add(server);

    server.use((client: Socket, next: (err?: Error) => void) => {
      // Reject before the Socket.IO connect event. handleConnection remains a
      // second guard, but Nest invokes it after the handshake has connected.
      if (this.ctx.mode === 'postgres' && !this.ctx.authRevocationReady) {
        const error = new Error(
          'Realtime authentication is temporarily unavailable; your login session remains valid. Please reconnect shortly.',
        ) as Error & { data?: Record<string, unknown> };
        error.data = { code: 'AUTH_REVOCATION_UNAVAILABLE' };
        next(error);
        return;
      }

      void this.authenticateClient(client)
        .then((identity) => {
          const data = (client.data ??= {}) as Record<string, unknown>;
          data.yimstaIdentity = identity;
          next();
        })
        .catch((err) => {
          const error = new Error(
            err instanceof Error ? err.message : 'Socket authentication failed',
          ) as Error & { data?: Record<string, unknown> };
          error.data = {
            code: err instanceof DomainAuthError ? err.code : 'UNAUTHORIZED',
          };
          next(error);
        });
    });
  }

  private async authenticateClient(client: Socket): Promise<SocketIdentity> {
    const auth = (client.handshake.auth ?? {}) as Record<string, unknown>;
    const authHeader = client.handshake.headers.authorization;

    // When a client explicitly supplies auth.guestJwt (e.g., a logged-in non-host
    // user joining someone else's room), authenticate strictly with that guestJwt
    // rather than silently falling back to a background user cookie.
    if (typeof auth.guestJwt === 'string' && auth.guestJwt.trim()) {
      const explicitGuestJwt = auth.guestJwt.trim();
      const claims = this.ctx.authService.verifyGuestToken(explicitGuestJwt);
      await this.ctx.sessionCoordinator.assertValidGuestController(
        claims.sessionId,
        claims.controllerId,
        claims.jti,
      );

      return {
        kind: 'guest',
        guestSessionId: claims.sessionId,
        controllerId: claims.controllerId,
        clientType: claims.clientType,
        tokenJti: claims.jti,
      };
    }

    const userToken =
      (typeof auth.token === 'string' && auth.token) ||
      (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : null) ||
      readCookieValue(client.handshake.headers.cookie, 'yimsta_token');

    if (userToken) {
      try {
        if (typeof this.ctx.authService.authenticateUserToken === 'function') {
          const authenticated = await this.ctx.authService.authenticateUserToken(userToken);
          return {
            kind: 'user',
            userId: authenticated.user.id,
            username: authenticated.user.username,
            userRole: authenticated.user.role,
            tokenJti: authenticated.claims.jti,
          };
        }
        const claims = this.ctx.authService.verifyUserToken(userToken);
        const user = await this.ctx.usersRepo.findById(claims.sub);
        if (user) {
          if (
            claims.jti &&
            typeof this.ctx.usersRepo.findUserSessionByJti === 'function'
          ) {
            const session = await this.ctx.usersRepo.findUserSessionByJti(claims.jti);
            if (!session || session.revokedAt !== null || session.expiresAt.getTime() <= Date.now()) {
              throw new DomainAuthError(401, 'SESSION_REVOKED', 'User session is inactive');
            }
          }
          return {
            kind: 'user',
            userId: user.id,
            username: user.username,
            userRole: user.role,
            tokenJti: claims.jti,
          };
        }
      } catch {
        // Check auth.token as guestJwt next
      }
    }

    const guestToken = typeof auth.token === 'string' && auth.token ? auth.token : null;

    if (!guestToken) {
      throw new DomainAuthError(401, 'UNAUTHORIZED', 'Missing authentication token');
    }

    const claims = this.ctx.authService.verifyGuestToken(guestToken);
    await this.ctx.sessionCoordinator.assertValidGuestController(
      claims.sessionId,
      claims.controllerId,
      claims.jti,
    );

    return {
      kind: 'guest',
      guestSessionId: claims.sessionId,
      controllerId: claims.controllerId,
      clientType: claims.clientType,
      tokenJti: claims.jti,
    };
  }

  async handleConnection(client: Socket): Promise<void> {
    if (this.ctx.mode === 'postgres' && !this.ctx.authRevocationReady) {
      await this.disconnectSocketWithError(
        client,
        'AUTH_REVOCATION_UNAVAILABLE',
        'Realtime authentication is temporarily unavailable; your login session remains valid. Please reconnect shortly.',
      );
      return;
    }
    const preAuthenticated = (client.data as { yimstaIdentity?: SocketIdentity } | undefined)
      ?.yimstaIdentity;
    if (preAuthenticated) {
      this.connectedSockets.set(client.id, client);
      this.socketIdentity.set(client.id, preAuthenticated);
      return;
    }

    try {
      const identity = await this.authenticateClient(client);
      this.connectedSockets.set(client.id, client);
      this.socketIdentity.set(client.id, identity);
    } catch (err) {
      client.emit('room:error', {
        code: err instanceof DomainAuthError ? err.code : 'UNAUTHORIZED',
        message: err instanceof Error ? err.message : 'Socket authentication failed',
      });
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    this.connectedSockets.delete(client.id);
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
    const identity = await this.validateLiveSocketIdentity(client);
    if (!identity) {
      return { ok: false, error: 'Unauthenticated or invalidated socket connection' };
    }
    if (!this.checkSocketRateLimit(client.id)) {
      return { ok: false, error: 'Socket rate limit exceeded' };
    }

    const parsed = SocketRoomJoinSchema.safeParse(payload);
    if (!parsed.success) {
      return { ok: false, error: 'Invalid room:join payload' };
    }
    const { sessionId, role: requestedRole } = parsed.data;

    // Enforce strict role security: guests CANNOT claim 'stage' or 'host_remote',
    // and read-only display guest tokens may only join as 'display'.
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
      if (identity.clientType === 'display' && requestedRole !== 'display') {
        return {
          ok: false,
          error: 'Display controllers may only join with display role',
        };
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
        state.session.hostUserId !== identity.userId &&
        identity.userRole !== 'admin'
      ) {
        return {
          ok: false,
          error: 'Only the room host, an administrator, or a joined room guest may join this room',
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
    const joined = this.socketRoom.get(client.id);
    if (!parsed.success || !joined || parsed.data.sessionId !== joined.sessionId) {
      return;
    }

    await client.leave(this.roomChannel(joined.sessionId));
    this.socketRoom.delete(client.id);
  }

  @SubscribeMessage('host:heartbeat')
  async onHostHeartbeat(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: unknown,
  ): Promise<{ ok: boolean; fenceToken?: number; error?: string }> {
    const identity = await this.validateLiveSocketIdentity(client);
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
    const identity = await this.validateLiveSocketIdentity(client);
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
    const identity = await this.validateLiveSocketIdentity(client);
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

      // A user socket may remain connected after host authority is transferred.
      // Remove it from the room before broadcasting the new state so the former
      // host cannot continue receiving room updates through stale membership.
      const channel = this.roomChannel(sessionId);
      // fetchSockets() uses the configured Socket.IO adapter, so this also
      // reaches sockets connected to other API instances.
      const roomSockets = await this.server.in(channel).fetchSockets();
      for (const client of roomSockets) {
        const identity = (client.data as { yimstaIdentity?: SocketIdentity } | undefined)
          ?.yimstaIdentity;
        if (
          identity?.kind !== 'user' ||
          identity.userId === state.session.hostUserId ||
          identity.userRole === 'admin'
        ) {
          continue;
        }

        await Promise.resolve(client.leave(channel)).catch(() => {});
        this.socketRoom.delete(client.id);
      }

      if (state.session.status === 'closed') {
        this.server.to(this.roomChannel(sessionId)).emit('room:closed', {
          sessionId,
          reason: 'Session closed',
        });
      }
      this.server.to(this.roomChannel(sessionId)).emit('room:state', state);

      if (state.session.status === 'closed') {
        const roomEntries = Array.from(this.socketRoom.entries());
        for (const [clientId, joined] of roomEntries) {
          if (joined.sessionId !== sessionId) continue;
          const client = this.connectedSockets.get(clientId);
          this.socketRoom.delete(clientId);
          if (client && typeof client.leave === 'function') {
            await Promise.resolve(client.leave(this.roomChannel(sessionId))).catch(() => {});
          }
          const identity = this.socketIdentity.get(clientId);
          if (identity?.kind === 'guest') {
            this.socketIdentity.delete(clientId);
            this.connectedSockets.delete(clientId);
            client?.disconnect(false);
          }
        }
      }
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
