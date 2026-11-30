import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ClientRole,
  OutboxAggregateType,
  OutboxEventEnvelope,
  OutboxEventType,
} from '@yimsta/contracts';
import {
  ConsistencyVerifier,
  DeadLetterConsistencyError,
  DeadLetterRecord,
  OutOfOrderEventError,
  OutboxStorePort,
  OutboxTransactionContext,
  StoredOutboxEvent,
} from './outbox.js';

export interface UserRecord {
  id: number;
  username: string;
  passwordHash: string;
  role: 'admin' | 'user';
  createdAt: Date;
  updatedAt: Date;
}

export interface UserSessionRecord {
  id: string;
  userId: number;
  tokenJti: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  userAgent: string | null;
  ipHash: string | null;
}

export interface LibraryRecord {
  id: number;
  name: string;
  path: string;
  lastScannedAt: Date | null;
  createdAt: Date;
}

export interface ArtistRecord {
  id: number;
  name: string;
  artworkPath: string | null;
  artworkSource?: string | null;
  artworkSourceUrl?: string | null;
  artworkVerified?: boolean;
  artworkFetchedAt?: Date | null;
  artworkRefreshAfter?: Date | null;
  artworkLibraryId?: number | null;
  musicbrainzId?: string | null;
}

export interface AlbumRecord {
  id: number;
  artistId: number;
  title: string;
  year: number | null;
  artworkPath: string | null;
}

