import type { PlaybackSyncPulse } from '@yimsta/contracts';
import type { Socket } from 'socket.io-client';
import { apiRequest } from '../../lib/api.js';

/**
 * Authoritative TV Stage audio engine.
 * ONLY instantiated by StageView (`role === 'stage'`).
 * Host Remote, Display, and Guest views never mount a karaoke `<audio>` element.
 */
export class StageAudioEngine {
  private readonly primaryAudio: HTMLAudioElement;
  private readonly bgmAudio: HTMLAudioElement;
  private currentSrc = '';
  private loadedKey = '';
  private trackLoadSeq = 0;
  private bgmLoadedKey = '';
  private bgmLoadSeq = 0;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private latestPulse: PlaybackSyncPulse | null = null;
  private latestMeta: {
    sessionId: string;
    queueItemId: number | null;
    songId: number | null;
    variant: 'original' | 'instrumental';
    lyricsFormat: 'lrc' | 'elrc';
    lrcOffsetMs: number;
    elrcOffsetMs: number;
    fenceToken: number;
  } | null = null;
  private onEndedCallback?: (queueItemId: number | null) => void;
  private onLocalTimeCallback?: (timeSec: number, durationSec: number) => void;

  constructor(
    private readonly socket: Socket | null,
    callbacks?: {
      onEnded?: (queueItemId: number | null) => void;
      onLocalTime?: (timeSec: number, durationSec: number) => void;
    },
  ) {
    this.primaryAudio = new Audio();
    this.primaryAudio.preload = 'auto';
    this.primaryAudio.crossOrigin = 'anonymous';

    this.bgmAudio = new Audio();
    this.bgmAudio.preload = 'auto';
    this.bgmAudio.loop = true;

    this.onEndedCallback = callbacks?.onEnded;
    this.onLocalTimeCallback = callbacks?.onLocalTime;

    this.primaryAudio.addEventListener('timeupdate', () => {
      this.onLocalTimeCallback?.(
        this.primaryAudio.currentTime || 0,
        Number.isFinite(this.primaryAudio.duration) ? this.primaryAudio.duration : 0,
      );
    });

    this.primaryAudio.addEventListener('ended', () => {
      this.emitSyncPulse(false);
      this.onEndedCallback?.(this.latestMeta?.queueItemId ?? null);
    });

    this.primaryAudio.addEventListener('error', () => {
      this.loadedKey = '';
      this.currentSrc = '';
    });

    this.bgmAudio.addEventListener('error', () => {
      this.bgmLoadedKey = '';
    });

    this.syncTimer = setInterval(() => {
      if (this.latestMeta && this.latestMeta.songId && !this.primaryAudio.paused) {
        this.emitSyncPulse(true);
      }
    }, 500);
  }

  syncWithServerState(pulse: PlaybackSyncPulse): void {
    const nextMeta = {
      sessionId: pulse.sessionId,
      queueItemId: pulse.queueItemId,
      songId: pulse.songId,
      variant: pulse.variant,
      lyricsFormat: pulse.lyricsFormat,
      lrcOffsetMs: pulse.lrcOffsetMs,
      elrcOffsetMs: pulse.elrcOffsetMs,
      fenceToken: pulse.fenceToken,
    };

    this.latestMeta = nextMeta;
    this.latestPulse = pulse;

    if (!pulse.songId) {
      this.trackLoadSeq++;
      this.loadedKey = '';
      this.primaryAudio.pause();
      if (this.currentSrc) {
        this.primaryAudio.src = '';
        this.currentSrc = '';
      }
      return;
    }

    const nextKey = `${pulse.songId}:${pulse.variant}`;
    if (nextKey !== this.loadedKey || !this.currentSrc) {
      const seq = ++this.trackLoadSeq;
      this.loadedKey = nextKey;
      this.primaryAudio.pause();

      void apiRequest<{ ticket: string }>(`/api/songs/${pulse.songId}/stream-ticket`, {
        method: 'POST',
        sessionId: pulse.sessionId,
      })
        .then(({ ticket }) => {
          const activePulse = this.latestPulse;
          if (
            seq !== this.trackLoadSeq ||
            !activePulse ||
            `${activePulse.songId}:${activePulse.variant}` !== nextKey
          ) {
            return;
          }
          const desiredSrc = `/api/songs/${activePulse.songId}/audio?variant=${activePulse.variant}&ticket=${encodeURIComponent(ticket)}`;
          this.currentSrc = desiredSrc;
          this.primaryAudio.src = desiredSrc;

          const applyLatestState = () => {
            const latest = this.latestPulse;
            if (!latest || `${latest.songId}:${latest.variant}` !== nextKey) return;
            if (latest.positionSeconds > 0) {
              this.primaryAudio.currentTime = latest.positionSeconds;
            }
            if (latest.playing) {
              this.primaryAudio.play().catch(() => {});
            } else {
              this.primaryAudio.pause();
            }
          };

          if (this.primaryAudio.readyState >= 1) {
            applyLatestState();
          } else {
            this.primaryAudio.addEventListener('loadedmetadata', applyLatestState, { once: true });
          }
        })
        .catch(() => {
          if (this.loadedKey === nextKey) {
            this.loadedKey = '';
          }
        });
      return;
    }

    // Apply server seek only if drift exceeds 1.5s
    const drift = Math.abs((this.primaryAudio.currentTime || 0) - pulse.positionSeconds);
    if (drift > 1.5) {
      this.primaryAudio.currentTime = pulse.positionSeconds;
    }

    if (pulse.playing && this.primaryAudio.paused) {
      this.primaryAudio.play().catch(() => {});
    } else if (!pulse.playing && !this.primaryAudio.paused) {
      this.primaryAudio.pause();
    }
  }

