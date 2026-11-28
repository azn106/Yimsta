export interface PipelineUpdateRoutingPayload {
  jobId: string;
  status: string;
  progress?: number;
  songId?: number;
  userId?: number | null;
  sessionId?: string | null;
}

export type PipelineUpdateRoute =
  | { kind: 'room'; sessionId: string }
  | { kind: 'user'; userId: number }
  | null;

export function resolvePipelineUpdateRoute(
  payload: PipelineUpdateRoutingPayload,
): PipelineUpdateRoute {
  if (payload.sessionId) return { kind: 'room', sessionId: payload.sessionId };
  if (typeof payload.userId === 'number') return { kind: 'user', userId: payload.userId };
  return null;
}

export function toPipelineUpdateEvent(
  payload: PipelineUpdateRoutingPayload,
): { jobId: string; status: string; progress?: number; songId?: number } {
  return {
    jobId: payload.jobId,
    status: payload.status,
    ...(payload.progress !== undefined ? { progress: payload.progress } : {}),
    ...(payload.songId !== undefined ? { songId: payload.songId } : {}),
  };
}
