import type { Request } from 'express';
import type { GuestJwtClaims, UserJwtClaims } from '@yimsta/contracts';
import type { RoomControllerRecord, UserRecord, UserSessionRecord } from '@yimsta/db';
import { DomainAuthError } from '@yimsta/domain';
import type { YimstaContext } from './yimsta-context.js';

export type AuthenticatedActor =
  | { kind: 'user'; claims: UserJwtClaims; user: UserRecord; session: UserSessionRecord }
  | { kind: 'guest'; claims: GuestJwtClaims; controller: RoomControllerRecord };

export function extractBearerOrCookieToken(req: Request, cookieName = 'yimsta_token'): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (cookies?.[cookieName]) {
    return cookies[cookieName];
  }
  return null;
}

export const extractUserToken = extractBearerOrCookieToken;

export function extractJoinProofGuestToken(req: Request): string | null {
  const xGuest = req.headers['x-guest-token'];
  if (typeof xGuest === 'string' && xGuest.trim()) {
    return xGuest.trim();
  }
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (cookies?.yimsta_guest_token) {
    return cookies.yimsta_guest_token;
  }
  return null;
}

export function extractGuestToken(req: Request): string | null {
  const xGuest = req.headers['x-guest-token'];
  if (typeof xGuest === 'string' && xGuest.trim()) {
    return xGuest.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  if (cookies?.yimsta_guest_token) {
    return cookies.yimsta_guest_token;
  }
  return null;
}

export async function requireUser(ctx: YimstaContext, req: Request): Promise<UserJwtClaims> {
  const token = extractBearerOrCookieToken(req, 'yimsta_token');
  if (!token) {
    throw new DomainAuthError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  const authenticated = await ctx.authService.authenticateUserToken(token);
  return authenticated.claims;
}

export async function requireAdmin(ctx: YimstaContext, req: Request): Promise<UserJwtClaims> {
  const claims = await requireUser(ctx, req);
  if (claims.role !== 'admin') {
    throw new DomainAuthError(403, 'FORBIDDEN_ADMIN_ONLY', 'Administrator role required');
  }
  return claims;
}

export async function tryOptionalUser(ctx: YimstaContext, req: Request): Promise<UserJwtClaims | null> {
  const token = extractBearerOrCookieToken(req, 'yimsta_token');
  if (!token) return null;
  try {
    const authenticated = await ctx.authService.authenticateUserToken(token);
    return authenticated.claims;
  } catch {
    return null;
  }
}

export async function requireUserOrBoundGuest(
  ctx: YimstaContext,
  req: Request,
  sessionId: string,
): Promise<AuthenticatedActor> {
  const userToken = extractBearerOrCookieToken(req, 'yimsta_token');
  const explicitGuestToken = extractJoinProofGuestToken(req);

  if (userToken) {
    let authenticated:
      | Awaited<ReturnType<typeof ctx.authService.authenticateUserToken>>
      | null = null;
    try {
      authenticated = await ctx.authService.authenticateUserToken(userToken);
    } catch {
      // May be a guest token passed via Authorization: Bearer or stale user cookie
    }

    if (authenticated) {
      const session = await ctx.sessionRepo.findSessionById(sessionId);
      if (!session) {
        throw new DomainAuthError(404, 'SESSION_NOT_FOUND', `Session ${sessionId} not found`);
      }

      if (session.hostUserId === authenticated.claims.sub || authenticated.claims.role === 'admin') {
        return {
          kind: 'user',
          claims: authenticated.claims,
          user: authenticated.user,
          session: authenticated.session,
        };
      }

      // Non-host, non-admin authenticated user accounts are NOT automatically room members.
      // They must present an explicit, valid, room-bound guest identity for this session.
      if (!explicitGuestToken) {
        throw new DomainAuthError(
          403,
          'FORBIDDEN_ROOM_MEMBERSHIP',
          'Only the room host, an administrator, or a joined room guest may access or modify this room',
        );
      }

      const guestClaims = ctx.authService.verifyGuestToken(explicitGuestToken, sessionId);
      const controller = await ctx.sessionCoordinator.assertValidGuestController(
        sessionId,
        guestClaims.controllerId,
        guestClaims.jti,
      );
      return { kind: 'guest', claims: guestClaims, controller };
    }
  }

  const guestToken = extractGuestToken(req);
  if (!guestToken) {
    throw new DomainAuthError(
      401,
      'GUEST_OR_USER_REQUIRED',
      'Signed guestJwt or authenticated user token required',
    );
  }

  const claims = ctx.authService.verifyGuestToken(guestToken, sessionId);
  const controller = await ctx.sessionCoordinator.assertValidGuestController(
    sessionId,
    claims.controllerId,
    claims.jti,
  );
  return { kind: 'guest', claims, controller };
}
