import {
  DownloaderSettingsSchema,
  type LyricProviderId,
  type OutboxEventEnvelope,
  type UserRole,
} from '@yimsta/contracts';
import type {
  AlbumRecord,
  ArtistRecord,
  DbHandle,
  DownloadJobRecord,
  DownloadTrackJobRecord,
  LibraryRecord,
  LyricAssetRecord,
  LyricRecord,
  MediaActivationJournalRecord,
  MediaAssetRecord,
  PlaylistRecord,
  QueueItemRecord,
  ReplacementJobRecord,
  RoomControllerRecord,
  RoomStateRecord,
  SessionRecord,
  SongRecord,
  SongVerifiedSourceRecord,
  UserRecord,
  UserSessionRecord,
} from '@yimsta/db';
import {
  PgOutboxStore,
  acquirePgAdvisoryXactLock,
  deriveAdvisoryLockPair,
} from '@yimsta/db';
import { DomainAuthError, type UserRepositoryPort } from './auth-service.js';
import { StaleReplacementError, type MediaAssetRepositoryPort } from './media-storage.js';
import { SessionDomainError, type SessionRepositoryPort } from './session-coordinator.js';
import type { CatalogRepositoryPort } from './catalog-service.js';
import {
  ActiveReplacementConflictError,
  DownloadAdmissionLimitError,
  PipelineValidationError,
  DEFAULT_DOWNLOAD_ADMISSION_LIMITS,
  DEFAULT_RUNTIME_PIPELINE_SETTINGS,
  getAllowedDownloadTrackSourceStatuses,
  type PipelineRepositoryPort,
  type RuntimePipelineSettings,
} from './pipeline-service.js';

async function connectReplacementLockClient(db: DbHandle) {
  return db.pool.connect();
}

type ReplacementLockClient = Awaited<ReturnType<typeof connectReplacementLockClient>>;

export class PgUserRepository implements UserRepositoryPort {
  constructor(private readonly db: DbHandle) {}

  async countUsers(): Promise<number> {
    const res = await this.db.query('SELECT COUNT(*)::int AS cnt FROM users');
    return res.rows[0].cnt;
  }

  async countAdmins(): Promise<number> {
    const res = await this.db.query(
      "SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin'",
    );
    return res.rows[0].cnt;
  }

  async findByUsername(username: string): Promise<UserRecord | null> {
    const res = await this.db.query(
      'SELECT * FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1',
      [username],
    );
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async findById(id: number): Promise<UserRecord | null> {
    const res = await this.db.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [id]);
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async listUsers(): Promise<UserRecord[]> {
    const res = await this.db.query('SELECT * FROM users ORDER BY id ASC');
    return res.rows.map((r) => this.mapUser(r));
  }

  async createUser(params: {
    username: string;
    passwordHash: string;
    role: UserRole;
  }): Promise<UserRecord> {
    const res = await this.db.query(
      `INSERT INTO users (username, password_hash, role) VALUES ($1, $2, $3) RETURNING *`,
      [params.username, params.passwordHash, params.role],
    );
    return this.mapUser(res.rows[0]);
  }

  async updateUser(
    id: number,
    patch: { role?: UserRole; passwordHash?: string },
  ): Promise<UserRecord | null> {
    const current = await this.findById(id);
    if (!current) return null;
    const res = await this.db.query(
      `UPDATE users SET role = $2, password_hash = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, patch.role ?? current.role, patch.passwordHash ?? current.passwordHash],
    );
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async deleteUser(id: number): Promise<boolean> {
    const res = await this.db.query('DELETE FROM users WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async createUserSession(params: {
    id: string;
    userId: number;
    tokenJti: string;
    expiresAt: Date;
    userAgent?: string | null;
    ipHash?: string | null;
  }): Promise<UserSessionRecord> {
    const res = await this.db.query(
      `INSERT INTO user_sessions (id, user_id, token_jti, expires_at, user_agent, ip_hash)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        params.id,
        params.userId,
        params.tokenJti,
        params.expiresAt,
        params.userAgent ?? null,
        params.ipHash ?? null,
      ],
    );
    return this.mapUserSession(res.rows[0]);
  }

  async findUserSessionByJti(tokenJti: string): Promise<UserSessionRecord | null> {
    const res = await this.db.query(
      'SELECT * FROM user_sessions WHERE token_jti = $1 LIMIT 1',
      [tokenJti],
    );
    return res.rows[0] ? this.mapUserSession(res.rows[0]) : null;
  }

