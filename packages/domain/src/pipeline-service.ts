import crypto from 'node:crypto';
import {
  DownloaderSettingsSchema,
  type CreateDownloadJobRequest,
  type DownloaderSettings,
  type LyricProviderId,
  type OutboxEventEnvelope,
  type ReplaceAudioRequest,
  type ReplaceInstrumentalRequest,
  type ReplacementJobType,
  type ResolvedTrack,
} from '@yimsta/contracts';
import {
  isUrlOrUri,
  validateAndCanonicalizeYouTubeUrl,
  validateSpotifyUrl,
} from '@yimsta/shared';
import {
  DownloadJobRecord,
  DownloadTrackJobRecord,
  ReplacementJobRecord,
  SongVerifiedSourceRecord,
  createOutboxEnvelope,
} from '@yimsta/db';

export class PipelineValidationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PipelineValidationError';
  }
}

export interface RuntimePipelineSettings {
  downloader: DownloaderSettings;
  lyricProviders: {
    providers: LyricProviderId[];
    leadInMs: number;
  };
}

export class ActiveReplacementConflictError extends PipelineValidationError {
  constructor(songId: number, activeJobId: string) {
    super(
      409,
      'REPLACEMENT_CONFLICT',
      `A replacement or reprocessing job (${activeJobId}) is already active for song ${songId}`,
    );
    this.name = 'ActiveReplacementConflictError';
  }
}

export interface DownloadAdmissionLimits {
  maxTracksPerJob: number;
  maxActiveJobsPerUser: number;
  maxActiveTracksPerUser: number;
  jobCreationsPerMinute: number;
}

export const DEFAULT_DOWNLOAD_ADMISSION_LIMITS: DownloadAdmissionLimits = {
  maxTracksPerJob: 20,
  maxActiveJobsPerUser: 3,
  maxActiveTracksPerUser: 25,
  jobCreationsPerMinute: 10,
};

export class DownloadAdmissionLimitError extends PipelineValidationError {
  constructor(code: string, message: string) {
    super(429, code, message);
    this.name = 'DownloadAdmissionLimitError';
  }
}

export interface PipelineRepositoryPort {
  createDownloadJobWithTracksAndOutbox(params: {
    job: DownloadJobRecord;
    tracks: DownloadTrackJobRecord[];
    outboxEvents: OutboxEventEnvelope[];
    admissionLimits?: DownloadAdmissionLimits;
  }): Promise<void>;
  listDownloadJobs(): Promise<Array<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] }>>;
  listDownloadJobsForUser?(userId: number): Promise<Array<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] }>>;
  findDownloadJob(jobId: string): Promise<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] } | null>;
  findDownloadJobForUser?(jobId: string, userId: number): Promise<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] } | null>;
  findDownloadTrackJob?(trackJobId: string): Promise<{ job: DownloadJobRecord; track: DownloadTrackJobRecord } | null>;
  cancelDownloadJob(jobId: string): Promise<boolean>;
  cancelDownloadJobForUser?(jobId: string, userId: number): Promise<boolean>;
  finalizeCancelledDownloadTrack(trackJobId: string): Promise<void>;
  deleteDownloadJobArtifacts(jobId: string): Promise<void>;
  clearTerminalDownloadHistory(): Promise<number>;
  clearTerminalDownloadHistoryForUser?(userId: number): Promise<number>;
  updateDownloadTrackStatusWithOutbox(params: {
    trackJobId: string;
    status: DownloadTrackJobRecord['status'];
    songId?: number | null;
    error?: string | null;
    outboxEvent: OutboxEventEnvelope;
  }): Promise<DownloadTrackJobRecord | null>;
  listQueuedDownloadTracks(): Promise<DownloadTrackJobRecord[]>;
  listDownloadTracksForScheduling?(): Promise<DownloadTrackJobRecord[]>;
  createReplacementJob(job: ReplacementJobRecord): Promise<ReplacementJobRecord>;
  acquireReplacementSongLock(songId: number): Promise<AbortSignal>;
  releaseReplacementSongLock(songId: number): Promise<void>;
  listReplacementJobs(songId?: number): Promise<ReplacementJobRecord[]>;
  findReplacementJob(jobId: string): Promise<ReplacementJobRecord | null>;
  findActiveReplacementBySong(songId: number): Promise<ReplacementJobRecord | null>;
  listInterruptedReplacementJobs(): Promise<ReplacementJobRecord[]>;
  listQueuedReplacementJobs(): Promise<ReplacementJobRecord[]>;
  updateReplacementJob(
    jobId: string,
    patch: {
      status?: ReplacementJobRecord['status'];
      progress?: number;
      message?: string | null;
      error?: string | null;
      rollbackError?: string | null;
      postCommitError?: string | null;
    },
  ): Promise<ReplacementJobRecord | null>;
  cancelReplacementJob(jobId: string): Promise<boolean>;
  upsertSongVerifiedSource(params: {
    songId: number;
    youtubeUrl: string;
    videoId?: string | null;
    sourceTitle?: string | null;
    sourceArtist?: string | null;
  }): Promise<SongVerifiedSourceRecord>;
  getSongVerifiedSource(songId: number): Promise<SongVerifiedSourceRecord | null>;
  getRuntimePipelineSettings(): Promise<RuntimePipelineSettings>;
}

