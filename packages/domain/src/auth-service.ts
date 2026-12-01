import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type {
  CreateUserRequest,
  GuestJwtClaims,
  MediaTicketClaims,
  SetupRequest,
  UpdateUserRequest,
  UserJwtClaims,
  UserRole,
  UserSummary,
} from '@yimsta/contracts';
import type { UserRecord, UserSessionRecord } from '@yimsta/db';

export class DomainAuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DomainAuthError';
  }
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

export function signHs256Jwt(payload: object, secret: string): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const sig = crypto.createHmac('sha256', secret).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export function verifyHs256Jwt<T>(
  token: string,
  secret: string,
  options?: { ignoreExpiration?: boolean },
): T {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new DomainAuthError(401, 'INVALID_TOKEN', 'Malformed JWT');
  }
  const [header, body, sig] = parts;
  let parsedHeader: unknown;
  try {
    parsedHeader = JSON.parse(base64UrlDecode(header));
  } catch {
    throw new DomainAuthError(401, 'INVALID_TOKEN_HEADER', 'Corrupt JWT header');
  }
  if (
    !parsedHeader ||
    typeof parsedHeader !== 'object' ||
    Array.isArray(parsedHeader) ||
    (parsedHeader as Record<string, unknown>).alg !== 'HS256' ||
    (parsedHeader as Record<string, unknown>).typ !== 'JWT'
  ) {
    throw new DomainAuthError(401, 'INVALID_TOKEN_HEADER', 'Unsupported JWT header');
  }

  const signingInput = `${header}.${body}`;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(signingInput).digest(),
  );

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new DomainAuthError(401, 'INVALID_SIGNATURE', 'JWT signature verification failed');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecode(body));
  } catch {
    throw new DomainAuthError(401, 'INVALID_PAYLOAD', 'Corrupt JWT payload');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DomainAuthError(401, 'INVALID_PAYLOAD', 'JWT payload must be an object');
  }

  const payload = parsed as Record<string, unknown>;
  const nowSec = Math.floor(Date.now() / 1000);
  if (!options?.ignoreExpiration && (typeof payload.exp !== 'number' || payload.exp <= nowSec)) {
    throw new DomainAuthError(401, 'TOKEN_EXPIRED', 'JWT has expired');
  }
  return parsed as T;
}

export interface UserSessionMetadata {
  userAgent?: string | null;
  ip?: string | null;
}

export interface AuthenticatedUserSession {
  user: UserRecord;
  session: UserSessionRecord;
  claims: UserJwtClaims;
}

export interface UserRepositoryPort {
  countUsers(): Promise<number>;
  countAdmins(): Promise<number>;
  findByUsername(username: string): Promise<UserRecord | null>;
  findById(id: number): Promise<UserRecord | null>;
  listUsers(): Promise<UserRecord[]>;
  createUser(params: { username: string; passwordHash: string; role: UserRole }): Promise<UserRecord>;
  updateUser(id: number, patch: { role?: UserRole; passwordHash?: string }): Promise<UserRecord | null>;
  deleteUser(id: number): Promise<boolean>;
  createUserSession(params: {
    id: string;
    userId: number;
    tokenJti: string;
    expiresAt: Date;
    userAgent?: string | null;
    ipHash?: string | null;
  }): Promise<UserSessionRecord>;
  findUserSessionByJti(tokenJti: string): Promise<UserSessionRecord | null>;
  touchUserSession(tokenJti: string, at: Date): Promise<void>;
  revokeUserSessionByJti(tokenJti: string, at?: Date): Promise<boolean>;
  revokeUserSessionsByUserId(userId: number, at?: Date): Promise<number>;
  withLock?<T>(lockKey: string, fn: () => Promise<T>): Promise<T>;
}

export interface AuthServiceOptions {
  jwtSecret: string;
  guestJwtSecret: string;
  mediaTicketSecret?: string;
  jwtTtlSeconds?: number;
  guestJwtTtlSeconds?: number;
  mediaTicketTtlSeconds?: number;
}

export class AuthService {
  private readonly jwtSecret: string;
  private readonly guestJwtSecret: string;
  private readonly mediaTicketSecret: string;
  private readonly jwtTtlSeconds: number;
  private readonly guestJwtTtlSeconds: number;
  private readonly mediaTicketTtlSeconds: number;
  private onUserSessionRevoked?: (event: { userId: number; tokenJti?: string }) => Promise<void> | void;

