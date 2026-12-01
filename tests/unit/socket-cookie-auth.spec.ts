import { describe, expect, it, vi } from 'vitest';
import { KaraokeGateway } from '../../apps/api/src/realtime/karaoke.gateway.js';

describe('KaraokeGateway HttpOnly cookie authentication', () => {
  it('verifies the user JWT from the handshake cookie when no JS token is supplied', async () => {
    const token = 'signed.user.jwt';
    const user = { id: 7, username: 'cookie-user', role: 'admin' };
    const authService = {
      verifyUserToken: vi.fn().mockReturnValue({
        sub: user.id,
        username: user.username,
        role: user.role,
      }),
      verifyGuestToken: vi.fn(),
    };
    const usersRepo = {
      findById: vi.fn().mockResolvedValue(user),
    };
    const ctx = { authService, usersRepo, onSessionStateChanged: null };
    const gateway = new KaraokeGateway(ctx as any);
    const client = {
      id: 'cookie-auth-socket',
      handshake: {
        auth: {},
        headers: {
          cookie: `other=value; yimsta_token=${encodeURIComponent(token)}; theme=dark`,
        },
      },
      emit: vi.fn(),
      disconnect: vi.fn(),
    };

    await gateway.handleConnection(client as any);

    expect(authService.verifyUserToken).toHaveBeenCalledWith(token);
    expect(usersRepo.findById).toHaveBeenCalledWith(user.id);
    expect(client.emit).not.toHaveBeenCalled();
    expect(client.disconnect).not.toHaveBeenCalled();
  });

  it('rejects a handshake without a user cookie or guest JWT', async () => {
    const authService = {
      verifyUserToken: vi.fn(),
      verifyGuestToken: vi.fn(),
    };
    const ctx = {
      authService,
      usersRepo: { findById: vi.fn() },
      onSessionStateChanged: null,
    };
    const gateway = new KaraokeGateway(ctx as any);
    const client = {
      id: 'unauthenticated-socket',
      handshake: { auth: {}, headers: {} },
      emit: vi.fn(),
      disconnect: vi.fn(),
    };

    await gateway.handleConnection(client as any);

    expect(client.emit).toHaveBeenCalledWith(
      'room:error',
      expect.objectContaining({ code: 'UNAUTHORIZED' }),
    );
    expect(client.disconnect).toHaveBeenCalledWith(true);
  });

  it('registers handshake middleware in afterInit that sets client.data identity and rejects invalid auth before connect', async () => {
    const token = 'signed.user.jwt';
    const user = { id: 7, username: 'cookie-user', role: 'admin' };
    const authService = {
      verifyUserToken: vi.fn().mockReturnValue({
        sub: user.id,
        username: user.username,
        role: user.role,
        jti: 'user-jti-1',
      }),
      verifyGuestToken: vi.fn(),
    };
    const usersRepo = {
      findById: vi.fn().mockResolvedValue(user),
    };
    const ctx = { authService, usersRepo, onSessionStateChanged: null };
    const gateway = new KaraokeGateway(ctx as any);

    let middleware: ((socket: any, next: (err?: Error) => void) => void) | undefined;
    const fakeServer = {
      use: vi.fn((fn) => {
        middleware = fn;
      }),
    };
    gateway.afterInit(fakeServer as any);
    expect(middleware).toBeTypeOf('function');

    // Valid cookie passes middleware and synchronizes identity onto client.data before handleConnection
    const validSocket = {
      id: 'mw-valid-socket',
      data: {} as Record<string, unknown>,
      handshake: {
        auth: {},
        headers: {
          cookie: `yimsta_token=${encodeURIComponent(token)}`,
        },
      },
      emit: vi.fn(),
      disconnect: vi.fn(),
    };
    await new Promise<void>((resolve, reject) => {
      middleware!(validSocket, (err) => (err ? reject(err) : resolve()));
    });
    expect(validSocket.data.yimstaIdentity).toMatchObject({
      kind: 'user',
      userId: 7,
      tokenJti: 'user-jti-1',
    });

    await gateway.handleConnection(validSocket as any);
    expect(validSocket.emit).not.toHaveBeenCalled();
    expect(validSocket.disconnect).not.toHaveBeenCalled();

    // Unauthenticated socket fails middleware with Error (producing connect_error)
    const badSocket = {
      id: 'mw-bad-socket',
      data: {},
      handshake: { auth: {}, headers: {} },
    };
    const rejectedErr = await new Promise<Error | undefined>((resolve) => {
      middleware!(badSocket, (err) => resolve(err));
    });
    expect(rejectedErr).toBeInstanceOf(Error);
  });

  it('rejects PostgreSQL Socket.IO handshakes before connect while revocation transport is unavailable', async () => {
    const authService = {
      authenticateUserToken: vi.fn(),
      verifyUserToken: vi.fn(),
      verifyGuestToken: vi.fn(),
    };
    const ctx = {
      mode: 'postgres',
      authRevocationReady: false,
      authService,
      usersRepo: { findById: vi.fn() },
      onSessionStateChanged: null,
    };
    const gateway = new KaraokeGateway(ctx as any);

    let middleware: ((socket: any, next: (err?: Error) => void) => void) | undefined;
    gateway.afterInit({
      use: vi.fn((fn) => { middleware = fn; }),
    } as any);
    const client = {
      id: 'redis-unavailable-handshake',
      data: {},
      handshake: { auth: { token: 'valid-session-token' }, headers: {} },
    };

    const error = await new Promise<Error | undefined>((resolve) => {
      middleware!(client, (err) => resolve(err));
    });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error & { data?: Record<string, unknown> }).data)
      .toEqual({ code: 'AUTH_REVOCATION_UNAVAILABLE' });
    expect(authService.authenticateUserToken).not.toHaveBeenCalled();
  });

  it('disconnects every authenticated socket when Redis authentication transport is lost', async () => {
    const user = { id: 7, username: 'cookie-user', role: 'admin' };
    const authService = {
      verifyUserToken: vi.fn().mockReturnValue({
        sub: user.id, username: user.username, role: user.role, jti: 'user-jti-1',
      }),
      verifyGuestToken: vi.fn(),
    };
    const ctx = {
      authService,
      usersRepo: { findById: vi.fn().mockResolvedValue(user) },
      onSessionStateChanged: null,
    };
    const gateway = new KaraokeGateway(ctx as any);
    const first = {
      id: 'redis-loss-1',
      handshake: { auth: { token: 'token-1' }, headers: {} },
      emit: vi.fn(), disconnect: vi.fn(),
    };
    const second = {
      id: 'redis-loss-2',
      handshake: { auth: { token: 'token-2' }, headers: {} },
      emit: vi.fn(), disconnect: vi.fn(),
    };
    await gateway.handleConnection(first as any);
    await gateway.handleConnection(second as any);
    await gateway.invalidateAllSockets();
    expect(first.emit).toHaveBeenCalledWith('room:error', expect.objectContaining({ code: 'AUTH_REVALIDATION_REQUIRED' }));
    expect(second.emit).toHaveBeenCalledWith('room:error', expect.objectContaining({ code: 'AUTH_REVALIDATION_REQUIRED' }));
    expect(first.disconnect).toHaveBeenCalledWith(true);
    expect(second.disconnect).toHaveBeenCalledWith(true);
  });

  it('disconnects only superseded guest sockets when controller remains active with a new tokenJti', async () => {
    const authService = {
      verifyUserToken: vi.fn(),
      verifyGuestToken: vi
        .fn()
        .mockReturnValueOnce({
          sessionId: 'sess-1',
          controllerId: 'ctrl-1',
          clientType: 'singer',
          jti: 'jti-old',
        })
        .mockReturnValueOnce({
          sessionId: 'sess-1',
          controllerId: 'ctrl-1',
          clientType: 'singer',
          jti: 'jti-new',
        }),
    };
    const sessionCoordinator = {
      assertValidGuestController: vi.fn().mockResolvedValue(undefined),
    };
    const sessionRepo = {
      findRoomController: vi.fn().mockResolvedValue({
        sessionId: 'sess-1',
        controllerId: 'ctrl-1',
        revoked: false,
        tokenJti: 'jti-new',
      }),
    };
    const ctx = {
      authService,
      usersRepo: { findById: vi.fn() },
      sessionCoordinator,
      sessionRepo,
      onSessionStateChanged: null,
    };
    const gateway = new KaraokeGateway(ctx as any);

    const oldSocket = {
      id: 'sock-old',
      handshake: { auth: { token: 'token-old' }, headers: {} },
      emit: vi.fn(),
      disconnect: vi.fn(),
    };
    const newSocket = {
      id: 'sock-new',
      handshake: { auth: { token: 'token-new' }, headers: {} },
      emit: vi.fn(),
      disconnect: vi.fn(),
    };

    await gateway.handleConnection(oldSocket as any);
    await gateway.handleConnection(newSocket as any);
    await gateway.invalidateGuestControllerSockets('sess-1', 'ctrl-1');

    expect(oldSocket.emit).toHaveBeenCalledWith(
      'room:error',
      expect.objectContaining({ code: 'GUEST_TOKEN_SUPERSEDED' }),
    );
    expect(oldSocket.disconnect).toHaveBeenCalledWith(true);
    expect(newSocket.disconnect).not.toHaveBeenCalled();
  });
});
