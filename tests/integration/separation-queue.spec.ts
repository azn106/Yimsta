import crypto from 'node:crypto';
import { Queue, QueueEvents, Worker } from '../../apps/worker/node_modules/bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BullMqSeparationQueue } from '../../apps/worker/src/separation-queue.js';

const redisUrl = process.env.TEST_REDIS_URL;
describe.skipIf(!redisUrl)('BullMQ separation queue Redis integration', () => {
  const queueName = `yimsta-separation-it-${crypto.randomUUID().replace(/-/g, '')}`;
  let redis: Redis | null = null;
  let queue: Queue | null = null;
  let events: QueueEvents | null = null;
  let worker: Worker | null = null;
  const processed: string[] = [];

  beforeAll(async () => {
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    queue = new Queue(queueName, { connection: redis });
    events = new QueueEvents(queueName, { connection: redis });
    await Promise.all([queue.waitUntilReady(), events.waitUntilReady()]);
    worker = new Worker(
      queueName,
      async (job) => {
        processed.push(String(job.data.requestId));
        return String(job.data.outputInstrumentalPath);
      },
      { connection: redis, concurrency: 1 },
    );
    await worker.waitUntilReady();
  });

  afterAll(async () => {
    await worker?.close();
    await events?.close();
    await queue?.obliterate({ force: true }).catch(() => {});
    await queue?.close();
    await redis?.quit();
  });

  it('hands a job to a separate worker, waits for its result, and reuses the completed child on duplicate delivery', async () => {
    const producer = new BullMqSeparationQueue(queue!, events!);
    const params = {
      trackJobId: 'track-integration-1',
      inputPath: '/media/staging/source.mp3',
      outputInstrumentalPath: '/media/staging/source (Instrumental).mp3',
      requestId: 'integration-separation-request-1',
      title: 'Song',
      artist: 'Artist',
    };

    await expect(producer.separate(params)).resolves.toBe(params.outputInstrumentalPath);
    await expect(producer.separate(params)).resolves.toBe(params.outputInstrumentalPath);

    expect(processed).toEqual(['integration-separation-request-1']);
  });
});