  constructor(
    usersRepo: UserRepositoryPort,
    jwtSecretOrOptions: string | AuthServiceOptions,
    guestJwtSecret?: string,
    jwtTtlSeconds?: number,
    guestJwtTtlSeconds?: number,
  );
  constructor(
    private readonly usersRepo: UserRepositoryPort,
    jwtSecretOrOptions: string | AuthServiceOptions,
    guestJwtSecret?: string,
    jwtTtlSeconds = 60 * 60 * 24 * 7,
    guestJwtTtlSeconds = 60 * 60 * 4,
  ) {
    if (typeof jwtSecretOrOptions === 'string') {
      this.jwtSecret = jwtSecretOrOptions;
      this.guestJwtSecret = guestJwtSecret ?? jwtSecretOrOptions;
      this.jwtTtlSeconds = jwtTtlSeconds;
      this.guestJwtTtlSeconds = guestJwtTtlSeconds;
      this.mediaTicketTtlSeconds = 120;
    } else {
      this.jwtSecret = jwtSecretOrOptions.jwtSecret;
      this.guestJwtSecret = jwtSecretOrOptions.guestJwtSecret;
      this.jwtTtlSeconds = jwtSecretOrOptions.jwtTtlSeconds ?? 60 * 60 * 24 * 7;
      this.guestJwtTtlSeconds = jwtSecretOrOptions.guestJwtTtlSeconds ?? 60 * 60 * 4;
      this.mediaTicketTtlSeconds = jwtSecretOrOptions.mediaTicketTtlSeconds ?? 120;
    }
    this.mediaTicketSecret =
      typeof jwtSecretOrOptions === 'object' && jwtSecretOrOptions.mediaTicketSecret
        ? jwtSecretOrOptions.mediaTicketSecret
        : crypto
            .createHmac('sha256', `${this.jwtSecret}:${this.guestJwtSecret}`)
            .update('yimsta:media-stream-ticket:v1')
            .digest('hex');
  }

  setOnSessionRevoked(
    handler: (event: { userId: number; tokenJti?: string }) => Promise<void> | void,
  ): void {
    this.onUserSessionRevoked = handler;
  }

