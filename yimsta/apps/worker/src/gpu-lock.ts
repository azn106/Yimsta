import crypto from 'node:crypto';
import type { Redis } from 'ioredis';

const RELEASE_GPU_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export const GPU_SEPARATION_LOCK_KEY = 'yimsta:gpu:demucs:lock';

/**
 * Acquires the single cluster-wide Redis mutex for GPU Demucs separation
 * (enforces global GPU concurrency = 1 across worker processes).
 */
export async function withGlobalGpuLock<T>(
  redis: Pick<Redis, 'set' | 'eval'>,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const token = `${process.pid}-${crypto.randomUUID()}`;
  const acquired = await redis.set(GPU_SEPARATION_LOCK_KEY, token, 'PX', ttlMs, 'NX');
  if (!acquired) {
    throw new Error('Global GPU separation lock is held by another worker');
  }
  try {
    return await fn();
  } finally {
    try {
      await redis.eval(RELEASE_GPU_LOCK, 1, GPU_SEPARATION_LOCK_KEY, token);
    } catch {}
  }
}
