import { z } from 'zod';

export const LyricProviderIdSchema = z.enum(['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib']);
export type LyricProviderId = z.infer<typeof LyricProviderIdSchema>;

export const UpdateLyricsOffsetSchema = z.object({
  format: z.enum(['lrc', 'elrc']),
  offsetMs: z.number().int().min(-30000).max(30000),
});
export type UpdateLyricsOffsetRequest = z.infer<typeof UpdateLyricsOffsetSchema>;

export const SaveSongLyricsSchema = z.object({
  format: z.enum(['lrc', 'elrc']),
  content: z.string().min(1).max(500_000),
});
export type SaveSongLyricsRequest = z.infer<typeof SaveSongLyricsSchema>;

export const LyricsAppearancePayloadSchema = z.object({
  settings: z.record(z.unknown()),
});

export const LyricsProviderSettingsSchema = z.object({
  providers: z.array(LyricProviderIdSchema).min(1).max(5),
  musixmatchToken: z.string().max(512).optional().nullable(),
  leadInMs: z.number().int().min(0).max(5000).default(500),
});
export type LyricsProviderSettings = z.infer<typeof LyricsProviderSettingsSchema>;

export const BackgroundMusicSettingsPayloadSchema = z.object({
  settings: z.object({
    enabled: z.boolean(),
    volume: z.number().int().min(0).max(100),
    playlistId: z.string().nullable(),
    audioMode: z.enum(['instrumental', 'original']),
    crossfadeEnabled: z.boolean(),
    crossfadeDuration: z.number().int().min(2).max(12),
  }),
});

export const KaraokeDefaultsSettingsPayloadSchema = z.object({
  settings: z.object({
    audioMode: z.enum(['instrumental', 'original']),
    lyricsMode: z.enum(['elrc', 'lrc']),
  }),
});
