import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GPU_SEPARATION_LOCK_KEY, withGlobalGpuLock } from '../../apps/worker/src/gpu-lock.js';

describe('withGlobalGpuLock', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renews the lease while the protected operation is still running', async () => {
    vi.useFakeTimers();
    const redis = {
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as Pick<Redis, 'set' | 'eval'>;

    let finish!: () => void;
    const work = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const running = withGlobalGpuLock(redis, 3000, () => work);

    await vi.advanceTimersByTimeAsync(1000);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('pexpire'),
      1,
      GPU_SEPARATION_LOCK_KEY,
      expect.any(String),
      '3000',
    );

    finish();
    await expect(running).resolves.toBeUndefined();
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('del'),
      1,
      GPU_SEPARATION_LOCK_KEY,
      expect.any(String),
    );
  });

  it('fails the operation result if Redis reports that the lease was lost', async () => {
    vi.useFakeTimers();
    const redis = {
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(0),
    } as unknown as Pick<Redis, 'set' | 'eval'>;

    let finish!: () => void;
    const work = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const running = withGlobalGpuLock(redis, 3000, () => work);

    await vi.advanceTimersByTimeAsync(1000);
    finish();
    await expect(running).rejects.toThrow('Global GPU separation lock lease was lost');
  });

  it('does not run work when another worker owns the lock', async () => {
    const redis = {
      set: vi.fn().mockResolvedValue(null),
      eval: vi.fn(),
    } as unknown as Pick<Redis, 'set' | 'eval'>;
    const work = vi.fn().mockResolvedValue(undefined);

    await expect(withGlobalGpuLock(redis, 3000, work)).rejects.toThrow(
      'Global GPU separation lock is held by another worker',
    );
    expect(work).not.toHaveBeenCalled();
  });

  it('rejects an invalid lease duration before contacting Redis', async () => {
    const redis = {
      set: vi.fn(),
      eval: vi.fn(),
    } as unknown as Pick<Redis, 'set' | 'eval'>;

    await expect(withGlobalGpuLock(redis, 999, async () => undefined)).rejects.toThrow(
      'Global GPU lock TTL must be an integer of at least 1000ms',
    );
    expect(redis.set).not.toHaveBeenCalled();
  });
});
