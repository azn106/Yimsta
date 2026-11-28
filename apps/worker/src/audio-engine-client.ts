import { randomUUID } from 'node:crypto';

export interface SeparateAudioResponse {
  ok: boolean;
  instrumental_mp3_path?: string;
  vocal_mp3_path?: string | null;
  device?: string;
  duration_seconds?: number;
  byte_size?: number;
  error?: string;
  code?: string;
}

export interface TranscodeAudioResponse {
  ok: boolean;
  output_path?: string;
  duration_seconds?: number;
  byte_size?: number;
  error?: string;
}

export class AudioEngineClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 600_000,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async health(): Promise<{ ok: boolean; cudaAvailable: boolean; detail?: Record<string, unknown> }> {
    try {
      const res = await this.fetchFn(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return { ok: false, cudaAvailable: false };
      const body = (await res.json()) as Record<string, unknown>;
      return {
        ok: true,
        cudaAvailable: Boolean(body.cuda_available),
        detail: body,
      };
    } catch {
      return { ok: false, cudaAvailable: false };
    }
  }

  private async parseJsonResponse<T extends { ok: boolean; error?: string; code?: string }>(
    res: Response,
  ): Promise<T> {
    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const errorMsg =
        (parsed && typeof parsed.error === 'string' && parsed.error) ||
        (parsed && typeof parsed.detail === 'string' && parsed.detail) ||
        text ||
        `Audio engine returned HTTP ${res.status}`;
      const code =
        (parsed && typeof parsed.code === 'string' && parsed.code) || `HTTP_${res.status}`;
      return {
        ...(parsed ?? {}),
        ok: false,
        error: errorMsg,
        code,
      } as T;
    }

    if (!parsed) {
      return {
        ok: false,
        error: 'Audio engine returned invalid JSON response',
        code: 'INVALID_RESPONSE',
      } as T;
    }

    return parsed as T;
  }

  async transcodeTo320kMp3(params: {
    inputPath: string;
    outputPath: string;
    title?: string;
    artist?: string;
    album?: string;
    albumArtist?: string;
    track?: string;
    disc?: string;
    date?: string;
    genre?: string;
    isrc?: string;
    artworkPath?: string;
    bitrate?: string;
  }): Promise<TranscodeAudioResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/transcode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input_path: params.inputPath,
        output_path: params.outputPath,
        title: params.title,
        artist: params.artist,
        album: params.album,
        album_artist: params.albumArtist,
        track: params.track,
        disc: params.disc,
        date: params.date,
        genre: params.genre,
        isrc: params.isrc,
        artwork_path: params.artworkPath,
        bitrate: params.bitrate ?? '320k',
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return this.parseJsonResponse<TranscodeAudioResponse & { code?: string }>(res);
  }

  async separateInstrumental(params: {
    inputPath: string;
    outputInstrumentalPath: string;
    outputVocalPath?: string;
    title?: string;
    artist?: string;
    album?: string;
    albumArtist?: string;
    track?: string;
    disc?: string;
    date?: string;
    genre?: string;
    isrc?: string;
    artworkPath?: string;
    bitrate?: string;
    signal?: AbortSignal;
    requestId?: string;
  }): Promise<SeparateAudioResponse> {
    const requestId = params.requestId ?? randomUUID();
    const signals: AbortSignal[] = [AbortSignal.timeout(this.timeoutMs)];
    if (params.signal) signals.push(params.signal);
    const requestSignal = AbortSignal.any(signals);
    let cancellationRequested = false;
    const requestCancellation = () => {
      if (cancellationRequested) return;
      cancellationRequested = true;
      void this.fetchFn(`${this.baseUrl}/separate/${encodeURIComponent(requestId)}/cancel`, {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    };
    requestSignal.addEventListener('abort', requestCancellation, { once: true });
    if (requestSignal.aborted) requestCancellation();

    try {
      const res = await this.fetchFn(`${this.baseUrl}/separate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          request_id: requestId,
          input_path: params.inputPath,
          output_instrumental_path: params.outputInstrumentalPath,
          output_vocal_path: params.outputVocalPath,
          title: params.title,
          artist: params.artist,
          album: params.album,
          album_artist: params.albumArtist,
          track: params.track,
          disc: params.disc,
          date: params.date,
          genre: params.genre,
          isrc: params.isrc,
          artwork_path: params.artworkPath,
          bitrate: params.bitrate ?? '320k',
        }),
        signal: requestSignal,
      });
      return this.parseJsonResponse<SeparateAudioResponse>(res);
    } finally {
      requestSignal.removeEventListener('abort', requestCancellation);
    }
  }
}
