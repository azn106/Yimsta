import { z } from 'zod';

export const ResolveQuerySchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ResolveQueryRequest = z.infer<typeof ResolveQuerySchema>;

export const TrackMetadataExtrasSchema = z.object({
  artists: z.array(z.string()).default([]),
  albumArtist: z.string().trim().max(200).nullable().optional(),
  trackNumber: z.number().int().positive().nullable().optional(),
  totalTracks: z.number().int().positive().nullable().optional(),
  discNumber: z.number().int().positive().nullable().optional(),
  releaseYear: z.number().int().min(1900).max(2100).nullable().optional(),
  releaseDate: z.string().trim().max(32).nullable().optional(),
  genre: z.string().trim().max(120).nullable().optional(),
  isrc: z.string().trim().max(32).nullable().optional(),
  spotifyId: z.string().trim().max(128).nullable().optional(),
  provenance: z.string().trim().max(200).nullable().optional(),
});

export const ResolvedTrackSchema = z.object({
  id: z.string(),
  title: z.string(),
  artist: z.string(),
  artists: z.array(z.string()).default([]),
  album: z.string().nullable().default(null),
  albumArtist: z.string().nullable().optional(),
  duration: z.number().int().nonnegative().default(0),
  trackNumber: z.number().int().positive().nullable().optional(),
  totalTracks: z.number().int().positive().nullable().optional(),
  discNumber: z.number().int().positive().nullable().optional(),
  releaseYear: z.number().int().nullable().optional(),
  releaseDate: z.string().nullable().optional(),
  genre: z.string().nullable().optional(),
  isrc: z.string().nullable().optional(),
  spotifyId: z.string().nullable().optional(),
  provenance: z.string().nullable().optional(),
  source: z.enum(['spotify', 'youtube']),
  spotifyUrl: z.string().optional(),
  youtubeUrl: z.string().optional(),
  artworkUrl: z.string().nullable().default(null),
});
export type ResolvedTrack = z.infer<typeof ResolvedTrackSchema>;

export const CreateDownloadJobSchema = z.object({
  urlOrQuery: z.string().trim().min(1).max(500).optional(),
  libraryId: z.number().int().positive().optional(),
  playlistId: z.number().int().positive().optional(),
  playlistName: z.string().trim().min(1).max(100).optional(),
  tracks: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        artist: z.string().trim().min(1).max(200),
        artists: z.array(z.string()).optional(),
        album: z.string().trim().max(200).optional(),
        albumArtist: z.string().trim().max(200).optional(),
        duration: z.number().int().nonnegative().optional(),
        trackNumber: z.number().int().positive().optional(),
        totalTracks: z.number().int().positive().optional(),
        discNumber: z.number().int().positive().optional(),
        releaseYear: z.number().int().min(1900).max(2100).optional(),
        releaseDate: z.string().trim().max(32).optional(),
        genre: z.string().trim().max(120).optional(),
        isrc: z.string().trim().max(32).optional(),
        spotifyId: z.string().trim().max(128).optional(),
        provenance: z.string().trim().max(200).optional(),
        spotifyUrl: z.string().optional(),
        youtubeUrl: z.string().optional(),
        artworkUrl: z.string().optional(),
        sessionId: z.string().optional(),
        queueItemId: z.number().int().positive().optional(),
        position: z.number().int().nonnegative().optional(),
      }),
    )
    .max(100)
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

export type DownloadJobStatus =
  | 'queued'
  | 'downloading'
  | 'processing'
  | 'cancelling'
  | 'ready'
  | 'failed'
  | 'cancelled';

export type DownloadTrackJobStatus =
  | 'queued'
  | 'downloading'
  | 'processing'
  | 'cancelling'
  | 'ready'
  | 'failed'
  | 'cancelled';

export type ReplacementJobType = 'replace_audio' | 'replace_instrumental';
export type ReplacementJobStatus =
  | 'queued'
  | 'downloading'
  | 'processing'
  | 'separating'
  | 'finalising'
  | 'cancelling'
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
