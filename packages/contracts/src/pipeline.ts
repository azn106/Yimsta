import { z } from 'zod';

export const ResolveQuerySchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ResolveQueryRequest = z.infer<typeof ResolveQuerySchema>;

export const ResolvedTrackSchema = z.object({
  id: z.string(),
  title: z.string(),
  artist: z.string(),
  artists: z.array(z.string()).default([]),
  album: z.string().nullable().default(null),
  duration: z.number().int().nonnegative().default(0),
  source: z.enum(['spotify', 'youtube']),
  spotifyUrl: z.string().optional(),
  youtubeUrl: z.string().optional(),
  artworkUrl: z.string().nullable().default(null),
});
export type ResolvedTrack = z.infer<typeof ResolvedTrackSchema>;

export const CreateDownloadJobSchema = z.object({
  urlOrQuery: z.string().trim().min(1).max(500).optional(),
  libraryId: z.number().int().positive().optional(),
  tracks: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        artist: z.string().trim().min(1).max(200),
        album: z.string().trim().max(200).optional(),
        duration: z.number().int().nonnegative().optional(),
        spotifyUrl: z.string().optional(),
        youtubeUrl: z.string().optional(),
        artworkUrl: z.string().optional(),
        sessionId: z.string().optional(),
        queueItemId: z.number().int().positive().optional(),
      }),
    )
    .optional(),
});
export type CreateDownloadJobRequest = z.infer<typeof CreateDownloadJobSchema>;

export const ReplaceAudioRequestSchema = z.object({
  youtubeUrl: z.string().trim().min(1).max(500),
  reSeparateInstrumental: z.boolean().default(true),
  refetchLyrics: z.boolean().default(false),
});
export type ReplaceAudioRequest = z.infer<typeof ReplaceAudioRequestSchema>;

export const ReplaceInstrumentalRequestSchema = z
  .object({
    refetchLyrics: z.boolean().default(false),
  })
  .optional()
  .default({ refetchLyrics: false });
export type ReplaceInstrumentalRequest = z.infer<typeof ReplaceInstrumentalRequestSchema>;

export type ReplacementJobType = 'replace_audio' | 'replace_instrumental';
export type ReplacementJobStatus =
  | 'queued'
  | 'downloading'
  | 'processing'
  | 'separating'
  | 'finalising'
  | 'ready'
  | 'completed'
  | 'failed'
  | 'cancelled';

// Strictly excludes retired downloader_concurrency setting
export const DownloaderSettingsSchema = z.object({
  autoSeparateInstrumental: z.boolean().default(true),
  autoFetchLyrics: z.boolean().default(true),
  audioBitrateKbps: z.number().int().min(128).max(320).default(320),
});
export type DownloaderSettings = z.infer<typeof DownloaderSettingsSchema>;