  async touchUserSession(tokenJti: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE user_sessions
       SET last_used_at = $2
       WHERE token_jti = $1 AND revoked_at IS NULL`,
      [tokenJti, at],
    );
  }

  async revokeUserSessionByJti(tokenJti: string, at = new Date()): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE user_sessions
       SET revoked_at = COALESCE(revoked_at, $2)
       WHERE token_jti = $1 AND revoked_at IS NULL`,
      [tokenJti, at],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async revokeUserSessionsByUserId(userId: number, at = new Date()): Promise<number> {
    const res = await this.db.query(
      `UPDATE user_sessions
       SET revoked_at = COALESCE(revoked_at, $2)
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId, at],
    );
    return res.rowCount ?? 0;
  }

  async withLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    return this.db.withTransaction(async (_tx, client) => {
      await acquirePgAdvisoryXactLock(client, lockKey);
      return fn();
    });
  }

  private mapUser(row: any): UserRecord {
    return {
      id: row.id,
      username: row.username,
      passwordHash: row.password_hash,
      role: row.role,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }

  private mapUserSession(row: any): UserSessionRecord {
    return {
      id: row.id,
      userId: Number(row.user_id),
      tokenJti: row.token_jti,
      createdAt: new Date(row.created_at),
      expiresAt: new Date(row.expires_at),
      revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
      lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null,
      userAgent: row.user_agent ?? null,
      ipHash: row.ip_hash ?? null,
    };
  }
}

export class PgMediaAssetRepository implements MediaAssetRepositoryPort {
  constructor(private readonly db: DbHandle) {}

  async getNextAssetVersion(songId: number, variant: 'original' | 'instrumental'): Promise<number> {
    const res = await this.db.query(
      'SELECT COALESCE(MAX(version), 0)::int AS max_ver FROM media_assets WHERE song_id = $1 AND variant = $2',
      [songId, variant],
    );
    return Number(res.rows[0].max_ver) + 1;
  }

  async insertAsset(record: MediaAssetRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO media_assets (id, song_id, variant, version, relative_path, sha256, byte_size, state, replacement_job_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        record.id,
        record.songId,
        record.variant,
        record.version,
        record.relativePath,
        record.sha256,
        record.byteSize,
        record.state,
        record.replacementJobId ?? null,
      ],
    );
  }

  async recordActivationIntent(params: {
    assetId: string;
    songId: number;
    variant: 'original' | 'instrumental';
    version: number;
    replacementJobId?: string;
    journal?: MediaActivationJournalRecord;
  }): Promise<void> {
    await this.db.withTransaction(async (_tx, client) => {
      await acquirePgAdvisoryXactLock(client, `song-media:${params.songId}`);
      await client.query(
        `UPDATE media_assets SET state = 'activating', replacement_job_id = COALESCE($2, replacement_job_id) WHERE id = $1`,
        [params.assetId, params.replacementJobId ?? null],
      );
      if (params.journal) {
        const j = params.journal;
        await client.query(
          `INSERT INTO media_activation_journals (
            id, song_id, replacement_job_id, variant, previous_asset_id, previous_version,
            previous_audio_path, proposed_asset_id, proposed_version, fs_activated, pg_committed,
            status, recovery_required, recovery_completed, failure_reason, rollback_error,
            post_commit_error, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
          ON CONFLICT (id) DO UPDATE SET
            status = EXCLUDED.status,
            recovery_required = EXCLUDED.recovery_required,
            recovery_completed = EXCLUDED.recovery_completed,
            updated_at = NOW()`,
          [
            j.id,
            j.songId,
            j.replacementJobId ?? null,
            j.variant,
            j.previousAssetId ?? null,
            j.previousVersion ?? null,
            j.previousAudioPath ?? null,
            j.proposedAssetId,
            j.proposedVersion,
            j.fsActivated,
            j.pgCommitted,
            j.status,
            j.recoveryRequired,
            j.recoveryCompleted,
            j.failureReason ?? null,
            j.rollbackError ?? null,
            j.postCommitError ?? null,
            j.createdAt,
            j.updatedAt,
          ],
        );
      }
    });
  }

  async markJournalFsActivated(journalId: string): Promise<void> {
    await this.db.query(
      `UPDATE media_activation_journals
       SET fs_activated = TRUE, status = 'fs_activated', updated_at = NOW()
       WHERE id = $1`,
      [journalId],
    );
  }

  async markAssetActivated(
    assetId: string,
    songId: number,
    variant: 'original' | 'instrumental',
    version: number,
    options?: { journalId?: string | null; expectedPreviousVersion?: number | null },
  ): Promise<void> {
    await this.db.withTransaction(async (_tx, client) => {
      await acquirePgAdvisoryXactLock(client, `song-media:${songId}`);
      if (
        options?.expectedPreviousVersion !== undefined &&
        options?.expectedPreviousVersion !== null
      ) {
        const songRes = await client.query(
          `SELECT active_asset_version FROM songs WHERE id = $1 FOR UPDATE`,
          [songId],
        );
        if (
          songRes.rows[0] &&
          Number(songRes.rows[0].active_asset_version) > options.expectedPreviousVersion
        ) {
          throw new StaleReplacementError();
        }
        const conflictRes = await client.query(
          `SELECT id FROM media_assets
           WHERE song_id = $1 AND variant = $2 AND state = 'active' AND id <> $3 AND version > $4
           LIMIT 1`,
          [songId, variant, assetId, options.expectedPreviousVersion],
        );
        if (conflictRes.rows.length > 0) {
          throw new StaleReplacementError();
        }
      }

      await client.query(
        `UPDATE media_assets SET state = 'superseded' WHERE song_id = $1 AND variant = $2 AND state = 'active' AND id <> $3`,
        [songId, variant, assetId],
      );
      await client.query(
        `UPDATE media_assets SET state = 'active', activated_at = NOW() WHERE id = $1`,
        [assetId],
      );
      await client.query(
        `UPDATE songs SET active_asset_version = $2, updated_at = NOW() WHERE id = $1`,
        [songId, version],
      );
      if (options?.journalId) {
        await client.query(
          `UPDATE media_activation_journals
           SET pg_committed = TRUE, status = 'committed', recovery_required = FALSE,
               recovery_completed = TRUE, updated_at = NOW()
           WHERE id = $1`,
          [options.journalId],
        );
      }
    });
  }

  async commitReplacementActivations(params: {
    songId: number;
    activations: Array<{
      assetId: string;
      variant: 'original' | 'instrumental';
      version: number;
      journalId?: string | null;
    }>;
    expectedPreviousVersion?: number | null;
    songUpdate?: {
      mainAudioPath?: string | null;
      instrumentalAudioPath?: string | null;
      duration?: number;
      fileSize?: number;
      format?: string;
      variant?: 'original' | 'instrumental';
      activeAssetVersion: number;
    };
  }): Promise<void> {
    await this.db.withTransaction(async (_tx, client) => {
      await acquirePgAdvisoryXactLock(client, `song-media:${params.songId}`);
      const songRes = await client.query(`SELECT * FROM songs WHERE id = $1 FOR UPDATE`, [
        params.songId,
      ]);
      if (!songRes.rows[0]) {
        throw new Error(`Song ${params.songId} not found during activation commit`);
      }

      if (
        params.expectedPreviousVersion !== undefined &&
        params.expectedPreviousVersion !== null
      ) {
        if (Number(songRes.rows[0].active_asset_version) !== params.expectedPreviousVersion) {
          throw new StaleReplacementError();
        }
        for (const act of params.activations) {
          const conflictRes = await client.query(
            `SELECT id FROM media_assets
             WHERE song_id = $1 AND variant = $2 AND state = 'active' AND id <> $3 AND version > $4
             LIMIT 1`,
            [params.songId, act.variant, act.assetId, params.expectedPreviousVersion],
          );
          if (conflictRes.rows.length > 0) {
            throw new StaleReplacementError();
          }
        }
      }

      for (const act of params.activations) {
        await client.query(
          `UPDATE media_assets SET state = 'superseded' WHERE song_id = $1 AND variant = $2 AND state = 'active' AND id <> $3`,
          [params.songId, act.variant, act.assetId],
        );
        await client.query(
          `UPDATE media_assets SET state = 'active', activated_at = NOW() WHERE id = $1`,
          [act.assetId],
        );
        if (act.journalId) {
          await client.query(
            `UPDATE media_activation_journals
             SET pg_committed = TRUE, status = 'committed', recovery_required = FALSE,
                 recovery_completed = TRUE, updated_at = NOW()
             WHERE id = $1`,
            [act.journalId],
          );
        }
      }

      if (params.songUpdate) {
        await client.query(
          `UPDATE songs SET
            main_audio_path = CASE WHEN $2::boolean THEN $3 ELSE main_audio_path END,
            instrumental_audio_path = CASE WHEN $4::boolean THEN $5 ELSE instrumental_audio_path END,
            duration = COALESCE($6, duration),
            file_size = COALESCE($7, file_size),
            format = COALESCE($8, format),
            variant = COALESCE($9, variant),
            active_asset_version = $10,
            updated_at = NOW()
           WHERE id = $1`,
          [
            params.songId,
            params.songUpdate.mainAudioPath !== undefined,
            params.songUpdate.mainAudioPath ?? null,
            params.songUpdate.instrumentalAudioPath !== undefined,
            params.songUpdate.instrumentalAudioPath ?? null,
            params.songUpdate.duration ?? null,
            params.songUpdate.fileSize ?? null,
            params.songUpdate.format ?? null,
            params.songUpdate.variant ?? null,
            params.songUpdate.activeAssetVersion,
          ],
        );
      } else if (params.activations.length > 0) {
        const nextVer = Math.max(
          ...params.activations.map((a) => a.version),
          Number(songRes.rows[0].active_asset_version),
        );
        await client.query(
          `UPDATE songs SET active_asset_version = $2, updated_at = NOW() WHERE id = $1`,
          [params.songId, nextVer],
        );
      }
    });
  }

  async deactivateAndRestoreAsset(params: {
    failedAssetId: string;
    songId: number;
    variant: 'original' | 'instrumental';
    restoreAssetId?: string | null;
    restoreSongActiveVersion?: number | null;
    journalId?: string | null;
    failureReason?: string | null;
  }): Promise<void> {
    await this.db.withTransaction(async (_tx, client) => {
      await acquirePgAdvisoryXactLock(client, `song-media:${params.songId}`);
      await client.query(
        `UPDATE media_assets SET state = 'failed', activated_at = NULL WHERE id = $1`,
        [params.failedAssetId],
      );
      if (params.restoreAssetId) {
        await client.query(
          `UPDATE media_assets SET state = 'active' WHERE id = $1 AND song_id = $2 AND variant = $3`,
          [params.restoreAssetId, params.songId, params.variant],
        );
      }
      if (
        params.restoreSongActiveVersion !== undefined &&
        params.restoreSongActiveVersion !== null
      ) {
        await client.query(
          `UPDATE songs SET active_asset_version = $2, updated_at = NOW() WHERE id = $1`,
          [params.songId, params.restoreSongActiveVersion],
        );
      }
      if (params.journalId) {
        await client.query(
          `UPDATE media_activation_journals
           SET pg_committed = FALSE,
               failure_reason = COALESCE($2, failure_reason),
               updated_at = NOW()
           WHERE id = $1`,
          [params.journalId, params.failureReason ?? null],
        );
      }
    });
  }

  async markAssetFailed(assetId: string): Promise<void> {
    await this.db.query(`UPDATE media_assets SET state = 'failed' WHERE id = $1`, [assetId]);
  }

  async listAssetsBySong(songId: number): Promise<MediaAssetRecord[]> {
    const res = await this.db.query('SELECT * FROM media_assets WHERE song_id = $1', [songId]);
    return res.rows.map((r) => this.mapAsset(r));
  }

  async listAllAssets(): Promise<MediaAssetRecord[]> {
    const res = await this.db.query('SELECT * FROM media_assets');
    return res.rows.map((r) => this.mapAsset(r));
  }

  async getJournal(journalId: string): Promise<MediaActivationJournalRecord | null> {
    const res = await this.db.query(
      'SELECT * FROM media_activation_journals WHERE id = $1 LIMIT 1',
      [journalId],
    );
    return res.rows[0] ? this.mapJournal(res.rows[0]) : null;
  }

  async listJournals(filter?: {
    songId?: number;
    replacementJobId?: string;
  }): Promise<MediaActivationJournalRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter?.songId !== undefined) {
      params.push(filter.songId);
      conditions.push(`song_id = $${params.length}`);
    }
    if (filter?.replacementJobId !== undefined) {
      params.push(filter.replacementJobId);
      conditions.push(`replacement_job_id = $${params.length}`);
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query(
      `SELECT * FROM media_activation_journals ${whereClause} ORDER BY created_at ASC`,
      params,
    );
    return res.rows.map((r) => this.mapJournal(r));
  }

  async updateJournal(
    journalId: string,
    patch: Partial<Omit<MediaActivationJournalRecord, 'id' | 'songId' | 'createdAt'>>,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [journalId];
    if (patch.fsActivated !== undefined) {
      params.push(patch.fsActivated);
      sets.push(`fs_activated = $${params.length}`);
    }
    if (patch.pgCommitted !== undefined) {
      params.push(patch.pgCommitted);
      sets.push(`pg_committed = $${params.length}`);
    }
    if (patch.status !== undefined) {
      params.push(patch.status);
      sets.push(`status = $${params.length}`);
    }
    if (patch.recoveryRequired !== undefined) {
      params.push(patch.recoveryRequired);
      sets.push(`recovery_required = $${params.length}`);
    }
    if (patch.recoveryCompleted !== undefined) {
      params.push(patch.recoveryCompleted);
      sets.push(`recovery_completed = $${params.length}`);
    }
    if (patch.failureReason !== undefined) {
      params.push(patch.failureReason);
      sets.push(`failure_reason = $${params.length}`);
    }
    if (patch.rollbackError !== undefined) {
      params.push(patch.rollbackError);
      sets.push(`rollback_error = $${params.length}`);
    }
    if (patch.postCommitError !== undefined) {
      params.push(patch.postCommitError);
      sets.push(`post_commit_error = $${params.length}`);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = NOW()');
    await this.db.query(
      `UPDATE media_activation_journals SET ${sets.join(', ')} WHERE id = $1`,
      params,
    );
  }

  async withRecoveryLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.db.withTransaction(async (_tx, client) => {
      await acquirePgAdvisoryXactLock(client, 'media:reconciliation');
      return fn();
    });
  }

  async getSongPathsAndVersion(songId: number): Promise<{
    mainAudioPath: string | null;
    instrumentalAudioPath: string | null;
    activeAssetVersion: number;
  } | null> {
    const res = await this.db.query(
      'SELECT main_audio_path, instrumental_audio_path, active_asset_version FROM songs WHERE id = $1 LIMIT 1',
      [songId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      mainAudioPath: r.main_audio_path ?? null,
      instrumentalAudioPath: r.instrumental_audio_path ?? null,
      activeAssetVersion: Number(r.active_asset_version),
    };
  }

  async restoreSongPathsAndVersion(
    songId: number,
    patch: {
      mainAudioPath?: string | null;
      instrumentalAudioPath?: string | null;
      activeAssetVersion?: number;
    },
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [songId];
    if (patch.mainAudioPath !== undefined) {
      params.push(patch.mainAudioPath);
      sets.push(`main_audio_path = $${params.length}`);
    }
    if (patch.instrumentalAudioPath !== undefined) {
      params.push(patch.instrumentalAudioPath);
      sets.push(`instrumental_audio_path = $${params.length}`);
    }
    if (patch.activeAssetVersion !== undefined) {
      params.push(patch.activeAssetVersion);
      sets.push(`active_asset_version = $${params.length}`);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = NOW()');
    await this.db.query(`UPDATE songs SET ${sets.join(', ')} WHERE id = $1`, params);
  }

  private mapAsset(row: any): MediaAssetRecord {
    return {
      id: row.id,
      songId: row.song_id,
      variant: row.variant,
      version: row.version,
      relativePath: row.relative_path,
      sha256: row.sha256,
      byteSize: Number(row.byte_size),
      state: row.state,
      replacementJobId: row.replacement_job_id ?? null,
      createdAt: new Date(row.created_at),
      activatedAt: row.activated_at ? new Date(row.activated_at) : null,
    };
  }

  private mapJournal(row: any): MediaActivationJournalRecord {
    return {
      id: row.id,
      songId: row.song_id,
      replacementJobId: row.replacement_job_id ?? null,
      variant: row.variant,
      previousAssetId: row.previous_asset_id ?? null,
      previousVersion:
        row.previous_version !== null && row.previous_version !== undefined
          ? Number(row.previous_version)
          : null,
      previousAudioPath: row.previous_audio_path ?? null,
      proposedAssetId: row.proposed_asset_id,
      proposedVersion: Number(row.proposed_version),
      fsActivated: Boolean(row.fs_activated),
      pgCommitted: Boolean(row.pg_committed),
      status: row.status,
      recoveryRequired: Boolean(row.recovery_required),
      recoveryCompleted: Boolean(row.recovery_completed),
      failureReason: row.failure_reason ?? null,
      rollbackError: row.rollback_error ?? null,
      postCommitError: row.post_commit_error ?? null,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }
}

export class PgSessionRepository implements SessionRepositoryPort {
  constructor(private readonly db: DbHandle) {}

  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.db.withTransaction(() => fn());
  }

  async findActiveSessionByCode(roomCode: string): Promise<SessionRecord | null> {
    const res = await this.db.query(
      `SELECT * FROM sessions WHERE UPPER(room_code) = UPPER($1) AND status = 'active' LIMIT 1`,
      [roomCode],
    );
    return res.rows[0] ? this.mapSession(res.rows[0]) : null;
  }

  async findSessionById(
    sessionId: string,
    options?: { forUpdate?: boolean },
  ): Promise<SessionRecord | null> {
    const lockClause = options?.forUpdate ? ' FOR UPDATE' : '';
    const res = await this.db.query(
      `SELECT * FROM sessions WHERE id = $1 LIMIT 1${lockClause}`,
      [sessionId],
    );
    return res.rows[0] ? this.mapSession(res.rows[0]) : null;
  }

  async listActiveSessions(filter?: { hostUserId?: number }): Promise<SessionRecord[]> {
    const res =
      filter?.hostUserId !== undefined
        ? await this.db.query(
            `SELECT * FROM sessions WHERE status = 'active' AND host_user_id = $1 ORDER BY created_at DESC`,
            [filter.hostUserId],
          )
        : await this.db.query(
            `SELECT * FROM sessions WHERE status = 'active' ORDER BY created_at DESC`,
          );
    return res.rows.map((r) => this.mapSession(r));
  }

  async listStaleActiveSessions(cutoff: Date): Promise<SessionRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM sessions WHERE status = 'active' AND last_host_heartbeat_at <= $1`,
      [cutoff],
    );
    return res.rows.map((r) => this.mapSession(r));
  }

  async createSession(params: {
    id: string;
    roomCode: string;
    name: string;
    hostUserId: number;
    defaultVariant: 'original' | 'instrumental';
    defaultLyricsFormat: 'lrc' | 'elrc';
  }): Promise<{ session: SessionRecord; state: RoomStateRecord }> {
    return this.db.withTransaction(async (_tx, client) => {
      const sRes = await client.query(
        `INSERT INTO sessions (id, room_code, name, host_user_id) VALUES ($1, $2, $3, $4) RETURNING *`,
        [params.id, params.roomCode, params.name, params.hostUserId],
      );
      const stRes = await client.query(
        `INSERT INTO room_states (session_id, variant, lyrics_format) VALUES ($1, $2, $3) RETURNING *`,
        [params.id, params.defaultVariant, params.defaultLyricsFormat],
      );
      return { session: this.mapSession(sRes.rows[0]), state: this.mapState(stRes.rows[0]) };
    });
  }

  private async throwIfStaleSessionFence(
    sessionId: string,
    expectedFenceToken: number,
  ): Promise<void> {
    const check = await this.db.query(
      'SELECT status, fence_token FROM sessions WHERE id = $1 LIMIT 1',
      [sessionId],
    );
    if (check.rows[0] && Number(check.rows[0].fence_token) !== expectedFenceToken) {
      throw new SessionDomainError(
        409,
        'STALE_FENCE_TOKEN',
        'Stale fence token detected at session mutation boundary',
      );
    }
  }

  async advanceSessionFenceToken(
    sessionId: string,
    nextFenceToken: number,
  ): Promise<SessionRecord> {
    const res = await this.db.query(
      `UPDATE sessions
       SET fence_token = $2
       WHERE id = $1 AND status = 'active' AND fence_token < $2
       RETURNING *`,
      [sessionId, nextFenceToken],
    );
    if (res.rows[0]) {
      return this.mapSession(res.rows[0]);
    }
    const check = await this.db.query(
      'SELECT status, fence_token FROM sessions WHERE id = $1 LIMIT 1',
      [sessionId],
    );
    if (!check.rows[0] || check.rows[0].status !== 'active') {
      throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not active');
    }
    throw new SessionDomainError(
      409,
      'STALE_FENCE_TOKEN',
      `Stale fence token ${nextFenceToken} rejected by database (persisted=${Number(check.rows[0].fence_token)})`,
    );
  }

  async closeSession(
    sessionId: string,
    closedAt: Date,
    options?: { expectedFenceToken?: number },
  ): Promise<SessionRecord | null> {
    const params: unknown[] = [sessionId, closedAt];
    let fenceClause = '';
    if (options?.expectedFenceToken !== undefined) {
      params.push(options.expectedFenceToken);
      fenceClause = ` AND fence_token = $${params.length}`;
    }
    const res = await this.db.query(
      `UPDATE sessions SET status = 'closed', closed_at = $2 WHERE id = $1${fenceClause} RETURNING *`,
      params,
    );
    if (res.rows.length === 0 && options?.expectedFenceToken !== undefined) {
      await this.throwIfStaleSessionFence(sessionId, options.expectedFenceToken);
    }
    return res.rows[0] ? this.mapSession(res.rows[0]) : null;
  }

  async updateHostHeartbeat(
    sessionId: string,
    at: Date,
    options?: { expectedFenceToken?: number },
  ): Promise<void> {
    const params: unknown[] = [sessionId, at];
    let fenceClause = '';
    if (options?.expectedFenceToken !== undefined) {
      params.push(options.expectedFenceToken);
      fenceClause = ` AND status = 'active' AND fence_token = $${params.length}`;
    }
    const res = await this.db.query(
      `UPDATE sessions SET last_host_heartbeat_at = $2 WHERE id = $1${fenceClause} RETURNING id`,
      params,
    );
    if (res.rows.length === 0 && options?.expectedFenceToken !== undefined) {
      await this.throwIfStaleSessionFence(sessionId, options.expectedFenceToken);
    }
  }

  async updateSessionHost(
    sessionId: string,
    hostUserId: number,
    options?: { expectedFenceToken?: number },
  ): Promise<SessionRecord | null> {
    const params: unknown[] = [sessionId, hostUserId];
    let fenceClause = '';
    if (options?.expectedFenceToken !== undefined) {
      params.push(options.expectedFenceToken);
      fenceClause = ` AND fence_token = $${params.length}`;
    }
    const res = await this.db.query(
      `UPDATE sessions SET host_user_id = $2 WHERE id = $1 AND status = 'active'${fenceClause} RETURNING *`,
      params,
    );
    if (res.rows.length === 0 && options?.expectedFenceToken !== undefined) {
      await this.throwIfStaleSessionFence(sessionId, options.expectedFenceToken);
    }
    return res.rows[0] ? this.mapSession(res.rows[0]) : null;
  }

  async upsertRoomController(params: {
    sessionId: string;
    controllerId: string;
    displayName: string;
    clientType: 'singer' | 'display';
    tokenJti: string;
  }): Promise<RoomControllerRecord> {
    const res = await this.db.query(
      `INSERT INTO room_controllers (session_id, controller_id, display_name, client_type, token_jti)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id, controller_id)
       DO UPDATE SET
         display_name = EXCLUDED.display_name,
         client_type = EXCLUDED.client_type,
         token_jti = EXCLUDED.token_jti,
         last_seen_at = NOW()
       WHERE room_controllers.revoked = FALSE
       RETURNING *`,
      [params.sessionId, params.controllerId, params.displayName, params.clientType, params.tokenJti],
    );
    if (!res.rows[0]) {
      throw new DomainAuthError(403, 'GUEST_REVOKED', 'Guest session controller has been revoked');
    }
    const r = res.rows[0];
    return {
      id: r.id,
      sessionId: r.session_id,
      controllerId: r.controller_id,
      displayName: r.display_name,
      clientType: r.client_type,
      tokenJti: r.token_jti,
      revoked: r.revoked,
      joinedAt: new Date(r.joined_at),
      lastSeenAt: new Date(r.last_seen_at),
    };
  }

  async findRoomController(
    sessionId: string,
    controllerId: string,
  ): Promise<RoomControllerRecord | null> {
    const res = await this.db.query(
      'SELECT * FROM room_controllers WHERE session_id = $1 AND controller_id = $2 LIMIT 1',
      [sessionId, controllerId],
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      sessionId: r.session_id,
      controllerId: r.controller_id,
      displayName: r.display_name,
      clientType: r.client_type,
      tokenJti: r.token_jti,
      revoked: r.revoked,
      joinedAt: new Date(r.joined_at),
      lastSeenAt: new Date(r.last_seen_at),
    };
  }

  async revokeRoomController(sessionId: string, controllerId: string): Promise<void> {
    await this.db.query(
      'UPDATE room_controllers SET revoked = TRUE WHERE session_id = $1 AND controller_id = $2',
      [sessionId, controllerId],
    );
  }

  async getRoomState(sessionId: string): Promise<RoomStateRecord | null> {
    const res = await this.db.query(
      'SELECT * FROM room_states WHERE session_id = $1 LIMIT 1',
      [sessionId],
    );
    return res.rows[0] ? this.mapState(res.rows[0]) : null;
  }

  async updateRoomState(
    sessionId: string,
    patch: Partial<RoomStateRecord>,
    options?: { expectedFenceToken?: number },
  ): Promise<RoomStateRecord> {
    return this.db.withTransaction(async () => {
      const curRes = await this.db.query(
        'SELECT * FROM room_states WHERE session_id = $1 FOR UPDATE',
        [sessionId],
      );
      const curRow = curRes.rows[0];
      if (!curRow) throw new Error(`Room state missing for ${sessionId}`);
      const cur = this.mapState(curRow);
      const next = { ...cur, ...patch };
      const params: unknown[] = [
        sessionId,
        next.currentQueueItemId,
        next.currentSongId,
        next.playing,
        next.positionSeconds,
        next.positionMs,
        next.durationSeconds,
        next.variant,
        next.lyricsFormat,
        next.lrcOffsetMs,
        next.elrcOffsetMs,
        next.lyricsSettings ? JSON.stringify(next.lyricsSettings) : null,
        next.playbackEpoch ?? 0,
        next.seekEpoch ?? 0,
        next.queueVersion ?? 0,
      ];
      let fenceClause = '';
      if (options?.expectedFenceToken !== undefined) {
        params.push(options.expectedFenceToken);
        fenceClause = ` AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = $1 AND s.fence_token = $${params.length})`;
      }
      const res = await this.db.query(
        `UPDATE room_states SET
          current_queue_item_id = $2, current_song_id = $3, playing = $4,
          position_seconds = $5, position_ms = $6, duration_seconds = $7,
          variant = $8, lyrics_format = $9, lrc_offset_ms = $10, elrc_offset_ms = $11,
          lyrics_settings = $12, playback_epoch = $13, seek_epoch = $14, queue_version = $15,
          updated_at = NOW()
         WHERE session_id = $1${fenceClause} RETURNING *`,
        params,
      );
      if (res.rows.length === 0) {
        throw new SessionDomainError(
          409,
          'STALE_FENCE_TOKEN',
          'Stale fence token detected at room state mutation boundary',
        );
      }
      return this.mapState(res.rows[0]);
    });
  }

  async listQueue(sessionId: string): Promise<QueueItemRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM queue_items WHERE session_id = $1 AND status IN ('queued', 'playing') ORDER BY position ASC, id ASC`,
      [sessionId],
    );
    return res.rows.map((r) => this.mapQueueItem(r));
  }

  async findQueueItemById(itemId: number): Promise<QueueItemRecord | null> {
    const res = await this.db.query('SELECT * FROM queue_items WHERE id = $1 LIMIT 1', [
      itemId,
    ]);
    return res.rows[0] ? this.mapQueueItem(res.rows[0]) : null;
  }

  async insertQueueItem(params: {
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
    expectedFenceToken?: number;
  }): Promise<QueueItemRecord> {
    if (params.expectedFenceToken === undefined) {
      const res = await this.db.query(
        `INSERT INTO queue_items
          (session_id, song_id, download_job_id, download_status, song_title, artist_name, user_id, controller_id, user_name, position, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE((SELECT MAX(position) + 1 FROM queue_items WHERE session_id = $1), 0), $10)
         RETURNING *`,
        [
          params.sessionId,
          params.songId,
          params.downloadJobId,
          params.downloadStatus,
          params.songTitle,
          params.artistName,
          params.userId,
          params.controllerId,
          params.userName,
          params.status,
        ],
      );
      return this.mapQueueItem(res.rows[0]);
    }

    const res = await this.db.query(
      `INSERT INTO queue_items
        (session_id, song_id, download_job_id, download_status, song_title, artist_name, user_id, controller_id, user_name, position, status)
       SELECT
        $1, $2, $3, $4, $5, $6, $7, $8, $9,
        COALESCE((SELECT MAX(position) + 1 FROM queue_items WHERE session_id = $1), 0),
        $10
       FROM sessions s
       WHERE s.id = $1 AND s.status = 'active' AND s.fence_token = $11
       RETURNING *`,
      [
        params.sessionId,
        params.songId,
        params.downloadJobId,
        params.downloadStatus,
        params.songTitle,
        params.artistName,
        params.userId,
        params.controllerId,
        params.userName,
        params.status,
        params.expectedFenceToken,
      ],
    );
    if (res.rows.length === 0) {
      await this.throwIfStaleSessionFence(params.sessionId, params.expectedFenceToken);
      throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not found or closed');
    }
    return this.mapQueueItem(res.rows[0]);
  }

  async updateQueueItem(
    itemId: number,
    patch: Partial<QueueItemRecord>,
    options?: { expectedFenceToken?: number; sessionId?: string },
  ): Promise<QueueItemRecord | null> {
    return this.db.withTransaction(async () => {
      const curRes = await this.db.query('SELECT * FROM queue_items WHERE id = $1 FOR UPDATE', [
        itemId,
      ]);
      const curRow = curRes.rows[0];
      if (!curRow) return null;
      const cur = this.mapQueueItem(curRow);
      if (options?.sessionId !== undefined && cur.sessionId !== options.sessionId) {
        return null;
      }
      const next = { ...cur, ...patch };
      const params: unknown[] = [itemId, next.songId, next.downloadStatus, next.status, next.position];
      let extraWhere = '';
      if (options?.sessionId !== undefined) {
        params.push(options.sessionId);
        extraWhere += ` AND q.session_id = $${params.length}`;
      }
      if (options?.expectedFenceToken !== undefined) {
        params.push(options.expectedFenceToken);
        extraWhere += ` AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = q.session_id AND s.fence_token = $${params.length})`;
      }
      const res = await this.db.query(
        `UPDATE queue_items q SET song_id = $2, download_status = $3, status = $4, position = $5, updated_at = NOW()
         WHERE q.id = $1${extraWhere} RETURNING *`,
        params,
      );
      if (res.rows.length === 0 && options?.expectedFenceToken !== undefined) {
        throw new SessionDomainError(
          409,
          'STALE_FENCE_TOKEN',
          'Stale fence token detected at queue item update boundary',
        );
      }
      return res.rows[0] ? this.mapQueueItem(res.rows[0]) : null;
    });
  }

  async deleteQueueItem(
    itemId: number,
    sessionId?: string,
    options?: { expectedFenceToken?: number },
  ): Promise<void> {
    if (options?.expectedFenceToken === undefined) {
      if (sessionId !== undefined) {
        await this.db.query('DELETE FROM queue_items WHERE id = $1 AND session_id = $2', [
          itemId,
          sessionId,
        ]);
        return;
      }
      await this.db.query('DELETE FROM queue_items WHERE id = $1', [itemId]);
      return;
    }

    const params: unknown[] = [itemId];
    let sessionClause = '';
    if (sessionId !== undefined) {
      params.push(sessionId);
      sessionClause = ` AND q.session_id = $${params.length}`;
    }
    params.push(options.expectedFenceToken);
    const res = await this.db.query(
      `DELETE FROM queue_items q
       WHERE q.id = $1${sessionClause}
         AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = q.session_id AND s.fence_token = $${params.length})
       RETURNING q.id`,
      params,
    );
    if (res.rows.length === 0) {
      const checkRes = await this.db.query(
        sessionId !== undefined
          ? 'SELECT id FROM queue_items WHERE id = $1 AND session_id = $2 LIMIT 1'
          : 'SELECT id FROM queue_items WHERE id = $1 LIMIT 1',
        sessionId !== undefined ? [itemId, sessionId] : [itemId],
      );
      if (checkRes.rows.length > 0) {
        throw new SessionDomainError(
          409,
          'STALE_FENCE_TOKEN',
          'Stale fence token detected at queue item delete boundary',
        );
      }
    }
  }

  async reorderQueueItems(
    sessionId: string,
    orderedIds: number[],
    options?: { expectedFenceToken?: number },
  ): Promise<void> {
    await this.db.withTransaction(async (_tx, client) => {
      if (options?.expectedFenceToken !== undefined) {
        const sRes = await client.query(
          'SELECT status, fence_token FROM sessions WHERE id = $1 FOR UPDATE',
          [sessionId],
        );
        const row = sRes.rows[0];
        if (!row || row.status !== 'active') {
          throw new SessionDomainError(404, 'SESSION_NOT_ACTIVE', 'Session not found or closed');
        }
        if (Number(row.fence_token) !== options.expectedFenceToken) {
          throw new SessionDomainError(
            409,
            'STALE_FENCE_TOKEN',
            'Stale fence token detected at queue reorder boundary',
          );
        }
      }

      for (let i = 0; i < orderedIds.length; i++) {
        const params: unknown[] = [orderedIds[i], sessionId, i];
        let fenceClause = '';
        if (options?.expectedFenceToken !== undefined) {
          params.push(options.expectedFenceToken);
          fenceClause = ` AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = queue_items.session_id AND s.fence_token = $${params.length})`;
        }
        const res = await client.query(
          `UPDATE queue_items SET position = $3, updated_at = NOW()
           WHERE id = $1 AND session_id = $2 AND status = 'queued'${fenceClause}`,
          params,
        );
        if ((res.rowCount ?? 0) !== 1) {
          if (options?.expectedFenceToken !== undefined) {
            await this.throwIfStaleSessionFence(sessionId, options.expectedFenceToken);
          }
          throw new SessionDomainError(
            400,
            'INVALID_REORDER_IDS',
            'orderedItemIds may only reference upcoming queued items in this session',
          );
        }
      }
    });
  }

  async findSongSummary(songId: number): Promise<{ song: SongRecord; artistName: string } | null> {
    const res = await this.db.query(
      `SELECT s.*, a.name AS artist_name FROM songs s LEFT JOIN artists a ON a.id = s.artist_id WHERE s.id = $1 LIMIT 1`,
      [songId],
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      song: {
        id: r.id,
        libraryId: r.library_id,
        artistId: r.artist_id,
        albumId: r.album_id,
        title: r.title,
        normalizedTitle: r.normalized_title,
        mainAudioPath: r.main_audio_path,
        instrumentalAudioPath: r.instrumental_audio_path,
        duration: r.duration,
        trackNumber: r.track_number,
        discNumber: r.disc_number,
        genre: r.genre,
        year: r.year,
        variant: r.variant,
        fileSize: Number(r.file_size),
        format: r.format,
        artworkPath: r.artwork_path,
        lyricOffsetMs: r.lyric_offset_ms,
        lrcOffsetMs: r.lrc_offset_ms,
        elrcOffsetMs: r.elrc_offset_ms,
        activeAssetVersion: r.active_asset_version,
        createdAt: new Date(r.created_at),
        updatedAt: new Date(r.updated_at),
      },
      artistName: r.artist_name ?? 'Unknown Artist',
    };
  }

  async updateQueueItemsByDownloadJob(
    downloadJobId: string,
    patch: Partial<QueueItemRecord>,
  ): Promise<QueueItemRecord[]> {
    const sets: string[] = [];
    const vals: unknown[] = [downloadJobId];
    if (patch.downloadStatus !== undefined) {
      vals.push(patch.downloadStatus);
      sets.push(`download_status = $${vals.length}`);
    }
    if (patch.songId !== undefined) {
      vals.push(patch.songId);
      sets.push(`song_id = $${vals.length}`);
    }
    if (!sets.length) return [];
    const res = await this.db.query(
      `UPDATE queue_items SET ${sets.join(', ')}, updated_at = NOW() WHERE download_job_id = $1 RETURNING *`,
      vals,
    );
    return res.rows.map((r) => this.mapQueueItem(r));
  }

  private mapSession(r: any): SessionRecord {
    return {
      id: r.id,
      roomCode: r.room_code,
      name: r.name,
      hostUserId: r.host_user_id,
      status: r.status,
      fenceToken: Number(r.fence_token),
      lastHostHeartbeatAt: new Date(r.last_host_heartbeat_at),
      createdAt: new Date(r.created_at),
      closedAt: r.closed_at ? new Date(r.closed_at) : null,
    };
  }

  private mapState(r: any): RoomStateRecord {
    return {
      sessionId: r.session_id,
      currentQueueItemId: r.current_queue_item_id,
      currentSongId: r.current_song_id,
      playbackEpoch: Number(r.playback_epoch ?? 0),
      queueVersion: Number(r.queue_version ?? 0),
      seekEpoch: Number(r.seek_epoch ?? 0),
      playing: r.playing,
      positionSeconds: r.position_seconds,
      positionMs: r.position_ms,
      durationSeconds: r.duration_seconds,
      variant: r.variant,
      lyricsFormat: r.lyrics_format,
      lrcOffsetMs: r.lrc_offset_ms,
      elrcOffsetMs: r.elrc_offset_ms,
      lyricsSettings: r.lyrics_settings,
      updatedAt: new Date(r.updated_at),
    };
  }

  private mapQueueItem(r: any): QueueItemRecord {
    return {
      id: r.id,
      sessionId: r.session_id,
      songId: r.song_id,
      downloadJobId: r.download_job_id,
      downloadStatus: r.download_status,
      songTitle: r.song_title,
      artistName: r.artist_name,
      userId: r.user_id,
      controllerId: r.controller_id,
      userName: r.user_name,
      position: r.position,
      status: r.status,
      createdAt: new Date(r.created_at),
      updatedAt: new Date(r.updated_at),
    };
  }
}

export class PgCatalogRepository implements CatalogRepositoryPort {
  constructor(private readonly db: DbHandle) {}

  async listLibraries(): Promise<LibraryRecord[]> {
    const res = await this.db.query('SELECT * FROM libraries ORDER BY id ASC');
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      lastScannedAt: r.last_scanned_at ? new Date(r.last_scanned_at) : null,
      createdAt: new Date(r.created_at),
    }));
  }

  async findLibraryById(id: number): Promise<LibraryRecord | null> {
    const res = await this.db.query('SELECT * FROM libraries WHERE id = $1 LIMIT 1', [id]);
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      path: r.path,
      lastScannedAt: r.last_scanned_at ? new Date(r.last_scanned_at) : null,
      createdAt: new Date(r.created_at),
    };
  }

  async findLibraryByPath(libPath: string): Promise<LibraryRecord | null> {
    const res = await this.db.query('SELECT * FROM libraries WHERE path = $1 LIMIT 1', [
      libPath,
    ]);
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      path: r.path,
      lastScannedAt: r.last_scanned_at ? new Date(r.last_scanned_at) : null,
      createdAt: new Date(r.created_at),
    };
  }

  async createLibrary(name: string, libPath: string): Promise<LibraryRecord> {
    const res = await this.db.query(
      'INSERT INTO libraries (name, path) VALUES ($1, $2) RETURNING *',
      [name, libPath],
    );
    const r = res.rows[0];
    return {
      id: r.id,
      name: r.name,
      path: r.path,
      lastScannedAt: null,
      createdAt: new Date(r.created_at),
    };
  }

  async deleteLibrary(id: number): Promise<boolean> {
    const res = await this.db.query('DELETE FROM libraries WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async updateLibraryScanTimestamp(id: number, at: Date): Promise<void> {
    await this.db.query('UPDATE libraries SET last_scanned_at = $2 WHERE id = $1', [id, at]);
  }

  async getOrCreateArtist(name: string): Promise<ArtistRecord> {
    const trimmed = name.trim() || 'Unknown Artist';
    const existing = await this.db.query(
      'SELECT * FROM artists WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1',
      [trimmed],
    );
    if (existing.rows[0]) {
      return {
        id: existing.rows[0].id,
        name: existing.rows[0].name,
        artworkPath: existing.rows[0].artwork_path,
        artworkSource: existing.rows[0].artwork_source ?? null,
        artworkSourceUrl: existing.rows[0].artwork_source_url ?? null,
        artworkVerified: Boolean(existing.rows[0].artwork_verified),
        artworkFetchedAt: existing.rows[0].artwork_fetched_at ?? null,
        artworkRefreshAfter: existing.rows[0].artwork_refresh_after ?? null,
        artworkLibraryId: existing.rows[0].artwork_library_id ?? null,
        musicbrainzId: existing.rows[0].musicbrainz_id ?? null,
      };
    }
    const ins = await this.db.query(
      'INSERT INTO artists (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING *',
      [trimmed],
    );
    const row = ins.rows[0];
    return {
      id: row.id,
      name: row.name,
      artworkPath: row.artwork_path,
      artworkSource: row.artwork_source ?? null,
      artworkSourceUrl: row.artwork_source_url ?? null,
      artworkVerified: Boolean(row.artwork_verified),
      artworkFetchedAt: row.artwork_fetched_at ?? null,
      artworkRefreshAfter: row.artwork_refresh_after ?? null,
      artworkLibraryId: row.artwork_library_id ?? null,
      musicbrainzId: row.musicbrainz_id ?? null,
    };
  }

  async updateArtistMetadata(
    id: number,
    patch: Partial<Pick<ArtistRecord, 'artworkPath' | 'artworkSource' | 'artworkSourceUrl' | 'artworkVerified' | 'artworkFetchedAt' | 'artworkRefreshAfter' | 'artworkLibraryId' | 'musicbrainzId'>>,
  ): Promise<ArtistRecord | null> {
    const columns: Record<string, string> = {
      artworkPath: 'artwork_path',
      artworkSource: 'artwork_source',
      artworkSourceUrl: 'artwork_source_url',
      artworkVerified: 'artwork_verified',
      artworkFetchedAt: 'artwork_fetched_at',
      artworkRefreshAfter: 'artwork_refresh_after',
      artworkLibraryId: 'artwork_library_id',
      musicbrainzId: 'musicbrainz_id',
    };
    const entries = Object.entries(patch).filter(([key]) => Object.hasOwn(columns, key));
    if (entries.length === 0) {
      const result = await this.db.query('SELECT * FROM artists WHERE id = $1 LIMIT 1', [id]);
      const row = result.rows[0];
      return row ? {
        id: row.id,
        name: row.name,
        artworkPath: row.artwork_path,
        artworkSource: row.artwork_source ?? null,
        artworkSourceUrl: row.artwork_source_url ?? null,
        artworkVerified: Boolean(row.artwork_verified),
        artworkFetchedAt: row.artwork_fetched_at ?? null,
        artworkRefreshAfter: row.artwork_refresh_after ?? null,
        artworkLibraryId: row.artwork_library_id ?? null,
        musicbrainzId: row.musicbrainz_id ?? null,
      } : null;
    }
    const assignments = entries.map(([key], index) => `${columns[key]} = $${index + 2}`);
    const values = entries.map(([, value]) => value);
    const result = await this.db.query(
      `UPDATE artists SET ${assignments.join(', ')} WHERE id = $1 RETURNING *`,
      [id, ...values],
    );
    const row = result.rows[0];
    return row ? {
      id: row.id,
      name: row.name,
      artworkPath: row.artwork_path,
      artworkSource: row.artwork_source ?? null,
      artworkSourceUrl: row.artwork_source_url ?? null,
      artworkVerified: Boolean(row.artwork_verified),
      artworkFetchedAt: row.artwork_fetched_at ?? null,
      artworkRefreshAfter: row.artwork_refresh_after ?? null,
      artworkLibraryId: row.artwork_library_id ?? null,
      musicbrainzId: row.musicbrainz_id ?? null,
    } : null;
  }

  async getOrCreateAlbum(params: {
    artistId: number;
    title: string;
    year?: number | null;
    artworkPath?: string | null;
  }): Promise<AlbumRecord> {
    const ins = await this.db.query(
      `INSERT INTO albums (artist_id, title, year, artwork_path)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (artist_id, title)
       DO UPDATE SET year = COALESCE(albums.year, EXCLUDED.year), artwork_path = COALESCE(albums.artwork_path, EXCLUDED.artwork_path)
       RETURNING *`,
      [params.artistId, params.title, params.year ?? null, params.artworkPath ?? null],
    );
    const r = ins.rows[0];
    return {
      id: r.id,
      artistId: r.artist_id,
      title: r.title,
      year: r.year,
      artworkPath: r.artwork_path,
    };
  }

  async listArtists(): Promise<Array<ArtistRecord & { songCount: number }>> {
    const res = await this.db.query(
      `SELECT a.*,
              (SELECT COUNT(*)::int
                 FROM (
                   SELECT s.id AS song_id FROM songs s WHERE s.artist_id = a.id
                   UNION
                   SELECT sa.song_id FROM song_artists sa WHERE sa.artist_id = a.id
                 ) artist_songs) AS song_count
         FROM artists a
        ORDER BY a.name ASC`,
    );
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      artworkPath: r.artwork_path,
      artworkSource: r.artwork_source ?? null,
      artworkSourceUrl: r.artwork_source_url ?? null,
      artworkVerified: Boolean(r.artwork_verified),
      artworkFetchedAt: r.artwork_fetched_at ?? null,
      artworkRefreshAfter: r.artwork_refresh_after ?? null,
      artworkLibraryId: r.artwork_library_id ?? null,
      musicbrainzId: r.musicbrainz_id ?? null,
      songCount: r.song_count,
    }));
  }

  async listAlbums(): Promise<Array<AlbumRecord & { artistName: string; songCount: number }>> {
    const res = await this.db.query(
      `SELECT alb.*, a.name AS artist_name, COUNT(s.id)::int AS song_count
       FROM albums alb
       LEFT JOIN artists a ON a.id = alb.artist_id
       LEFT JOIN songs s ON s.album_id = alb.id
       GROUP BY alb.id, a.name
       ORDER BY alb.title ASC`,
    );
    return res.rows.map((r) => ({
      id: r.id,
      artistId: r.artist_id,
      title: r.title,
      year: r.year,
      artworkPath: r.artwork_path,
      artistName: r.artist_name ?? 'Unknown Artist',
      songCount: r.song_count,
    }));
  }

  async listSongs(filter?: {
    playlistId?: number;
    artistId?: number;
    albumId?: number;
    favoritesForUserId?: number;
  }): Promise<SongRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    let joinClause = '';

    if (filter?.playlistId) {
      params.push(filter.playlistId);
      joinClause += ` INNER JOIN playlist_songs ps ON ps.song_id = s.id AND ps.playlist_id = $${params.length}`;
    }
    if (filter?.favoritesForUserId) {
      params.push(filter.favoritesForUserId);
      joinClause += ` INNER JOIN favorites fav ON fav.song_id = s.id AND fav.user_id = $${params.length}`;
    }
    if (filter?.albumId) {
      params.push(filter.albumId);
      conditions.push(`s.album_id = $${params.length}`);
    }
    if (filter?.artistId) {
      params.push(filter.artistId);
      conditions.push(
        `(s.artist_id = $${params.length} OR EXISTS (SELECT 1 FROM song_artists sa WHERE sa.song_id = s.id AND sa.artist_id = $${params.length}))`,
      );
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query(`SELECT s.* FROM songs s ${joinClause} ${whereClause}`, params);
    return res.rows.map((r) => this.mapSong(r));
  }

  async findSongById(id: number): Promise<SongRecord | null> {
    const res = await this.db.query('SELECT * FROM songs WHERE id = $1 LIMIT 1', [id]);
    return res.rows[0] ? this.mapSong(res.rows[0]) : null;
  }

  async findSongsByLibrary(libraryId: number): Promise<SongRecord[]> {
    const res = await this.db.query('SELECT * FROM songs WHERE library_id = $1', [libraryId]);
    return res.rows.map((r) => this.mapSong(r));
  }

  async upsertSongFromScan(params: {
    libraryId: number;
    primaryArtistId: number;
    artistIds: number[];
    albumId: number | null;
    title: string;
    normalizedTitle: string;
    audioPath: string;
    isInstrumental: boolean;
    duration: number;
    fileSize: number;
    format: string;
    year?: number | null;
    trackNumber?: number | null;
    discNumber?: number | null;
    genre?: string | null;
    albumArtist?: string | null;
    releaseDate?: string | null;
    isrc?: string | null;
    metadataProvenance?: string | null;
    artworkPath?: string | null;
  }): Promise<SongRecord> {
    return this.db.withTransaction(async (_tx, client) => {
      const existing = await client.query(
        `SELECT * FROM songs
         WHERE library_id = $1 AND (main_audio_path = $2 OR instrumental_audio_path = $2 OR (normalized_title = $3 AND artist_id = $4))
         LIMIT 1`,
        [params.libraryId, params.audioPath, params.normalizedTitle, params.primaryArtistId],
      );

      let songRow: any;
      if (!existing.rows[0]) {
        const ins = await client.query(
          `INSERT INTO songs
            (library_id, artist_id, album_id, title, normalized_title, main_audio_path, instrumental_audio_path, duration, track_number, disc_number, genre, year, album_artist, release_date, isrc, metadata_provenance, variant, file_size, format, artwork_path)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
          [
            params.libraryId,
            params.primaryArtistId,
            params.albumId,
            params.title,
            params.normalizedTitle,
            params.isInstrumental ? null : params.audioPath,
            params.isInstrumental ? params.audioPath : null,
            params.duration,
            params.trackNumber ?? null,
            params.discNumber ?? null,
            params.genre ?? null,
            params.year ?? null,
            params.albumArtist ?? null,
            params.releaseDate ?? null,
            params.isrc ?? null,
            params.metadataProvenance ?? null,
            params.isInstrumental ? 'instrumental' : 'original',
            params.fileSize,
            params.format,
            params.artworkPath ?? null,
          ],
        );
        songRow = ins.rows[0];
      } else {
        const upd = await client.query(
          `UPDATE songs SET
            main_audio_path = CASE WHEN $2::boolean THEN main_audio_path ELSE $3 END,
            instrumental_audio_path = CASE WHEN $2::boolean THEN $3 ELSE instrumental_audio_path END,
            duration = CASE WHEN duration = 0 THEN $4 ELSE duration END,
            track_number = COALESCE(track_number, $5),
            disc_number = COALESCE(disc_number, $6),
            genre = COALESCE(genre, $7),
            year = COALESCE(year, $8),
            album_artist = COALESCE(album_artist, $9),
            release_date = COALESCE(release_date, $10),
            isrc = COALESCE(isrc, $11),
            metadata_provenance = COALESCE(metadata_provenance, $12),
            artwork_path = COALESCE(artwork_path, $13),
            updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [
            existing.rows[0].id,
            params.isInstrumental,
            params.audioPath,
            params.duration,
            params.trackNumber ?? null,
            params.discNumber ?? null,
            params.genre ?? null,
            params.year ?? null,
            params.albumArtist ?? null,
            params.releaseDate ?? null,
            params.isrc ?? null,
            params.metadataProvenance ?? null,
            params.artworkPath ?? null,
          ],
        );
        songRow = upd.rows[0];
      }

      await client.query('DELETE FROM song_artists WHERE song_id = $1', [songRow.id]);
      for (let i = 0; i < params.artistIds.length; i++) {
        await client.query(
          'INSERT INTO song_artists (song_id, artist_id, position) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [songRow.id, params.artistIds[i], i],
        );
      }
      return this.mapSong(songRow);
    });
  }

  async updateSongPathsAndVersion(
    songId: number,
    patch: Partial<SongRecord>,
  ): Promise<SongRecord | null> {
    const cur = await this.findSongById(songId);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    const res = await this.db.query(
      `UPDATE songs SET main_audio_path = $2, instrumental_audio_path = $3, active_asset_version = $4,
       lrc_offset_ms = $5, elrc_offset_ms = $6, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [
        songId,
        next.mainAudioPath,
        next.instrumentalAudioPath,
        next.activeAssetVersion,
        next.lrcOffsetMs,
        next.elrcOffsetMs,
      ],
    );
    return res.rows[0] ? this.mapSong(res.rows[0]) : null;
  }

  async getSongArtists(songId: number): Promise<ArtistRecord[]> {
    const res = await this.db.query(
      `SELECT a.* FROM artists a INNER JOIN song_artists sa ON sa.artist_id = a.id WHERE sa.song_id = $1 ORDER BY sa.position ASC`,
      [songId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      artworkPath: r.artwork_path,
      artworkSource: r.artwork_source ?? null,
      artworkSourceUrl: r.artwork_source_url ?? null,
      artworkVerified: Boolean(r.artwork_verified),
      artworkFetchedAt: r.artwork_fetched_at ?? null,
      artworkRefreshAfter: r.artwork_refresh_after ?? null,
      artworkLibraryId: r.artwork_library_id ?? null,
      musicbrainzId: r.musicbrainz_id ?? null,
    }));
  }

  async getAlbumById(albumId: number): Promise<AlbumRecord | null> {
    const res = await this.db.query('SELECT * FROM albums WHERE id = $1 LIMIT 1', [albumId]);
    const r = res.rows[0];
    return r
      ? { id: r.id, artistId: r.artist_id, title: r.title, year: r.year, artworkPath: r.artwork_path }
      : null;
  }

  async getLyricsBySongId(songId: number): Promise<LyricRecord | null> {
    const res = await this.db.query('SELECT * FROM lyrics WHERE song_id = $1 LIMIT 1', [
      songId,
    ]);
    const r = res.rows[0];
    return r
      ? {
          id: r.id,
          songId: r.song_id,
          lrcPath: r.lrc_path,
          elrcPath: r.elrc_path,
          source: r.source,
          updatedAt: new Date(r.updated_at),
        }
      : null;
  }

  async upsertLyricsPaths(params: {
    songId: number;
    lrcPath?: string | null;
    elrcPath?: string | null;
    source?: string | null;
  }): Promise<LyricRecord> {
    const hasLrcPath = Object.prototype.hasOwnProperty.call(params, 'lrcPath');
    const hasElrcPath = Object.prototype.hasOwnProperty.call(params, 'elrcPath');
    const res = await this.db.query(
      `INSERT INTO lyrics (song_id, lrc_path, elrc_path, source)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (song_id) DO UPDATE SET
         lrc_path = CASE WHEN $5 THEN EXCLUDED.lrc_path ELSE lyrics.lrc_path END,
         elrc_path = CASE WHEN $6 THEN EXCLUDED.elrc_path ELSE lyrics.elrc_path END,
         source = COALESCE(EXCLUDED.source, lyrics.source),
         updated_at = NOW()
       RETURNING *`,
      [params.songId, params.lrcPath ?? '', params.elrcPath ?? null, params.source ?? null, hasLrcPath, hasElrcPath],
    );
    const r = res.rows[0];
    return {
      id: r.id,
      songId: r.song_id,
      lrcPath: r.lrc_path,
      elrcPath: r.elrc_path,
      source: r.source,
      updatedAt: new Date(r.updated_at),
    };
  }

  async listLyricAssets(songId: number): Promise<LyricAssetRecord[]> {
    const res = await this.db.query(
      'SELECT * FROM lyric_assets WHERE song_id = $1 ORDER BY format, language, revision',
      [songId],
    );
    return res.rows.map((r) => ({
      id: r.id, songId: r.song_id, format: r.format, language: r.language,
      filePath: r.file_path, source: r.source, sourceUrl: r.source_url,
      checksum: r.checksum, revision: r.revision, isActive: r.is_active,
      createdAt: new Date(r.created_at), updatedAt: new Date(r.updated_at),
    }));
  }

  async reconcileLocalLyricAsset(params: {
    songId: number; format: 'lrc' | 'elrc' | 'txt'; language?: string;
    filePath: string; checksum: string; source?: string | null;
  }): Promise<LyricAssetRecord> {
    return this.db.withTransaction(async (_tx, client) => {
      await client.query('SELECT id FROM songs WHERE id = $1 FOR UPDATE', [params.songId]);
      const language = params.language?.trim() || 'und';
      const active = await client.query(
        'SELECT * FROM lyric_assets WHERE song_id = $1 AND format = $2 AND language = $3 AND is_active = TRUE FOR UPDATE',
        [params.songId, params.format, language],
      );
      const current = active.rows[0];
      if (current && current.checksum === params.checksum) {
        if (current.file_path !== params.filePath || current.source !== (params.source ?? 'local')) {
          const updated = await client.query(
            'UPDATE lyric_assets SET file_path = $2, source = $3, updated_at = NOW() WHERE id = $1 RETURNING *',
            [current.id, params.filePath, params.source ?? 'local'],
          );
          const r = updated.rows[0];
          return { id: r.id, songId: r.song_id, format: r.format, language: r.language,
            filePath: r.file_path, source: r.source, sourceUrl: r.source_url,
            checksum: r.checksum, revision: r.revision, isActive: r.is_active,
            createdAt: new Date(r.created_at), updatedAt: new Date(r.updated_at) };
        }
        return { id: current.id, songId: current.song_id, format: current.format,
          language: current.language, filePath: current.file_path, source: current.source,
          sourceUrl: current.source_url, checksum: current.checksum, revision: current.revision,
          isActive: current.is_active, createdAt: new Date(current.created_at),
          updatedAt: new Date(current.updated_at) };
      }
      if (current) {
        await client.query('UPDATE lyric_assets SET is_active = FALSE, updated_at = NOW() WHERE id = $1', [current.id]);
      }
      const next = await client.query(
        `INSERT INTO lyric_assets (song_id, format, language, file_path, source, checksum, revision, is_active)
         SELECT $1, $2, $3, $4, $5, $6,
           COALESCE(MAX(revision), 0) + 1, TRUE
         FROM lyric_assets WHERE song_id = $1 AND format = $2 AND language = $3
         RETURNING *`,
        [params.songId, params.format, language, params.filePath, params.source ?? 'local', params.checksum],
      );
      const r = next.rows[0];
      return { id: r.id, songId: r.song_id, format: r.format, language: r.language,
        filePath: r.file_path, source: r.source, sourceUrl: r.source_url,
        checksum: r.checksum, revision: r.revision, isActive: r.is_active,
        createdAt: new Date(r.created_at), updatedAt: new Date(r.updated_at) };
    });
  }

  async deactivateMissingLocalLyricAssets(songId: number, presentPaths: string[]): Promise<number> {
    return this.db.withTransaction(async (_tx, client) => {
      await client.query('SELECT id FROM songs WHERE id = $1 FOR UPDATE', [songId]);
      const res = await client.query(
        `UPDATE lyric_assets SET is_active = FALSE, updated_at = NOW()
         WHERE song_id = $1 AND source = 'local' AND is_active = TRUE
           AND NOT (file_path = ANY($2::text[]))`,
        [songId, presentPaths],
      );
      return res.rowCount ?? 0;
    });
  }

  async listPlaylistsForUser(
    userId: number,
  ): Promise<Array<PlaylistRecord & { songCount: number; shared: boolean }>> {
    const res = await this.db.query(
      `SELECT p.*, (p.user_id <> $1) AS shared, COUNT(ps.id)::int AS song_count
       FROM playlists p
       LEFT JOIN playlist_songs ps ON ps.playlist_id = p.id
       WHERE p.user_id = $1 OR p.is_public = TRUE
       GROUP BY p.id ORDER BY p.updated_at DESC`,
      [userId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      name: r.name,
      description: r.description,
      isPublic: Boolean(r.is_public),
      coverPath: r.cover_path ?? null,
      sourceType: r.source_type ?? null,
      sourceId: r.source_id ?? null,
      createdAt: new Date(r.created_at),
      updatedAt: new Date(r.updated_at),
      songCount: r.song_count,
      shared: r.shared,
    }));
  }

  async getPlaylistWithSongs(playlistId: number, userId: number) {
    const res = await this.db.query(
      `SELECT p.* FROM playlists p
       WHERE p.id = $1 AND (p.user_id = $2 OR p.is_public = TRUE)
       LIMIT 1`,
      [playlistId, userId],
    );
    if (!res.rows[0]) return null;
    const p = res.rows[0];
    const songsRes = await this.db.query(
      'SELECT song_id FROM playlist_songs WHERE playlist_id = $1 ORDER BY position ASC',
      [playlistId],
    );
    return {
      playlist: {
        id: p.id,
        userId: p.user_id,
        name: p.name,
        description: p.description,
        isPublic: Boolean(p.is_public),
        coverPath: p.cover_path ?? null,
        sourceType: p.source_type ?? null,
        sourceId: p.source_id ?? null,
        createdAt: new Date(p.created_at),
        updatedAt: new Date(p.updated_at),
      },
      songIds: songsRes.rows.map((r) => r.song_id),
      sharedUserIds: [],
    };
  }

  async createPlaylist(
    userId: number,
    name: string,
    description?: string | null,
    options?: { isPublic?: boolean; coverPath?: string | null; sourceType?: string | null; sourceId?: string | null },
  ): Promise<PlaylistRecord> {
    const res = await this.db.query(
      'INSERT INTO playlists (user_id, name, description, is_public, cover_path, source_type, source_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
      [userId, name, description ?? null, options?.isPublic ?? false, options?.coverPath ?? null, options?.sourceType ?? null, options?.sourceId ?? null],
    );
    const p = res.rows[0];
    return {
      id: p.id,
      userId: p.user_id,
      name: p.name,
      description: p.description,
      isPublic: Boolean(p.is_public),
      coverPath: p.cover_path ?? null,
      sourceType: p.source_type ?? null,
      sourceId: p.source_id ?? null,
      createdAt: new Date(p.created_at),
      updatedAt: new Date(p.updated_at),
    };
  }

  async updatePlaylist(
    playlistId: number,
    userId: number,
    patch: { name?: string; description?: string | null; isPublic?: boolean },
  ): Promise<PlaylistRecord | null> {
    const res = await this.db.query(
      `UPDATE playlists SET name = COALESCE($3, name), description = COALESCE($4, description), is_public = COALESCE($5, is_public), updated_at = NOW()
       WHERE id = $1 AND user_id = $2 RETURNING *`,
      [playlistId, userId, patch.name ?? null, patch.description ?? null, patch.isPublic ?? null],
    );
    const p = res.rows[0];
    return p
      ? {
          id: p.id,
          userId: p.user_id,
          name: p.name,
          description: p.description,
          isPublic: Boolean(p.is_public),
          coverPath: p.cover_path ?? null,
          sourceType: p.source_type ?? null,
          sourceId: p.source_id ?? null,
          createdAt: new Date(p.created_at),
          updatedAt: new Date(p.updated_at),
        }
      : null;
  }

  async deletePlaylist(playlistId: number, userId: number): Promise<boolean> {
    const res = await this.db.query('DELETE FROM playlists WHERE id = $1 AND user_id = $2', [
      playlistId,
      userId,
    ]);
    return (res.rowCount ?? 0) > 0;
  }

  async addSongsToPlaylist(playlistId: number, userId: number, songIds: number[], positions?: number[]): Promise<void> {
    const own = await this.db.query(
      'SELECT 1 FROM playlists WHERE id = $1 AND user_id = $2 LIMIT 1',
      [playlistId, userId],
    );
    if (!own.rows[0]) throw new Error('Playlist not found or access denied');
    for (let i = 0; i < songIds.length; i++) {
      await this.db.query(
        `INSERT INTO playlist_songs (playlist_id, song_id, position)
         VALUES ($1, $2, COALESCE($3, (SELECT MAX(position) + 1 FROM playlist_songs WHERE playlist_id = $1), 0))
         ON CONFLICT (playlist_id, song_id)
         DO UPDATE SET position = LEAST(playlist_songs.position, EXCLUDED.position)`,
        [playlistId, songIds[i], positions?.[i] ?? null],
      );
    }
  }

  async removeSongFromPlaylist(playlistId: number, userId: number, songId: number): Promise<void> {
    const own = await this.db.query(
      'SELECT 1 FROM playlists WHERE id = $1 AND user_id = $2 LIMIT 1',
      [playlistId, userId],
    );
    if (!own.rows[0]) throw new Error('Playlist not found or access denied');
    await this.db.query('DELETE FROM playlist_songs WHERE playlist_id = $1 AND song_id = $2', [
      playlistId,
      songId,
    ]);
  }

  async sharePlaylist(playlistId: number, userId: number, targetUserIds: number[]): Promise<void> {
    const own = await this.db.query(
      'SELECT 1 FROM playlists WHERE id = $1 AND user_id = $2 LIMIT 1',
      [playlistId, userId],
    );
    if (!own.rows[0]) throw new Error('Playlist not found or access denied');
    await this.db.withTransaction(async (_tx, client) => {
      await client.query('DELETE FROM playlist_shares WHERE playlist_id = $1', [playlistId]);
      for (const tid of targetUserIds) {
        if (tid !== userId) {
          await client.query(
            'INSERT INTO playlist_shares (playlist_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [playlistId, tid],
          );
        }
      }
    });
  }

  async addFavorite(userId: number, songId: number): Promise<void> {
    await this.db.query(
      'INSERT INTO favorites (user_id, song_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [userId, songId],
    );
  }

  async removeFavorite(userId: number, songId: number): Promise<void> {
    await this.db.query('DELETE FROM favorites WHERE user_id = $1 AND song_id = $2', [
      userId,
      songId,
    ]);
  }

  async listFavoriteSongIds(userId: number): Promise<number[]> {
    const res = await this.db.query('SELECT song_id FROM favorites WHERE user_id = $1', [
      userId,
    ]);
    return res.rows.map((r) => r.song_id);
  }

  private mapSong(r: any): SongRecord {
    return {
      id: r.id,
      libraryId: r.library_id,
      artistId: r.artist_id,
      albumId: r.album_id,
      title: r.title,
      normalizedTitle: r.normalized_title,
      mainAudioPath: r.main_audio_path,
      instrumentalAudioPath: r.instrumental_audio_path,
      duration: r.duration,
      trackNumber: r.track_number ?? null,
      discNumber: r.disc_number ?? null,
      genre: r.genre ?? null,
      year: r.year ?? null,
      albumArtist: r.album_artist ?? null,
      releaseDate: r.release_date ?? null,
      isrc: r.isrc ?? null,
      metadataProvenance: r.metadata_provenance ?? null,
      variant: r.variant,
      fileSize: Number(r.file_size),
      format: r.format,
      artworkPath: r.artwork_path,
      lyricOffsetMs: r.lyric_offset_ms,
      lrcOffsetMs: r.lrc_offset_ms,
      elrcOffsetMs: r.elrc_offset_ms,
      activeAssetVersion: r.active_asset_version,
      createdAt: new Date(r.created_at),
      updatedAt: new Date(r.updated_at),
    };
  }
}

