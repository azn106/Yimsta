import fs from 'node:fs';
import path from 'node:path';
import type { YimstaLogger } from '@yimsta/config';
import { CatalogService, SUPPORTED_AUDIO_EXTENSIONS } from '@yimsta/domain';

export function isLyricsSidecarPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.lrc') || lower.endsWith('.elrc');
}

/**
 * Hybrid fs.watch + periodic reconciliation scanner for media libraries.
 */
export class LibraryWatcher {
  private readonly watchers = new Map<number, fs.FSWatcher>();
  private readonly watcherAttempts = new Set<number>();
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly pendingDirs = new Set<number>();
  private readonly scanningLibraries = new Set<number>();
  private lastFullReconcileAt = 0;

  constructor(
    private readonly catalog: CatalogService,
    private readonly logger: YimstaLogger,
    private readonly pollIntervalMs = 3_000,
    private readonly reconciliationIntervalMs = 60_000,
  ) {}

  start(libraryListProvider: () => Promise<Array<{ id: number; path: string }>>): void {
    const syncWatchers = async () => {
      const libs = await libraryListProvider();
      for (const lib of libs) {
        if (!this.watcherAttempts.has(lib.id) && fs.existsSync(lib.path)) {
          this.watcherAttempts.add(lib.id);
          try {
            const watcher = fs.watch(lib.path, { recursive: true }, (_ev, filename) => {
              if (!filename) return;
              const ext = path.extname(filename).toLowerCase();
              const lower = filename.toLowerCase();
              if (
                SUPPORTED_AUDIO_EXTENSIONS.has(ext) ||
                isLyricsSidecarPath(lower)
              ) {
                this.pendingDirs.add(lib.id);
              }
            });
            this.watchers.set(lib.id, watcher);
          } catch (err) {
            this.logger.warn({ libraryId: lib.id, err }, 'Failed recursive fs.watch; relying on periodic poll');
          }
          this.pendingDirs.add(lib.id);
        }
      }
    };

    void syncWatchers();
    this.pollTimer = setInterval(async () => {
      try {
        await syncWatchers();
        const libs = await libraryListProvider();
        const now = Date.now();
        const fullReconcileDue = now - this.lastFullReconcileAt >= this.reconciliationIntervalMs;
        if (fullReconcileDue) this.lastFullReconcileAt = now;

        for (const lib of libs) {
          const pending = this.pendingDirs.has(lib.id);
          if (!pending && !fullReconcileDue) continue;
          if (this.scanningLibraries.has(lib.id)) {
            this.pendingDirs.add(lib.id);
            continue;
          }

          this.pendingDirs.delete(lib.id);
          this.scanningLibraries.add(lib.id);
          try {
            await this.catalog.scanLibrary(lib.id);
          } finally {
            this.scanningLibraries.delete(lib.id);
          }
        }
      } catch (err) {
        this.logger.warn({ err }, 'Periodic library scan tick failed');
      }
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const w of this.watchers.values()) {
      try {
        w.close();
      } catch {}
    }
    this.watchers.clear();
    this.watcherAttempts.clear();
  }
}
