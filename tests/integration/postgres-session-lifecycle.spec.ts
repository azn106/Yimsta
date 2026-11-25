import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPgDbHandle, runMigrations } from '@yimsta/db';
import { AuthService, PgUserRepository, DomainAuthError, signHs256Jwt } from '@yimsta/domain';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

async function withIsolatedSchema(
  fn: (scoped: ReturnType<typeof createPgDbHandle>, schemaName: string) => Promise<void>,
) {
  if (!databaseUrl) return;
  const admin = createPgDbHandle(databaseUrl);
  const schemaName = `session_test_${randomUUID().replace(/-/g, '')}`;
  let scoped: ReturnType<typeof createPgDbHandle> | undefined;

  try {
    await admin.query(`CREATE SCHEMA "${schemaName}"`);
    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
    scoped = createPgDbHandle(scopedUrl.toString());
    await runMigrations(scoped.pool);
    await fn(scoped, schemaName);
  } finally {
    await scoped?.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await admin.close();
  }
}

describePostgres('PostgreSQL Session-Lifecycle & Authentication Integration Tests', () => {
  afterEach(() => vi.restoreAllMocks());

  it('1. Creating a session persists expected user ID, token JTI, expiry and session data', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const user = await userRepo.createUser({
        username: 'alice',
        passwordHash: 'hash_alice',
        role: 'user',
      });

      const sessionJti = randomUUID();
      const expiresAt = new Date(Date.now() + 3600_000);
      const session = await userRepo.createUserSession({
        id: randomUUID(),
        userId: user.id,
        tokenJti: sessionJti,
        expiresAt,
        userAgent: 'Mozilla/5.0',
        ipHash: 'abc123hash',
      });

      expect(session.userId).toBe(user.id);
      expect(session.tokenJti).toBe(sessionJti);
      expect(session.expiresAt.getTime()).toBe(expiresAt.getTime());
      expect(session.revokedAt).toBeNull();
      expect(session.lastUsedAt).toBeNull();
      expect(session.userAgent).toBe('Mozilla/5.0');
      expect(session.ipHash).toBe('abc123hash');
    });
  });

  it('2 & 3. Looking up a session by JTI returns correct session; unknown JTI returns null', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const user = await userRepo.createUser({
        username: 'bob',
        passwordHash: 'hash_bob',
        role: 'user',
      });

      const sessionJti = randomUUID();
      await userRepo.createUserSession({
        id: randomUUID(),
        userId: user.id,
        tokenJti: sessionJti,
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const found = await userRepo.findUserSessionByJti(sessionJti);
      expect(found).not.toBeNull();
      expect(found?.userId).toBe(user.id);
      expect(found?.tokenJti).toBe(sessionJti);

      const unknown = await userRepo.findUserSessionByJti('unknown-jti-00000000');
      expect(unknown).toBeNull();
    });
  });

  it('4 & 5. Touching an active session updates lastUsedAt; touching revoked session does not', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const user = await userRepo.createUser({
        username: 'charlie',
        passwordHash: 'hash_charlie',
        role: 'user',
      });

      const jti1 = randomUUID();
      await userRepo.createUserSession({
        id: randomUUID(),
        userId: user.id,
        tokenJti: jti1,
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const now = new Date(Date.now() + 10_000);
      await userRepo.touchUserSession(jti1, now);
      const s1 = await userRepo.findUserSessionByJti(jti1);
      expect(s1?.lastUsedAt).not.toBeNull();
      expect(s1?.lastUsedAt?.getTime()).toBe(now.getTime());

      // Revoked session touch test
      const jti2 = randomUUID();
      await userRepo.createUserSession({
        id: randomUUID(),
        userId: user.id,
        tokenJti: jti2,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await userRepo.revokeUserSessionByJti(jti2);
      const later = new Date(Date.now() + 20_000);
      await userRepo.touchUserSession(jti2, later);
      const s2 = await userRepo.findUserSessionByJti(jti2);
      expect(s2?.lastUsedAt).toBeNull();
    });
  });

  it('6 & 7. Revoking session by JTI works and repeated revocation is safe', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const user = await userRepo.createUser({
        username: 'dave',
        passwordHash: 'hash_dave',
        role: 'user',
      });

      const jti = randomUUID();
      await userRepo.createUserSession({
        id: randomUUID(),
        userId: user.id,
        tokenJti: jti,
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const firstRevoke = await userRepo.revokeUserSessionByJti(jti);
      expect(firstRevoke).toBe(true);

      const s = await userRepo.findUserSessionByJti(jti);
      expect(s?.revokedAt).not.toBeNull();

      const secondRevoke = await userRepo.revokeUserSessionByJti(jti);
      expect(secondRevoke).toBe(false);
    });
  });

  it('8 & 9. Revoking all sessions for one user does not affect another; revoked sessions identifiable', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const u1 = await userRepo.createUser({ username: 'u1', passwordHash: 'h1', role: 'user' });
      const u2 = await userRepo.createUser({ username: 'u2', passwordHash: 'h2', role: 'user' });

      const jti1 = randomUUID();
      const jti2 = randomUUID();
      await userRepo.createUserSession({ id: randomUUID(), userId: u1.id, tokenJti: jti1, expiresAt: new Date(Date.now() + 3600_000) });
      await userRepo.createUserSession({ id: randomUUID(), userId: u2.id, tokenJti: jti2, expiresAt: new Date(Date.now() + 3600_000) });

      const revokedCount = await userRepo.revokeUserSessionsByUserId(u1.id);
      expect(revokedCount).toBe(1);

      const s1 = await userRepo.findUserSessionByJti(jti1);
      const s2 = await userRepo.findUserSessionByJti(jti2);
      expect(s1?.revokedAt).not.toBeNull();
      expect(s2?.revokedAt).toBeNull();
    });
  });

  it('AuthService integration: active session accepted, expired/revoked/mismatched/unknown rejected', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const auth = new AuthService(userRepo, {
        jwtSecret: 'test-jwt-secret-32-chars-minimum-security',
        guestJwtSecret: 'test-guest-secret-32-chars-minimum-security',
      });

      const user = await userRepo.createUser({
        username: 'authuser',
        passwordHash: 'hash',
        role: 'admin',
      });

      // 1. Active session accepted
      const issued = await auth.issueAndPersistUserSession(user);
      const authenticated = await auth.authenticateUserToken(issued.token);
      expect(authenticated.user.id).toBe(user.id);
      expect(authenticated.claims.role).toBe('admin');

      // 2. Expired session rejected
      const expiredClaims = { ...issued.claims, exp: Math.floor(Date.now() / 1000) - 60 };
      const expiredToken = signHs256Jwt(expiredClaims, 'test-jwt-secret-32-chars-minimum-security');
      await expect(auth.authenticateUserToken(expiredToken)).rejects.toThrow(DomainAuthError);

      // 3. Revoked session rejected
      await auth.logout(issued.token);
      await expect(auth.authenticateUserToken(issued.token)).rejects.toThrow(/revoked/i);

      // 4. Unknown JTI rejected
      const unknownClaims = { ...issued.claims, jti: randomUUID() };
      const unknownToken = signHs256Jwt(unknownClaims, 'test-jwt-secret-32-chars-minimum-security');
      await expect(auth.authenticateUserToken(unknownToken)).rejects.toThrow(DomainAuthError);

      // 5. Deleted user rejected
      const issued2 = await auth.issueAndPersistUserSession(user);
      await userRepo.deleteUser(user.id);
      await expect(auth.authenticateUserToken(issued2.token)).rejects.toThrow(/does not exist|invalidated/i);
    });
  });

  it('10. Mismatched-user authentication is rejected when token subject does not match session owner', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const auth = new AuthService(userRepo, {
        jwtSecret: 'test-jwt-secret-32-chars-minimum-security',
        guestJwtSecret: 'test-guest-secret-32-chars-minimum-security',
      });

      const userA = await userRepo.createUser({ username: 'usera', passwordHash: 'hash', role: 'user' });
      const userB = await userRepo.createUser({ username: 'userb', passwordHash: 'hash', role: 'user' });

      const issuedA = await auth.issueAndPersistUserSession(userA);

      // Construct a token with User B's sub but User A's session JTI
      const mismatchedClaims = {
        ...issuedA.claims,
        sub: userB.id,
        username: userB.username,
      };
      const mismatchedToken = signHs256Jwt(mismatchedClaims, 'test-jwt-secret-32-chars-minimum-security');

      await expect(auth.authenticateUserToken(mismatchedToken)).rejects.toThrow(DomainAuthError);
      await expect(auth.authenticateUserToken(mismatchedToken)).rejects.toThrow(/does not match|mismatch/i);
    });
  });

  it('11. Stale JWT administrator privileges are rejected after database role change to non-admin', async () => {
    await withIsolatedSchema(async (scoped) => {
      const userRepo = new PgUserRepository(scoped);
      const auth = new AuthService(userRepo, {
        jwtSecret: 'test-jwt-secret-32-chars-minimum-security',
        guestJwtSecret: 'test-guest-secret-32-chars-minimum-security',
      });

      const adminUser = await userRepo.createUser({ username: 'admin1', passwordHash: 'hash', role: 'admin' });

      // Issue valid token while user is admin
      const issuedAdmin = await auth.issueAndPersistUserSession(adminUser);
      const initialAuth = await auth.authenticateUserToken(issuedAdmin.token);
      expect(initialAuth.user.role).toBe('admin');
      expect(initialAuth.claims.role).toBe('admin');

      // Change role in PostgreSQL to 'user'
      await userRepo.updateUser(adminUser.id, { role: 'user' });

      // Authenticate using the original token
      const updatedAuth = await auth.authenticateUserToken(issuedAdmin.token);
      expect(updatedAuth.user.role).toBe('user');
      expect(updatedAuth.claims.role).toBe('user');
    });
  });
});