export class PgPipelineRepository implements PipelineRepositoryPort {
  private readonly outboxStore: PgOutboxStore;
  private readonly replacementSongLocks = new Map<
    number,
    {
      client: ReplacementLockClient;
      abortController: AbortController;
      onConnectionFailure: () => void;
    }
  >();

  constructor(private readonly db: DbHandle) {
    this.outboxStore = new PgOutboxStore(db);
  }

  async createDownloadJobWithTracksAndOutbox(params: {
    job: DownloadJobRecord;
    tracks: DownloadTrackJobRecord[];
    outboxEvents: OutboxEventEnvelope[];
    admissionLimits?: import('./pipeline-service.js').DownloadAdmissionLimits;
  }): Promise<void> {
    const limits = params.admissionLimits ?? DEFAULT_DOWNLOAD_ADMISSION_LIMITS;
    if (params.tracks.length > limits.maxTracksPerJob) {
      throw new PipelineValidationError(
        400,
        'DOWNLOAD_TRACK_LIMIT_EXCEEDED',
        `A download request may contain at most ${limits.maxTracksPerJob} tracks`,
      );
    }
    await this.db.withTransaction(async (_tx, client) => {
      if (params.job.admissionKey) {
        const admissionKey = params.job.admissionKey;
        const userId = params.job.userId;
        await acquirePgAdvisoryXactLock(client, `yimsta:download-admission:${admissionKey}`);
        const activeJobs = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM download_jobs
           WHERE admission_key = $1 AND status IN ('queued', 'downloading', 'processing', 'cancelling')`,
          [admissionKey],
        );
        if (Number(activeJobs.rows[0]?.count ?? 0) >= limits.maxActiveJobsPerUser) {
          throw new DownloadAdmissionLimitError(
            'DOWNLOAD_ACTIVE_JOB_LIMIT',
            `You may have at most ${limits.maxActiveJobsPerUser} active download jobs`,
          );
        }

        const activeTracks = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count
           FROM download_track_jobs t
           INNER JOIN download_jobs j ON j.id = t.download_job_id
           WHERE j.admission_key = $1
             AND j.status IN ('queued', 'downloading', 'processing', 'cancelling')
             AND t.status IN ('queued', 'downloading', 'processing', 'cancelling')`,
          [admissionKey],
        );
        const activeTrackCount = Number(activeTracks.rows[0]?.count ?? 0);
        if (activeTrackCount + params.tracks.length > limits.maxActiveTracksPerUser) {
          throw new DownloadAdmissionLimitError(
            'DOWNLOAD_ACTIVE_TRACK_LIMIT',
            `You may have at most ${limits.maxActiveTracksPerUser} queued or processing tracks`,
          );
        }

        await client.query(
          `DELETE FROM download_job_admissions
           WHERE admission_key = $1 AND admitted_at < clock_timestamp() - INTERVAL '1 minute'`,
          [admissionKey],
        );
        const recentAdmissions = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count
           FROM download_job_admissions
           WHERE admission_key = $1 AND admitted_at > clock_timestamp() - INTERVAL '1 minute'`,
          [admissionKey],
        );
        if (Number(recentAdmissions.rows[0]?.count ?? 0) >= limits.jobCreationsPerMinute) {
          throw new DownloadAdmissionLimitError(
            'DOWNLOAD_JOB_RATE_LIMIT',
            `You may create at most ${limits.jobCreationsPerMinute} download jobs per minute`,
          );
        }
        await client.query('INSERT INTO download_job_admissions (user_id, admission_key, admitted_at) VALUES ($1, $2, clock_timestamp())', [userId, admissionKey]);
      }

      await client.query(
        `INSERT INTO download_jobs (id, user_id, admission_key, library_id, source_url_or_query, playlist_id, playlist_name, status, total_tracks)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          params.job.id,
          params.job.userId,
          params.job.admissionKey ?? null,
          params.job.libraryId,
          params.job.sourceUrlOrQuery,
          params.job.playlistId ?? null,
          params.job.playlistName ?? null,
          params.job.status,
          params.job.totalTracks,
        ],
      );
      for (const t of params.tracks) {
        await client.query(
          `INSERT INTO download_track_jobs
            (id, download_job_id, title, artist, album, duration, spotify_url, youtube_url, artwork_url, metadata, status, session_id, queue_item_id, position, aggregate_version)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            t.id,
            t.downloadJobId,
            t.title,
            t.artist,
            t.album,
            t.duration,
            t.spotifyUrl,
            t.youtubeUrl,
            t.artworkUrl,
            t.metadata ? JSON.stringify(t.metadata) : null,
            t.status,
            t.sessionId,
            t.queueItemId,
            t.position ?? 0,
            t.aggregateVersion,
          ],
        );
      }
      for (const ev of params.outboxEvents) {
        await this.outboxStore.appendOutboxEvent(ev, client);
      }
    });
  }

  async listDownloadJobs(): Promise<
    Array<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] }>
  > {
    const jobs = await this.db.query('SELECT * FROM download_jobs ORDER BY created_at DESC LIMIT 50');
    const tracks = await this.db.query('SELECT * FROM download_track_jobs');
    return jobs.rows.map((j) => ({
      job: this.mapJob(j),
      tracks: tracks.rows.filter((t) => t.download_job_id === j.id).map((t) => this.mapTrack(t)),
    }));
  }

  async listDownloadJobsForUser(userId: number): Promise<
    Array<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] }>
  > {
    const jobs = await this.db.query(
      'SELECT * FROM download_jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [userId],
    );
    const tracks = await this.db.query(
      `SELECT dtj.* FROM download_track_jobs dtj
       INNER JOIN download_jobs dj ON dj.id = dtj.download_job_id
       WHERE dj.user_id = $1`,
      [userId],
    );
    return jobs.rows.map((j) => ({
      job: this.mapJob(j),
      tracks: tracks.rows.filter((t) => t.download_job_id === j.id).map((t) => this.mapTrack(t)),
    }));
  }

  async findDownloadJobForUser(jobId: string, userId: number) {
    const jobRes = await this.db.query(
      'SELECT * FROM download_jobs WHERE id = $1 AND user_id = $2 LIMIT 1',
      [jobId, userId],
    );
    if (!jobRes.rows[0]) return null;
    const tRes = await this.db.query(
      'SELECT * FROM download_track_jobs WHERE download_job_id = $1',
      [jobId],
    );
    return { job: this.mapJob(jobRes.rows[0]), tracks: tRes.rows.map((t) => this.mapTrack(t)) };
  }

  async findDownloadJob(jobId: string) {
    const jobRes = await this.db.query('SELECT * FROM download_jobs WHERE id = $1 LIMIT 1', [
      jobId,
    ]);
    if (!jobRes.rows[0]) return null;
    const tRes = await this.db.query(
      'SELECT * FROM download_track_jobs WHERE download_job_id = $1',
      [jobId],
    );
    return { job: this.mapJob(jobRes.rows[0]), tracks: tRes.rows.map((t) => this.mapTrack(t)) };
  }

  async findDownloadTrackJob(trackJobId: string) {
    const tRes = await this.db.query('SELECT * FROM download_track_jobs WHERE id = $1 LIMIT 1', [
      trackJobId,
    ]);
    const trackRow = tRes.rows[0];
    if (!trackRow) return null;
    const jobRes = await this.db.query('SELECT * FROM download_jobs WHERE id = $1 LIMIT 1', [
      trackRow.download_job_id,
    ]);
    if (!jobRes.rows[0]) return null;
    return { job: this.mapJob(jobRes.rows[0]), track: this.mapTrack(trackRow) };
  }

  async cancelDownloadJob(jobId: string): Promise<boolean> {
    return this.cancelDownloadJobInternal(jobId);
  }

  async cancelDownloadJobForUser(jobId: string, userId: number): Promise<boolean> {
    return this.cancelDownloadJobInternal(jobId, userId);
  }

  private async cancelDownloadJobInternal(jobId: string, userId?: number): Promise<boolean> {
    return this.db.withTransaction(async (_tx, client) => {
      const parentRes = await client.query<{ status: DownloadJobRecord['status'] }>(
        `SELECT status FROM download_jobs WHERE id = $1${userId === undefined ? '' : ' AND user_id = $2'} FOR UPDATE`,
        userId === undefined ? [jobId] : [jobId, userId],
      );
      const parent = parentRes.rows[0];
      if (!parent) return false;
      if (parent.status === 'ready' || parent.status === 'failed' || parent.status === 'cancelled') {
        return false;
      }

      const tracksRes = await client.query<{ id: string; status: DownloadTrackJobRecord['status'] }>(
        `SELECT id, status FROM download_track_jobs WHERE download_job_id = $1 FOR UPDATE`,
        [jobId],
      );

      let hasCancelling = false;
      for (const track of tracksRes.rows) {
        if (track.status === 'queued') {
          await client.query(
            `UPDATE download_track_jobs SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
            [track.id],
          );
        } else if (track.status === 'downloading' || track.status === 'processing') {
          hasCancelling = true;
          await client.query(
            `UPDATE download_track_jobs SET status = 'cancelling', updated_at = NOW() WHERE id = $1`,
            [track.id],
          );
        } else if (track.status === 'cancelling') {
          hasCancelling = true;
        }
      }