  private async runWithLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    if (this.usersRepo.withLock) {
      return this.usersRepo.withLock(lockKey, fn);
    }
    return fn();
  }

  private hashIp(ip?: string | null): string | null {
    if (!ip) return null;
    return crypto.createHmac('sha256', this.jwtSecret).update(ip).digest('hex');
  }

  async isSetupCompleted(): Promise<boolean> {
    return (await this.usersRepo.countUsers()) > 0;
  }

  async completeSetup(
    input: SetupRequest,
    onCreateInitialLibrary: (name: string, libPath: string) => Promise<void> = async () => {},
    metadata?: UserSessionMetadata,
  ): Promise<{ user: UserSummary; token: string }> {
    const existingCount = await this.usersRepo.countUsers();
    if (existingCount > 0) {
      throw new DomainAuthError(409, 'SETUP_ALREADY_COMPLETED', 'Initial setup already completed');
    }
    const passwordHash = await bcrypt.hash(input.password, 10);

    return this.runWithLock('auth:setup', async () => {
      const countInsideLock = await this.usersRepo.countUsers();
      if (countInsideLock > 0) {
        throw new DomainAuthError(409, 'SETUP_ALREADY_COMPLETED', 'Initial setup already completed');
      }
      const created = await this.usersRepo.createUser({
        username: input.username,
        passwordHash,
        role: 'admin',
      });
      await onCreateInitialLibrary(input.libraryName, input.libraryPath);
      const { token } = await this.issueAndPersistUserSession(created, metadata);

      return {
        user: this.toSummary(created),
        token,
      };
    });
  }

  async login(
    username: string,
    password: string,
    metadata?: UserSessionMetadata,
  ): Promise<{ user: UserSummary; token: string }> {
    const found = await this.usersRepo.findByUsername(username);
    if (!found) {
      throw new DomainAuthError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
    }
    const valid = await bcrypt.compare(password, found.passwordHash);
    if (!valid) {
      throw new DomainAuthError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
    }
    const { token } = await this.issueAndPersistUserSession(found, metadata);
    return {
      user: this.toSummary(found),
      token,
    };
  }

  async issueAndPersistUserSession(
    user: Pick<UserRecord, 'id' | 'username' | 'role'>,
    metadata?: UserSessionMetadata,
  ): Promise<{ token: string; claims: UserJwtClaims; session: UserSessionRecord }> {
    const now = Math.floor(Date.now() / 1000);
    const jti = crypto.randomUUID();
    const exp = now + this.jwtTtlSeconds;
    const claims: UserJwtClaims = {
      sub: user.id,
      username: user.username,
      role: user.role,
      type: 'user',
      jti,
      iat: now,
      exp,
    };
    const session = await this.usersRepo.createUserSession({
      id: crypto.randomUUID(),
      userId: user.id,
      tokenJti: jti,
      expiresAt: new Date(exp * 1000),
      userAgent: metadata?.userAgent ? metadata.userAgent.slice(0, 512) : null,
      ipHash: this.hashIp(metadata?.ip),
    });
    return {
      token: signHs256Jwt(claims, this.jwtSecret),
      claims,
      session,
    };
  }

  issueUserToken(user: Pick<UserRecord, 'id' | 'username' | 'role'>): string {
    const now = Math.floor(Date.now() / 1000);
    const claims: UserJwtClaims = {
      sub: user.id,
      username: user.username,
      role: user.role,
      type: 'user',
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + this.jwtTtlSeconds,
    };
    return signHs256Jwt(claims, this.jwtSecret);
  }

  signUserToken(user: Pick<UserRecord, 'id' | 'username' | 'role'>): string {
    return this.issueUserToken(user);
  }

  verifyUserToken(token: string): UserJwtClaims {
    const claims = verifyHs256Jwt<UserJwtClaims>(token, this.jwtSecret);
    if (
      claims.type !== 'user' ||
      typeof claims.sub !== 'number' ||
      !Number.isSafeInteger(claims.sub) ||
      claims.sub <= 0 ||
      typeof claims.username !== 'string' ||
      !claims.username.trim() ||
      !['admin', 'user'].includes(claims.role) ||
      typeof claims.iat !== 'number' ||
      !Number.isFinite(claims.iat) ||
      typeof claims.jti !== 'string' ||
      claims.jti.length < 8
    ) {
      throw new DomainAuthError(401, 'INVALID_USER_TOKEN', 'Invalid user token claims');
    }
    return claims;
  }

  async assertActiveUserSession(
    userId: number,
    tokenJti: string,
  ): Promise<{ user: UserRecord; session: UserSessionRecord }> {
    const session = await this.usersRepo.findUserSessionByJti(tokenJti);
    if (!session) {
      throw new DomainAuthError(401, 'SESSION_NOT_FOUND', 'User session does not exist or has been invalidated');
    }
    if (session.userId !== userId) {
      throw new DomainAuthError(401, 'SESSION_USER_MISMATCH', 'User session does not match token subject');
    }
    if (session.revokedAt !== null) {
      throw new DomainAuthError(401, 'SESSION_REVOKED', 'User session has been revoked');
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      throw new DomainAuthError(401, 'SESSION_EXPIRED', 'User session has expired');
    }

    const user = await this.usersRepo.findById(userId);
    if (!user) {
      throw new DomainAuthError(401, 'USER_NOT_FOUND', 'User account no longer exists');
    }
    return { user, session };
  }

  async authenticateUserToken(token: string): Promise<AuthenticatedUserSession> {
    const claims = this.verifyUserToken(token);
    const { user, session } = await this.assertActiveUserSession(claims.sub, claims.jti);

    const now = new Date();
    if (!session.lastUsedAt || now.getTime() - session.lastUsedAt.getTime() >= 60_000) {
      await this.usersRepo.touchUserSession(session.tokenJti, now).catch(() => {});
    }

    return {
      user,
      session,
      claims: {
        ...claims,
        username: user.username,
        role: user.role,
      },
    };
  }

  async logout(token?: string | null): Promise<{ revoked: boolean }> {
    if (!token) return { revoked: false };
    let claims: UserJwtClaims;
    try {
      claims = verifyHs256Jwt<UserJwtClaims>(token, this.jwtSecret, { ignoreExpiration: true });
      if (
        claims.type !== 'user' ||
        typeof claims.sub !== 'number' ||
        !Number.isSafeInteger(claims.sub) ||
        claims.sub <= 0 ||
        typeof claims.jti !== 'string' ||
        claims.jti.length < 8
      ) {
        return { revoked: false };
      }
    } catch (error) {
      if (error instanceof DomainAuthError) return { revoked: false };
      throw error;
    }
    const revoked = await this.usersRepo.revokeUserSessionByJti(claims.jti);
    await this.onUserSessionRevoked?.({ userId: claims.sub, tokenJti: claims.jti });
    return { revoked };
  }

  issueGuestToken(params: {
    sessionId: string;
    controllerId: string;
    displayName: string;
    clientType: 'singer' | 'display';
    jti?: string;
    ttlSeconds?: number;
  }): { guestJwt: string; token: string; claims: GuestJwtClaims } {
    const now = Math.floor(Date.now() / 1000);
    const jti = params.jti ?? crypto.randomUUID();
    const claims: GuestJwtClaims = {
      sub: `guest:${params.controllerId}`,
      role: 'guest',
      sessionId: params.sessionId,
      controllerId: params.controllerId,
      displayName: params.displayName,
      clientType: params.clientType,
      jti,
      iat: now,
      exp: now + (params.ttlSeconds ?? this.guestJwtTtlSeconds),
    };
    const guestJwt = signHs256Jwt(claims, this.guestJwtSecret);
    return {
      guestJwt,
      token: guestJwt,
      claims,
    };
  }

  verifyGuestToken(token: string, expectedSessionId?: string): GuestJwtClaims {
    const claims = verifyHs256Jwt<GuestJwtClaims>(token, this.guestJwtSecret);
    if (
      claims.role !== 'guest' ||
      typeof claims.sessionId !== 'string' ||
      !claims.sessionId.trim() ||
      typeof claims.controllerId !== 'string' ||
      !claims.controllerId.trim() ||
      claims.sub !== `guest:${claims.controllerId}` ||
      typeof claims.displayName !== 'string' ||
      !claims.displayName.trim() ||
      !['singer', 'display'].includes(claims.clientType) ||
      typeof claims.iat !== 'number' ||
      !Number.isFinite(claims.iat) ||
      typeof claims.jti !== 'string' ||
      claims.jti.length < 8
    ) {
      throw new DomainAuthError(401, 'INVALID_GUEST_TOKEN', 'Malformed guest JWT claims');
    }
    if (expectedSessionId && claims.sessionId !== expectedSessionId) {
      throw new DomainAuthError(
        403,
        'GUEST_SESSION_MISMATCH',
        'guestJwt is bound to a different session',
      );
    }
    return claims;
  }

  issueMediaTicket(params: {
    songId: number;
    actorKind: 'user' | 'guest';
    sub: number | string;
    sessionId?: string;
    controllerId?: string;
    userSessionJti?: string;
    guestTokenJti?: string;
    ttlSeconds?: number;
  }): { ticket: string; expiresAt: string; ttlSeconds: number; claims: MediaTicketClaims } {
    const rawTtl = params.ttlSeconds ?? this.mediaTicketTtlSeconds;
    const ttlSeconds = rawTtl <= 0 ? rawTtl : Math.max(10, Math.min(300, rawTtl));
    const now = Math.floor(Date.now() / 1000);
    const claims: MediaTicketClaims = {
      sub: params.sub,
      actorKind: params.actorKind,
      purpose: 'media:stream',
      songId: params.songId,
      sessionId: params.sessionId,
      controllerId: params.controllerId,
      userSessionJti: params.userSessionJti,
      guestTokenJti: params.guestTokenJti,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + ttlSeconds,
    };
    const ticket = signHs256Jwt(claims, this.mediaTicketSecret);
    return {
      ticket,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
      ttlSeconds,
      claims,
    };
  }

  verifyMediaTicket(ticket: string, expectedSongId: number): MediaTicketClaims {
    const claims = verifyHs256Jwt<MediaTicketClaims>(ticket, this.mediaTicketSecret);
    if (claims.purpose !== 'media:stream' || typeof claims.songId !== 'number') {
      throw new DomainAuthError(401, 'INVALID_MEDIA_TICKET', 'Malformed media stream ticket');
    }
    if (claims.songId !== expectedSongId) {
      throw new DomainAuthError(
        403,
        'MEDIA_TICKET_SONG_MISMATCH',
        'Media stream ticket is scoped to a different song',
      );
    }
    return claims;
  }

  async listUsers(): Promise<UserSummary[]> {
    const rows = await this.usersRepo.listUsers();
    return rows.map((u) => this.toSummary(u));
  }

  async createUser(input: CreateUserRequest): Promise<UserSummary> {
    const passwordHash = await bcrypt.hash(input.password, 10);
    return this.runWithLock('auth:users', async () => {
      const existing = await this.usersRepo.findByUsername(input.username);
      if (existing) {
        throw new DomainAuthError(409, 'USERNAME_TAKEN', `Username "${input.username}" already exists`);
      }
      const created = await this.usersRepo.createUser({
        username: input.username,
        passwordHash,
        role: input.role,
      });
      return this.toSummary(created);
    });
  }

  async updateUser(id: number, input: UpdateUserRequest): Promise<UserSummary> {
    const passwordHash = input.password ? await bcrypt.hash(input.password, 10) : undefined;
    const result = await this.runWithLock('auth:users', async () => {
      const target = await this.usersRepo.findById(id);
      if (!target) {
        throw new DomainAuthError(404, 'USER_NOT_FOUND', `User ${id} not found`);
      }

      if (target.role === 'admin' && input.role && input.role !== 'admin') {
        const adminCount = await this.usersRepo.countAdmins();
        if (adminCount <= 1) {
          throw new DomainAuthError(
            409,
            'LAST_ADMIN_PROTECTED',
            'Cannot demote the last remaining administrator',
          );
        }
      }

      const oldRole = target.role;
      const updated = await this.usersRepo.updateUser(id, {
        role: input.role,
        passwordHash,
      });
      if (!updated) {
        throw new DomainAuthError(404, 'USER_NOT_FOUND', `User ${id} not found`);
      }

      const shouldRevokeSessions = Boolean(
        passwordHash || (input.role && input.role !== oldRole),
      );
      if (shouldRevokeSessions) {
        await this.usersRepo.revokeUserSessionsByUserId(id);
      }

      return { updated, shouldRevokeSessions };
    });

    if (result.shouldRevokeSessions) {
      await this.onUserSessionRevoked?.({ userId: id });
    }
    return this.toSummary(result.updated);
  }

  async deleteUser(id: number, actingUserId?: number): Promise<void> {
    await this.runWithLock('auth:users', async () => {
      const target = await this.usersRepo.findById(id);
      if (!target) {
        throw new DomainAuthError(404, 'USER_NOT_FOUND', `User ${id} not found`);
      }
      if (actingUserId !== undefined && id === actingUserId) {
        throw new DomainAuthError(409, 'CANNOT_DELETE_SELF', 'Cannot delete your own active account');
      }
      if (target.role === 'admin') {
        const adminCount = await this.usersRepo.countAdmins();
        if (adminCount <= 1) {
          throw new DomainAuthError(
            409,
            'LAST_ADMIN_PROTECTED',
            'Cannot delete the last remaining administrator',
          );
        }
      }
      await this.usersRepo.revokeUserSessionsByUserId(id);
      await this.usersRepo.deleteUser(id);
    });
    await this.onUserSessionRevoked?.({ userId: id });
  }

  toSummary(user: UserRecord): UserSummary {
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      createdAt: user.createdAt.toISOString(),
    };
  }
}

export class SlidingWindowRateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  consume(key: string, nowMs = Date.now()): { allowed: boolean; remaining: number; resetMs: number } {
    const cutoff = nowMs - this.windowMs;
    const timestamps = (this.windows.get(key) ?? []).filter((t) => t > cutoff);
    if (timestamps.length >= this.maxRequests) {
      const oldest = timestamps[0] ?? nowMs;
      this.windows.set(key, timestamps);
      return {
        allowed: false,
        remaining: 0,
        resetMs: Math.max(0, oldest + this.windowMs - nowMs),
      };
    }
    timestamps.push(nowMs);
    this.windows.set(key, timestamps);
    return {
      allowed: true,
      remaining: this.maxRequests - timestamps.length,
      resetMs: this.windowMs,
    };
  }
}