export interface SongRecord {
  id: number;
  libraryId: number;
  artistId: number;
  albumId: number | null;
  title: string;
  normalizedTitle: string;
  mainAudioPath: string | null;
  instrumentalAudioPath: string | null;
  duration: number;
  trackNumber: number | null;
  discNumber: number | null;
  genre: string | null;
  year: number | null;
  albumArtist?: string | null;
  releaseDate?: string | null;
  isrc?: string | null;
  metadataProvenance?: string | null;
  variant: 'original' | 'instrumental' | 'vocal';
  fileSize: number;
  format: string;
  artworkPath: string | null;
  lyricOffsetMs: number;
  lrcOffsetMs: number;
  elrcOffsetMs: number;
  activeAssetVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface LyricRecord {
  id: number;
  songId: number;
  lrcPath: string;
  elrcPath: string | null;
  source: string | null;
  updatedAt: Date;
}

export interface LyricAssetRecord {
  id: number;
  songId: number;
  format: 'lrc' | 'elrc' | 'txt';
  language: string;
  filePath: string;
  source: string | null;
  sourceUrl: string | null;
  checksum: string | null;
  revision: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface PlaylistRecord {
  id: number;
  userId: number;
  name: string;
  description: string | null;
  isPublic?: boolean;
  coverPath?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionRecord {
  id: string;
  roomCode: string;
  name: string;
  hostUserId: number;
  status: 'active' | 'closed';
  fenceToken: number;
  lastHostHeartbeatAt: Date;
  createdAt: Date;
  closedAt: Date | null;
}

export interface RoomControllerRecord {
  id: number;
  sessionId: string;
  controllerId: string;
  displayName: string;
  clientType: 'singer' | 'display';
  tokenJti: string;
  revoked: boolean;
  joinedAt: Date;
  lastSeenAt: Date;
}

export interface RoomStateRecord {
  sessionId: string;
  currentQueueItemId: number | null;
  currentSongId: number | null;
  playbackEpoch?: number;
  queueVersion?: number;
  seekEpoch?: number;
  playing: boolean;
  positionSeconds: number;
  positionMs: number;
  durationSeconds: number;
  variant: 'original' | 'instrumental';
  lyricsFormat: 'lrc' | 'elrc';
  lrcOffsetMs: number;
  elrcOffsetMs: number;
  lyricsSettings: Record<string, unknown> | null;
  updatedAt: Date;
}

export interface QueueItemRecord {
  id: number;
  sessionId: string;
  songId: number | null;
  downloadJobId: string | null;
  downloadStatus: 'queued' | 'downloading' | 'processing' | 'ready' | 'failed' | null;
  songTitle: string;
  artistName: string;
  userId: number | null;
  controllerId: string | null;
  userName: string | null;
  position: number;
  status: 'queued' | 'playing' | 'played' | 'skipped';
  createdAt: Date;
  updatedAt: Date;
}

export interface DownloadJobRecord {
  id: string;
  userId: number | null;
  admissionKey?: string | null;
  libraryId: number | null;
  sourceUrlOrQuery: string;
  playlistId?: number | null;
  playlistName?: string | null;
  status: 'queued' | 'downloading' | 'processing' | 'cancelling' | 'ready' | 'failed' | 'cancelled';
  totalTracks: number;
  completedTracks: number;
  failedTracks: number;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CanonicalDownloadTrackMetadata {
  artists?: string[];
  albumArtist?: string | null;
  trackNumber?: number | null;
  totalTracks?: number | null;
  discNumber?: number | null;
  releaseYear?: number | null;
  releaseDate?: string | null;
  genre?: string | null;
  isrc?: string | null;
  spotifyId?: string | null;
  provenance?: string | null;
}

export interface DownloadTrackJobRecord {
  id: string;
  downloadJobId: string;
  title: string;
  artist: string;
  album: string | null;
  duration: number;
  spotifyUrl: string | null;
  youtubeUrl: string | null;
  artworkUrl: string | null;
  metadata?: CanonicalDownloadTrackMetadata | null;
  status: 'queued' | 'downloading' | 'processing' | 'cancelling' | 'ready' | 'failed' | 'cancelled';
  songId: number | null;
  sessionId: string | null;
  queueItemId: number | null;
  position?: number;
  error: string | null;
  aggregateVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReplacementJobRecord {
  id: string;
  songId: number;
  type: 'replace_audio' | 'replace_instrumental';
  youtubeUrl: string | null;
  reSeparateInstrumental: boolean;
  refetchLyrics: boolean;
  status:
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
  progress: number;
  message: string | null;
  error: string | null;
  rollbackError?: string | null;
  postCommitError?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SongVerifiedSourceRecord {
  songId: number;
  youtubeUrl: string;
  videoId: string | null;
  sourceTitle: string | null;
  sourceArtist: string | null;
  verifiedAt: Date;
}

export interface MediaAssetRecord {
  id: string;
  songId: number;
  variant: 'original' | 'instrumental';
  version: number;
  relativePath: string;
  sha256: string;
  byteSize: number;
  state: 'staged' | 'active' | 'superseded' | 'failed' | 'activating';
  replacementJobId?: string | null;
  createdAt: Date;
  activatedAt: Date | null;
}

export type MediaActivationJournalStatus =
  | 'intent'
  | 'fs_activated'
  | 'pg_committed'
  | 'committed'
  | 'rollback_required'
  | 'rolled_back'
  | 'rollback_failed'
  | 'recovered';

export interface MediaActivationJournalRecord {
  id: string;
  songId: number;
  replacementJobId: string | null;
  variant: 'original' | 'instrumental';
  previousAssetId: string | null;
  previousVersion: number | null;
  previousAudioPath: string | null;
  proposedAssetId: string;
  proposedVersion: number;
  fsActivated: boolean;
  pgCommitted: boolean;
  status: MediaActivationJournalStatus;
  recoveryRequired: boolean;
  recoveryCompleted: boolean;
  failureReason: string | null;
  rollbackError: string | null;
  postCommitError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface SnapshotData {
  users: UserRecord[];
  userSessions: UserSessionRecord[];
  settings: Map<string, unknown>;
  libraries: LibraryRecord[];
  artists: ArtistRecord[];
  albums: AlbumRecord[];
  songs: SongRecord[];
  songArtists: Array<{ songId: number; artistId: number; position: number }>;
  lyrics: LyricRecord[];
  lyricAssets: LyricAssetRecord[];
  playlists: PlaylistRecord[];
  playlistSongs: Array<{ playlistId: number; songId: number; position: number }>;
  playlistShares: Array<{ playlistId: number; userId: number }>;
  favorites: Array<{ userId: number; songId: number }>;
  sessions: SessionRecord[];
  roomControllers: RoomControllerRecord[];
  roomStates: RoomStateRecord[];
  queueItems: QueueItemRecord[];
  downloadJobs: DownloadJobRecord[];
  downloadTrackJobs: DownloadTrackJobRecord[];
  downloadJobAdmissions: Array<{ admissionKey: string; userId: number | null; admittedAt: Date }>;
  replacementJobs: ReplacementJobRecord[];
  songVerifiedSources: Map<number, SongVerifiedSourceRecord>;
  mediaAssets: MediaAssetRecord[];
  mediaActivationJournals: MediaActivationJournalRecord[];
  outboxEvents: StoredOutboxEvent[];
  processedEvents: Map<string, { consumerName: string; eventId: string; aggregateVersion: number }>;
  consumerCheckpoints: Map<string, number>;
  deadLetterEvents: DeadLetterRecord[];
  counters: {
    user: number;
    library: number;
    artist: number;
    album: number;
    song: number;
    lyric: number;
    lyricAsset: number;
    playlist: number;
    controller: number;
    queueItem: number;
    outboxSeq: number;
    deadLetter: number;
  };
}

function deepClone<T>(val: T): T {
  return structuredClone(val);
}

/**
 * Deterministic in-memory relational engine implementing exact PostgreSQL transactional,
 * advisory-lock exclusion, and ordered outbox/idempotency semantics for self-contained
 * tests and offline execution when no live Postgres instance is attached.
 */
export class InMemoryYimstaStore implements OutboxStorePort {
  public data: SnapshotData;
  private txTail: Promise<unknown> = Promise.resolve();
  private txContext = new AsyncLocalStorage<boolean>();
  private lockChains = new Map<string, Promise<unknown>>();
  public failAdvisoryLock = false;

  constructor() {
    this.data = {
      users: [],
      userSessions: [],
      settings: new Map(),
      libraries: [],
      artists: [],
      albums: [],
      songs: [],
      songArtists: [],
      lyrics: [],
      lyricAssets: [],
      playlists: [],
      playlistSongs: [],
      playlistShares: [],
      favorites: [],
      sessions: [],
      roomControllers: [],
      roomStates: [],
      queueItems: [],
      downloadJobs: [],
      downloadTrackJobs: [],
      downloadJobAdmissions: [],
      replacementJobs: [],
      songVerifiedSources: new Map(),
      mediaAssets: [],
      mediaActivationJournals: [],
      outboxEvents: [],
      processedEvents: new Map(),
      consumerCheckpoints: new Map(),
      deadLetterEvents: [],
      counters: {
        user: 1,
        library: 1,
        artist: 1,
        album: 1,
        song: 1,
        lyric: 1,
        lyricAsset: 1,
        playlist: 1,
        controller: 1,
        queueItem: 1,
        outboxSeq: 1,
        deadLetter: 1,
      },
    };
  }

  async withLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    if (this.failAdvisoryLock) {
      throw new Error('PostgreSQL advisory lock failed: coordination unavailable');
    }
    const prev = this.lockChains.get(lockKey) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn());
    this.lockChains.set(lockKey, run);
    try {
      return await run;
    } finally {
      if (this.lockChains.get(lockKey) === run) {
        this.lockChains.delete(lockKey);
      }
    }
  }

  async withTransaction<T>(fn: (store: InMemoryYimstaStore) => Promise<T>): Promise<T> {
    if (this.txContext.getStore()) {
      const savepoint = deepClone(this.data);
      try {
        return await fn(this);
      } catch (err) {
        this.data = savepoint;
        throw err;
      }
    }
    const run = this.txTail.catch(() => {}).then(async () => {
      const checkpoint = deepClone(this.data);
      try {
        return await this.txContext.run(true, () => fn(this));
      } catch (err) {
        this.data = checkpoint;
        throw err;
      }
    });
    this.txTail = run;
    return run;
  }

  async appendOutboxEvent(event: OutboxEventEnvelope): Promise<StoredOutboxEvent> {
    const duplicate = this.data.outboxEvents.find(
      (e) =>
        e.aggregateType === event.aggregateType &&
        e.aggregateId === event.aggregateId &&
        e.aggregateVersion === event.aggregateVersion,
    );
    if (duplicate) {
      throw new Error(
        `Duplicate aggregate version (${event.aggregateType}:${event.aggregateId}:v${event.aggregateVersion})`,
      );
    }
    const stored: StoredOutboxEvent = {
      ...deepClone(event),
      sequenceNo: this.data.counters.outboxSeq++,
      status: 'pending',
      retryCount: 0,
      nextAttemptAt: new Date(0),
      publishedAt: null,
      lastError: null,
      createdAt: new Date(),
    };
    this.data.outboxEvents.push(stored);
    return deepClone(stored);
  }

  async fetchDispatchableAggregateHeads(limit = 25): Promise<StoredOutboxEvent[]> {
    const now = Date.now();
    // Group pending events by aggregate key and return ONLY the lowest pending version per aggregate
    const heads = new Map<string, StoredOutboxEvent>();
    const sorted = [...this.data.outboxEvents].sort((a, b) => a.sequenceNo - b.sequenceNo);
    for (const ev of sorted) {
      if (ev.status !== 'pending') continue;
      if (ev.nextAttemptAt.getTime() > now) continue;
      const key = `${ev.aggregateType}:${ev.aggregateId}`;
      const existing = heads.get(key);
      if (!existing || ev.aggregateVersion < existing.aggregateVersion) {
        heads.set(key, ev);
      }
    }
    return Array.from(heads.values())
      .sort((a, b) => a.sequenceNo - b.sequenceNo)
      .slice(0, limit)
      .map((ev) => deepClone(ev));
  }

  async runAtomicConsume<T>(
    consumerName: string,
    event: StoredOutboxEvent,
    businessHandler: (txCtx: OutboxTransactionContext, tx: unknown) => Promise<T>,
  ): Promise<{ status: 'applied' | 'duplicate'; result?: T }> {
    return this.withTransaction(async () => {
      const processedKey = `${consumerName}:${event.eventId}`;
      if (this.data.processedEvents.has(processedKey)) {
        return { status: 'duplicate' };
      }

      const cpKey = `${consumerName}:${event.aggregateType}:${event.aggregateId}`;
      const lastProcessedVersion = this.data.consumerCheckpoints.get(cpKey) ?? 0;

      if (event.aggregateVersion <= lastProcessedVersion) {
        // Stale / already superseded version — record idempotently and no-op
        this.data.processedEvents.set(processedKey, {
          consumerName,
          eventId: event.eventId,
          aggregateVersion: event.aggregateVersion,
        });
        return { status: 'duplicate' };
      }

      if (event.aggregateVersion !== lastProcessedVersion + 1) {
        throw new OutOfOrderEventError(
          event.aggregateType,
          event.aggregateId,
          lastProcessedVersion + 1,
          event.aggregateVersion,
        );
      }

      const txCtx: OutboxTransactionContext = {
        getLastProcessedVersion: async () => lastProcessedVersion,
        hasProcessedEvent: async () => this.data.processedEvents.has(processedKey),
        recordProcessedEvent: async () => {
          this.data.processedEvents.set(processedKey, {
            consumerName,
            eventId: event.eventId,
            aggregateVersion: event.aggregateVersion,
          });
          return true;
        },
        updateConsumerCheckpoint: async (_c, _at, _ai, version) => {
          this.data.consumerCheckpoints.set(cpKey, version);
        },
      };

      const result = await businessHandler(txCtx, this);

      this.data.processedEvents.set(processedKey, {
        consumerName,
        eventId: event.eventId,
        aggregateVersion: event.aggregateVersion,
      });
      this.data.consumerCheckpoints.set(cpKey, event.aggregateVersion);

      return { status: 'applied', result };
    });
  }

  async markPublished(eventId: string): Promise<void> {
    const found = this.data.outboxEvents.find((e) => e.eventId === eventId);
    if (found) {
      found.status = 'published';
      found.publishedAt = new Date();
      found.lastError = null;
    }
  }

  async scheduleRetry(eventId: string, errorMessage: string, backoffMs: number): Promise<void> {
    const found = this.data.outboxEvents.find((e) => e.eventId === eventId);
    if (found) {
      found.retryCount += 1;
      found.lastError = errorMessage;
      found.nextAttemptAt = new Date(Date.now() + backoffMs);
    }
  }

  async deadLetterWithAudit(params: {
    eventId: string;
    consumerName: string;
    reason: string;
    verifier: ConsistencyVerifier;
  }): Promise<DeadLetterRecord> {
    const found = this.data.outboxEvents.find((e) => e.eventId === params.eventId);
    if (!found) {
      throw new Error(`Outbox event ${params.eventId} not found`);
    }

    const verification = await params.verifier(deepClone(found));
    if (!verification.verified) {
      throw new DeadLetterConsistencyError(
        `Cannot dead-letter event ${params.eventId} without consistency verification: ${verification.notes}`,
      );
    }

    found.status = 'dead_letter';
    found.lastError = params.reason;

    const record: DeadLetterRecord = {
      id: this.data.counters.deadLetter++,
      eventId: found.eventId,
      consumerName: params.consumerName,
      aggregateType: found.aggregateType,
      aggregateId: found.aggregateId,
      aggregateVersion: found.aggregateVersion,
      reason: params.reason,
      consistencyVerified: true,
      verifierNotes: verification.notes,
      payload: deepClone(found.payload),
      deadLetteredAt: new Date(),
    };
    this.data.deadLetterEvents.push(record);
    return deepClone(record);
  }

  async listDeadLetters(): Promise<DeadLetterRecord[]> {
    return deepClone(this.data.deadLetterEvents);
  }

  async listOutboxEvents(): Promise<StoredOutboxEvent[]> {
    return deepClone(this.data.outboxEvents);
  }
}

export type RoleTag = ClientRole;
export type OutboxMeta = { type: OutboxEventType; aggregateType: OutboxAggregateType };
