import { z } from 'zod';

export const ClientRoleSchema = z.enum(['stage', 'host_remote', 'display', 'guest']);
export type ClientRole = z.infer<typeof ClientRoleSchema>;

export const CreateSessionRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).default('Yimsta Room'),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const JoinSessionRequestSchema = z.object({
  roomCode: z.string().trim().min(4).max(16),
  displayName: z.string().trim().min(1).max(40).default('Singer'),
  clientType: z.enum(['singer', 'display']).default('singer'),
  audioOutput: z.boolean().default(false),
  controllerId: z.string().trim().min(6).max(64).optional(),
  guestJwt: z.string().trim().min(10).max(4096).optional(),
});
export type JoinSessionRequest = z.infer<typeof JoinSessionRequestSchema>;

export const EnqueueSongRequestSchema = z.object({
  songId: z.number().int().positive(),
  singerName: z.string().trim().min(1).max(40).optional(),
  controllerId: z.string().trim().min(6).max(64).optional(),
  fenceToken: z.number().int().nonnegative().optional(),
});
export type EnqueueSongRequest = z.infer<typeof EnqueueSongRequestSchema>;

export const EnqueueDownloadRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  artist: z.string().trim().min(1).max(200),
  album: z.string().trim().max(200).optional(),
  duration: z.number().int().nonnegative().optional(),
  spotifyUrl: z.string().trim().optional(),
  youtubeUrl: z.string().trim().optional(),
  artworkUrl: z.string().trim().optional(),
  singerName: z.string().trim().min(1).max(40).optional(),
  libraryId: z.number().int().positive().optional(),
  fenceToken: z.number().int().nonnegative().optional(),
});
export type EnqueueDownloadRequest = z.infer<typeof EnqueueDownloadRequestSchema>;

export const ReorderQueueRequestSchema = z.object({
  orderedItemIds: z.array(z.number().int().positive()).min(1),
  fenceToken: z.number().int().nonnegative().optional(),
});
export type ReorderQueueRequest = z.infer<typeof ReorderQueueRequestSchema>;

export const PlaybackCommandSchema = z.discriminatedUnion('command', [
  z.object({ command: z.literal('PLAY'), fenceToken: z.number().int().nonnegative().optional() }),
  z.object({ command: z.literal('PAUSE'), fenceToken: z.number().int().nonnegative().optional() }),
  z.object({ command: z.literal('SKIP'), fenceToken: z.number().int().nonnegative().optional() }),
  z.object({ command: z.literal('RESTART'), fenceToken: z.number().int().nonnegative().optional() }),
  z.object({
    command: z.literal('SEEK'),
    positionSeconds: z.number().min(0),
    fenceToken: z.number().int().nonnegative().optional(),
  }),
  z.object({
    command: z.literal('SET_VARIANT'),
    variant: z.enum(['original', 'instrumental']),
    positionSeconds: z.number().min(0).optional(),
    playing: z.boolean().optional(),
    fenceToken: z.number().int().nonnegative().optional(),
  }),
  z.object({
    command: z.literal('SET_LYRICS_FORMAT'),
    format: z.enum(['lrc', 'elrc']),
    fenceToken: z.number().int().nonnegative().optional(),
  }),
  z.object({
    command: z.literal('SET_OFFSET'),
    format: z.enum(['lrc', 'elrc']),
    offsetMs: z.number().int().min(-30000).max(30000),
    songId: z.number().int().positive().optional(),
    fenceToken: z.number().int().nonnegative().optional(),
  }),
  z.object({
    command: z.literal('SONG_FINISHED'),
    queueItemId: z.number().int().positive().optional(),
    fenceToken: z.number().int().nonnegative().optional(),
  }),
]);
export type PlaybackCommand = z.infer<typeof PlaybackCommandSchema>;

export const PlaybackSyncPulseSchema = z.object({
  sessionId: z.string(),
  queueItemId: z.number().int().positive().nullable(),
  songId: z.number().int().positive().nullable(),
  playing: z.boolean(),
  positionSeconds: z.number().min(0),
  durationSeconds: z.number().min(0),
  variant: z.enum(['original', 'instrumental']),
  lyricsFormat: z.enum(['lrc', 'elrc']),
  lrcOffsetMs: z.number().int(),
  elrcOffsetMs: z.number().int(),
  fenceToken: z.number().int().nonnegative(),
  sentAtMs: z.number().int(),
  seekEpoch: z.number().int().nonnegative().optional(),
  playbackEpoch: z.number().int().nonnegative().optional(),
});
export type PlaybackSyncPulse = z.infer<typeof PlaybackSyncPulseSchema>;

export const QueueItemDtoSchema = z.object({
  id: z.number().int().positive(),
  sessionId: z.string(),
  songId: z.number().int().positive().nullable(),
  downloadJobId: z.string().nullable(),
  downloadStatus: z.enum(['queued', 'downloading', 'processing', 'ready', 'failed']).nullable(),
  songTitle: z.string(),
  artistName: z.string(),
  userId: z.number().int().positive().nullable(),
  controllerId: z.string().nullable(),
  userName: z.string().nullable(),
  position: z.number().int().nonnegative(),
  status: z.enum(['queued', 'playing', 'played', 'skipped']),
  createdAt: z.string(),
});
export type QueueItemDto = z.infer<typeof QueueItemDtoSchema>;

export const SessionStateDtoSchema = z.object({
  session: z.object({
    id: z.string(),
    roomCode: z.string(),
    name: z.string(),
    hostUserId: z.number().int().positive(),
    status: z.enum(['active', 'closed']),
    lastHostHeartbeatAt: z.string(),
    fenceToken: z.number().int().nonnegative(),
    createdAt: z.string(),
    closedAt: z.string().nullable(),
  }),
  playback: PlaybackSyncPulseSchema,
  queue: z.array(QueueItemDtoSchema),
  degradedCoordination: z.boolean().default(false),
});
export type SessionStateDto = z.infer<typeof SessionStateDtoSchema>;
