import { describe, expect, it, vi } from 'vitest';
import { PipelineController } from '../../apps/api/src/modules/pipeline.controller.js';

function makeController(userId: number, role: 'user' | 'admin') {
  const entries = [
    {
      job: {
        id: 'job-user-1',
        userId: 1,
        status: 'ready',
        completedTracks: 1,
        failedTracks: 0,
        totalTracks: 1,
        error: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        sourceUrlOrQuery: 'owned query',
      },
      tracks: [],
    },
    {
      job: {
        id: 'job-user-2',
        userId: 2,
        status: 'ready',
        completedTracks: 1,
        failedTracks: 0,
        totalTracks: 1,
        error: null,
        createdAt: new Date('2026-01-02T00:00:00Z'),
        sourceUrlOrQuery: 'other query',
      },
      tracks: [],
    },
    {
      job: {
        id: 'job-room-guest',
        userId: null,
        status: 'ready',
        completedTracks: 1,
        failedTracks: 0,
        totalTracks: 1,
        error: null,
        createdAt: new Date('2026-01-03T00:00:00Z'),
        sourceUrlOrQuery: 'room guest query',
      },
      tracks: [],
    },
  ];
  const pipelineRepo = {
    listDownloadJobs: vi.fn(async () => entries as any),
    findDownloadJob: vi.fn(async (id: string) => entries.find((entry) => entry.job.id === id) as any),
    cancelDownloadJob: vi.fn(async () => true),
    clearTerminalDownloadHistory: vi.fn(async () => 1),
  };
  const ctx = {
    authService: {
      authenticateUserToken: vi.fn(async () => ({ claims: { sub: userId, role } })),
    },
    pipelineRepo,
  };
  return { controller: new PipelineController(ctx as any), pipelineRepo };
}

const request = { cookies: { yimsta_token: 'valid-test-token' } } as any;

describe('downloader job ownership', () => {
  it('lists only the current user jobs and clears only their terminal history', async () => {
    const { controller, pipelineRepo } = makeController(1, 'user');

    const result = await controller.listJobs(request);
    expect(result.jobs.map((job) => job.id)).toEqual(['job-user-1']);

    await controller.clearDownloadHistory(request);
    expect(pipelineRepo.clearTerminalDownloadHistory).toHaveBeenCalledWith(1);
  });

  it('does not allow a user to cancel another user or guest room job', async () => {
    const { controller, pipelineRepo } = makeController(1, 'user');

    const userJobError = await controller.cancelJob(request, 'job-user-2').catch((error) => error);
    const guestJobError = await controller.cancelJob(request, 'job-room-guest').catch((error) => error);
    expect(userJobError?.getStatus?.()).toBe(404);
    expect(guestJobError?.getStatus?.()).toBe(404);
    expect(pipelineRepo.cancelDownloadJob).not.toHaveBeenCalled();
  });

  it('allows a user to cancel their own job', async () => {
    const { controller, pipelineRepo } = makeController(1, 'user');

    await expect(controller.cancelJob(request, 'job-user-1')).resolves.toEqual({ ok: true });
    expect(pipelineRepo.cancelDownloadJob).toHaveBeenCalledWith('job-user-1');
  });

  it('allows administrators to view all jobs, cancel any job and clear all history', async () => {
    const { controller, pipelineRepo } = makeController(99, 'admin');

    const result = await controller.listJobs(request);
    expect(result.jobs).toHaveLength(3);

    await expect(controller.cancelJob(request, 'job-user-2')).resolves.toEqual({ ok: true });
    await controller.clearDownloadHistory(request);
    expect(pipelineRepo.clearTerminalDownloadHistory).toHaveBeenCalledWith(undefined);
  });
});
