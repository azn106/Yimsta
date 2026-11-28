import type { YimstaContext } from '../runtime/yimsta-context.js';

const REMOVABLE_QUEUE_STATES = new Set(['waiting', 'delayed', 'paused', 'prioritized']);

/** Remove only jobs that have not started; active jobs use the database/audio-engine cancellation path. */
export async function removeQueuedPipelineJobs(
  ctx: Pick<YimstaContext, 'downloadQueue' | 'logger'>,
  entityIds: readonly string[],
): Promise<void> {
  if (!ctx.downloadQueue || entityIds.length === 0) return;

  const uniqueIds = [...new Set(entityIds.map((id) => id.trim()).filter(Boolean))];
  for (const entityId of uniqueIds) {
    try {
      const job = await ctx.downloadQueue.getJob(entityId);
      if (!job) continue;

      const state = await job.getState();
      if (REMOVABLE_QUEUE_STATES.has(state)) {
        await job.remove();
      }
    } catch (err) {
      ctx.logger.warn(
        { entityId, err },
        'Unable to remove queued cancellation artifact; persisted cancellation remains authoritative',
      );
    }
  }
}
