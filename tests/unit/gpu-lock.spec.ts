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

    const rejected = expect(running).rejects.toThrow('Global GPU separation lock lease was lost');
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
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

  it('serializes two competing workers and lets the waiting worker recover', async () => {
    let owner: string | null = null;
    let concurrent = 0;
    let maxConcurrent = 0;
    let firstEntered = false;
    let finishFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const redis = {
      set: vi.fn(async (_key: string, token: string) => {
        if (owner) return null;
        owner = token;
        return 'OK';
      }),
      eval: vi.fn(async (script: string, _keyCount: number, _key: string, token: string) => {
        if (script.includes('pexpire')) return owner === token ? 1 : 0;
        if (script.includes('del')) {
          if (owner === token) owner = null;
          return 1;
        }
        return 0;
      }),
    } as unknown as Pick<Redis, 'set' | 'eval'>;

    const first = withGlobalGpuLock(redis, 3000, async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      firstEntered = true;
      await firstGate;
      concurrent--;
      return 'first';
    });
    await vi.waitFor(() => expect(firstEntered).toBe(true));

    const second = withGlobalGpuLock(redis, 3000, async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      concurrent--;
      return 'second';
    }, { maxWaitMs: 1000, initialRetryMs: 20, maxRetryMs: 20 });

    await vi.waitFor(() => expect(redis.set).toHaveBeenCalledTimes(2));
    finishFirst();

    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(maxConcurrent).toBe(1);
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
