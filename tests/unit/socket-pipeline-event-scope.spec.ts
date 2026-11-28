import { describe, expect, it } from 'vitest';
import {
  resolvePipelineUpdateRoute,
  toPipelineUpdateEvent,
} from '../../apps/api/src/runtime/pipeline-event-routing.js';

describe('pipeline progress event scope', () => {
  it('routes room-associated job progress to the room, not the user', () => {
    const payload = {
      jobId: 'job-room',
      status: 'processing',
      progress: 45,
      songId: 12,
      userId: 7,
      sessionId: 'session-1',
    };

    expect(resolvePipelineUpdateRoute(payload)).toEqual({
      kind: 'room',
      sessionId: 'session-1',
    });
    expect(toPipelineUpdateEvent(payload)).toEqual({
      jobId: 'job-room',
      status: 'processing',
      progress: 45,
      songId: 12,
    });
  });

  it('routes non-room job progress only to the owning user', () => {
    const payload = { jobId: 'job-private', status: 'ready', userId: 7 };

    expect(resolvePipelineUpdateRoute(payload)).toEqual({ kind: 'user', userId: 7 });
    expect(toPipelineUpdateEvent(payload)).toEqual({
      jobId: 'job-private',
      status: 'ready',
    });
  });

  it('fails closed when no room or owner is available', () => {
    expect(resolvePipelineUpdateRoute({ jobId: 'job-unowned', status: 'failed' })).toBeNull();
  });
});
