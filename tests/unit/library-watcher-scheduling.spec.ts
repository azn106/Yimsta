import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryWatcher } from '../../apps/worker/src/library-watcher.js';

describe('library watcher scheduling', () => {
  let watcher: LibraryWatcher | undefined;
  let tempDir: string | undefined;

  afterEach(async () => {
    watcher?.stop();
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('scans initially, then only on file changes or periodic reconciliation', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-library-watcher-'));
    const scanLibrary = vi.fn(async () => undefined);
    watcher = new LibraryWatcher(
      { scanLibrary } as any,
      { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as any,
      10,
      1_000,
    );

    watcher.start(async () => [{ id: 1, path: tempDir! }] as any);
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(scanLibrary).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(scanLibrary).toHaveBeenCalledTimes(1);

    (watcher as any).pendingDirs.add(1);
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(scanLibrary).toHaveBeenCalledTimes(2);
  });
});
