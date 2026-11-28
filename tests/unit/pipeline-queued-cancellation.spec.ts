import { describe, expect, it, vi } from 'vitest';
import type { YimstaContext } from '../../apps/api/src/runtime/yimsta-context.js';
import { removeQueuedPipelineJobs } from '../../apps/api/src/modules/pipeline-queue-cleanup.js';

type CleanupContext = Pick<YimstaContext, 'downloadQueue' | 'logger'>;

describe('removeQueuedPipelineJobs', () => {
  it('removes only jobs that have not started processing', async () => {
    const states = new Map([
      ['waiting-id', 'waiting'],
      ['delayed-id', 'delayed'],
      ['paused-id', 'paused'],
      ['prioritized-id', 'prioritized'],
      ['active-id', 'active'],
      ['completed-id', 'completed'],
      ['failed-id', 'failed'],
      ['waiting-children-id', 'waiting-children'],
    ]);
    const removed: string[] = [];
    const getJob = vi.fn(async (id: string) => {
      const state = states.get(id);
      if (!state) return undefined;
      return {
        getState: async () => state,
        remove: async () => { removed.push(id); },
      };
    });
    const ctx = {
      downloadQueue: { getJob },
      logger: { warn: vi.fn() },
    } as unknown as CleanupContext;

    await removeQueuedPipelineJobs(ctx, [
      'waiting-id', 'delayed-id', 'paused-id', 'prioritized-id',
      'active-id', 'completed-id', 'failed-id', 'waiting-children-id',
      'waiting-id', '  ',
    ]);

    expect(removed).toEqual(['waiting-id', 'delayed-id', 'paused-id', 'prioritized-id']);
    expect(getJob).toHaveBeenCalledTimes(8);
  });

  it('continues cleaning other jobs when one BullMQ lookup fails', async () => {
    const removed: string[] = [];
    const ctx = {
      downloadQueue: {
        getJob: vi.fn(async (id: string) => {
          if (id === 'broken-id') throw new Error('Redis unavailable');
          return {
            getState: async () => 'waiting',
            remove: async () => { removed.push(id); },
          };
        }),
      },
      logger: { warn: vi.fn() },
    } as unknown as CleanupContext;

    await removeQueuedPipelineJobs(ctx, ['broken-id', 'next-id']);

    expect(removed).toEqual(['next-id']);
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the API has no download queue', async () => {
    const ctx = {
      downloadQueue: null,
      logger: { warn: vi.fn() },
    } as unknown as CleanupContext;

    await expect(removeQueuedPipelineJobs(ctx, ['waiting-id'])).resolves.toBeUndefined();
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });
});