  updateBackgroundMusic(params: {
    enabled: boolean;
    songId: number | null;
    audioMode: 'instrumental' | 'original';
    volume: number;
    hasActiveKaraokeSong: boolean;
  }): void {
    if (!params.enabled || !params.songId || params.hasActiveKaraokeSong) {
      this.bgmLoadSeq++;
      if (!this.bgmAudio.paused) this.bgmAudio.pause();
      return;
    }
    this.bgmAudio.volume = Math.max(0, Math.min(1, params.volume / 100));
    const nextBgmKey = `${params.songId}:${params.audioMode}`;
    if (nextBgmKey !== this.bgmLoadedKey || !this.bgmAudio.src) {
      const seq = ++this.bgmLoadSeq;
      this.bgmLoadedKey = nextBgmKey;
      void apiRequest<{ ticket: string }>(`/api/songs/${params.songId}/stream-ticket`, {
        method: 'POST',
      })
        .then(({ ticket }) => {
          if (seq !== this.bgmLoadSeq || this.bgmLoadedKey !== nextBgmKey) return;
          this.bgmAudio.src = `/api/songs/${params.songId}/audio?variant=${params.audioMode}&ticket=${encodeURIComponent(ticket)}`;
          this.bgmAudio.play().catch(() => {});
        })
        .catch(() => {
          if (this.bgmLoadedKey === nextBgmKey) {
            this.bgmLoadedKey = '';
          }
        });
      return;
    }
    if (this.bgmAudio.paused) {
      this.bgmAudio.play().catch(() => {});
    }
  }

  seek(seconds: number): void {
    this.primaryAudio.currentTime = Math.max(0, seconds);
    this.emitSyncPulse(!this.primaryAudio.paused);
  }

  getCurrentTime(): number {
    return this.primaryAudio.currentTime || 0;
  }

  getDuration(): number {
    return Number.isFinite(this.primaryAudio.duration) ? this.primaryAudio.duration : 0;
  }

  private emitSyncPulse(playing: boolean): void {
    if (!this.socket || !this.latestMeta || !this.latestMeta.songId) return;
    const pulse: PlaybackSyncPulse = {
      sessionId: this.latestMeta.sessionId,
      queueItemId: this.latestMeta.queueItemId,
      songId: this.latestMeta.songId,
      playing,
      positionSeconds: this.primaryAudio.currentTime || 0,
      durationSeconds: Number.isFinite(this.primaryAudio.duration) ? this.primaryAudio.duration : 0,
      variant: this.latestMeta.variant,
      lyricsFormat: this.latestMeta.lyricsFormat,
      lrcOffsetMs: this.latestMeta.lrcOffsetMs,
      elrcOffsetMs: this.latestMeta.elrcOffsetMs,
      fenceToken: this.latestMeta.fenceToken,
      sentAtMs: Date.now(),
    };
    this.socket.emit('playback:sync', pulse);
  }

  destroy(): void {
    this.trackLoadSeq++;
    this.bgmLoadSeq++;
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.primaryAudio.pause();
    this.primaryAudio.src = '';
    this.bgmAudio.pause();
    this.bgmAudio.src = '';
  }
}
