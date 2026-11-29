import crypto from 'node:crypto';
import type { Redis } from 'ioredis';

const RENEW_GPU_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

const RELEASE_GPU_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export const GPU_SEPARATION_LOCK_KEY = 'yimsta:gpu:demucs:lock';

export class GpuLockWaitTimeoutError extends Error {
  constructor(waitMs: number) {
    super(`Timed out waiting ${waitMs}ms for the global GPU separation lock`);
    this.name = 'GpuLockWaitTimeoutError';
  }
}

export class GpuLockCancelledError extends Error {
  constructor() {
    super('GPU lock acquisition cancelled');
    this.name = 'GpuLockCancelledError';
  }
}

export interface GpuLockOptions {
  signal?: AbortSignal;
  maxWaitMs?: number;
  initialRetryMs?: number;
  maxRetryMs?: number;
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new GpuLockCancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new GpuLockCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Acquires the single cluster-wide Redis mutex for GPU Demucs separation.
 * Contention is treated as normal queueing: acquisition retries with bounded
 * exponential backoff. The lease is renewed while work is active. If ownership
 * is lost, the supplied AbortSignal asks the active audio-engine request to
 * cancel; the lock is not released until that request settles.
 */
export async function withGlobalGpuLock<T>(
  redis: Pick<Redis, 'set' | 'eval'>,
  ttlMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  options: GpuLockOptions = {},
): Promise<T> {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000) {
    throw new Error('Global GPU lock TTL must be an integer of at least 1000ms');
  }

  const maxWaitMs = options.maxWaitMs ?? ttlMs;
  const initialRetryMs = options.initialRetryMs ?? 100;
  const maxRetryMs = options.maxRetryMs ?? 2000;
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0) {
    throw new Error('Global GPU lock max wait must be a non-negative integer');
  }
  if (!Number.isSafeInteger(initialRetryMs) || initialRetryMs < 1 ||
      !Number.isSafeInteger(maxRetryMs) || maxRetryMs < initialRetryMs) {
    throw new Error('Global GPU lock retry intervals are invalid');
  }

  const token = `${process.pid}-${crypto.randomUUID()}`;
  const operationController = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => operationController.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    onExternalAbort();
  } else {
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  let acquired = false;
  let renewalTimer: ReturnType<typeof setInterval> | null = null;
  let renewalInFlight: Promise<void> | null = null;
  let leaseLost: Error | null = null;

  try {
    const deadline = Date.now() + maxWaitMs;
    let retryMs = initialRetryMs;
    while (!acquired) {
      if (operationController.signal.aborted) throw new GpuLockCancelledError();
      const result = await redis.set(GPU_SEPARATION_LOCK_KEY, token, 'PX', ttlMs, 'NX');
      if (result) {
        acquired = true;
        break;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new GpuLockWaitTimeoutError(maxWaitMs);
      await waitForRetry(Math.min(retryMs, remainingMs), operationController.signal);
      retryMs = Math.min(maxRetryMs, retryMs * 2);
    }

    const markLeaseLost = (error: Error) => {
      if (leaseLost) return;
      leaseLost = error;
      if (!operationController.signal.aborted) operationController.abort(error);
    };

    const renewalIntervalMs = Math.max(250, Math.floor(ttlMs / 3));
    renewalTimer = setInterval(() => {
      if (renewalInFlight || leaseLost) return;
      renewalInFlight = redis
        .eval(RENEW_GPU_LOCK, 1, GPU_SEPARATION_LOCK_KEY, token, String(ttlMs))
        .then((renewed) => {
          if (Number(renewed) !== 1) {
            markLeaseLost(new Error('Global GPU separation lock lease was lost'));
          }
        })
        .catch((error: unknown) => {
          markLeaseLost(new Error('Unable to renew global GPU separation lock lease', { cause: error }));
        })
        .finally(() => {
          renewalInFlight = null;
        });
    }, renewalIntervalMs);
    renewalTimer.unref?.();

    let result!: T;
    let operationError: unknown;
    try {
      result = await fn(operationController.signal);
    } catch (error) {
      operationError = error;
    }

    clearInterval(renewalTimer);
    renewalTimer = null;
    if (renewalInFlight) await renewalInFlight;

    // A caller cancellation or an unconfirmed engine cancellation takes
    // precedence: neither is a retryable GPU contention failure.
    if (operationError && (externalSignal?.aborted ||
        (operationError instanceof Error && operationError.name === 'CancellationNotConfirmedError'))) {
      throw operationError;
    }
    if (leaseLost) throw leaseLost;
    if (operationError) throw operationError;
    return result;
  } finally {
    if (renewalTimer) clearInterval(renewalTimer);
    if (renewalInFlight) await renewalInFlight;
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (acquired) {
      try {
        await redis.eval(RELEASE_GPU_LOCK, 1, GPU_SEPARATION_LOCK_KEY, token);
      } catch {
        // The TTL is the final recovery mechanism if the worker cannot reach Redis.
      }
    }
  }
}
