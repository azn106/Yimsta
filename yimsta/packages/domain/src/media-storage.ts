import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type { MediaAssetRecord } from '@yimsta/db';

export interface StageMediaInput {
  songId: number;
  variant: 'original' | 'instrumental';
  sourceFilePath: string;
  extension?: string;
  expectedSha256?: string;
  replacementJobId?: string;
}

export interface ActivatedMediaResult {
  asset: MediaAssetRecord;
  activePath: string;
  pointerPath: string;
  previousVersionPreserved: number | null;
  previousAssetId?: string | null;
  previousPointerContent?: string | null;
}

export interface ReconciliationSummary {
  removedStagingEntries: number;
  repairedPointers: number;
  markedFailedAssets: number;
  corruptedAssets: number;
}

export class MediaVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaVerificationError';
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
  }): Promise<void>;
  markAssetActivated(
    assetId: string,
    songId: number,
    variant: 'original' | 'instrumental',
    version: number,
  ): Promise<void>;
  deactivateAndRestoreAsset(params: {
    failedAssetId: string;
    songId: number;
    variant: 'original' | 'instrumental';
    restoreAssetId?: string | null;
    restoreSongActiveVersion?: number | null;
  }): Promise<void>;
  markAssetFailed(assetId: string): Promise<void>;
  listAssetsBySong(songId: number): Promise<MediaAssetRecord[]>;
  listAllAssets(): Promise<MediaAssetRecord[]>;
}

/**
 * Atomic, versioned media storage implementing:
 * - Isolated staging directory writes
 * - SHA-256 + byte-size verification before promotion
 * - File + parent directory fsync where supported
 * - Immutable version directories (v1, v2, ...) preserving prior active version
 * - Atomic pointer swap & crash rollback
 * - Idempotent startup reconciliation
 */
export class MediaAssetStorage {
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

