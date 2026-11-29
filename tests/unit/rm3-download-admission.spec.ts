import { describe, expect, it } from 'vitest';
import { InMemoryYimstaStore } from '@yimsta/db';
import {
  DEFAULT_DOWNLOAD_ADMISSION_LIMITS,
  DownloadAdmissionLimitError,
  InMemoryPipelineRepository,
  PipelineService,
  type JobQueueEnqueuePort,
} from '@yimsta/domain';

function tracks(count: number, sessionId?: string) {
  return Array.from({ length: count }, (_, index) => ({
    title: `Track ${index + 1}`,
    artist: 'RM3 Test Artist',
    sessionId,
  }));
}

function serviceFor(
  repo: InMemoryPipelineRepository,
  limits = DEFAULT_DOWNLOAD_ADMISSION_LIMITS,
  queuePort?: JobQueueEnqueuePort,
) {
  return new PipelineService(repo, undefined, queuePort, limits);
}

describe('RM3 download admission and room-aware scheduling', () => {
  it('rejects requests above the configured per-job track limit at the domain boundary', async () => {
    const repo = new InMemoryPipelineRepository(new InMemoryYimstaStore());
    const service = serviceFor(repo);

    await expect(service.createDownloadJob({
      userId: 7,
      defaultLibraryId: 1,
      request: { tracks: tracks(21) },
    })).rejects.toMatchObject({
      statusCode: 400,
      code: 'DOWNLOAD_TRACK_LIMIT_EXCEEDED',
    });
  });

  it('enforces active-job and queued-track quotas per user', async () => {
    const store = new InMemoryYimstaStore();
    const repo = new InMemoryPipelineRepository(store);
    const service = serviceFor(repo);

    for (let i = 0; i < 3; i++) {
      await service.createDownloadJob({
        userId: 11,
        defaultLibraryId: 1,
        request: { tracks: tracks(1) },
      });
    }

    await expect(service.createDownloadJob({
      userId: 11,
      defaultLibraryId: 1,
      request: { tracks: tracks(1) },
    })).rejects.toMatchObject({
      code: 'DOWNLOAD_ACTIVE_JOB_LIMIT',
    });

    const otherStore = new InMemoryYimstaStore();
    const otherRepo = new InMemoryPipelineRepository(otherStore);
    const otherService = serviceFor(otherRepo);
    await otherService.createDownloadJob({
      userId: 12,
      defaultLibraryId: 1,
      request: { tracks: tracks(20) },
    });
    await expect(otherService.createDownloadJob({
      userId: 12,
      defaultLibraryId: 1,
      request: { tracks: tracks(6) },
    })).rejects.toMatchObject({
      code: 'DOWNLOAD_ACTIVE_TRACK_LIMIT',
    });
  });

  it('serializes concurrent admissions so simultaneous requests cannot bypass the per-user track cap', async () => {
    const store = new InMemoryYimstaStore();
    const firstRepo = new InMemoryPipelineRepository(store);
    const secondRepo = new InMemoryPipelineRepository(store);
    const limits = {
      ...DEFAULT_DOWNLOAD_ADMISSION_LIMITS,
      maxActiveJobsPerUser: 10,
      maxActiveTracksPerUser: 25,
    };
    const first = serviceFor(firstRepo, limits);
    const second = serviceFor(secondRepo, limits);

    const results = await Promise.allSettled([
      first.createDownloadJob({
        userId: 20,
        defaultLibraryId: 1,
        request: { tracks: tracks(15) },
      }),
      second.createDownloadJob({
        userId: 20,
        defaultLibraryId: 1,
        request: { tracks: tracks(15) },
      }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toBeDefined();
    if (rejected?.status === 'rejected') {
      expect(rejected.reason).toBeInstanceOf(DownloadAdmissionLimitError);
      expect(rejected.reason.code).toBe('DOWNLOAD_ACTIVE_TRACK_LIMIT');
    }
  });

  it('enforces the shared per-user job-creation rate limit even after jobs become terminal', async () => {
    const store = new InMemoryYimstaStore();
    const repo = new InMemoryPipelineRepository(store);
    const service = serviceFor(repo, {
      ...DEFAULT_DOWNLOAD_ADMISSION_LIMITS,
      maxActiveJobsPerUser: 20,
    });

    for (let i = 0; i < 10; i++) {
      const created = await service.createDownloadJob({
        userId: 30,
        defaultLibraryId: 1,
        request: { tracks: tracks(1) },
      });
      await repo.cancelDownloadJob(created.job.id);
    }

    await expect(service.createDownloadJob({
      userId: 30,
      defaultLibraryId: 1,
      request: { tracks: tracks(1) },
    })).rejects.toMatchObject({
      statusCode: 429,
      code: 'DOWNLOAD_JOB_RATE_LIMIT',
    });
  });

  it('applies active-job, track and rate limits to a guest controller without sharing them with other controllers', async () => {
    const store = new InMemoryYimstaStore();
    const repo = new InMemoryPipelineRepository(store);
    const service = serviceFor(repo);

    for (let i = 0; i < 3; i++) {
      await service.createDownloadJob({
        userId: null,
        admissionKey: 'guest:room-a:controller-1',
        defaultLibraryId: 1,
        request: { tracks: tracks(1, 'room-a') },
      });
    }

    await expect(service.createDownloadJob({
      userId: null,
      admissionKey: 'guest:room-a:controller-1',
      defaultLibraryId: 1,
      request: { tracks: tracks(1, 'room-a') },
    })).rejects.toMatchObject({ code: 'DOWNLOAD_ACTIVE_JOB_LIMIT' });

    await expect(service.createDownloadJob({
      userId: null,
      admissionKey: 'guest:room-a:controller-2',
      defaultLibraryId: 1,
      request: { tracks: tracks(1, 'room-a') },
    })).resolves.toMatchObject({ job: { userId: null } });
  });

  it('applies the queued-track cap to one guest controller across its active jobs', async () => {
    const store = new InMemoryYimstaStore();
    const service = serviceFor(new InMemoryPipelineRepository(store));
    const key = 'guest:room-c:controller-track-cap';

    await service.createDownloadJob({
      userId: null,
      admissionKey: key,
      defaultLibraryId: 1,
      request: { tracks: tracks(20, 'room-c') },
    });
    await expect(service.createDownloadJob({
      userId: null,
      admissionKey: key,
      defaultLibraryId: 1,
      request: { tracks: tracks(6, 'room-c') },
    })).rejects.toMatchObject({ code: 'DOWNLOAD_ACTIVE_TRACK_LIMIT' });
  });

  it('retains a guest controller rate limit after its jobs are cancelled', async () => {
    const repo = new InMemoryPipelineRepository(new InMemoryYimstaStore());
    const service = serviceFor(repo);
    const key = 'guest:room-d:controller-rate';

    for (let index = 0; index < 10; index++) {
      const created = await service.createDownloadJob({
        userId: null,
        admissionKey: key,
        defaultLibraryId: 1,
        request: { tracks: tracks(1, 'room-d') },
      });
      await repo.cancelDownloadJob(created.job.id);
    }

    await expect(service.createDownloadJob({
      userId: null,
      admissionKey: key,
      defaultLibraryId: 1,
      request: { tracks: tracks(1, 'room-d') },
    })).rejects.toMatchObject({
      statusCode: 429,
      code: 'DOWNLOAD_JOB_RATE_LIMIT',
    });
  });

  it('serializes concurrent guest-controller admissions across repository instances', async () => {
    const store = new InMemoryYimstaStore();
    const first = serviceFor(new InMemoryPipelineRepository(store), {
      ...DEFAULT_DOWNLOAD_ADMISSION_LIMITS,
      maxActiveJobsPerUser: 10,
      maxActiveTracksPerUser: 25,
    });
    const second = serviceFor(new InMemoryPipelineRepository(store), {
      ...DEFAULT_DOWNLOAD_ADMISSION_LIMITS,
      maxActiveJobsPerUser: 10,
      maxActiveTracksPerUser: 25,
    });

    const submit = (service: PipelineService) => service.createDownloadJob({
      userId: null,
      admissionKey: 'guest:room-b:controller-9',
      defaultLibraryId: 1,
      request: { tracks: tracks(15, 'room-b') },
    });
    const results = await Promise.allSettled([submit(first), submit(second)]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status).toBe('rejected');
    if (rejected?.status === 'rejected') {
      expect(rejected.reason).toBeInstanceOf(DownloadAdmissionLimitError);
      expect(rejected.reason.code).toBe('DOWNLOAD_ACTIVE_TRACK_LIMIT');
    }
  });

  it('round-robins queued tracks across five rooms instead of draining one room batch first', async () => {
    const store = new InMemoryYimstaStore();
    const repo = new InMemoryPipelineRepository(store);
    const queued: Array<{ id: string; priority: number }> = [];
    const service = serviceFor(repo, DEFAULT_DOWNLOAD_ADMISSION_LIMITS, {
      async enqueueDownloadTrack(id, priority = 1) {
        queued.push({ id, priority });
      },
      async enqueueReplacement() {},
    });

    const rooms = ['room-a', 'room-b', 'room-c', 'room-d', 'room-e'];
    for (let i = 0; i < rooms.length; i++) {
      await service.createDownloadJob({
        userId: 100 + i,
        defaultLibraryId: 1,
        request: { tracks: tracks(3, rooms[i]) },
      });
    }

    const byQueuePriority = [...queued]
      .sort((a, b) => a.priority - b.priority || queued.indexOf(a) - queued.indexOf(b))
      .map((entry) => store.data.downloadTrackJobs.find((track) => track.id === entry.id)!.sessionId);

    expect(byQueuePriority).toEqual([
      'room-a', 'room-b', 'room-c', 'room-d', 'room-e',
      'room-a', 'room-b', 'room-c', 'room-d', 'room-e',
      'room-a', 'room-b', 'room-c', 'room-d', 'room-e',
    ]);
  });
});
