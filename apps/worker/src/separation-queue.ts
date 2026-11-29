import type { Queue, QueueEvents } from 'bullmq';
import type {
  InstrumentalSeparationParams,
  SeparationQueuePort,
} from './download-processor.js';

/**
 * Enqueues one deterministic separation operation and waits for its verified
 * result. A retry of the parent download job reuses the same child job when
 * its attempt identity is unchanged, avoiding duplicate GPU work after a
 * parent-worker restart.
 */
export class BullMqSeparationQueue implements SeparationQueuePort {
  constructor(
    private readonly queue: Pick<Queue, 'add' | 'getJob'>,
    private readonly events: QueueEvents,
  ) {}

  async separate(params: InstrumentalSeparationParams): Promise<string | null> {
    const requestId = params.requestId?.trim();
    if (!requestId) {
      throw new Error('A stable requestId is required for separation queue jobs');
    }
    const jobId = `sep-${requestId.replace(/[^A-Za-z0-9_-]/g, '-')}`;
    const payload = { ...params };
    delete payload.signal;

    let job = await this.queue.getJob(jobId);
    if (job) {
      if (await job.getState() === 'failed') {
        try {
          await job.retry('failed');
        } catch (retryError) {
          // Another producer may have won the failed-job retry race.
          const state = await job.getState();
          const retryableStates: string[] = ['waiting', 'active', 'delayed', 'prioritized', 'completed'];
          if (!retryableStates.includes(state)) {
            throw retryError;
          }
        }
      }
    } else {
      job = await this.queue.add('separate-instrumental', payload, {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      });
    }

    const result: unknown = await job.waitUntilFinished(this.events);
    if (result === null) return null;
    if (typeof result !== 'string' || !result.trim()) {
      throw new Error('Separation worker completed without an instrumental output path');
    }
    return result;
  }
}
