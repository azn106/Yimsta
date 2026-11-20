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

/**
 * Acquires the single cluster-wide Redis mutex for GPU Demucs separation.
 * The lease is renewed while work is active so a valid long-running job does
 * not lose ownership merely because it outlives the initial TTL.
 */
export async function withGlobalGpuLock<T>(
  redis: Pick<Redis, 'set' | 'eval'>,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000) {
    throw new Error('Global GPU lock TTL must be an integer of at least 1000ms');
  }

  const token = `${process.pid}-${crypto.randomUUID()}`;
  const acquired = await redis.set(GPU_SEPARATION_LOCK_KEY, token, 'PX', ttlMs, 'NX');
  if (!acquired) {
    throw new Error('Global GPU separation lock is held by another worker');
  }

  let leaseLost: Error | null = null;
  let renewalInFlight: Promise<void> | null = null;
  const renewalIntervalMs = Math.max(250, Math.floor(ttlMs / 3));
  const renewalTimer = setInterval(() => {
    if (renewalInFlight || leaseLost) return;
    renewalInFlight = redis
      .eval(RENEW_GPU_LOCK, 1, GPU_SEPARATION_LOCK_KEY, token, String(ttlMs))
      .then((renewed) => {
        if (Number(renewed) !== 1) {
          leaseLost = new Error('Global GPU separation lock lease was lost');
        }
      })
      .catch((error: unknown) => {
        leaseLost = new Error('Unable to renew global GPU separation lock lease', { cause: error });
      })
      .finally(() => {
        renewalInFlight = null;
      });
  }, renewalIntervalMs);
  renewalTimer.unref?.();

  try {
    const result = await fn();
    clearInterval(renewalTimer);
    if (renewalInFlight) await renewalInFlight;
    if (leaseLost) throw leaseLost;
    return result;
  } finally {
    clearInterval(renewalTimer);
    if (renewalInFlight) await renewalInFlight;
    try {
      await redis.eval(RELEASE_GPU_LOCK, 1, GPU_SEPARATION_LOCK_KEY, token);
    } catch {
      // The TTL is the final recovery mechanism if the worker cannot reach Redis.
    }
  }
}
