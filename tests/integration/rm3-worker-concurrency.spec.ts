import crypto from 'node:crypto';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';

const redisUrl = process.env.TEST_REDIS_URL;
const describeRedis = redisUrl ? describe : describe.skip;

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describeRedis('RM3 BullMQ global worker capacity', () => {
  it('caps active work across multiple worker instances for download and separation queues', async () => {
    const baseConnection = new Redis(redisUrl!, { maxRetriesPerRequest: null });

    try {
      for (const queueKind of ['download', 'separation']) {
        const queueName = `yimsta-rm3-${queueKind}-capacity-${crypto.randomUUID().replace(/-/g, '')}`;
        const queue = new Queue(queueName, { connection: baseConnection });
        const events = new QueueEvents(queueName, { connection: baseConnection });
        let active = 0;
        let maximumActive = 0;

        const processor = async () => {
          active += 1;
          maximumActive = Math.max(maximumActive, active);
          await delay(30);
          active -= 1;
          return true;
        };

        const firstWorker = new Worker(queueName, processor, {
          connection: baseConnection.duplicate(),
          concurrency: 3,
        });
        const secondWorker = new Worker(queueName, processor, {
          connection: baseConnection.duplicate(),
          concurrency: 3,
        });

        try {
          await queue.setGlobalConcurrency(1);
          await Promise.all([
            events.waitUntilReady(),
            firstWorker.waitUntilReady(),
            secondWorker.waitUntilReady(),
          ]);

          const jobs = await Promise.all(
            Array.from({ length: 8 }, (_, index) =>
              queue.add('capacity-check', { index }, { jobId: `job-${index}` }),
            ),
          );
          await Promise.all(jobs.map((job) => job.waitUntilFinished(events)));
          expect(maximumActive).toBe(1);
        } finally {
          await firstWorker.close();
          await secondWorker.close();
          await events.close();
          await queue.obliterate({ force: true }).catch(() => {});
          await queue.close();
        }
      }
    } finally {
      await baseConnection.quit();
    }
  }, 30_000);
});
