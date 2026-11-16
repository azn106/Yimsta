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

  async transcodeTo320kMp3(params: {
    inputPath: string;
    outputPath: string;
    title?: string;
    artist?: string;
    album?: string;
    artworkPath?: string;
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
        artwork_path: params.artworkPath,
        bitrate: '320k',
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return (await res.json()) as TranscodeAudioResponse;
  }

  async separateInstrumental(params: {
    inputPath: string;
    outputInstrumentalPath: string;
    outputVocalPath?: string;
    title?: string;
    artist?: string;
    album?: string;
    artworkPath?: string;
  }): Promise<SeparateAudioResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/separate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input_path: params.inputPath,
        output_instrumental_path: params.outputInstrumentalPath,
        output_vocal_path: params.outputVocalPath,
        title: params.title,
        artist: params.artist,
        album: params.album,
        artwork_path: params.artworkPath,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return (await res.json()) as SeparateAudioResponse;
  }
}
