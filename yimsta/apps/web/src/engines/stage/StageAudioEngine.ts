import type { PlaybackSyncPulse } from '@yimsta/contracts';
import type { Socket } from 'socket.io-client';
import { getAuthToken } from '../../lib/auth.js';

/**
 * Authoritative TV Stage audio engine.
 * ONLY instantiated by StageView (`role === 'stage'`).
 * Host Remote, Display, and Guest views never mount a karaoke `<audio>` element.
 */
export class StageAudioEngine {
  private readonly primaryAudio: HTMLAudioElement;
  private readonly bgmAudio: HTMLAudioElement;
  private currentSrc = '';
  private syncTimer: ReturnType<typeof setInterval> | null = null;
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

    const trackChanged =
      !this.latestMeta ||
      this.latestMeta.songId !== pulse.songId ||
      this.latestMeta.variant !== pulse.variant;

    this.latestMeta = nextMeta;

    if (!pulse.songId) {
      this.primaryAudio.pause();
      if (this.currentSrc) {
        this.primaryAudio.src = '';
        this.currentSrc = '';
      }
      return;
    }

    const token = getAuthToken() || '';
    const desiredSrc = `/api/songs/${pulse.songId}/audio?variant=${pulse.variant}${token ? `&token=${encodeURIComponent(token)}` : ''}`;
    if (trackChanged || !this.primaryAudio.src.includes(`/api/songs/${pulse.songId}/audio`)) {
      const targetPos = pulse.positionSeconds || 0;
      this.currentSrc = desiredSrc;
      this.primaryAudio.src = desiredSrc;
      const applyPos = () => {
        if (targetPos > 0) this.primaryAudio.currentTime = targetPos;
        if (pulse.playing) this.primaryAudio.play().catch(() => {});
      };
      if (this.primaryAudio.readyState >= 1) {
        applyPos();
      } else {
        this.primaryAudio.addEventListener('loadedmetadata', applyPos, { once: true });
      }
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
      if (!this.bgmAudio.paused) this.bgmAudio.pause();
      return;
    }
    const token = getAuthToken() || '';
    const bgmSrc = `/api/songs/${params.songId}/audio?variant=${params.audioMode}${token ? `&token=${encodeURIComponent(token)}` : ''}`;
    if (!this.bgmAudio.src.includes(`/api/songs/${params.songId}/audio`)) {
      this.bgmAudio.src = bgmSrc;
    }
    this.bgmAudio.volume = Math.max(0, Math.min(1, params.volume / 100));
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
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.primaryAudio.pause();
    this.primaryAudio.src = '';
    this.bgmAudio.pause();
    this.bgmAudio.src = '';
  }
}
