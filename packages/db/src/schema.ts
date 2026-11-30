import { sql } from 'drizzle-orm';
import {
  pgTable,
  serial,
  text,
  integer,
  boolean,
  timestamp,
  bigint,
  jsonb,
  uniqueIndex,
  unique,
  index,
  primaryKey,
  uuid,
  check,
  foreignKey,
} from 'drizzle-orm/pg-core';

// Domain 7: Auth & Settings
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    publicId: uuid('public_id').notNull().defaultRandom().unique(),
    username: text('username').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull().default('user'), // 'admin' | 'user'
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('chk_users_role', sql`${table.role} IN ('user', 'admin')`)],
);

export const userSessions = pgTable(
  'user_sessions',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenJti: text('token_jti').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    userAgent: text('user_agent'),
    ipHash: text('ip_hash'),
  },
  (table) => [index('user_sessions_user_active_idx').on(table.userId, table.expiresAt)],
);

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Domain 4: Media Library & Catalog
export const libraries = pgTable('libraries', {
  id: serial('id').primaryKey(),
  publicId: uuid('public_id').notNull().defaultRandom().unique(),
  name: text('name').notNull(),
  path: text('path').notNull().unique(),
  lastScannedAt: timestamp('last_scanned_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const artists = pgTable(
  'artists',
  {
    id: serial('id').primaryKey(),
    publicId: uuid('public_id').notNull().defaultRandom().unique(),
    name: text('name').notNull().unique(),
    artworkPath: text('artwork_path'),
    artworkSource: text('artwork_source'),
    artworkSourceUrl: text('artwork_source_url'),
    artworkVerified: boolean('artwork_verified').notNull().default(false),
    artworkFetchedAt: timestamp('artwork_fetched_at', { withTimezone: true }),
    artworkRefreshAfter: timestamp('artwork_refresh_after', { withTimezone: true }),
    artworkLibraryId: integer('artwork_library_id').references(() => libraries.id, { onDelete: 'set null' }),
    musicbrainzId: text('musicbrainz_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('artists_artwork_refresh_idx')
      .on(table.artworkRefreshAfter)
      .where(sql`${table.artworkRefreshAfter} IS NOT NULL`),
    uniqueIndex('artists_musicbrainz_uidx')
      .on(sql`LOWER(BTRIM(${table.musicbrainzId}))`)
      .where(sql`${table.musicbrainzId} IS NOT NULL AND BTRIM(${table.musicbrainzId}) <> ''`),
  ],
);

export const albums = pgTable(
  'albums',
  {
    id: serial('id').primaryKey(),
    publicId: uuid('public_id').notNull().defaultRandom().unique(),
    artistId: integer('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    year: integer('year'),
    artworkPath: text('artwork_path'),
    musicbrainzReleaseId: text('musicbrainz_release_id'),
    musicbrainzReleaseGroupId: text('musicbrainz_release_group_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('albums_artist_title_uidx').on(table.artistId, table.title),
    uniqueIndex('albums_musicbrainz_release_uidx')
      .on(sql`LOWER(BTRIM(${table.musicbrainzReleaseId}))`)
      .where(sql`${table.musicbrainzReleaseId} IS NOT NULL AND BTRIM(${table.musicbrainzReleaseId}) <> ''`),
  ],
);

export const songs = pgTable(
  'songs',
  {
    id: serial('id').primaryKey(),
    publicId: uuid('public_id').notNull().defaultRandom().unique(),
    libraryId: integer('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    artistId: integer('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    albumId: integer('album_id').references(() => albums.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    normalizedTitle: text('normalized_title').notNull(),
    mainAudioPath: text('main_audio_path'),
    instrumentalAudioPath: text('instrumental_audio_path'),
    duration: integer('duration').notNull().default(0),
    trackNumber: integer('track_number'),
    discNumber: integer('disc_number'),
    genre: text('genre'),
    year: integer('year'),
    albumArtist: text('album_artist'),
    releaseDate: text('release_date'),
    isrc: text('isrc'),
    musicbrainzRecordingId: text('musicbrainz_recording_id'),
    metadataProvenance: text('metadata_provenance'),
    variant: text('variant').notNull().default('original'), // 'original' | 'instrumental' | 'vocal'
    fileSize: bigint('file_size', { mode: 'number' }).notNull().default(0),
    format: text('format').notNull().default('mp3'),
    artworkPath: text('artwork_path'),
    // Lyric offsets intentionally allow negative numbers for lead-in sync adjustments.
    lyricOffsetMs: integer('lyric_offset_ms').notNull().default(0),
    lrcOffsetMs: integer('lrc_offset_ms').notNull().default(0),
    elrcOffsetMs: integer('elrc_offset_ms').notNull().default(0),
    activeAssetVersion: integer('active_asset_version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('songs_library_idx').on(table.libraryId),
    index('songs_norm_title_idx').on(table.normalizedTitle),
    index('idx_songs_artist_id').on(table.artistId),
    index('idx_songs_album_id').on(table.albumId),
    index('songs_musicbrainz_recording_idx')
      .on(table.musicbrainzRecordingId)
      .where(sql`${table.musicbrainzRecordingId} IS NOT NULL AND BTRIM(${table.musicbrainzRecordingId}) <> ''`),
    check('chk_songs_variant', sql`${table.variant} IN ('original', 'instrumental', 'vocal')`),
    check('chk_songs_duration', sql`${table.duration} >= 0`),
    check('chk_songs_file_size', sql`${table.fileSize} >= 0`),
    check('chk_songs_track_number', sql`${table.trackNumber} IS NULL OR ${table.trackNumber} > 0`),
    check('chk_songs_disc_number', sql`${table.discNumber} IS NULL OR ${table.discNumber} > 0`),
    check('chk_songs_active_asset_version', sql`${table.activeAssetVersion} >= 1`),
  ],
);

export const songArtists = pgTable(
  'song_artists',
  {
    id: serial('id').primaryKey(),
    songId: integer('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    artistId: integer('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
  },
  (table) => [
    uniqueIndex('song_artists_song_artist_uidx').on(table.songId, table.artistId),
    index('idx_song_artists_artist_id').on(table.artistId),
    check('chk_song_artists_position', sql`${table.position} >= 0`),
  ],
);

// Domain 4: Normalized Music Catalogue Relationships
export const genres = pgTable(
  'genres',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    normalizedName: text('normalized_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('genres_normalized_name_uidx').on(table.normalizedName),
    check('genres_name_nonempty_check', sql`BTRIM(${table.name}) <> ''`),
    check('genres_normalized_name_nonempty_check', sql`BTRIM(${table.normalizedName}) <> ''`),
  ],
);

export const albumArtists = pgTable(
  'album_artists',
  {
    id: serial('id').primaryKey(),
    albumId: integer('album_id').notNull().references(() => albums.id, { onDelete: 'cascade' }),
    artistId: integer('artist_id').notNull().references(() => artists.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
  },
  (table) => [
    uniqueIndex('album_artists_album_artist_uidx').on(table.albumId, table.artistId),
    uniqueIndex('album_artists_album_position_uidx').on(table.albumId, table.position),
    index('album_artists_artist_idx').on(table.artistId),
    check('album_artists_position_check', sql`${table.position} >= 0`),
  ],
);

export const songGenres = pgTable(
  'song_genres',
  {
    id: serial('id').primaryKey(),
    songId: integer('song_id').notNull().references(() => songs.id, { onDelete: 'cascade' }),
    genreId: integer('genre_id').notNull().references(() => genres.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
  },
  (table) => [
    uniqueIndex('song_genres_song_genre_uidx').on(table.songId, table.genreId),
    uniqueIndex('song_genres_song_position_uidx').on(table.songId, table.position),
    index('song_genres_genre_idx').on(table.genreId),
    check('song_genres_position_check', sql`${table.position} >= 0`),
  ],
);

export const albumGenres = pgTable(
  'album_genres',
  {
    id: serial('id').primaryKey(),
    albumId: integer('album_id').notNull().references(() => albums.id, { onDelete: 'cascade' }),
    genreId: integer('genre_id').notNull().references(() => genres.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
  },
  (table) => [
    uniqueIndex('album_genres_album_genre_uidx').on(table.albumId, table.genreId),
    uniqueIndex('album_genres_album_position_uidx').on(table.albumId, table.position),
    index('album_genres_genre_idx').on(table.genreId),
    check('album_genres_position_check', sql`${table.position} >= 0`),
  ],
);

// Domain 5: Lyrics
export const lyrics = pgTable('lyrics', {
  id: serial('id').primaryKey(),
  songId: integer('song_id')
    .notNull()
    .unique()
    .references(() => songs.id, { onDelete: 'cascade' }),
  lrcPath: text('lrc_path').notNull().default(''),
  elrcPath: text('elrc_path'),
  source: text('source'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const lyricAssets = pgTable(
  'lyric_assets',
  {
    id: serial('id').primaryKey(),
    songId: integer('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    format: text('format').notNull(),
    language: text('language').notNull().default('und'),
    filePath: text('file_path').notNull(),
    source: text('source'),
    sourceUrl: text('source_url'),
    checksum: text('checksum'),
    revision: integer('revision').notNull().default(1),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('lyric_assets_format_check', sql`${table.format} IN ('lrc', 'elrc', 'txt')`),
    check('lyric_assets_language_nonempty_check', sql`BTRIM(${table.language}) <> ''`),
    check('lyric_assets_file_path_nonempty_check', sql`BTRIM(${table.filePath}) <> ''`),
    check('lyric_assets_revision_positive_check', sql`${table.revision} > 0`),
    uniqueIndex('lyric_assets_song_format_language_revision_uidx').on(
      table.songId,
      table.format,
      table.language,
      table.revision,
    ),
    uniqueIndex('lyric_assets_one_active_variant_uidx')
      .on(table.songId, table.format, table.language)
      .where(sql`${table.isActive} = TRUE`),
    index('lyric_assets_song_active_idx').on(table.songId, table.isActive, table.format),
  ],
);

export const playlists = pgTable(
  'playlists',
  {
    id: serial('id').primaryKey(),
    publicId: uuid('public_id').notNull().defaultRandom().unique(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    isPublic: boolean('is_public').notNull().default(false),
    coverPath: text('cover_path'),
    sourceType: text('source_type'),
    sourceId: text('source_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('playlists_owner_updated_idx').on(table.userId, table.updatedAt),
    index('playlists_public_updated_idx').on(table.isPublic, table.updatedAt),
  ],
);

export const playlistSongs = pgTable(
  'playlist_songs',
  {
    id: serial('id').primaryKey(),
    playlistId: integer('playlist_id')
      .notNull()
      .references(() => playlists.id, { onDelete: 'cascade' }),
    songId: integer('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('playlist_songs_uidx').on(table.playlistId, table.songId),
    check('chk_playlist_songs_position', sql`${table.position} >= 0`),
  ],
);

export const playlistShares = pgTable(
  'playlist_shares',
  {
    id: serial('id').primaryKey(),
    playlistId: integer('playlist_id')
      .notNull()
      .references(() => playlists.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull().default('view'),
    sharedAt: timestamp('shared_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('playlist_shares_uidx').on(table.playlistId, table.userId),
    check('playlist_shares_permission_check', sql`${table.permission} IN ('view', 'edit')`),
  ],
);

export const favorites = pgTable(
  'favorites',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    songId: integer('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('favorites_user_song_uidx').on(table.userId, table.songId)],
);

// Domain 3: Session & Playback Coordination
export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    roomCode: text('room_code').notNull().unique(),
    name: text('name').notNull(),
    hostUserId: integer('host_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    hostDevice: text('host_device'),
    status: text('status').notNull().default('active'), // 'active' | 'closed'
    fenceToken: bigint('fence_token', { mode: 'number' }).notNull().default(1),
    lastHostHeartbeatAt: timestamp('last_host_heartbeat_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (table) => [
    index('sessions_status_heartbeat_idx').on(table.status, table.lastHostHeartbeatAt),
    check('chk_sessions_status', sql`${table.status} IN ('active', 'closed')`),
    check('chk_sessions_fence_token', sql`${table.fenceToken} >= 1`),
  ],
);

export const roomControllers = pgTable(
  'room_controllers',
  {
    id: serial('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    controllerId: text('controller_id').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    guestName: text('guest_name'),
    device: text('device'),
    connectionState: text('connection_state').notNull().default('connected'),
    displayName: text('display_name').notNull(),
    clientType: text('client_type').notNull().default('singer'), // 'singer' | 'display'
    tokenJti: text('token_jti').notNull(),
    revoked: boolean('revoked').notNull().default(false),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('room_controllers_session_ctrl_uidx').on(table.sessionId, table.controllerId),
    index('room_controllers_user_idx').on(table.userId),
    check(
      'chk_room_controllers_connection_state',
      sql`${table.connectionState} IN ('connected', 'disconnected')`,
    ),
    check('chk_room_controllers_client_type', sql`${table.clientType} IN ('singer', 'display')`),
  ],
);

// Domain 6 (parent job table declared before queueItems for clean FK declaration)
export const downloadJobs = pgTable(
  'download_jobs',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    admissionKey: text('admission_key'),
    libraryId: integer('library_id').references(() => libraries.id, { onDelete: 'set null' }),
    sourceUrlOrQuery: text('source_url_or_query').notNull(),
    playlistName: text('playlist_name'),
    playlistId: integer('playlist_id').references(() => playlists.id, { onDelete: 'set null' }),
    type: text('type').notNull().default('playlist'),
    libraryPath: text('library_path'),
    format: text('format').notNull().default('mp3'),
    quality: text('quality').notNull().default('320k'),
    embedMetadata: boolean('embed_metadata').notNull().default(true),
    embedArtwork: boolean('embed_artwork').notNull().default(true),
    downloadLyrics: boolean('download_lyrics').notNull().default(true),
    lyricsProviders: text('lyrics_providers'),
    folderStructure: text('folder_structure').notNull().default('artist/album'),
    playlistFolder: boolean('playlist_folder').notNull().default(false),
    status: text('status').notNull().default('queued'), // 'queued'|'downloading'|'processing'|'cancelling'|'ready'|'failed'|'cancelled'
    totalTracks: integer('total_tracks').notNull().default(1),
    completedTracks: integer('completed_tracks').notNull().default(0),
    failedTracks: integer('failed_tracks').notNull().default(0),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('download_jobs_user_created_idx').on(table.userId, table.createdAt),
    index('idx_download_jobs_status').on(table.status),
    check(
      'chk_download_jobs_status',
      sql`${table.status} IN ('queued', 'downloading', 'processing', 'cancelling', 'ready', 'failed', 'cancelled')`,
    ),
    check('chk_download_jobs_total_tracks', sql`${table.totalTracks} >= 0`),
    check('chk_download_jobs_completed_tracks', sql`${table.completedTracks} >= 0`),
    check('chk_download_jobs_failed_tracks', sql`${table.failedTracks} >= 0`),
  ],
);

export const downloadJobAdmissions = pgTable(
  'download_job_admissions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    admissionKey: text('admission_key').notNull(),
    admittedAt: timestamp('admitted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('download_job_admissions_user_time_idx').on(table.admissionKey, table.admittedAt),
  ],
);

export const queueItems = pgTable(
  'queue_items',
  {
    id: serial('id').primaryKey(),
    publicId: uuid('public_id').notNull().defaultRandom().unique(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    songId: integer('song_id').references(() => songs.id, { onDelete: 'set null' }),
    downloadJobId: text('download_job_id').references(() => downloadJobs.id, { onDelete: 'set null' }),
    downloadStatus: text('download_status'), // 'queued'|'downloading'|'processing'|'ready'|'failed'|null
    songTitle: text('song_title').notNull(),
    artistName: text('artist_name').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    controllerId: text('controller_id'),
    userName: text('user_name'),
    guestName: text('guest_name'),
    tempArtworkUrl: text('temp_artwork_url'),
    downloadTrackId: text('download_track_id'),
    position: integer('position').notNull().default(0),
    status: text('status').notNull().default('queued'), // 'queued'|'playing'|'played'|'skipped'
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('queue_items_session_pos_idx').on(table.sessionId, table.position),
    index('queue_items_download_job_idx').on(table.downloadJobId),
    index('queue_items_session_status_pos_idx').on(table.sessionId, table.status, table.position),
    index('idx_queue_items_session_controller').on(table.sessionId, table.controllerId),
    unique('queue_items_session_id_id_uidx').on(table.sessionId, table.id),
    uniqueIndex('queue_items_one_playing_per_session_uidx')
      .on(table.sessionId)
      .where(sql`${table.status} = 'playing'`),
    // Authoritative SQL migrations (0004 & 0005) enforce PostgreSQL 15+ column-specific
    // `ON DELETE SET NULL (controller_id)` so `session_id` (NOT NULL) is preserved.
    // drizzle-orm@0.41.0 / drizzle-kit@0.30.6 cannot represent column-specific SET NULL
    // targets, so `.onDelete('set null')` is intentionally omitted to avoid whole-tuple SET NULL drift.
    foreignKey({
      name: 'fk_queue_items_room_controller',
      columns: [table.sessionId, table.controllerId],
      foreignColumns: [roomControllers.sessionId, roomControllers.controllerId],
    }),
    check(
      'chk_queue_items_status',
      sql`${table.status} IN ('queued', 'playing', 'played', 'skipped')`,
    ),
    check(
      'chk_queue_items_download_status',
      sql`${table.downloadStatus} IS NULL OR ${table.downloadStatus} IN ('queued', 'downloading', 'processing', 'ready', 'failed')`,
    ),
    check('chk_queue_items_position', sql`${table.position} >= 0`),
  ],
);

export const roomStates = pgTable(
  'room_states',
  {
    sessionId: text('session_id')
      .primaryKey()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    currentQueueItemId: integer('current_queue_item_id'),
    currentSongId: integer('current_song_id').references(() => songs.id, { onDelete: 'set null' }),
    playbackEpoch: bigint('playback_epoch', { mode: 'number' }).notNull().default(0),
    queueVersion: bigint('queue_version', { mode: 'number' }).notNull().default(0),
    seekEpoch: bigint('seek_epoch', { mode: 'number' }).notNull().default(0),
    currentSongStartedAt: timestamp('current_song_started_at', { withTimezone: true }),
    playing: boolean('playing').notNull().default(false),
    positionSeconds: integer('position_seconds').notNull().default(0),
    positionMs: integer('position_ms').notNull().default(0),
    durationSeconds: integer('duration_seconds').notNull().default(0),
    variant: text('variant').notNull().default('instrumental'),
    lyricsFormat: text('lyrics_format').notNull().default('elrc'),
    // Lyric offsets intentionally allow negative numbers for lead-in sync adjustments.
    lrcOffsetMs: integer('lrc_offset_ms').notNull().default(0),
    elrcOffsetMs: integer('elrc_offset_ms').notNull().default(0),
    lyricsSettings: jsonb('lyrics_settings'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_room_states_current_song').on(table.currentSongId),
    index('idx_room_states_current_queue_item').on(table.currentQueueItemId),
    // Authoritative SQL migration 0005 enforces PostgreSQL 15+ column-specific
    // `ON DELETE SET NULL (current_queue_item_id)` to prevent cross-room queue references.
    // drizzle-orm@0.41.0 / drizzle-kit@0.30.6 cannot represent column-specific SET NULL
    // targets, so `.onDelete('set null')` is intentionally omitted to avoid whole-tuple SET NULL drift.
    foreignKey({
      name: 'fk_room_states_current_queue_item',
      columns: [table.sessionId, table.currentQueueItemId],
      foreignColumns: [queueItems.sessionId, queueItems.id],
    }),
    check('chk_room_states_variant', sql`${table.variant} IN ('original', 'instrumental')`),
    check('chk_room_states_lyrics_format', sql`${table.lyricsFormat} IN ('lrc', 'elrc')`),
    check('chk_room_states_playback_epoch', sql`${table.playbackEpoch} >= 0`),
    check('chk_room_states_queue_version', sql`${table.queueVersion} >= 0`),
    check('chk_room_states_seek_epoch', sql`${table.seekEpoch} >= 0`),
    check('chk_room_states_position_seconds', sql`${table.positionSeconds} >= 0`),
    check('chk_room_states_position_ms', sql`${table.positionMs} >= 0`),
    check('chk_room_states_duration_seconds', sql`${table.durationSeconds} >= 0`),
  ],
);

export const downloadTrackJobs = pgTable(
  'download_track_jobs',
  {
    id: text('id').primaryKey(),
    downloadJobId: text('download_job_id')
      .notNull()
      .references(() => downloadJobs.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    artist: text('artist').notNull(),
    album: text('album'),
    duration: integer('duration').notNull().default(0),
    spotifyUrl: text('spotify_url'),
    youtubeUrl: text('youtube_url'),
    artworkUrl: text('artwork_url'),
    trackNumber: integer('track_number'),
    discNumber: integer('disc_number'),
    releaseYear: integer('release_year'),
    progress: integer('progress').notNull().default(0),
    retryCount: integer('retry_count').notNull().default(0),
    sourceUrl: text('source_url'),
    outputPath: text('output_path'),
    position: integer('position').notNull().default(0),
    metadata: jsonb('metadata'),
    status: text('status').notNull().default('queued'),
    songId: integer('song_id').references(() => songs.id, { onDelete: 'set null' }),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    queueItemId: integer('queue_item_id').references(() => queueItems.id, { onDelete: 'set null' }),
    error: text('error'),
    aggregateVersion: integer('aggregate_version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('download_track_jobs_job_idx').on(table.downloadJobId),
    index('download_track_jobs_status_idx').on(table.status, table.updatedAt),
    index('idx_download_track_jobs_session').on(table.sessionId),
    index('idx_download_track_jobs_queue_item').on(table.queueItemId),
    // Authoritative SQL migration 0005 enforces PostgreSQL 15+ column-specific
    // `ON DELETE SET NULL (queue_item_id)` so cross-room queue references are rejected.
    // drizzle-orm@0.41.0 / drizzle-kit@0.30.6 cannot represent column-specific SET NULL
    // targets, so `.onDelete('set null')` is intentionally omitted to avoid whole-tuple SET NULL drift.
    // SQL migration 0006 enforces `chk_download_track_jobs_queue_item_requires_session`
    // so NULL session_id cannot bypass composite MATCH SIMPLE validation when queue_item_id
    // is non-NULL, and clears queue_item_id before session deletion.
    foreignKey({
      name: 'fk_download_track_jobs_room_queue_item',
      columns: [table.sessionId, table.queueItemId],
      foreignColumns: [queueItems.sessionId, queueItems.id],
    }),
    check(
      'chk_download_track_jobs_queue_item_requires_session',
      sql`${table.queueItemId} IS NULL OR ${table.sessionId} IS NOT NULL`,
    ),
    check(
      'chk_download_track_jobs_status',
      sql`${table.status} IN ('queued', 'downloading', 'processing', 'cancelling', 'ready', 'failed', 'cancelled')`,
    ),
    check('chk_download_track_jobs_duration', sql`${table.duration} >= 0`),
    check(
      'chk_download_track_jobs_track_number',
      sql`${table.trackNumber} IS NULL OR ${table.trackNumber} > 0`,
    ),
    check(
      'chk_download_track_jobs_disc_number',
      sql`${table.discNumber} IS NULL OR ${table.discNumber} > 0`,
    ),
    check(
      'chk_download_track_jobs_progress',
      sql`${table.progress} >= 0 AND ${table.progress} <= 100`,
    ),
    check('chk_download_track_jobs_retry_count', sql`${table.retryCount} >= 0`),
    check('chk_download_track_jobs_position', sql`${table.position} >= 0`),
    check('chk_download_track_jobs_aggregate_version', sql`${table.aggregateVersion} >= 0`),
  ],
);

export const replacementJobs = pgTable(
  'replacement_jobs',
  {
    id: text('id').primaryKey(),
    songId: integer('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    type: text('type').notNull().default('replace_audio'),
    youtubeUrl: text('youtube_url'),
    reSeparateInstrumental: boolean('re_separate_instrumental').notNull().default(true),
    refetchLyrics: boolean('refetch_lyrics').notNull().default(false),
    status: text('status').notNull().default('queued'),
    progress: integer('progress').notNull().default(0),
    message: text('message'),
    error: text('error'),
    rollbackError: text('rollback_error'),
    postCommitError: text('post_commit_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_replacement_jobs_status').on(table.status),
    index('idx_replacement_jobs_song_id').on(table.songId),
    uniqueIndex('replacement_jobs_one_active_per_song_uidx')
      .on(table.songId)
      .where(
        sql`${table.status} IN ('queued', 'downloading', 'processing', 'separating', 'finalising', 'cancelling')`,
      ),
    check(
      'chk_replacement_jobs_status',
      sql`${table.status} IN ('queued', 'downloading', 'processing', 'separating', 'finalising', 'cancelling', 'ready', 'completed', 'failed', 'cancelled')`,
    ),
    check(
      'chk_replacement_jobs_type',
      sql`${table.type} IN ('replace_audio', 'replace_instrumental')`,
    ),
    check(
      'chk_replacement_jobs_progress',
      sql`${table.progress} >= 0 AND ${table.progress} <= 100`,
    ),
  ],
);

export const songVerifiedSources = pgTable('song_verified_sources', {
  id: serial('id').primaryKey(),
  songId: integer('song_id')
    .notNull()
    .unique()
    .references(() => songs.id, { onDelete: 'cascade' }),
  youtubeUrl: text('youtube_url').notNull(),
  videoId: text('video_id'),
  sourceTitle: text('source_title'),
  sourceArtist: text('source_artist'),
  verified: boolean('verified').notNull().default(true),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
});

// Domain 8: Atomic Media Assets & Transactional Outbox
export const mediaAssets = pgTable(
  'media_assets',
  {
    id: text('id').primaryKey(),
    songId: integer('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    variant: text('variant').notNull(), // 'original' | 'instrumental'
    version: integer('version').notNull(),
    relativePath: text('relative_path').notNull(),
    sha256: text('sha256').notNull(),
    byteSize: bigint('byte_size', { mode: 'number' }).notNull(),
    state: text('state').notNull().default('staged'), // 'staged'|'active'|'superseded'|'failed'|'activating'
    replacementJobId: text('replacement_job_id').references(() => replacementJobs.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('media_assets_song_var_ver_uidx').on(table.songId, table.variant, table.version),
    uniqueIndex('media_assets_one_active_per_variant_uidx')
      .on(table.songId, table.variant)
      .where(sql`${table.state} = 'active'`),
    index('idx_media_assets_replacement_job').on(table.replacementJobId),
    check('chk_media_assets_variant', sql`${table.variant} IN ('original', 'instrumental')`),
    check(
      'chk_media_assets_state',
      sql`${table.state} IN ('staged', 'active', 'superseded', 'failed', 'activating')`,
    ),
    check('chk_media_assets_version', sql`${table.version} >= 1`),
    check('chk_media_assets_bytes', sql`${table.byteSize} >= 0`),
  ],
);

export const mediaActivationJournals = pgTable(
  'media_activation_journals',
  {
    id: text('id').primaryKey(),
    songId: integer('song_id')
      .notNull()
      .references(() => songs.id, { onDelete: 'cascade' }),
    replacementJobId: text('replacement_job_id').references(() => replacementJobs.id, {
      onDelete: 'set null',
    }),
    variant: text('variant').notNull(),
    previousAssetId: text('previous_asset_id'),
    previousVersion: integer('previous_version'),
    previousAudioPath: text('previous_audio_path'),
    proposedAssetId: text('proposed_asset_id').notNull(),
    proposedVersion: integer('proposed_version').notNull(),
    fsActivated: boolean('fs_activated').notNull().default(false),
    pgCommitted: boolean('pg_committed').notNull().default(false),
    status: text('status').notNull().default('intent'),
    recoveryRequired: boolean('recovery_required').notNull().default(false),
    recoveryCompleted: boolean('recovery_completed').notNull().default(false),
    failureReason: text('failure_reason'),
    rollbackError: text('rollback_error'),
    postCommitError: text('post_commit_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('media_activation_journals_song_idx').on(table.songId, table.variant, table.status),
    index('media_activation_journals_job_idx').on(table.replacementJobId),
    check(
      'chk_media_activation_journals_variant',
      sql`${table.variant} IN ('original', 'instrumental')`,
    ),
    check(
      'chk_media_activation_journals_status',
      sql`${table.status} IN ('intent', 'fs_activated', 'pg_committed', 'committed', 'rollback_required', 'rolled_back', 'rollback_failed', 'recovered')`,
    ),
    check(
      'chk_media_activation_journals_prev_version',
      sql`${table.previousVersion} IS NULL OR ${table.previousVersion} >= 1`,
    ),
    check('chk_media_activation_journals_prop_version', sql`${table.proposedVersion} >= 1`),
  ],
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    eventId: text('event_id').primaryKey(),
    sequenceNo: serial('sequence_no'),
    eventType: text('event_type').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    aggregateVersion: integer('aggregate_version').notNull(),
    traceId: text('trace_id').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull().default('pending'), // 'pending'|'published'|'dead_letter'
    retryCount: integer('retry_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('outbox_agg_ver_uidx').on(
      table.aggregateType,
      table.aggregateId,
      table.aggregateVersion,
    ),
    index('outbox_pending_idx').on(table.status, table.nextAttemptAt, table.sequenceNo),
    check(
      'chk_outbox_events_status',
      sql`${table.status} IN ('pending', 'published', 'dead_letter')`,
    ),
    check('chk_outbox_events_aggregate_version', sql`${table.aggregateVersion} >= 0`),
    check('chk_outbox_events_retry_count', sql`${table.retryCount} >= 0`),
  ],
);

export const processedEvents = pgTable(
  'processed_events',
  {
    consumerName: text('consumer_name').notNull(),
    eventId: text('event_id').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    aggregateVersion: integer('aggregate_version').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.consumerName, table.eventId] }),
    check('chk_processed_events_aggregate_version', sql`${table.aggregateVersion} >= 0`),
  ],
);

export const consumerCheckpoints = pgTable(
  'consumer_checkpoints',
  {
    consumerName: text('consumer_name').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    lastProcessedVersion: integer('last_processed_version').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.consumerName, table.aggregateType, table.aggregateId] }),
    check('chk_consumer_checkpoints_last_version', sql`${table.lastProcessedVersion} >= 0`),
  ],
);

export const deadLetterEvents = pgTable(
  'dead_letter_events',
  {
    id: serial('id').primaryKey(),
    eventId: text('event_id').notNull().unique(),
    consumerName: text('consumer_name').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    aggregateVersion: integer('aggregate_version').notNull(),
    reason: text('reason').notNull(),
    consistencyVerified: boolean('consistency_verified').notNull().default(false),
    verifierNotes: text('verifier_notes').notNull(),
    payload: jsonb('payload').notNull(),
    deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('chk_dead_letter_events_aggregate_version', sql`${table.aggregateVersion} >= 0`),
  ],
);
