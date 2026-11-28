import { describe, expect, it } from 'vitest';
import {
  canManageDownloadJob,
  downloadHistoryOwnerId,
  filterDownloadJobsForPrincipal,
} from '../../apps/api/src/runtime/pipeline-access.js';

describe('downloader job ownership policy', () => {
  const entries = [
    { job: { id: 'job-user-1', userId: 1 } },
    { job: { id: 'job-user-2', userId: 2 } },
    { job: { id: 'job-room-guest', userId: null } },
  ];

  it('limits ordinary users to their own jobs', () => {
    expect(filterDownloadJobsForPrincipal(entries, { sub: 1, role: 'user' })).toEqual([
      entries[0],
    ]);
    expect(canManageDownloadJob(entries[0].job, { sub: 1, role: 'user' })).toBe(true);
    expect(canManageDownloadJob(entries[1].job, { sub: 1, role: 'user' })).toBe(false);
    expect(canManageDownloadJob(entries[2].job, { sub: 1, role: 'user' })).toBe(false);
    expect(downloadHistoryOwnerId({ sub: 1, role: 'user' })).toBe(1);
  });

  it('allows administrators to view/manage all jobs and clear all terminal history', () => {
    const admin = { sub: 99, role: 'admin' };
    expect(filterDownloadJobsForPrincipal(entries, admin)).toEqual(entries);
    expect(canManageDownloadJob(entries[1].job, admin)).toBe(true);
    expect(canManageDownloadJob(entries[2].job, admin)).toBe(true);
    expect(downloadHistoryOwnerId(admin)).toBeUndefined();
  });
});
