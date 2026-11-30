import { z } from 'zod';

export const CreateLibrarySchema = z.object({
  name: z.string().trim().min(1).max(100),
  path: z.string().trim().min(1).max(512),
});
export type CreateLibraryRequest = z.infer<typeof CreateLibrarySchema>;

export const CreatePlaylistSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional().nullable(),
  isPublic: z.boolean().default(false),
});
export type CreatePlaylistRequest = z.infer<typeof CreatePlaylistSchema>;

export const SpotifyPlaylistImportSchema = z.object({
  url: z.string().trim().min(1).max(500),
});
export type SpotifyPlaylistImportRequest = z.infer<typeof SpotifyPlaylistImportSchema>;

export const UpdatePlaylistSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional().nullable(),
  isPublic: z.boolean().optional(),
});
export type UpdatePlaylistRequest = z.infer<typeof UpdatePlaylistSchema>;

export const AddPlaylistSongsSchema = z.object({
  songIds: z.array(z.number().int().positive()).min(1).max(500),
});
export type AddPlaylistSongsRequest = z.infer<typeof AddPlaylistSongsSchema>;

export const SharePlaylistSchema = z.object({
  userIds: z.array(z.number().int().positive()).max(100),
});
export type SharePlaylistRequest = z.infer<typeof SharePlaylistSchema>;

export const SongFilterQuerySchema = z.object({
  query: z.string().optional(),
  sort: z.enum(['title', 'artist', 'album', 'recent', 'duration']).default('title'),
  order: z.enum(['asc', 'desc']).default('asc'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  playlistId: z.coerce.number().int().positive().optional(),
  artistId: z.coerce.number().int().positive().optional(),
  albumId: z.coerce.number().int().positive().optional(),
  favoritesOnly: z.coerce.boolean().optional(),
  audioMode: z.enum(['original', 'instrumental']).optional(),
});
export type SongFilterQuery = z.infer<typeof SongFilterQuerySchema>;

export const SongDtoSchema = z.object({
  id: z.number().int().positive(),
  libraryId: z.number().int().positive(),
  artistId: z.number().int().positive(),
  artist: z.string(),
  artists: z.array(z.object({ id: z.number().int().positive(), name: z.string() })),
  albumId: z.number().int().positive().nullable(),
  album: z.string().nullable(),
  title: z.string(),
  duration: z.number().int().nonnegative(),
  variant: z.enum(['original', 'instrumental', 'vocal']),
  hasOriginal: z.boolean(),
  hasInstrumental: z.boolean(),
  hasLrc: z.boolean(),
  hasElrc: z.boolean(),
  lrcOffsetMs: z.number().int(),
  elrcOffsetMs: z.number().int(),
  artworkUrl: z.string().nullable(),
  artistArtworkUrl: z.string().nullable().optional(),
  albumArtworkUrl: z.string().nullable().optional(),
  year: z.number().int().nullable().optional(),
  trackNumber: z.number().int().nullable().optional(),
  discNumber: z.number().int().nullable().optional(),
  genre: z.string().nullable().optional(),
  isrc: z.string().nullable().optional(),
  albumArtist: z.string().nullable().optional(),
  activeAssetVersion: z.number().int().positive(),
  createdAt: z.string(),
});
export type SongDto = z.infer<typeof SongDtoSchema>;
