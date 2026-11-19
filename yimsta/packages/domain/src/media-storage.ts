import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type { MediaActivationJournalRecord, MediaAssetRecord } from '@yimsta/db';

export interface StageMediaInput {
  songId: number;
  variant: 'original' | 'instrumental';
  sourceFilePath: string;
  extension?: string;
  expectedSha256?: string;
  replacementJobId?: string;
  previousAudioPath?: string | null;
  deferPgCommit?: boolean;
}

export interface ActivatedMediaResult {
  asset: MediaAssetRecord;
  activePath: string;
  pointerPath: string;
  previousVersionPreserved: number | null;
  previousAssetId?: string | null;
  previousPointerContent?: string | null;
  journalId?: string | null;
  pgCommitted: boolean;
}

export interface ReconciliationSummary {
  removedStagingEntries: number;
  repairedPointers: number;
  markedFailedAssets: number;
  corruptedAssets: number;
  recoveredJournals: number;
  rollbackFailuresResolved: number;
}

export class MediaVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaVerificationError';
  }
}

export class StaleReplacementError extends Error {
  constructor(message = 'Stale replacement: a newer asset version has already been committed') {
    super(message);
    this.name = 'StaleReplacementError';
  }
}

export class MediaRollbackError extends Error {
  constructor(
    message: string,
    public readonly originalError?: string,
  ) {
    super(message);
    this.name = 'MediaRollbackError';
  }
}

