import { describe, expect, it, vi } from 'vitest';
import { BullMqSeparationQueue } from '../../apps/worker/src/separation-queue.js';

const params = {
  trackJobId: 'track-parent-1',
  inputPath: '/media/staging/source.mp3',
  outputInstrumentalPath: '/media/staging/source (Instrumental).mp3',
  requestId: 'dl-track-1-att-1-1',
  title: 'Song',
  artist: 'Artist',
  signal: new AbortController().signal,
};

describe('BullMqSeparationQueue', () => {
  it('enqueues one separation job with bounded retries and returns its worker result', async () => {
    const waitUntilFinished = vi.fn().mockResolvedValue(params.outputInstrumentalPath);
    const job = {
      getState: vi.fn().mockResolvedValue('waiting'),
      retry: vi.fn(),
      waitUntilFinished,
    };
    const queue = {
      getJob: vi.fn().mockResolvedValue(null),
      add: vi.fn().mockResolvedValue(job),
    };
    const events = {} as any;
    const producer = new BullMqSeparationQueue(queue as any, events);

    await expect(producer.separate(params)).resolves.toBe(params.outputInstrumentalPath);

    expect(queue.add).toHaveBeenCalledWith(
      'separate-instrumental',
      expect.not.objectContaining({ signal: expect.anything() }),
      {
        jobId: 'sep-dl-track-1-att-1-1',
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    );
    expect(waitUntilFinished).toHaveBeenCalledWith(events);
  });

  it('reuses an existing active job rather than enqueueing duplicate GPU work', async () => {
    const job = {
      getState: vi.fn().mockResolvedValue('active'),
      retry: vi.fn(),
      waitUntilFinished: vi.fn().mockResolvedValue(params.outputInstrumentalPath),
    };
    const queue = {
      getJob: vi.fn().mockResolvedValue(job),
      add: vi.fn(),
    };
    const producer = new BullMqSeparationQueue(queue as any, {} as any);

    await expect(producer.separate(params)).resolves.toBe(params.outputInstrumentalPath);
    expect(queue.add).not.toHaveBeenCalled();
    expect(job.retry).not.toHaveBeenCalled();
  });

  it('retries an existing failed child job after a parent-worker retry', async () => {
    const job = {
      getState: vi.fn().mockResolvedValue('failed'),
      retry: vi.fn().mockResolvedValue(undefined),
      waitUntilFinished: vi.fn().mockResolvedValue(params.outputInstrumentalPath),
    };
    const queue = {
      getJob: vi.fn().mockResolvedValue(job),
      add: vi.fn(),
    };
    const producer = new BullMqSeparationQueue(queue as any, {} as any);

    await expect(producer.separate(params)).resolves.toBe(params.outputInstrumentalPath);
    expect(job.retry).toHaveBeenCalledWith('failed');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('joins a concurrent producer retry when another producer already moved the child job', async () => {
    const getState = vi.fn().mockResolvedValueOnce('failed').mockResolvedValueOnce('completed');
    const job = {
      getState,
      retry: vi.fn().mockRejectedValue(new Error('Job is no longer failed')),
      waitUntilFinished: vi.fn().mockResolvedValue(params.outputInstrumentalPath),
    };
    const queue = {
      getJob: vi.fn().mockResolvedValue(job),
      add: vi.fn(),
    };
    const producer = new BullMqSeparationQueue(queue as any, {} as any);

    await expect(producer.separate(params)).resolves.toBe(params.outputInstrumentalPath);
    expect(job.retry).toHaveBeenCalledWith('failed');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('fails closed when a request id is missing or the worker returns no output path', async () => {
    const queue = { getJob: vi.fn(), add: vi.fn() };
    const producer = new BullMqSeparationQueue(queue as any, {} as any);

    await expect(producer.separate({ ...params, requestId: '' })).rejects.toThrow(/requestId/);
    expect(queue.getJob).not.toHaveBeenCalled();

    const job = {
      getState: vi.fn().mockResolvedValue('completed'),
      retry: vi.fn(),
      waitUntilFinished: vi.fn().mockResolvedValue(undefined),
    };
    queue.getJob.mockResolvedValue(job);
    await expect(producer.separate(params)).rejects.toThrow(/without an instrumental output path/);
  });

  it('passes through a persisted cancellation result without treating it as a worker failure', async () => {
    const job = {
      getState: vi.fn().mockResolvedValue('completed'),
      retry: vi.fn(),
      waitUntilFinished: vi.fn().mockResolvedValue(null),
    };
    const queue = {
      getJob: vi.fn().mockResolvedValue(job),
      add: vi.fn(),
    };
    const producer = new BullMqSeparationQueue(queue as any, {} as any);

    await expect(producer.separate(params)).resolves.toBeNull();
  });
});
