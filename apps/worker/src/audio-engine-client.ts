import crypto from 'node:crypto';

export interface SeparateAudioResponse {
  ok: boolean;
  instrumental_mp3_path?: string;
  vocal_mp3_path?: string | null;
  device?: string;
  duration_seconds?: number;
  byte_size?: number;
  cancelled?: boolean;
  error?: string;
  code?: string;
}

export interface TranscodeAudioResponse {
  ok: boolean;
  output_path?: string;
  duration_seconds?: number;
  byte_size?: number;
  cancelled?: boolean;
  error?: string;
  code?: string;
}

export interface CancelAudioOperationResponse {
  ok: boolean;
  operation_id?: string;
  cancelled: boolean;
  confirmed: boolean;
  status?: string;
  error?: string;
  code?: string;
}

export class CancellationNotConfirmedError extends Error {
  constructor(
    public readonly operationId: string,
    public readonly reason: string,
  ) {
    super(`Audio engine cancellation not confirmed for operation ${operationId}: ${reason}`);
    this.name = 'CancellationNotConfirmedError';
  }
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

  async cancelOperation(
    requestId: string,
    timeoutMs = 10_000,
  ): Promise<CancelAudioOperationResponse> {
    const opId = requestId.trim();
    if (!opId) {
      return {
        ok: false,
        cancelled: false,
        confirmed: false,
        error: 'operation_id is required',
        code: 'INVALID_OPERATION_ID',
      };
    }

    try {
      const res = await this.fetchFn(`${this.baseUrl}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation_id: opId,
          timeout_seconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const parsed = await this.parseJsonResponse<{
        ok: boolean;
        operation_id?: string;
        cancelled?: boolean;
        confirmed?: boolean;
        status?: string;
        error?: string;
        code?: string;
      }>(res);
      return {
        ok: Boolean(parsed.ok),
        operation_id: parsed.operation_id ?? opId,
        cancelled: Boolean(parsed.cancelled),
        confirmed: Boolean(parsed.confirmed),
        status: parsed.status,
        error: parsed.error,
        code: parsed.code,
      };
    } catch (err) {
      return {
        ok: false,
        operation_id: opId,
        cancelled: false,
        confirmed: false,
        error: err instanceof Error ? err.message : String(err),
        code: 'CANCEL_REQUEST_FAILED',
      };
    }
  }

  async transcodeTo320kMp3(params: {
    inputPath: string;
    outputPath: string;
    requestId?: string;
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
        request_id: params.requestId,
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
    return this.parseJsonResponse<TranscodeAudioResponse>(res);
  }

  async separateInstrumental(params: {
    inputPath: string;
    outputInstrumentalPath: string;
    outputVocalPath?: string;
    requestId?: string;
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
    cancelConfirmTimeoutMs?: number;
    onCancelConfirmed?: () => void;
  }): Promise<SeparateAudioResponse> {
    const effectiveRequestId = params.requestId?.trim() || crypto.randomUUID();
    if (params.signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        code: 'OPERATION_CANCELLED',
        error: 'Separation cancelled before dispatch',
      };
    }

    const reqAbort = new AbortController();
    const requestSignal = AbortSignal.any([
      reqAbort.signal,
      AbortSignal.timeout(this.timeoutMs),
    ]);

    const separatePromise = this.fetchFn(`${this.baseUrl}/separate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request_id: effectiveRequestId,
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
    }).then((res) => this.parseJsonResponse<SeparateAudioResponse>(res));

    if (!params.signal) {
      return separatePromise;
    }

    let settled = false;
    const settledSeparate = separatePromise.finally(() => {
      settled = true;
    });
    settledSeparate.catch(() => {});

    let cancelFlow: Promise<SeparateAudioResponse> | null = null;
    const cancelTriggerPromise = new Promise<SeparateAudioResponse>((resolve, reject) => {
      const onAbort = () => {
        if (settled) return;
        cancelFlow = (async (): Promise<SeparateAudioResponse> => {
          const cancelRes = await this.cancelOperation(
            effectiveRequestId,
            params.cancelConfirmTimeoutMs ?? 10_000,
          );

          if (cancelRes.confirmed || cancelRes.cancelled) {
            params.onCancelConfirmed?.();
            // Give the in-flight /separate HTTP response a brief window to settle cleanly
            await Promise.race([
              settledSeparate.catch(() => null),
              new Promise<void>((r) => setTimeout(r, 150)),
            ]);
            if (!settled) {
              reqAbort.abort();
            }
            return {
              ok: false,
              cancelled: true,
              code: 'OPERATION_CANCELLED',
              error: cancelRes.error || `Operation ${effectiveRequestId} cancelled`,
            };
          }

          // If the operation finished on the server before cancel took effect, return its settled response.
          if (cancelRes.status === 'completed' || cancelRes.status === 'failed') {
            return settledSeparate;
          }

          // Cancellation could not be confirmed: MUST wait for original /separate request
          // to settle or time out before rejecting so the caller's GPU lock is NOT released early.
          try {
            const origRes = await settledSeparate;
            if (origRes.cancelled || origRes.code === 'OPERATION_CANCELLED') {
              return origRes;
            }
          } catch {
            // Fall through to CancellationNotConfirmedError
          }
          throw new CancellationNotConfirmedError(
            effectiveRequestId,
            cancelRes.error || 'Cancellation was not confirmed by audio engine',
          );
        })();

        cancelFlow.then(resolve, reject);
      };

      params.signal!.addEventListener('abort', onAbort, { once: true });
      void settledSeparate.finally(() => {
        params.signal?.removeEventListener('abort', onAbort);
      });
    });

    // Wait for either normal /separate completion (when no cancel ran) or the cancel flow
    return new Promise<SeparateAudioResponse>((resolve, reject) => {
      settledSeparate.then(
        (res) => {
          if (!cancelFlow) {
            resolve(res);
          }
        },
        (err) => {
          if (!cancelFlow) {
            reject(err);
          }
        },
      );
      cancelTriggerPromise.then(resolve, reject);
    });
  }
}