  async stageAndActivate(input: StageMediaInput): Promise<ActivatedMediaResult> {
    if (!fsSync.existsSync(input.sourceFilePath)) {
      throw new MediaVerificationError(`Source media missing: ${input.sourceFilePath}`);
    }

    const ext = (input.extension || path.extname(input.sourceFilePath) || '.mp3').replace(/^\./, '');
    const version = await this.repo.getNextAssetVersion(input.songId, input.variant);
    const assetId = `asset_${input.songId}_${input.variant}_v${version}_${crypto.randomUUID().slice(0, 8)}`;

    const stageDir = path.join(this.stagingRoot, assetId);
    await fs.mkdir(stageDir, { recursive: true });
    const stagedFile = path.join(stageDir, `audio.${ext}`);

    const versionDir = path.join(this.getVariantRoot(input.songId, input.variant), `v${version}`);
    const pointerPath = this.getPointerPath(input.songId, input.variant);
    const pointerTmp = `${pointerPath}.tmp-${assetId}`;

    let assetInserted = false;
    let promotedFile: string | null = null;
    let pointerTmpWritten = false;
    let pointerSwapped = false;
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

      // Record activation intent in repository before changing filesystem pointer
      if (this.repo.recordActivationIntent) {
        await this.repo.recordActivationIntent({
          assetId,
          songId: input.songId,
          variant: input.variant,
          version,
          replacementJobId: input.replacementJobId,
        });
      }

      // Write pointer temp + fsync + atomic rename
      const existingAssets = await this.repo.listAssetsBySong(input.songId);
      const prevActive = existingAssets.find(
        (a) => a.variant === input.variant && a.state === 'active' && a.version < version,
      );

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
          activatedAt: new Date().toISOString(),
        }),
        'utf8',
      );
      pointerTmpWritten = true;
      await fsyncFile(pointerTmp);
      await fs.rename(pointerTmp, pointerPath);
      pointerTmpWritten = false;
      pointerSwapped = true;
      await fsyncDirectory(path.dirname(pointerPath));

      await this.repo.markAssetActivated(assetId, input.songId, input.variant, version);
      record.state = 'active';
      record.activatedAt = new Date();

      return {
        asset: record,
        activePath: activeFilePath,
        pointerPath,
        previousVersionPreserved: prevActive ? prevActive.version : null,
        previousAssetId: prevActive ? prevActive.id : null,
        previousPointerContent,
      };
    } catch (err) {
      if (pointerTmpWritten) {
        await fs.rm(pointerTmp, { force: true }).catch(() => {});
      }
      if (pointerSwapped) {
        if (previousPointerContent !== null) {
          await fs.writeFile(pointerPath, previousPointerContent, 'utf8').catch(() => {});
        } else {
          await fs.rm(pointerPath, { force: true }).catch(() => {});
        }
      }
      if (promotedFile) {
        await fs.rm(promotedFile, { force: true }).catch(() => {});
        await fs.rmdir(versionDir).catch(() => {});
      }
      if (assetInserted) {
        await this.repo.markAssetFailed(assetId).catch(() => {});
      }
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Compensating rollback after stageAndActivate() succeeds when a downstream step
   * (e.g., library install or catalogue update) fails.
   * Restores any previous active.json pointer and prior active asset without deleting
   * any previously valid asset version.
   */
  async rollbackActivation(
    activation: ActivatedMediaResult,
    options?: { previousSongActiveVersion?: number | null },
  ): Promise<void> {
    const pointerPath = activation.pointerPath;
    const prevPointer = activation.previousPointerContent ?? null;

    if (prevPointer !== null) {
      await fs.mkdir(path.dirname(pointerPath), { recursive: true });
      const pointerTmp = `${pointerPath}.rollback-${activation.asset.id}`;
      await fs.writeFile(pointerTmp, prevPointer, 'utf8');
      await fsyncFile(pointerTmp);
      await fs.rename(pointerTmp, pointerPath);
      await fsyncDirectory(path.dirname(pointerPath));
    } else {
      await fs.rm(pointerPath, { force: true });
    }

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

    await this.repo.deactivateAndRestoreAsset({
      failedAssetId: activation.asset.id,
      songId: activation.asset.songId,
      variant: activation.asset.variant,
      restoreAssetId: activation.previousAssetId ?? null,
      restoreSongActiveVersion: options?.previousSongActiveVersion ?? null,
    });
  }

  /**
   * Resolves the currently active audio file path for a song/variant, falling back to
   * direct path if imported externally outside the versioned media tree.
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
   * Idempotent startup reconciliation:
   * 1. Cleans abandoned staging directories and *.tmp-* pointer artifacts.
   * 2. Verifies active records match pointer files; repairs missing/stale pointers from
   *    verified active DB records, or marks corrupt/missing active assets failed.
   */
  async reconcileOnStartup(): Promise<ReconciliationSummary> {
    let removedStagingEntries = 0;
    let repairedPointers = 0;
    let markedFailedAssets = 0;
    let corruptedAssets = 0;

    if (fsSync.existsSync(this.stagingRoot)) {
      const entries = await fs.readdir(this.stagingRoot);
      for (const entry of entries) {
        await fs.rm(path.join(this.stagingRoot, entry), { recursive: true, force: true });
        removedStagingEntries++;
      }
    }

    const allAssets = await this.repo.listAllAssets();
    const cleanedDirs = new Set<string>();
    const quarantineRoot = path.join(this.mediaRoot, 'quarantine');

    const clearBrokenPointer = async (pointerPath: string, asset: MediaAssetRecord) => {
      if (!fsSync.existsSync(pointerPath)) return;
      try {
        const ptr = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
        if (!ptr || ptr.assetId === asset.id || ptr.relativePath === asset.relativePath) {
          await fs.rm(pointerPath, { force: true });
        }
      } catch {
        await fs.rm(pointerPath, { force: true });
      }
    };

    for (const asset of allAssets) {
      const variantRoot = this.getVariantRoot(asset.songId, asset.variant);
      if (!cleanedDirs.has(variantRoot) && fsSync.existsSync(variantRoot)) {
        cleanedDirs.add(variantRoot);
        const files = await fs.readdir(variantRoot);
        for (const f of files) {
          if (f.startsWith('active.json.tmp-') || f.startsWith('active.json.repair-')) {
            await fs.rm(path.join(variantRoot, f), { force: true });
            removedStagingEntries++;
          }
        }
      }

      if (asset.state === 'staged' || asset.state === 'activating') {
        await this.repo.markAssetFailed(asset.id);
        markedFailedAssets++;
        const pointerPath = this.getPointerPath(asset.songId, asset.variant);
        await clearBrokenPointer(pointerPath, asset);
        continue;
      }

      if (asset.state === 'active') {
        const fullPath = path.resolve(this.mediaRoot, asset.relativePath);
        const pointerPath = this.getPointerPath(asset.songId, asset.variant);
        if (!fsSync.existsSync(fullPath)) {
          await this.repo.markAssetFailed(asset.id);
          markedFailedAssets++;
          await clearBrokenPointer(pointerPath, asset);
          continue;
        }
        const check = await computeFileDigestAndSize(fullPath);
        if (check.sha256 !== asset.sha256 || check.byteSize !== asset.byteSize) {
          await this.repo.markAssetFailed(asset.id);
          markedFailedAssets++;
          corruptedAssets++;
          await fs.mkdir(quarantineRoot, { recursive: true });
          const quarantinePath = path.join(quarantineRoot, `${asset.id}-${path.basename(fullPath)}`);
          await fs.rename(fullPath, quarantinePath).catch(async () => {
            await fs.copyFile(fullPath, quarantinePath).catch(() => {});
            await fs.rm(fullPath, { force: true }).catch(() => {});
          });
          await clearBrokenPointer(pointerPath, asset);
          continue;
        }

        let pointerNeedsRepair = !fsSync.existsSync(pointerPath);
        if (!pointerNeedsRepair) {
          try {
            const ptr = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
            if (ptr.assetId !== asset.id || ptr.version !== asset.version) {
              pointerNeedsRepair = true;
            }
          } catch {
            pointerNeedsRepair = true;
          }
        }

        if (pointerNeedsRepair) {
          await fs.mkdir(path.dirname(pointerPath), { recursive: true });
          const tmp = `${pointerPath}.repair-${Date.now()}`;
          await fs.writeFile(
            tmp,
            JSON.stringify({
              assetId: asset.id,
              songId: asset.songId,
              variant: asset.variant,
              version: asset.version,
              sha256: asset.sha256,
              byteSize: asset.byteSize,
              relativePath: asset.relativePath,
              activatedAt: (asset.activatedAt ?? new Date()).toISOString(),
            }),
            'utf8',
          );
          await fsyncFile(tmp);
          await fs.rename(tmp, pointerPath);
          await fsyncDirectory(path.dirname(pointerPath));
          repairedPointers++;
        }
      }
    }

    return { removedStagingEntries, repairedPointers, markedFailedAssets, corruptedAssets };
  }
}
