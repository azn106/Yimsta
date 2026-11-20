import { z } from 'zod';

export const OutboxAggregateTypeSchema = z.enum([
  'download_job',
  'download_track',
  'media_asset',
  'song',
  'replacement_job',
  'session',
]);
export type OutboxAggregateType = z.infer<typeof OutboxAggregateTypeSchema>;

export const OutboxEventTypeSchema = z.enum([
  'download.track.queued',
  'download.track.downloading',
  'download.track.processing',
  'media.track.ready',
  'download.track.failed',
  'song.indexed',
  'song.lyrics.updated',
  'replacement.job.updated',
  'session.queue.updated',
  'session.playback.updated',
  'session.closed',
]);
export type OutboxEventType = z.infer<typeof OutboxEventTypeSchema>;

export interface OutboxEventEnvelope<TPayload = Record<string, unknown>> {
  eventId: string;
  eventType: OutboxEventType;
  aggregateType: OutboxAggregateType;
  aggregateId: string;
  aggregateVersion: number;
  occurredAt: string;
  traceId: string;
  payload: TPayload;
}

export interface DownloadTrackProcessingPayload {
  downloadJobId: string;
  trackJobId: string;
  sessionId?: string | null;
  queueItemId?: number | null;
  status: 'downloading' | 'processing';
}

export interface MediaTrackReadyPayload {
  downloadJobId: string;
  trackJobId: string;
  songId: number;
  assetId: string;
  assetVersion: number;
  sha256: string;
  byteSize: number;
  sessionId?: string | null;
  queueItemId?: number | null;
}

export interface DownloadTrackFailedPayload {
  downloadJobId: string;
  trackJobId: string;
  reason: string;
  sessionId?: string | null;
  queueItemId?: number | null;
}

export const OUTBOX_REDIS_CHANNEL = 'yimsta:outbox:notify';
export const PLAYBACK_SYNC_REDIS_CHANNEL = 'yimsta:playback:sync';
export const ROOM_EVENTS_REDIS_CHANNEL = 'yimsta:room:events';
