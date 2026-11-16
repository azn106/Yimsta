import crypto from 'node:crypto';
import type {
  CreateDownloadJobRequest,
  OutboxEventEnvelope,
  ReplaceAudioRequest,
  ResolvedTrack,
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

export interface PipelineRepositoryPort {
  createDownloadJobWithTracksAndOutbox(params: {
    job: DownloadJobRecord;
    tracks: DownloadTrackJobRecord[];
    outboxEvents: OutboxEventEnvelope[];
  }): Promise<void>;
  listDownloadJobs(): Promise<Array<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] }>>;
  findDownloadJob(jobId: string): Promise<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] } | null>;
  cancelDownloadJob(jobId: string): Promise<boolean>;
  updateDownloadTrackStatusWithOutbox(params: {
    trackJobId: string;
    status: DownloadTrackJobRecord['status'];
    songId?: number | null;
    error?: string | null;
    outboxEvent: OutboxEventEnvelope;
  }): Promise<DownloadTrackJobRecord | null>;
  createReplacementJob(job: ReplacementJobRecord): Promise<ReplacementJobRecord>;
  listReplacementJobs(songId?: number): Promise<ReplacementJobRecord[]>;
}

export interface ExternalResolverPort {
  resolveQuery(query: string, limit: number, offset: number): Promise<ResolvedTrack[]>;
}

export interface JobQueueEnqueuePort {
  enqueueDownloadTrack(trackJobId: string): Promise<void>;
  enqueueReplacement(replacementJobId: string): Promise<void>;
}

export class PipelineService {
  constructor(
    private readonly repo: PipelineRepositoryPort,
    private readonly resolver?: ExternalResolverPort,
    private readonly queuePort?: JobQueueEnqueuePort,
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
    defaultLibraryId: number;
    request: CreateDownloadJobRequest;
  }): Promise<{ job: DownloadJobRecord; tracks: DownloadTrackJobRecord[] }> {
    const libraryId = params.request.libraryId ?? params.defaultLibraryId;
    const jobId = `dl_${crypto.randomUUID()}`;
    const now = new Date();

    const incomingTracks = params.request.tracks ?? [];
    if (incomingTracks.length === 0 && params.request.urlOrQuery) {
      if (isUrlOrUri(params.request.urlOrQuery)) {
        const yt = validateAndCanonicalizeYouTubeUrl(params.request.urlOrQuery, { allowPlaylist: true });
        const sp = validateSpotifyUrl(params.request.urlOrQuery);
        if (!yt.valid && !sp.valid) {
          throw new PipelineValidationError(400, 'DISALLOWED_URL', 'Blocked external URL');
        }
      }
      const resolved = await this.resolve(params.request.urlOrQuery, 10, 0);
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
            album: r.album ?? undefined,
            duration: r.duration,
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

    const job: DownloadJobRecord = {
      id: jobId,
      userId: params.userId,
      libraryId,
      sourceUrlOrQuery: params.request.urlOrQuery || incomingTracks[0].title,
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
        status: 'queued',
        songId: null,
        sessionId: t.sessionId ?? null,
        queueItemId: t.queueItemId ?? null,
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

    await this.repo.createDownloadJobWithTracksAndOutbox({ job, tracks, outboxEvents });

    if (this.queuePort) {
      for (const t of tracks) {
        await this.queuePort.enqueueDownloadTrack(t.id);
      }
    }

    return { job, tracks };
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
    const now = new Date();
    const job: ReplacementJobRecord = {
      id: `rep_${crypto.randomUUID()}`,
      songId,
      youtubeUrl: yt.canonicalUrl,
      reSeparateInstrumental: req.reSeparateInstrumental,
      refetchLyrics: req.refetchLyrics,
      status: 'queued',
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.repo.createReplacementJob(job);
    if (this.queuePort) {
      await this.queuePort.enqueueReplacement(created.id);
    }
    return created;
  }
}