export interface ExternalResolverPort {
  resolveQuery(query: string, limit: number, offset: number): Promise<ResolvedTrack[]>;
}

export interface JobQueueEnqueuePort {
  enqueueDownloadTrack(trackJobId: string, priority?: number): Promise<void>;
  hasDownloadTrackJob?(trackJobId: string): Promise<boolean>;
  enqueueReplacement(replacementJobId: string, type?: ReplacementJobType): Promise<void>;
}

export interface DispatchDownloadTracksResult {
  dispatchedTrackIds: string[];
  failedTracks: Array<{ trackJobId: string; error: string }>;
}

export const ACTIVE_REPLACEMENT_STATUSES = new Set<ReplacementJobRecord['status']>([
  'queued',
  'downloading',
  'processing',
  'separating',
  'finalising',
  'cancelling',
]);

export const ALLOWED_DOWNLOAD_TRACK_SOURCE_STATUSES: Record<
  DownloadTrackJobRecord['status'],
  readonly DownloadTrackJobRecord['status'][]
> = {
  queued: [],
  downloading: ['queued'],
  processing: ['queued', 'downloading'],
  cancelling: ['downloading', 'processing'],
  ready: ['queued', 'downloading', 'processing'],
  failed: ['queued', 'downloading', 'processing'],
  cancelled: [],
};

export function getAllowedDownloadTrackSourceStatuses(
  targetStatus: DownloadTrackJobRecord['status'],
): readonly DownloadTrackJobRecord['status'][] {
  return ALLOWED_DOWNLOAD_TRACK_SOURCE_STATUSES[targetStatus] ?? [];
}

export const DEFAULT_RUNTIME_PIPELINE_SETTINGS: RuntimePipelineSettings = {
  downloader: DownloaderSettingsSchema.parse({}),
  lyricProviders: {
    providers: ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib'],
    leadInMs: 500,
  },
};

export function getFairDownloadTrackPriorities(
  tracks: DownloadTrackJobRecord[],
): Map<string, number> {
  const ordered = [...tracks].sort((a, b) =>
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.position ?? 0) - (b.position ?? 0) ||
    a.downloadJobId.localeCompare(b.downloadJobId) ||
    a.id.localeCompare(b.id),
  );
  const turns = new Map<string, number>();
  const priorities = new Map<string, number>();
  for (const track of ordered) {
    // Tracks without a room are kept in their own job lane. Room-backed
    // requests share one lane per session so one room cannot monopolise FIFO.
    const lane = track.sessionId ?? `job:${track.downloadJobId}`;
    const turn = (turns.get(lane) ?? 0) + 1;
    turns.set(lane, turn);
    // BullMQ priorities are positive integers; cap at its supported maximum.
    priorities.set(track.id, Math.min(turn, 2_097_151));
  }
  return priorities;
}

export class PipelineService {
  constructor(
    private readonly repo: PipelineRepositoryPort,
    private readonly resolver?: ExternalResolverPort,
    private readonly queuePort?: JobQueueEnqueuePort,
    private readonly admissionLimits: DownloadAdmissionLimits = DEFAULT_DOWNLOAD_ADMISSION_LIMITS,
  ) {}

  async resolve(query: string, limit = 10, offset = 0): Promise<ResolvedTrack[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      throw new PipelineValidationError(400, 'EMPTY_QUERY', 'Query cannot be empty');
    }

