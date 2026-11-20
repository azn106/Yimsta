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
});