async function fsyncDirectory(dirPath: string): Promise<void> {
  try {
    const handle = await fs.open(dirPath, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Some container filesystems (e.g. tmpfs) disallow directory fsync
  }
}

async function fsyncFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function computeFileDigestAndSize(
  filePath: string,
): Promise<{ sha256: string; byteSize: number }> {
  const stat = await fs.stat(filePath);
  const hash = crypto.createHash('sha256');
  const buf = await fs.readFile(filePath);
  hash.update(buf);
  return {
    sha256: hash.digest('hex'),
    byteSize: stat.size,
  };
}

export interface MediaAssetRepositoryPort {
  getNextAssetVersion(songId: number, variant: 'original' | 'instrumental'): Promise<number>;
  insertAsset(record: MediaAssetRecord): Promise<void>;
  recordActivationIntent?(params: {
    assetId: string;
    songId: number;
    variant: 'original' | 'instrumental';
    version: number;
    replacementJobId?: string;
    journal?: MediaActivationJournalRecord;
  }): Promise<void>;
  markJournalFsActivated?(journalId: string): Promise<void>;
  markAssetActivated(
    assetId: string,
    songId: number,
    variant: 'original' | 'instrumental',
    version: number,
    options?: { journalId?: string | null; expectedPreviousVersion?: number | null },
  ): Promise<void>;
  commitReplacementActivations?(params: {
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
  }): Promise<void>;
  deactivateAndRestoreAsset(params: {
    failedAssetId: string;
    songId: number;
    variant: 'original' | 'instrumental';
    restoreAssetId?: string | null;
    restoreSongActiveVersion?: number | null;
    journalId?: string | null;
    failureReason?: string | null;
  }): Promise<void>;
  markAssetFailed(assetId: string): Promise<void>;
  listAssetsBySong(songId: number): Promise<MediaAssetRecord[]>;
  listAllAssets(): Promise<MediaAssetRecord[]>;
  getJournal?(journalId: string): Promise<MediaActivationJournalRecord | null>;
  listJournals?(filter?: {
    songId?: number;
    replacementJobId?: string;
  }): Promise<MediaActivationJournalRecord[]>;
  updateJournal?(
    journalId: string,
    patch: Partial<Omit<MediaActivationJournalRecord, 'id' | 'songId' | 'createdAt'>>,
  ): Promise<void>;
  withRecoveryLock?<T>(fn: () => Promise<T>): Promise<T>;
  getSongPathsAndVersion?(songId: number): Promise<{
    mainAudioPath: string | null;
    instrumentalAudioPath: string | null;
    activeAssetVersion: number;
  } | null>;
  restoreSongPathsAndVersion?(
    songId: number,
    patch: {
      mainAudioPath?: string | null;
      instrumentalAudioPath?: string | null;
      activeAssetVersion?: number;
    },
  ): Promise<void>;
}

/**
 * Atomic, versioned media storage implementing:
 * - Isolated staging directory writes
 * - SHA-256 + byte-size verification before promotion
 * - Durable activation recovery journals
 * - PostgreSQL-authoritative commit & compensating rollback
 * - Idempotent, concurrency-safe startup reconciliation
 */
export class MediaAssetStorage {
  private reconciliationChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly mediaRoot: string,
    private readonly stagingRoot: string,
    private readonly repo: MediaAssetRepositoryPort,
  ) {}

  private getVariantRoot(songId: number, variant: 'original' | 'instrumental'): string {
    return path.join(this.mediaRoot, 'songs', String(songId), variant);
  }

  private getPointerPath(songId: number, variant: 'original' | 'instrumental'): string {
    return path.join(this.getVariantRoot(songId, variant), 'active.json');
  }

  private async writePointerAtomically(
    pointerPath: string,
    content: string,
    suffix: string,
  ): Promise<void> {
    await fs.mkdir(path.dirname(pointerPath), { recursive: true });
    const tmp = `${pointerPath}.${suffix}`;
    try {
      await fs.writeFile(tmp, content, 'utf8');
      await fsyncFile(tmp);
      await fs.rename(tmp, pointerPath);
      await fsyncDirectory(path.dirname(pointerPath));
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  private buildPointerPayload(asset: MediaAssetRecord): string {
    return JSON.stringify({
      assetId: asset.id,
      songId: asset.songId,
      variant: asset.variant,
      version: asset.version,
      sha256: asset.sha256,
      byteSize: asset.byteSize,
      relativePath: asset.relativePath,
      activatedAt: (asset.activatedAt ?? new Date()).toISOString(),
    });
  }

  async stageAndActivate(input: StageMediaInput): Promise<ActivatedMediaResult> {
    if (!fsSync.existsSync(input.sourceFilePath)) {
      throw new MediaVerificationError(`Source media missing: ${input.sourceFilePath}`);
    }

    const ext = (input.extension || path.extname(input.sourceFilePath) || '.mp3').replace(/^\./, '');
    const version = await this.repo.getNextAssetVersion(input.songId, input.variant);
    const assetId = `asset_${input.songId}_${input.variant}_v${version}_${crypto.randomUUID().slice(0, 8)}`;
    const journalId = `jrnl_${input.songId}_${input.variant}_v${version}_${crypto.randomUUID().slice(0, 8)}`;

    const stageDir = path.join(this.stagingRoot, assetId);
    await fs.mkdir(stageDir, { recursive: true });
    const stagedFile = path.join(stageDir, `audio.${ext}`);

    const versionDir = path.join(this.getVariantRoot(input.songId, input.variant), `v${version}`);
    const pointerPath = this.getPointerPath(input.songId, input.variant);
    const pointerTmp = `${pointerPath}.tmp-${assetId}`;

    let assetInserted = false;
    let journalCreated = false;
    let promotedFile: string | null = null;
    let pointerTmpWritten = false;
    let pointerSwapped = false;
    let pgCommitted = false;
    const previousPointerContent = fsSync.existsSync(pointerPath)
      ? await fs.readFile(pointerPath, 'utf8').catch(() => null)
      : null;

    try {
      await fs.copyFile(input.sourceFilePath, stagedFile);
      await fsyncFile(stagedFile);

      const { sha256, byteSize } = await computeFileDigestAndSize(stagedFile);
      if (byteSize <= 0) {
        throw new MediaVerificationError(`Staged media file is empty (${stagedFile})`);
      }
      if (input.expectedSha256 && input.expectedSha256 !== sha256) {
        throw new MediaVerificationError(
          `SHA-256 mismatch for ${assetId}: expected ${input.expectedSha256}, got ${sha256}`,
        );
      }

      const record: MediaAssetRecord = {
        id: assetId,
        songId: input.songId,
        variant: input.variant,
        version,
        relativePath: path.join('songs', String(input.songId), input.variant, `v${version}`, `audio.${ext}`),
        sha256,
        byteSize,
        state: 'staged',
        replacementJobId: input.replacementJobId ?? null,
        createdAt: new Date(),
        activatedAt: null,
      };
      await this.repo.insertAsset(record);
      assetInserted = true;

      // Promote to immutable version directory (preserving prior active versions)
      await fs.mkdir(versionDir, { recursive: true });
      const activeFilePath = path.join(versionDir, `audio.${ext}`);

      await fs.rename(stagedFile, activeFilePath);
      promotedFile = activeFilePath;
      await fsyncDirectory(versionDir);

      // Verify promoted file again before flipping active pointer
      const promotedCheck = await computeFileDigestAndSize(activeFilePath);
      if (promotedCheck.sha256 !== sha256 || promotedCheck.byteSize !== byteSize) {
        throw new MediaVerificationError(`Post-promotion verification failed for ${assetId}`);
      }

      const existingAssets = await this.repo.listAssetsBySong(input.songId);
      const prevActive = existingAssets
        .filter((a) => a.variant === input.variant && a.state === 'active' && a.version < version)
        .sort((a, b) => b.version - a.version)[0];

      const now = new Date();
      const journalRecord: MediaActivationJournalRecord = {
        id: journalId,
        songId: input.songId,
        replacementJobId: input.replacementJobId ?? null,
        variant: input.variant,
        previousAssetId: prevActive ? prevActive.id : null,
        previousVersion: prevActive ? prevActive.version : null,
        previousAudioPath: input.previousAudioPath ?? null,
        proposedAssetId: assetId,
        proposedVersion: version,
        fsActivated: false,
        pgCommitted: false,
        status: 'intent',
        recoveryRequired: true,
        recoveryCompleted: false,
        failureReason: null,
        rollbackError: null,
        postCommitError: null,
        createdAt: now,
        updatedAt: now,
      };

      // Record durable activation intent in repository BEFORE changing filesystem pointer
      if (this.repo.recordActivationIntent) {
        await this.repo.recordActivationIntent({
          assetId,
          songId: input.songId,
          variant: input.variant,
          version,
          replacementJobId: input.replacementJobId,
          journal: journalRecord,
        });
        journalCreated = true;
      }
      record.state = 'activating';

      await fs.writeFile(
        pointerTmp,
        JSON.stringify({
          assetId,
          songId: input.songId,
          variant: input.variant,
          version,
          sha256,
          byteSize,
          relativePath: record.relativePath,
          activatedAt: now.toISOString(),
        }),
        'utf8',
      );
      pointerTmpWritten = true;
      await fsyncFile(pointerTmp);
      await fs.rename(pointerTmp, pointerPath);
      pointerTmpWritten = false;
      pointerSwapped = true;
      await fsyncDirectory(path.dirname(pointerPath));

      if (this.repo.markJournalFsActivated && journalCreated) {
        await this.repo.markJournalFsActivated(journalId);
      }

      if (!input.deferPgCommit) {
        await this.repo.markAssetActivated(assetId, input.songId, input.variant, version, {
          journalId: journalCreated ? journalId : null,
        });
        pgCommitted = true;
        record.state = 'active';
        record.activatedAt = new Date();
        if (this.repo.updateJournal && journalCreated) {
          await this.repo
            .updateJournal(journalId, {
              pgCommitted: true,
              status: 'committed',
              recoveryRequired: false,
              recoveryCompleted: true,
            })
            .catch(() => {});
        }
      }

      return {
        asset: record,
        activePath: activeFilePath,
        pointerPath,
        previousVersionPreserved: prevActive ? prevActive.version : null,
        previousAssetId: prevActive ? prevActive.id : null,
        previousPointerContent,
        journalId: journalCreated ? journalId : null,
        pgCommitted,
      };
    } catch (err) {
      // CRITICAL: Once PostgreSQL has committed the new active asset, NEVER mark it failed,
      // NEVER restore the old filesystem pointer, and NEVER delete the promoted file.
      if (pgCommitted) {
        if (this.repo.updateJournal && journalCreated) {
          await this.repo
            .updateJournal(journalId, {
              pgCommitted: true,
              postCommitError: err instanceof Error ? err.message : String(err),
            })
            .catch(() => {});
        }
        throw err;
      }

      const failureMsg = err instanceof Error ? err.message : String(err);
      if (pointerTmpWritten) {
        await fs.rm(pointerTmp, { force: true }).catch(() => {});
      }
      let fsRollbackErr: string | null = null;
      if (pointerSwapped) {
        try {
          if (previousPointerContent !== null) {
            await this.writePointerAtomically(
              pointerPath,
              previousPointerContent,
              `rollback-${assetId}`,
            );
          } else {
            await fs.rm(pointerPath, { force: true });
          }
        } catch (rbFsErr) {
          fsRollbackErr = rbFsErr instanceof Error ? rbFsErr.message : String(rbFsErr);
        }
      }
      if (!fsRollbackErr && promotedFile) {
        await fs.rm(promotedFile, { force: true }).catch(() => {});
        await fs.rmdir(versionDir).catch(() => {});
      }
      if (assetInserted) {
        await this.repo.markAssetFailed(assetId).catch(() => {});
      }
      if (this.repo.updateJournal && journalCreated) {
        await this.repo
          .updateJournal(journalId, {
            status: fsRollbackErr ? 'rollback_failed' : 'rolled_back',
            recoveryRequired: Boolean(fsRollbackErr),
            recoveryCompleted: !fsRollbackErr,
            failureReason: failureMsg,
            rollbackError: fsRollbackErr,
          })
          .catch(() => {});
      }
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Atomically commits one or more deferred staged activations in PostgreSQL,
   * marking assets active, updating song paths/version, and closing recovery journals.
   */
  async commitActivation(params: {
    songId: number;
    activations: ActivatedMediaResult[];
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
    if (params.activations.length === 0) return;

    if (this.repo.commitReplacementActivations) {
      await this.repo.commitReplacementActivations({
        songId: params.songId,
        activations: params.activations.map((a) => ({
          assetId: a.asset.id,
          variant: a.asset.variant,
          version: a.asset.version,
          journalId: a.journalId ?? null,
        })),
        expectedPreviousVersion: params.expectedPreviousVersion,
        songUpdate: params.songUpdate,
      });
    } else {
      for (const a of params.activations) {
        await this.repo.markAssetActivated(
          a.asset.id,
          a.asset.songId,
          a.asset.variant,
          a.asset.version,
          {
            journalId: a.journalId ?? null,
            expectedPreviousVersion: params.expectedPreviousVersion,
          },
        );
      }
    }

    const now = new Date();
    for (const a of params.activations) {
      a.pgCommitted = true;
      a.asset.state = 'active';
      a.asset.activatedAt = now;
    }
  }

  /**
   * Compensating rollback after stageAndActivate() succeeds when a downstream pre-commit step fails.
   * Order of safety:
   * 1. Check authoritative PostgreSQL state — refuse to revert already-committed replacement assets,
   *    and never overwrite a newer committed asset with a stale pointer.
   * 2. Restore PostgreSQL state FIRST (mark failed + restore prior active asset & version).
   *    If PostgreSQL restoration fails, do NOT revert the filesystem pointer or delete files.
   * 3. Restore active.json pointer atomically.
   * 4. Only after both PostgreSQL and filesystem pointer agree, remove the failed proposed file.
   */
  async rollbackActivation(
    activation: ActivatedMediaResult,
    options?: {
      previousSongActiveVersion?: number | null;
      failureReason?: string | null;
      allowCatalogPreCommitRevert?: boolean;
    },
  ): Promise<void> {
    const pointerPath = activation.pointerPath;
    const prevPointer = activation.previousPointerContent ?? null;
    const journalId = activation.journalId ?? null;
    const failureReason = options?.failureReason ?? null;

    if (activation.pgCommitted && !options?.allowCatalogPreCommitRevert) {
      throw new MediaRollbackError(
        `Refusing to roll back already-committed asset ${activation.asset.id}`,
        failureReason ?? undefined,
      );
    }

    // Inspect authoritative DB state before mutating filesystem
    const songAssets = await this.repo.listAssetsBySong(activation.asset.songId);
    const activeInDb = songAssets
      .filter((a) => a.variant === activation.asset.variant && a.state === 'active')
      .sort((a, b) => b.version - a.version)[0];

    if (journalId && this.repo.getJournal) {
      const journal = await this.repo.getJournal(journalId);
      if (journal?.pgCommitted && !options?.allowCatalogPreCommitRevert) {
        throw new MediaRollbackError(
          `Refusing to roll back journal-committed asset ${activation.asset.id}`,
          failureReason ?? undefined,
        );
      }
    }

    // Stale replacement guard: if a newer version than this replacement's baseline is already active in DB,
    // fail only the stale proposed asset and align active.json with the newer committed asset.
    if (
      activeInDb &&
      activeInDb.id !== activation.asset.id &&
      activeInDb.version > (activation.previousVersionPreserved ?? 0)
    ) {
      await this.repo.markAssetFailed(activation.asset.id);
      await this.writePointerAtomically(
        pointerPath,
        this.buildPointerPayload(activeInDb),
        `align-${activeInDb.id}`,
      );
      if (
        activation.asset.relativePath !== activeInDb.relativePath &&
        fsSync.existsSync(activation.activePath)
      ) {
        await fs.rm(activation.activePath, { force: true }).catch(() => {});
        await fs.rmdir(path.dirname(activation.activePath)).catch(() => {});
      }
      if (journalId && this.repo.updateJournal) {
        await this.repo.updateJournal(journalId, {
          status: 'rolled_back',
          recoveryRequired: false,
          recoveryCompleted: true,
          failureReason,
          rollbackError: null,
        });
      }
      return;
    }

    if (journalId && this.repo.updateJournal) {
      await this.repo
        .updateJournal(journalId, {
          status: 'rollback_required',
          recoveryRequired: true,
          recoveryCompleted: false,
          failureReason,
        })
        .catch(() => {});
    }

    // Step 1: PostgreSQL FIRST — restore prior active asset & mark proposed asset failed
    try {
      await this.repo.deactivateAndRestoreAsset({
        failedAssetId: activation.asset.id,
        songId: activation.asset.songId,
        variant: activation.asset.variant,
        restoreAssetId: activation.previousAssetId ?? null,
        restoreSongActiveVersion: options?.previousSongActiveVersion ?? null,
        journalId,
        failureReason,
      });
    } catch (pgErr) {
      const msg = pgErr instanceof Error ? pgErr.message : String(pgErr);
      if (journalId && this.repo.updateJournal) {
        await this.repo
          .updateJournal(journalId, {
            status: 'rollback_failed',
            recoveryRequired: true,
            recoveryCompleted: false,
            failureReason,
            rollbackError: msg,
          })
          .catch(() => {});
      }
      throw new MediaRollbackError(
        `PostgreSQL rollback failed for ${activation.asset.id}: ${msg}`,
        failureReason ?? undefined,
      );
    }

    // Step 2: Filesystem pointer SECOND (only after PG restoration succeeded)
    try {
      if (prevPointer !== null) {
        await this.writePointerAtomically(
          pointerPath,
          prevPointer,
          `rollback-${activation.asset.id}`,
        );
      } else {
        await fs.rm(pointerPath, { force: true });
      }
    } catch (fsErr) {
      const msg = fsErr instanceof Error ? fsErr.message : String(fsErr);
      if (journalId && this.repo.updateJournal) {
        await this.repo
          .updateJournal(journalId, {
            status: 'rollback_failed',
            recoveryRequired: true,
            recoveryCompleted: false,
            failureReason,
            rollbackError: msg,
          })
          .catch(() => {});
      }
      throw new MediaRollbackError(
        `Filesystem pointer rollback failed for ${activation.asset.id}: ${msg}`,
        failureReason ?? undefined,
      );
    }

    // Step 3: Remove unreferenced failed asset file ONLY AFTER both DB and FS pointer agree
    let prevRelativePath: string | null = null;
    if (prevPointer) {
      try {
        prevRelativePath = JSON.parse(prevPointer)?.relativePath ?? null;
      } catch {
        prevRelativePath = null;
      }
    }
    if (
      activation.asset.relativePath !== prevRelativePath &&
      fsSync.existsSync(activation.activePath)
    ) {
      await fs.rm(activation.activePath, { force: true }).catch(() => {});
      await fs.rmdir(path.dirname(activation.activePath)).catch(() => {});
    }

    if (journalId && this.repo.updateJournal) {
      await this.repo
        .updateJournal(journalId, {
          status: 'rolled_back',
          recoveryRequired: false,
          recoveryCompleted: true,
          failureReason,
          rollbackError: null,
        })
        .catch(() => {});
    }
  }

  /**
   * Resolves the currently active audio file path for a song/variant.
   */
  resolveActivePath(songId: number, variant: 'original' | 'instrumental'): string | null {
    const pointerPath = this.getPointerPath(songId, variant);
    if (!fsSync.existsSync(pointerPath)) return null;
    try {
      const parsed = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
      if (parsed?.relativePath) {
        const candidate = path.resolve(this.mediaRoot, parsed.relativePath);
        if (fsSync.existsSync(candidate)) return candidate;
      }
    } catch {}
    return null;
  }

  /**
   * Inspects durable activation journals associated with a replacement job.
   */
  async getReplacementJobRecoveryState(replacementJobId: string): Promise<{
    hasJournals: boolean;
    allPgCommitted: boolean;
    anyRollbackFailed: boolean;
    unresolvedErrors: string[];
  }> {
    if (!this.repo.listJournals) {
      return {
        hasJournals: false,
        allPgCommitted: false,
        anyRollbackFailed: false,
        unresolvedErrors: [],
      };
    }
    const journals = await this.repo.listJournals({ replacementJobId });
    if (journals.length === 0) {
      return {
        hasJournals: false,
        allPgCommitted: false,
        anyRollbackFailed: false,
        unresolvedErrors: [],
      };
    }
    const allPgCommitted = journals.every((j) => j.pgCommitted);
    const anyRollbackFailed = journals.some((j) => j.status === 'rollback_failed');
    const unresolvedErrors = journals
      .filter((j) => j.rollbackError)
      .map((j) => j.rollbackError as string);
    return {
      hasJournals: true,
      allPgCommitted,
      anyRollbackFailed,
      unresolvedErrors,
    };
  }

  /**
   * Returns true if any activation journal still requires recovery.
   */
  async hasUnresolvedJournals(): Promise<boolean> {
    if (!this.repo.listJournals) return false;
    const journals = await this.repo.listJournals();
    return journals.some(
      (j) =>
        j.recoveryRequired &&
        !j.recoveryCompleted &&
        j.status !== 'committed' &&
        j.status !== 'rolled_back' &&
        j.status !== 'recovered',
    );
  }

  /**
   * Records a non-fatal post-commit error across all journals for a replacement job.
   */
  async markJournalsPostCommitError(
    replacementJobId: string,
    postCommitError: string,
  ): Promise<void> {
    if (!this.repo.listJournals || !this.repo.updateJournal) return;
    const journals = await this.repo.listJournals({ replacementJobId });
    for (const j of journals) {
      await this.repo.updateJournal(j.id, { postCommitError });
    }
  }

  /**
   * Idempotent, concurrency-safe startup reconciliation:
   * 1. Serializes concurrent recovery callers (via repo advisory lock + in-process chain).
   * 2. Cleans abandoned staging directories and temporary pointer files.
   * 3. Reconciles unresolved media_activation_journals against authoritative PostgreSQL active state:
   *    - If PG committed: ensures FS pointer matches committed asset & marks journal recovered.
   *    - If PG did not commit: restores songs/FS pointer to committed asset, fails proposed asset,
   *      cleans unreferenced proposed file only after prior asset + pointer are verified, marks journal recovered.
   * 4. Verifies active asset checksums & byte sizes; repairs stale/missing pointers or quarantines corrupted files.
   */
  async reconcileOnStartup(): Promise<ReconciliationSummary> {
    const runTask = async (): Promise<ReconciliationSummary> => {
      if (this.repo.withRecoveryLock) {
        return this.repo.withRecoveryLock(() => this.runReconciliationPass());
      }
      return this.runReconciliationPass();
    };

    const resultPromise = this.reconciliationChain.catch(() => {}).then(runTask);
    this.reconciliationChain = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  private async runReconciliationPass(): Promise<ReconciliationSummary> {
    let removedStagingEntries = 0;
    let repairedPointers = 0;
    let markedFailedAssets = 0;
    let corruptedAssets = 0;
    let recoveredJournals = 0;
    let rollbackFailuresResolved = 0;

    if (fsSync.existsSync(this.stagingRoot)) {
      const entries = await fs.readdir(this.stagingRoot);
      for (const entry of entries) {
        await fs.rm(path.join(this.stagingRoot, entry), { recursive: true, force: true });
        removedStagingEntries++;
      }
    }

    const allAssets = await this.repo.listAllAssets();
    const allJournals = this.repo.listJournals ? await this.repo.listJournals() : [];
    const cleanedDirs = new Set<string>();
    const quarantineRoot = path.join(this.mediaRoot, 'quarantine');

    const cleanVariantTempFiles = async (songId: number, variant: 'original' | 'instrumental') => {
      const variantRoot = this.getVariantRoot(songId, variant);
      if (!cleanedDirs.has(variantRoot) && fsSync.existsSync(variantRoot)) {
        cleanedDirs.add(variantRoot);
        const files = await fs.readdir(variantRoot);
        for (const f of files) {
          if (
            f.startsWith('active.json.tmp-') ||
            f.startsWith('active.json.repair-') ||
            f.startsWith('active.json.rollback-') ||
            f.startsWith('active.json.align-')
          ) {
            await fs.rm(path.join(variantRoot, f), { force: true });
            removedStagingEntries++;
          }
        }
      }
    };

    const clearBrokenPointer = async (
      pointerPath: string,
      matchAssetId?: string,
      matchRelativePath?: string,
    ) => {
      if (!fsSync.existsSync(pointerPath)) return;
      try {
        const ptr = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
        if (
          !ptr ||
          (matchAssetId && ptr.assetId === matchAssetId) ||
          (matchRelativePath && ptr.relativePath === matchRelativePath)
        ) {
          await fs.rm(pointerPath, { force: true });
        }
      } catch {
        await fs.rm(pointerPath, { force: true });
      }
    };

    // Group assets and journals by (songId, variant)
    const keys = new Set<string>();
    for (const a of allAssets) keys.add(`${a.songId}:${a.variant}`);
    for (const j of allJournals) keys.add(`${j.songId}:${j.variant}`);

    for (const key of keys) {
      const [songIdStr, variantRaw] = key.split(':');
      const songId = Number(songIdStr);
      const variant = variantRaw as 'original' | 'instrumental';

      await cleanVariantTempFiles(songId, variant);

      const assetsForVariant = allAssets
        .filter((a) => a.songId === songId && a.variant === variant)
        .sort((a, b) => a.version - b.version);

      const journalsForVariant = allJournals
        .filter((j) => j.songId === songId && j.variant === variant)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

      // Authoritative committed asset from PostgreSQL
      let authoritativeActive: MediaAssetRecord | undefined = assetsForVariant
        .filter((a) => a.state === 'active')
        .sort((a, b) => b.version - a.version)[0];

      const pointerPath = this.getPointerPath(songId, variant);

      // Step 1: Verify authoritative active asset integrity BEFORE resolving journals/cleaning files
      let authoritativeValidOnDisk = false;
      if (authoritativeActive) {
        const fullPath = path.resolve(this.mediaRoot, authoritativeActive.relativePath);
        if (!fsSync.existsSync(fullPath)) {
          await this.repo.markAssetFailed(authoritativeActive.id);
          markedFailedAssets++;
          await clearBrokenPointer(
            pointerPath,
            authoritativeActive.id,
            authoritativeActive.relativePath,
          );
          authoritativeActive = undefined;
        } else {
          const check = await computeFileDigestAndSize(fullPath);
          if (
            check.sha256 !== authoritativeActive.sha256 ||
            check.byteSize !== authoritativeActive.byteSize
          ) {
            await this.repo.markAssetFailed(authoritativeActive.id);
            markedFailedAssets++;
            corruptedAssets++;
            await fs.mkdir(quarantineRoot, { recursive: true });
            const quarantinePath = path.join(
              quarantineRoot,
              `${authoritativeActive.id}-${path.basename(fullPath)}`,
            );
            await fs.rename(fullPath, quarantinePath).catch(async () => {
              await fs.copyFile(fullPath, quarantinePath).catch(() => {});
              await fs.rm(fullPath, { force: true }).catch(() => {});
            });
            await clearBrokenPointer(
              pointerPath,
              authoritativeActive.id,
              authoritativeActive.relativePath,
            );
            authoritativeActive = undefined;
          } else {
            authoritativeValidOnDisk = true;
          }
        }
      }

      // Step 2: Reconcile unresolved journals deterministically
      for (const journal of journalsForVariant) {
        const isUnresolved =
          !journal.recoveryCompleted ||
          journal.recoveryRequired ||
          journal.status === 'intent' ||
          journal.status === 'fs_activated' ||
          journal.status === 'pg_committed' ||
          journal.status === 'rollback_required' ||
          journal.status === 'rollback_failed';

        if (!isUnresolved) continue;

        const wasRollbackFailure = journal.status === 'rollback_failed';
        const proposedAsset = assetsForVariant.find((a) => a.id === journal.proposedAssetId);
        const pgCommittedForJournal =
          journal.pgCommitted ||
          (Boolean(authoritativeActive) && authoritativeActive!.id === journal.proposedAssetId);

        if (pgCommittedForJournal) {
          // PostgreSQL committed the proposed asset: make filesystem agree with committed PG asset
          if (authoritativeActive && authoritativeValidOnDisk) {
            let pointerMatches = false;
            if (fsSync.existsSync(pointerPath)) {
              try {
                const ptr = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
                pointerMatches =
                  ptr.assetId === authoritativeActive.id &&
                  ptr.version === authoritativeActive.version &&
                  ptr.sha256 === authoritativeActive.sha256;
              } catch {
                pointerMatches = false;
              }
            }
            if (!pointerMatches) {
              await this.writePointerAtomically(
                pointerPath,
                this.buildPointerPayload(authoritativeActive),
                `repair-${Date.now()}`,
              );
              repairedPointers++;
            }
            if (this.repo.updateJournal) {
              await this.repo.updateJournal(journal.id, {
                fsActivated: true,
                pgCommitted: true,
                status: 'recovered',
                recoveryRequired: false,
                recoveryCompleted: true,
                rollbackError: null,
              });
            }
            recoveredJournals++;
          }
        } else {
          // PostgreSQL did NOT commit the proposed asset (pre-commit crash or rollback failure):
          // Fail the proposed asset, restore songs path/version if partially written, restore FS pointer to authoritative PG asset,
          // and remove un-committed proposed file ONLY AFTER pointer/previous valid media is verified.
          if (
            proposedAsset &&
            (proposedAsset.state === 'staged' || proposedAsset.state === 'activating')
          ) {
            await this.repo.markAssetFailed(proposedAsset.id);
            markedFailedAssets++;
          }

          if (authoritativeActive && authoritativeValidOnDisk) {
            // Restore songs table path/version if a crash occurred between catalog update and asset commit
            if (this.repo.getSongPathsAndVersion && this.repo.restoreSongPathsAndVersion) {
              const songRow = await this.repo.getSongPathsAndVersion(songId);
              if (songRow) {
                const patch: {
                  mainAudioPath?: string | null;
                  instrumentalAudioPath?: string | null;
                  activeAssetVersion?: number;
                } = {};
                if (
                  variant === 'original' &&
                  journal.previousAudioPath &&
                  songRow.mainAudioPath !== journal.previousAudioPath
                ) {
                  patch.mainAudioPath = journal.previousAudioPath;
                }
                if (
                  variant === 'instrumental' &&
                  journal.previousAudioPath &&
                  songRow.instrumentalAudioPath !== journal.previousAudioPath
                ) {
                  patch.instrumentalAudioPath = journal.previousAudioPath;
                }
                if (
                  journal.previousVersion !== null &&
                  journal.previousVersion === authoritativeActive.version &&
                  songRow.activeAssetVersion !== authoritativeActive.version
                ) {
                  patch.activeAssetVersion = authoritativeActive.version;
                }
                if (Object.keys(patch).length > 0) {
                  await this.repo.restoreSongPathsAndVersion(songId, patch);
                }
              }
            }

            // Ensure FS pointer points to authoritative committed asset BEFORE touching proposed file
            let pointerMatches = false;
            if (fsSync.existsSync(pointerPath)) {
              try {
                const ptr = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
                pointerMatches =
                  ptr.assetId === authoritativeActive.id &&
                  ptr.version === authoritativeActive.version &&
                  ptr.sha256 === authoritativeActive.sha256;
              } catch {
                pointerMatches = false;
              }
            }
            if (!pointerMatches) {
              await this.writePointerAtomically(
                pointerPath,
                this.buildPointerPayload(authoritativeActive),
                `repair-${Date.now()}`,
              );
              repairedPointers++;
            }
          } else if (!authoritativeActive && proposedAsset) {
            await clearBrokenPointer(
              pointerPath,
              proposedAsset.id,
              proposedAsset.relativePath,
            );
          }

          // Only clean up proposed file if it is NOT the authoritative active asset
          if (
            proposedAsset &&
            (!authoritativeActive || proposedAsset.relativePath !== authoritativeActive.relativePath)
          ) {
            const proposedFullPath = path.resolve(this.mediaRoot, proposedAsset.relativePath);
            if (fsSync.existsSync(proposedFullPath)) {
              await fs.rm(proposedFullPath, { force: true }).catch(() => {});
              await fs.rmdir(path.dirname(proposedFullPath)).catch(() => {});
            }
          }

          if (this.repo.updateJournal) {
            await this.repo.updateJournal(journal.id, {
              status: 'recovered',
              recoveryRequired: false,
              recoveryCompleted: true,
              rollbackError: null,
            });
          }
          recoveredJournals++;
          if (wasRollbackFailure) {
            rollbackFailuresResolved++;
          }
        }
      }

      // Step 3: Ensure any remaining stranded staged/activating assets (without journals) are failed cleanly
      for (const asset of assetsForVariant) {
        if (asset.state === 'staged' || asset.state === 'activating') {
          await this.repo.markAssetFailed(asset.id);
          markedFailedAssets++;
          await clearBrokenPointer(pointerPath, asset.id, asset.relativePath);
        }
      }

      // Step 4: Final pointer verification for authoritative active asset (covers non-journal repairs too)
      if (authoritativeActive && authoritativeValidOnDisk) {
        let pointerNeedsRepair = !fsSync.existsSync(pointerPath);
        if (!pointerNeedsRepair) {
          try {
            const ptr = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
            if (
              ptr.assetId !== authoritativeActive.id ||
              ptr.version !== authoritativeActive.version ||
              ptr.sha256 !== authoritativeActive.sha256
            ) {
              pointerNeedsRepair = true;
            }
          } catch {
            pointerNeedsRepair = true;
          }
        }

        if (pointerNeedsRepair) {
          await this.writePointerAtomically(
            pointerPath,
            this.buildPointerPayload(authoritativeActive),
            `repair-${Date.now()}`,
          );
          repairedPointers++;
        }
      }
    }

    return {
      removedStagingEntries,
      repairedPointers,
      markedFailedAssets,
      corruptedAssets,
      recoveredJournals,
      rollbackFailuresResolved,
    };
  }
}