    if (isUrlOrUri(trimmed)) {
      const yt = validateAndCanonicalizeYouTubeUrl(trimmed, { allowPlaylist: true });
      const sp = validateSpotifyUrl(trimmed);
      if (!yt.valid && !sp.valid) {
        throw new PipelineValidationError(
          400,
          'DISALLOWED_URL',
          yt.error || sp.error || 'Only official YouTube or Spotify URLs are permitted',
        );
      }
      if (yt.valid && !yt.isPlaylist && !this.resolver) {
        return [
          {
            id: `yt_${yt.videoId}`,
            title: `YouTube Track (${yt.videoId})`,
            artist: 'YouTube',
            artists: ['YouTube'],
            album: null,
            duration: 0,
            source: 'youtube',
            youtubeUrl: yt.canonicalUrl,
            artworkUrl: null,
          },
        ];
      }
      if (sp.valid && sp.type === 'track' && !this.resolver) {
        return [
          {
            id: `sp_${sp.id}`,
            title: `Spotify Track (${sp.id})`,
            artist: 'Spotify',
            artists: ['Spotify'],
            album: null,
            duration: 0,
            source: 'spotify',
            spotifyUrl: sp.canonicalUrl,
            artworkUrl: null,
          },
        ];
      }
    }

    if (!this.resolver) {
      return [];
    }
    return this.resolver.resolveQuery(trimmed, limit, offset);
  }

  async createDownloadJob(params: {
    userId: number | null;
    admissionKey?: string;
    defaultLibraryId: number;
    request: CreateDownloadJobRequest;
    deferQueueDispatch?: boolean;
  }): Promise<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] }> {
    const libraryId = params.request.libraryId ?? params.defaultLibraryId;
    const jobId = `dl_${crypto.randomUUID()}`;
    const now = new Date();

    const incomingTracks = [...(params.request.tracks ?? [])];
    if (incomingTracks.length === 0 && params.request.urlOrQuery) {
      if (isUrlOrUri(params.request.urlOrQuery)) {
        const yt = validateAndCanonicalizeYouTubeUrl(params.request.urlOrQuery, { allowPlaylist: true });
        const sp = validateSpotifyUrl(params.request.urlOrQuery);
        if (!yt.valid && !sp.valid) {
          throw new PipelineValidationError(400, 'DISALLOWED_URL', 'Blocked external URL');
        }
      }
      const resolved = await this.resolve(params.request.urlOrQuery, this.admissionLimits.maxTracksPerJob + 1, 0);
      if (resolved.length === 0) {
        incomingTracks.push({
          title: params.request.urlOrQuery,
          artist: 'Unknown Artist',
          youtubeUrl: validateAndCanonicalizeYouTubeUrl(params.request.urlOrQuery).canonicalUrl,
        });
      } else {
        for (const r of resolved) {
          incomingTracks.push({
            title: r.title,
            artist: r.artist,
            artists: r.artists,
            album: r.album ?? undefined,
            albumArtist: r.albumArtist ?? undefined,
            duration: r.duration,
            trackNumber: r.trackNumber ?? undefined,
            totalTracks: r.totalTracks ?? undefined,
            discNumber: r.discNumber ?? undefined,
            releaseYear: r.releaseYear ?? undefined,
            releaseDate: r.releaseDate ?? undefined,
            genre: r.genre ?? undefined,
            isrc: r.isrc ?? undefined,
            spotifyId: r.spotifyId ?? undefined,
            provenance: r.provenance ?? undefined,
            spotifyUrl: r.spotifyUrl,
            youtubeUrl: r.youtubeUrl,
            artworkUrl: r.artworkUrl ?? undefined,
          });
        }
      }
    }

    if (incomingTracks.length === 0) {
      throw new PipelineValidationError(400, 'NO_TRACKS', 'At least one track or URL is required');
    }
    if (incomingTracks.length > this.admissionLimits.maxTracksPerJob) {
      throw new PipelineValidationError(
        400,
        'DOWNLOAD_TRACK_LIMIT_EXCEEDED',
        `A download request may contain at most ${this.admissionLimits.maxTracksPerJob} tracks`,
      );
    }

    const job: DownloadJobRecord = {
      id: jobId,
      userId: params.userId,
      admissionKey: params.admissionKey ?? (params.userId === null ? null : `user:${params.userId}`),
      libraryId,
      sourceUrlOrQuery: params.request.urlOrQuery || incomingTracks[0].title,
      playlistId: params.request.playlistId ?? null,
      playlistName: params.request.playlistName ?? null,
      status: 'queued',
      totalTracks: incomingTracks.length,
      completedTracks: 0,
      failedTracks: 0,
      error: null,
      createdAt: now,
      updatedAt: now,
    };

    const tracks: DownloadTrackJobRecord[] = [];
    const outboxEvents: OutboxEventEnvelope[] = [];

    for (const t of incomingTracks) {
      if (t.youtubeUrl && !validateAndCanonicalizeYouTubeUrl(t.youtubeUrl).valid) {
        throw new PipelineValidationError(400, 'DISALLOWED_YOUTUBE_URL', 'Invalid YouTube track URL');
      }
      if (t.spotifyUrl && !validateSpotifyUrl(t.spotifyUrl).valid) {
        throw new PipelineValidationError(400, 'DISALLOWED_SPOTIFY_URL', 'Invalid Spotify track URL');
      }

      const trackId = `dlt_${crypto.randomUUID()}`;
      const trackMetadata =
        t.artists?.length ||
        t.albumArtist ||
        t.trackNumber ||
        t.totalTracks ||
        t.discNumber ||
        t.releaseYear ||
        t.releaseDate ||
        t.genre ||
        t.isrc ||
        t.spotifyId ||
        t.provenance
          ? {
              artists: t.artists?.length ? t.artists : undefined,
              albumArtist: t.albumArtist ?? null,
              trackNumber: t.trackNumber ?? null,
              totalTracks: t.totalTracks ?? null,
              discNumber: t.discNumber ?? null,
              releaseYear: t.releaseYear ?? null,
              releaseDate: t.releaseDate ?? null,
              genre: t.genre ?? null,
              isrc: t.isrc ?? null,
              spotifyId: t.spotifyId ?? null,
              provenance: t.provenance ?? null,
            }
          : null;

      tracks.push({
        id: trackId,
        downloadJobId: jobId,
        title: t.title,
        artist: t.artist,
        album: t.album ?? null,
        duration: t.duration ?? 0,
        spotifyUrl: t.spotifyUrl ?? null,
        youtubeUrl: t.youtubeUrl ?? null,
        artworkUrl: t.artworkUrl ?? null,
        metadata: trackMetadata,
        status: 'queued',
        songId: null,
        sessionId: t.sessionId ?? null,
        queueItemId: t.queueItemId ?? null,
        position: t.position ?? tracks.length,
        error: null,
        aggregateVersion: 1,
        createdAt: now,
        updatedAt: now,
      });

      outboxEvents.push(
        createOutboxEnvelope({
          eventId: crypto.randomUUID(),
          eventType: 'download.track.queued',
          aggregateType: 'download_track',
          aggregateId: trackId,
          aggregateVersion: 1,
          traceId: jobId,
          payload: {
            downloadJobId: jobId,
            trackJobId: trackId,
            sessionId: t.sessionId ?? null,
            queueItemId: t.queueItemId ?? null,
            status: 'queued',
          },
        }),
      );
    }

    await this.repo.createDownloadJobWithTracksAndOutbox({ job, tracks, outboxEvents, admissionLimits: this.admissionLimits });

    if (!params.deferQueueDispatch && this.queuePort) {
      await this.dispatchDownloadTracks(tracks);
    }

    return { job, tracks };
  }

  async dispatchDownloadTracks(tracks: DownloadTrackJobRecord[]): Promise<DispatchDownloadTracksResult> {
    const dispatchedTrackIds: string[] = [];
    const failedTracks: Array<{ trackJobId: string; error: string }> = [];
    if (!this.queuePort) {
      return { dispatchedTrackIds, failedTracks };
    }
    const schedulingTracks = this.repo.listDownloadTracksForScheduling
      ? await this.repo.listDownloadTracksForScheduling()
      : await this.repo.listQueuedDownloadTracks();
    const priorities = getFairDownloadTrackPriorities(schedulingTracks);
    for (const t of tracks) {
      try {
        if (this.queuePort.hasDownloadTrackJob && (await this.queuePort.hasDownloadTrackJob(t.id))) {
          dispatchedTrackIds.push(t.id);
          continue;
        }
        await this.queuePort.enqueueDownloadTrack(t.id, priorities.get(t.id) ?? 1);
        dispatchedTrackIds.push(t.id);
      } catch (err) {
        failedTracks.push({
          trackJobId: t.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { dispatchedTrackIds, failedTracks };
  }

  async ensureDownloadTrackDispatched(params: {
    downloadJobId: string;
    trackJobId: string;
  }): Promise<'dispatched' | 'already_queued' | 'skipped'> {
    if (!this.queuePort) return 'skipped';

    const found = await this.repo.findDownloadJob(params.downloadJobId);
    const track = found?.tracks.find((t) => t.id === params.trackJobId);
    if (
      !found ||
      !track ||
      found.job.status === 'cancelling' ||
      found.job.status === 'cancelled' ||
      found.job.status === 'ready' ||
      found.job.status === 'failed' ||
      track.status !== 'queued'
    ) {
      return 'skipped';
    }

    if (this.queuePort.hasDownloadTrackJob) {
      const alreadyQueued = await this.queuePort.hasDownloadTrackJob(track.id);
      if (alreadyQueued) {
        return 'already_queued';
      }
    }

    // Re-verify persisted state after the async BullMQ lookup so a concurrent
    // cancellation or completion cannot enqueue superseded work.
    const latest = await this.repo.findDownloadJob(params.downloadJobId);
    const latestTrack = latest?.tracks.find((t) => t.id === params.trackJobId);
    if (
      !latest ||
      !latestTrack ||
      latest.job.status === 'cancelling' ||
      latest.job.status === 'cancelled' ||
      latest.job.status === 'ready' ||
      latest.job.status === 'failed' ||
      latestTrack.status !== 'queued'
    ) {
      return 'skipped';
    }

    const schedulingTracks = this.repo.listDownloadTracksForScheduling
      ? await this.repo.listDownloadTracksForScheduling()
      : await this.repo.listQueuedDownloadTracks();
    const priorities = getFairDownloadTrackPriorities(schedulingTracks);
    await this.queuePort.enqueueDownloadTrack(latestTrack.id, priorities.get(latestTrack.id) ?? 1);
    return 'dispatched';
  }

  async abortUnqueuedDownloadJob(jobId: string): Promise<void> {
    await this.repo.deleteDownloadJobArtifacts(jobId);
  }

  async scheduleReplacement(songId: number, req: ReplaceAudioRequest): Promise<ReplacementJobRecord> {
    const yt = validateAndCanonicalizeYouTubeUrl(req.youtubeUrl, { allowPlaylist: false });
    if (!yt.valid || !yt.canonicalUrl) {
      throw new PipelineValidationError(
        400,
        'DISALLOWED_YOUTUBE_URL',
        yt.error ?? 'Invalid YouTube source URL',
      );
    }

    const active = await this.repo.findActiveReplacementBySong(songId);
    if (active) {
      throw new PipelineValidationError(
        409,
        'REPLACEMENT_CONFLICT',
        `A replacement or reprocessing job (${active.id}) is already active for song ${songId}`,
      );
    }

    const now = new Date();
    const job: ReplacementJobRecord = {
      id: `rep_aud_${crypto.randomUUID()}`,
      songId,
      type: 'replace_audio',
      youtubeUrl: yt.canonicalUrl,
      reSeparateInstrumental: req.reSeparateInstrumental,
      refetchLyrics: req.refetchLyrics,
      status: 'queued',
      progress: 0,
      message: 'Queued audio source replacement',
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.repo.createReplacementJob(job);
    if (this.queuePort) {
      await this.queuePort.enqueueReplacement(created.id, 'replace_audio');
    }
    return created;
  }

  async scheduleInstrumentalReplacement(
    songId: number,
    req: ReplaceInstrumentalRequest = { refetchLyrics: false },
  ): Promise<ReplacementJobRecord> {
    const active = await this.repo.findActiveReplacementBySong(songId);
    if (active) {
      throw new PipelineValidationError(
        409,
        'REPLACEMENT_CONFLICT',
        `A replacement or reprocessing job (${active.id}) is already active for song ${songId}`,
      );
    }

    const now = new Date();
    const job: ReplacementJobRecord = {
      id: `rep_inst_${crypto.randomUUID()}`,
      songId,
      type: 'replace_instrumental',
      youtubeUrl: null,
      reSeparateInstrumental: true,
      refetchLyrics: req?.refetchLyrics ?? false,
      status: 'queued',
      progress: 0,
      message: 'Queued instrumental regeneration',
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.repo.createReplacementJob(job);
    if (this.queuePort) {
      await this.queuePort.enqueueReplacement(created.id, 'replace_instrumental');
    }
    return created;
  }

  async cancelReplacement(jobId: string, songId?: number): Promise<boolean> {
    const existing = await this.repo.findReplacementJob(jobId);
    if (!existing) return false;
    if (songId !== undefined && existing.songId !== songId) return false;
    return this.repo.cancelReplacementJob(jobId);
  }
}
