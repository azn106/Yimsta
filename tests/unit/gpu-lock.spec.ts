import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GPU_SEPARATION_LOCK_KEY,
  GpuLockCancelledError,
  GpuLockWaitTimeoutError,
  withGlobalGpuLock,
} from '../../apps/worker/src/gpu-lock.js';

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
    const running = withGlobalGpuLock(redis, 3000, async () => work);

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

  it('aborts active work and fails closed when lease ownership is lost', async () => {
    vi.useFakeTimers();
    const redis = {
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(0),
    } as unknown as Pick<Redis, 'set' | 'eval'>;

    const running = withGlobalGpuLock(redis, 3000, (signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('operation aborted')), { once: true });
    }));

    await vi.advanceTimersByTimeAsync(1000);
    await expect(running).rejects.toThrow('Global GPU separation lock lease was lost');
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('del'),
      1,
      GPU_SEPARATION_LOCK_KEY,
      expect.any(String),
    );
  });

  it('waits through normal contention and acquires when the current owner releases', async () => {
    const redis = {
      set: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('OK'),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as Pick<Redis, 'set' | 'eval'>;

    const work = vi.fn().mockResolvedValue('complete');
    await expect(withGlobalGpuLock(redis, 3000, async () => work(), {
      maxWaitMs: 1000,
      initialRetryMs: 1,
      maxRetryMs: 2,
    })).resolves.toBe('complete');

    expect(redis.set).toHaveBeenCalledTimes(3);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('times out after the bounded contention window without running work', async () => {
    const redis = {
      set: vi.fn().mockResolvedValue(null),
      eval: vi.fn(),
    } as unknown as Pick<Redis, 'set' | 'eval'>;
    const work = vi.fn().mockResolvedValue(undefined);

    await expect(withGlobalGpuLock(redis, 3000, async () => work(), {
      maxWaitMs: 2,
      initialRetryMs: 1,
      maxRetryMs: 1,
    })).rejects.toBeInstanceOf(GpuLockWaitTimeoutError);
    expect(work).not.toHaveBeenCalled();
  });

  it('stops waiting immediately when the job is cancelled', async () => {
    const redis = {
      set: vi.fn().mockResolvedValue(null),
      eval: vi.fn(),
    } as unknown as Pick<Redis, 'set' | 'eval'>;
    const controller = new AbortController();

    const running = withGlobalGpuLock(redis, 3000, async () => undefined, {
      signal: controller.signal,
      maxWaitMs: 5000,
      initialRetryMs: 1000,
      maxRetryMs: 1000,
    });
    await vi.waitFor(() => expect(redis.set).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(running).rejects.toBeInstanceOf(GpuLockCancelledError);
    expect(redis.set).toHaveBeenCalledTimes(1);
  });

  it('does not run work when another worker owns the lock until the wait window expires', async () => {
    const redis = {
      set: vi.fn().mockResolvedValue(null),
      eval: vi.fn(),
    } as unknown as Pick<Redis, 'set' | 'eval'>;
    const work = vi.fn().mockResolvedValue(undefined);

    await expect(withGlobalGpuLock(redis, 3000, async () => work(), {
      maxWaitMs: 1,
      initialRetryMs: 1,
      maxRetryMs: 1,
    })).rejects.toThrow('Timed out waiting');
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