      const nextParentStatus =
        hasCancelling || parent.status === 'cancelling' ? 'cancelling' : 'cancelled';
      await client.query(
        `UPDATE download_jobs SET status = $2, updated_at = NOW() WHERE id = $1`,
        [jobId, nextParentStatus],
      );
      return true;
    });
  }

  async finalizeCancelledDownloadTrack(trackJobId: string): Promise<void> {
    await this.db.withTransaction(async (_tx, client) => {
      const parentRes = await client.query<{ id: string; status: DownloadJobRecord['status'] }>(
        `SELECT dj.id, dj.status
         FROM download_jobs dj
         INNER JOIN download_track_jobs dtj ON dtj.download_job_id = dj.id
         WHERE dtj.id = $1
         FOR UPDATE OF dj`,
        [trackJobId],
      );
      const parent = parentRes.rows[0];
      if (!parent) return;

      await client.query(
        `UPDATE download_track_jobs
         SET status = 'cancelled', updated_at = NOW()
         WHERE id = $1 AND status IN ('queued', 'downloading', 'processing', 'cancelling')`,
        [trackJobId],
      );

      if (parent.status === 'ready' || parent.status === 'failed' || parent.status === 'cancelled') {
        return;
      }

      await client.query(
        `UPDATE download_jobs dj
         SET completed_tracks = agg.completed_tracks,
             failed_tracks = agg.failed_tracks,
             status = CASE
               WHEN agg.has_cancelling THEN 'cancelling'
               WHEN dj.status = 'cancelling' AND NOT agg.has_processing AND NOT agg.has_downloading AND NOT agg.has_queued THEN 'cancelled'
               WHEN dj.status = 'cancelling' THEN 'cancelling'
               WHEN agg.has_processing THEN 'processing'
               WHEN agg.has_downloading THEN 'downloading'
               WHEN agg.has_queued THEN 'queued'
               WHEN agg.has_cancelled AND agg.completed_tracks = 0 AND agg.failed_tracks = 0 THEN 'cancelled'
               WHEN agg.completed_tracks > 0 THEN 'ready'
               ELSE 'failed'
             END,
             updated_at = NOW()
         FROM (
           SELECT
             COUNT(*) FILTER (WHERE status = 'ready')::int AS completed_tracks,
             COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_tracks,
             COALESCE(BOOL_OR(status = 'cancelling'), FALSE) AS has_cancelling,
             COALESCE(BOOL_OR(status = 'cancelled'), FALSE) AS has_cancelled,
             COALESCE(BOOL_OR(status = 'processing'), FALSE) AS has_processing,
             COALESCE(BOOL_OR(status = 'downloading'), FALSE) AS has_downloading,
             COALESCE(BOOL_OR(status = 'queued'), FALSE) AS has_queued
           FROM download_track_jobs
           WHERE download_job_id = $1
         ) agg
         WHERE dj.id = $1`,
        [parent.id],
      );
    });
  }

  async deleteDownloadJobArtifacts(jobId: string): Promise<void> {
    await this.db.withTransaction(async (_tx, client) => {
      await client.query(`DELETE FROM outbox_events WHERE trace_id = $1`, [jobId]);
      await client.query(`DELETE FROM download_track_jobs WHERE download_job_id = $1`, [jobId]);
      await client.query(`DELETE FROM download_jobs WHERE id = $1`, [jobId]);
    });
  }

  async clearTerminalDownloadHistory(): Promise<number> {
    // Active jobs are deliberately preserved. The FK cascade removes their
    // track-history rows only for terminal parent jobs.
    const res = await this.db.query(
      `DELETE FROM download_jobs WHERE status IN ('ready', 'failed', 'cancelled') RETURNING id`,
    );
    return res.rowCount ?? res.rows.length;
  }

  async clearTerminalDownloadHistoryForUser(userId: number): Promise<number> {
    const res = await this.db.query(
      `DELETE FROM download_jobs
       WHERE user_id = $1 AND status IN ('ready', 'failed', 'cancelled')
       RETURNING id`,
      [userId],
    );
    return res.rowCount ?? res.rows.length;
  }

  async updateDownloadTrackStatusWithOutbox(params: {
    trackJobId: string;
    status: DownloadTrackJobRecord['status'];
    songId?: number | null;
    error?: string | null;
    outboxEvent: OutboxEventEnvelope;
  }): Promise<DownloadTrackJobRecord | null> {
    const allowedSources = getAllowedDownloadTrackSourceStatuses(params.status);
    if (allowedSources.length === 0) {
      return null;
    }

    return this.db.withTransaction(async (_tx, client) => {
      // Acquire parent download_jobs lock before updating download_track_jobs
      // (matching cancelDownloadJob lock order) to avoid deadlocks and serialize
      // visibility of parent job cancellation.
      const parentRes = await client.query(
        `SELECT dj.id, dj.status
         FROM download_jobs dj
         INNER JOIN download_track_jobs dtj ON dtj.download_job_id = dj.id
         WHERE dtj.id = $1
         FOR UPDATE OF dj`,
        [params.trackJobId],
      );
      const parent = parentRes.rows[0];
      if (!parent || parent.status === 'cancelled' || parent.status === 'cancelling') {
        return null;
      }

      const upd = await client.query(
        `UPDATE download_track_jobs
         SET status = $2,
             song_id = COALESCE($3, song_id),
             error = $4,
             aggregate_version = $5,
             updated_at = NOW()
         WHERE id = $1
           AND status = ANY($6::text[])
           AND status NOT IN ('cancelling', 'cancelled')
           AND EXISTS (
             SELECT 1 FROM download_jobs dj
             WHERE dj.id = download_track_jobs.download_job_id
               AND dj.status NOT IN ('cancelling', 'cancelled')
           )
         RETURNING *`,
        [
          params.trackJobId,
          params.status,
          params.songId ?? null,
          params.error ?? null,
          params.outboxEvent.aggregateVersion,
          [...allowedSources],
        ],
      );
      if (!upd.rows[0]) return null;
      const track = this.mapTrack(upd.rows[0]);
      if (params.status === 'ready' && track.songId !== null) {
        const playlistRes = await client.query(
          'SELECT playlist_id FROM download_jobs WHERE id = $1',
          [track.downloadJobId],
        );
        const playlistId = playlistRes.rows[0]?.playlist_id;
        if (playlistId) {
          await client.query(
            `INSERT INTO playlist_songs (playlist_id, song_id, position)
             VALUES ($1, $2, $3)
             ON CONFLICT (playlist_id, song_id)
             DO UPDATE SET position = LEAST(playlist_songs.position, EXCLUDED.position)`,
            [playlistId, track.songId, track.position ?? 0],
          );
        }
      }
      await client.query(
        `UPDATE download_jobs dj
         SET completed_tracks = agg.completed_tracks,
             failed_tracks = agg.failed_tracks,
             status = CASE
               WHEN agg.has_cancelling THEN 'cancelling'
               WHEN agg.has_processing THEN 'processing'
               WHEN agg.has_downloading THEN 'downloading'
               WHEN agg.has_queued THEN 'queued'
               WHEN agg.completed_tracks > 0 THEN 'ready'
               ELSE 'failed'
             END,
             updated_at = NOW()
         FROM (
           SELECT
             COUNT(*) FILTER (WHERE status = 'ready')::int AS completed_tracks,
             COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_tracks,
             COALESCE(BOOL_OR(status = 'cancelling'), FALSE) AS has_cancelling,
             COALESCE(BOOL_OR(status = 'processing'), FALSE) AS has_processing,
             COALESCE(BOOL_OR(status = 'downloading'), FALSE) AS has_downloading,
             COALESCE(BOOL_OR(status = 'queued'), FALSE) AS has_queued
           FROM download_track_jobs
           WHERE download_job_id = $1
         ) agg
         WHERE dj.id = $1 AND dj.status NOT IN ('cancelling', 'cancelled')`,
        [track.downloadJobId],
      );
      await this.outboxStore.appendOutboxEvent(params.outboxEvent, client);
      return track;
    });
  }

  async listQueuedDownloadTracks(): Promise<DownloadTrackJobRecord[]> {
    const res = await this.db.query(
      `SELECT t.*
       FROM download_track_jobs t
       JOIN download_jobs j ON j.id = t.download_job_id
       WHERE t.status = 'queued' AND j.status NOT IN ('cancelling', 'cancelled')
       ORDER BY t.created_at ASC, t.download_job_id ASC, t.position ASC, t.id ASC`,
    );
    return res.rows.map((r) => this.mapTrack(r));
  }

  async listDownloadTracksForScheduling(): Promise<DownloadTrackJobRecord[]> {
    const res = await this.db.query(
      `SELECT t.*
       FROM download_track_jobs t
       JOIN download_jobs j ON j.id = t.download_job_id
       WHERE t.status IN ('queued', 'downloading', 'processing', 'cancelling')
         AND j.status IN ('queued', 'downloading', 'processing', 'cancelling')
       ORDER BY t.created_at ASC, t.download_job_id ASC, t.position ASC, t.id ASC`,
    );
    return res.rows.map((r) => this.mapTrack(r));
  }

  async createReplacementJob(job: ReplacementJobRecord): Promise<ReplacementJobRecord> {
    return this.db.withTransaction(async (_tx, client) => {
      // Serialize admission per song. The partial unique index remains the
      // final invariant for writes that do not use this repository.
      await acquirePgAdvisoryXactLock(client, `yimsta:replacement-admission:${job.songId}`);
      const active = await client.query<{ id: string }>(
        `SELECT id FROM replacement_jobs
         WHERE song_id = $1
           AND status IN ('queued','downloading','processing','separating','finalising','cancelling')
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [job.songId],
      );
      if (active.rows[0]) {
        throw new ActiveReplacementConflictError(job.songId, active.rows[0].id);
      }
      const res = await client.query(
        `INSERT INTO replacement_jobs (
          id, song_id, type, youtube_url, re_separate_instrumental, refetch_lyrics,
          status, progress, message, error, rollback_error, post_commit_error
        )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING *`,
        [
          job.id,
          job.songId,
          job.type ?? 'replace_audio',
          job.youtubeUrl ?? null,
          job.reSeparateInstrumental,
          job.refetchLyrics,
          job.status,
          job.progress ?? 0,
          job.message ?? null,
          job.error ?? null,
          job.rollbackError ?? null,
          job.postCommitError ?? null,
        ],
      );
      return this.mapReplacementJob(res.rows[0]);
    });
  }

  async acquireReplacementSongLock(songId: number): Promise<AbortSignal> {
    let client: ReplacementLockClient | null = null;
    let onConnectionFailure: (() => void) | null = null;
    const abortController = new AbortController();
    try {
      client = await this.db.pool.connect();
      onConnectionFailure = () => abortController.abort();
      client.on('error', onConnectionFailure);
      client.on('end', onConnectionFailure);
      const [classId, objectId] = deriveAdvisoryLockPair(`yimsta:replacement-worker:${songId}`);
      // Wait on PostgreSQL rather than acknowledging a queued replacement while
      // the previous job is still releasing its lock during final cleanup.
      await client.query('SELECT pg_advisory_lock($1, $2)', [classId, objectId]);
      this.replacementSongLocks.set(songId, { client, abortController, onConnectionFailure });
      return abortController.signal;
    } catch (error) {
      if (client && onConnectionFailure) {
        client.removeListener('error', onConnectionFailure);
        client.removeListener('end', onConnectionFailure);
      }
      client?.release();
      throw error;
    }
  }

  async releaseReplacementSongLock(songId: number): Promise<void> {
    const lock = this.replacementSongLocks.get(songId);
    if (!lock) return;
    this.replacementSongLocks.delete(songId);
    lock.client.removeListener('error', lock.onConnectionFailure);
    lock.client.removeListener('end', lock.onConnectionFailure);
    try {
      const [classId, objectId] = deriveAdvisoryLockPair(`yimsta:replacement-worker:${songId}`);
      await lock.client.query('SELECT pg_advisory_unlock($1, $2)', [classId, objectId]);
    } finally {
      lock.client.release();
    }
  }

  async listReplacementJobs(songId?: number): Promise<ReplacementJobRecord[]> {
    const res =
      songId !== undefined
        ? await this.db.query(
            'SELECT * FROM replacement_jobs WHERE song_id = $1 ORDER BY created_at DESC',
            [songId],
          )
        : await this.db.query('SELECT * FROM replacement_jobs ORDER BY created_at DESC');
    return res.rows.map((r) => this.mapReplacementJob(r));
  }

  async findReplacementJob(jobId: string): Promise<ReplacementJobRecord | null> {
    const res = await this.db.query('SELECT * FROM replacement_jobs WHERE id = $1 LIMIT 1', [
      jobId,
    ]);
    return res.rows[0] ? this.mapReplacementJob(res.rows[0]) : null;
  }

  async findActiveReplacementBySong(songId: number): Promise<ReplacementJobRecord | null> {
    const res = await this.db.query(
      `SELECT * FROM replacement_jobs
       WHERE song_id = $1 AND status IN ('queued','downloading','processing','separating','finalising','cancelling')
       ORDER BY created_at DESC
       LIMIT 1`,
      [songId],
    );
    return res.rows[0] ? this.mapReplacementJob(res.rows[0]) : null;
  }

  async listInterruptedReplacementJobs(): Promise<ReplacementJobRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM replacement_jobs
       WHERE status IN ('downloading','processing','separating','finalising','cancelling')
       ORDER BY created_at ASC`,
    );
    return res.rows.map((r) => this.mapReplacementJob(r));
  }

  async listQueuedReplacementJobs(): Promise<ReplacementJobRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM replacement_jobs WHERE status = 'queued' ORDER BY created_at ASC`,
    );
    return res.rows.map((r) => this.mapReplacementJob(r));
  }

  async updateReplacementJob(
    jobId: string,
    patch: {
      status?: ReplacementJobRecord['status'];
      progress?: number;
      message?: string | null;
      error?: string | null;
      rollbackError?: string | null;
      postCommitError?: string | null;
    },
  ): Promise<ReplacementJobRecord | null> {
    const res = await this.db.query(
      `UPDATE replacement_jobs
       SET status = COALESCE($2, status),
           progress = COALESCE($3, progress),
           message = CASE WHEN $4::boolean THEN $5 ELSE message END,
           error = CASE WHEN $6::boolean THEN $7 ELSE error END,
           rollback_error = CASE WHEN $8::boolean THEN $9 ELSE rollback_error END,
           post_commit_error = CASE WHEN $10::boolean THEN $11 ELSE post_commit_error END,
           updated_at = NOW()
       WHERE id = $1
         AND status NOT IN ('ready', 'completed', 'failed', 'cancelled')
         AND (
           status <> 'cancelling'
           OR $2::text IN ('cancelled', 'failed')
         )
       RETURNING *`,
      [
        jobId,
        patch.status ?? null,
        patch.progress ?? null,
        patch.message !== undefined,
        patch.message ?? null,
        patch.error !== undefined,
        patch.error ?? null,
        patch.rollbackError !== undefined,
        patch.rollbackError ?? null,
        patch.postCommitError !== undefined,
        patch.postCommitError ?? null,
      ],
    );
    return res.rows[0] ? this.mapReplacementJob(res.rows[0]) : null;
  }

  async cancelReplacementJob(jobId: string): Promise<boolean> {
    return this.db.withTransaction(async (_tx, client) => {
      const curRes = await client.query<{ status: ReplacementJobRecord['status'] }>(
        `SELECT status FROM replacement_jobs WHERE id = $1 FOR UPDATE`,
        [jobId],
      );
      const cur = curRes.rows[0];
      if (!cur) return false;
      if (cur.status === 'queued') {
        await client.query(
          `UPDATE replacement_jobs
           SET status = 'cancelled', message = 'Cancelled by user', updated_at = NOW()
           WHERE id = $1`,
          [jobId],
        );
        return true;
      }
      if (
        cur.status === 'downloading' ||
        cur.status === 'processing' ||
        cur.status === 'separating' ||
        cur.status === 'finalising'
      ) {
        await client.query(
          `UPDATE replacement_jobs
           SET status = 'cancelling', message = 'Cancellation requested', updated_at = NOW()
           WHERE id = $1`,
          [jobId],
        );
        return true;
      }
      if (cur.status === 'cancelling') {
        return true;
      }
      return false;
    });
  }

  async upsertSongVerifiedSource(params: {
    songId: number;
    youtubeUrl: string;
    videoId?: string | null;
    sourceTitle?: string | null;
    sourceArtist?: string | null;
  }): Promise<SongVerifiedSourceRecord> {
    const res = await this.db.query(
      `INSERT INTO song_verified_sources (song_id, youtube_url, video_id, source_title, source_artist, verified_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (song_id) DO UPDATE SET
         youtube_url = EXCLUDED.youtube_url,
         video_id = EXCLUDED.video_id,
         source_title = EXCLUDED.source_title,
         source_artist = EXCLUDED.source_artist,
         verified_at = NOW()
       RETURNING *`,
      [
        params.songId,
        params.youtubeUrl,
        params.videoId ?? null,
        params.sourceTitle ?? null,
        params.sourceArtist ?? null,
      ],
    );
    const r = res.rows[0];
    return {
      songId: r.song_id,
      youtubeUrl: r.youtube_url,
      videoId: r.video_id ?? null,
      sourceTitle: r.source_title ?? null,
      sourceArtist: r.source_artist ?? null,
      verifiedAt: new Date(r.verified_at),
    };
  }

  async getSongVerifiedSource(songId: number): Promise<SongVerifiedSourceRecord | null> {
    const res = await this.db.query(
      'SELECT * FROM song_verified_sources WHERE song_id = $1 LIMIT 1',
      [songId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      songId: r.song_id,
      youtubeUrl: r.youtube_url,
      videoId: r.video_id ?? null,
      sourceTitle: r.source_title ?? null,
      sourceArtist: r.source_artist ?? null,
      verifiedAt: new Date(r.verified_at),
    };
  }

  async getRuntimePipelineSettings(): Promise<RuntimePipelineSettings> {
    const res = await this.db.query(
      `SELECT key, value FROM settings WHERE key IN ('downloader', 'lyricProviders')`,
    );
    const map = new Map<string, unknown>();
    for (const r of res.rows) {
      map.set(r.key, typeof r.value === 'string' ? JSON.parse(r.value) : r.value);
    }
    const dlParsed = DownloaderSettingsSchema.safeParse(map.get('downloader') ?? {});
    const rawLyr = map.get('lyricProviders') as
      | { providers?: LyricProviderId[]; leadInMs?: number }
      | undefined;

    return {
      downloader: dlParsed.success
        ? dlParsed.data
        : { ...DEFAULT_RUNTIME_PIPELINE_SETTINGS.downloader },
      lyricProviders: {
        providers: rawLyr?.providers?.length
          ? rawLyr.providers
          : [...DEFAULT_RUNTIME_PIPELINE_SETTINGS.lyricProviders.providers],
        leadInMs:
          typeof rawLyr?.leadInMs === 'number'
            ? rawLyr.leadInMs
            : DEFAULT_RUNTIME_PIPELINE_SETTINGS.lyricProviders.leadInMs,
      },
    };
  }

  private mapReplacementJob(r: any): ReplacementJobRecord {
    return {
      id: r.id,
      songId: r.song_id,
      type: r.type || 'replace_audio',
      youtubeUrl: r.youtube_url ?? null,
      reSeparateInstrumental: Boolean(r.re_separate_instrumental),
      refetchLyrics: Boolean(r.refetch_lyrics),
      status: r.status,
      progress: typeof r.progress === 'number' ? r.progress : 0,
      message: r.message ?? null,
      error: r.error ?? null,
      rollbackError: r.rollback_error ?? null,
      postCommitError: r.post_commit_error ?? null,
      createdAt: new Date(r.created_at),
      updatedAt: new Date(r.updated_at),
    };
  }

  private mapJob(r: any): DownloadJobRecord {
    return {
      id: r.id,
      userId: r.user_id,
      admissionKey: r.admission_key ?? null,
      libraryId: r.library_id,
      sourceUrlOrQuery: r.source_url_or_query,
      playlistId: r.playlist_id ?? null,
      playlistName: r.playlist_name ?? null,
      status: r.status,
      totalTracks: r.total_tracks,
      completedTracks: r.completed_tracks,
      failedTracks: r.failed_tracks,
      error: r.error,
      createdAt: new Date(r.created_at),
      updatedAt: new Date(r.updated_at),
    };
  }

  private mapTrack(r: any): DownloadTrackJobRecord {
    return {
      id: r.id,
      downloadJobId: r.download_job_id,
      title: r.title,
      artist: r.artist,
      album: r.album,
      duration: r.duration,
      spotifyUrl: r.spotify_url,
      youtubeUrl: r.youtube_url,
      artworkUrl: r.artwork_url,
      metadata:
        typeof r.metadata === 'string'
          ? JSON.parse(r.metadata)
          : r.metadata ?? null,
      status: r.status,
      songId: r.song_id,
      sessionId: r.session_id,
      queueItemId: r.queue_item_id,
      position: Number(r.position ?? 0),
      error: r.error,
      aggregateVersion: r.aggregate_version,
      createdAt: new Date(r.created_at),
      updatedAt: new Date(r.updated_at),
    };
  }
}
