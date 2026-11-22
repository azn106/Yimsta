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
  private isLoadingTrack = false;
  private loadingTargetSeconds = 0;
  private lastAppliedSeekEpoch = -1;
  private lastAppliedPlaybackEpoch = -1;
  private pendingLocalSeeks: Array<{
    targetSeconds: number;
    songId: number;
    createdAtMs: number;
  }> = [];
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
    seekEpoch?: number;
    playbackEpoch?: number;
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

  private prunePendingLocalSeeks(now = Date.now()): void {
    this.pendingLocalSeeks = this.pendingLocalSeeks.filter(
      (entry) => now - entry.createdAtMs < 10_000,
    );
  }

  syncWithServerState(pulse: PlaybackSyncPulse): void {
    this.prunePendingLocalSeeks();

    if (this.latestMeta && pulse.sessionId !== this.latestMeta.sessionId) {
      this.lastAppliedSeekEpoch = -1;
      this.lastAppliedPlaybackEpoch = -1;
      this.pendingLocalSeeks = [];
    }

    if (
      pulse.playbackEpoch !== undefined &&
      this.lastAppliedPlaybackEpoch >= 0 &&
      pulse.playbackEpoch < this.lastAppliedPlaybackEpoch
    ) {
      return;
    }

    if (
      pulse.seekEpoch !== undefined &&
      this.lastAppliedSeekEpoch >= 0 &&
      pulse.seekEpoch < this.lastAppliedSeekEpoch
    ) {
      return;
    }

    if (pulse.playbackEpoch !== undefined && pulse.playbackEpoch > this.lastAppliedPlaybackEpoch) {
      this.lastAppliedPlaybackEpoch = pulse.playbackEpoch;
    }

    const nextMeta = {
      sessionId: pulse.sessionId,
      queueItemId: pulse.queueItemId,
      songId: pulse.songId,
      variant: pulse.variant,
      lyricsFormat: pulse.lyricsFormat,
      lrcOffsetMs: pulse.lrcOffsetMs,
      elrcOffsetMs: pulse.elrcOffsetMs,
      fenceToken: pulse.fenceToken,
      seekEpoch: pulse.seekEpoch,
      playbackEpoch: pulse.playbackEpoch,
    };

    this.latestMeta = nextMeta;
    this.latestPulse = pulse;

    if (!pulse.songId) {
      this.trackLoadSeq++;
      this.loadedKey = '';
      this.isLoadingTrack = false;
      this.loadingTargetSeconds = 0;
      this.lastAppliedSeekEpoch = -1;
      this.pendingLocalSeeks = [];
      this.primaryAudio.pause();
      if (this.currentSrc) {
        this.primaryAudio.removeAttribute('src');
        this.primaryAudio.load();
        this.currentSrc = '';
      }
      this.onLocalTimeCallback?.(0, 0);
      return;
    }

    const nextKey = `${pulse.songId}:${pulse.variant}`;
    if (nextKey !== this.loadedKey || !this.currentSrc) {
      if (nextKey !== this.loadedKey) {
        this.pendingLocalSeeks = [];
        this.isLoadingTrack = true;
        this.loadingTargetSeconds = Math.max(0, pulse.positionSeconds || 0);
        this.lastAppliedSeekEpoch = pulse.seekEpoch ?? -1;
        this.onLocalTimeCallback?.(this.loadingTargetSeconds, pulse.durationSeconds || 0);

        const seq = ++this.trackLoadSeq;
        this.loadedKey = nextKey;
        this.currentSrc = '';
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
              if (!latest || seq !== this.trackLoadSeq || `${latest.songId}:${latest.variant}` !== nextKey) return;
              const hasLocalPending = this.pendingLocalSeeks.some((s) => s.songId === latest.songId);
              const targetTime = hasLocalPending
                ? Math.max(0, this.loadingTargetSeconds)
                : Math.max(0, latest.positionSeconds || 0);
              this.primaryAudio.currentTime = targetTime;
              this.isLoadingTrack = false;
              this.lastAppliedSeekEpoch = Math.max(
                this.lastAppliedSeekEpoch,
                latest.seekEpoch ?? -1,
              );
              this.onLocalTimeCallback?.(
                this.primaryAudio.currentTime || targetTime,
                Number.isFinite(this.primaryAudio.duration)
                  ? this.primaryAudio.duration
                  : latest.durationSeconds || 0,
              );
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
            if (seq === this.trackLoadSeq && this.loadedKey === nextKey) {
              this.loadedKey = '';
              this.isLoadingTrack = false;
            }
          });
      } else if (this.isLoadingTrack) {
        const nextTarget = Math.max(0, pulse.positionSeconds || 0);
        if (pulse.seekEpoch !== undefined && pulse.seekEpoch > this.lastAppliedSeekEpoch) {
          this.lastAppliedSeekEpoch = pulse.seekEpoch;
          const matchedIdx = this.pendingLocalSeeks.findIndex(
            (entry) => entry.songId === pulse.songId && Math.abs(entry.targetSeconds - nextTarget) <= 0.6,
          );
          if (matchedIdx >= 0) {
            this.pendingLocalSeeks.splice(0, matchedIdx + 1);
          } else {
            this.pendingLocalSeeks = [];
            this.loadingTargetSeconds = nextTarget;
            this.onLocalTimeCallback?.(nextTarget, pulse.durationSeconds || 0);
          }
        }
      }
      return;
    }

    const seekEpochIncreased =
      pulse.seekEpoch !== undefined && pulse.seekEpoch > this.lastAppliedSeekEpoch;
    if (seekEpochIncreased) {
      this.lastAppliedSeekEpoch = pulse.seekEpoch!;
    }

    const targetPos = Math.max(0, pulse.positionSeconds || 0);
    let isLocalSeekEcho = false;
    if (seekEpochIncreased && pulse.songId !== null) {
      const matchedIdx = this.pendingLocalSeeks.findIndex(
        (entry) => entry.songId === pulse.songId && Math.abs(entry.targetSeconds - targetPos) <= 0.6,
      );
      if (matchedIdx >= 0) {
        isLocalSeekEcho = true;
        this.pendingLocalSeeks.splice(0, matchedIdx + 1);
      } else {
        this.pendingLocalSeeks = [];
      }
    }

    const hasUnresolvedLocalSeek = this.pendingLocalSeeks.some(
      (entry) => entry.songId === pulse.songId,
    );
    const drift = Math.abs((this.primaryAudio.currentTime || 0) - targetPos);
    const shouldApplyTime = seekEpochIncreased
      ? !isLocalSeekEcho
      : !hasUnresolvedLocalSeek && (drift > 1.5 || (!pulse.playing && drift > 0.1));

    if (shouldApplyTime) {
      this.primaryAudio.currentTime = targetPos;
      this.onLocalTimeCallback?.(targetPos, this.getDuration());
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
    const clamped = Math.max(0, seconds);
    if (this.latestMeta?.songId) {
      const now = Date.now();
      this.prunePendingLocalSeeks(now);
      this.pendingLocalSeeks.push({
        targetSeconds: clamped,
        songId: this.latestMeta.songId,
        createdAtMs: now,
      });
    }
    if (this.isLoadingTrack) {
      this.loadingTargetSeconds = clamped;
      this.onLocalTimeCallback?.(clamped, this.latestPulse?.durationSeconds ?? 0);
      return;
    }
    this.primaryAudio.currentTime = clamped;
    this.onLocalTimeCallback?.(clamped, this.getDuration());
    this.emitSyncPulse(!this.primaryAudio.paused);
  }

  getCurrentTime(): number {
    return this.isLoadingTrack ? this.loadingTargetSeconds : (this.primaryAudio.currentTime || 0);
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
      ...(this.latestMeta.seekEpoch !== undefined ? { seekEpoch: this.latestMeta.seekEpoch } : {}),
      ...(this.latestMeta.playbackEpoch !== undefined
        ? { playbackEpoch: this.latestMeta.playbackEpoch }
        : {}),
    };
    this.socket.emit('playback:sync', pulse);
  }

  destroy(): void {
    this.trackLoadSeq++;
    this.bgmLoadSeq++;
    this.pendingLocalSeeks = [];
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.primaryAudio.pause();
    this.primaryAudio.src = '';
    this.bgmAudio.pause();
    this.bgmAudio.src = '';
  }
}
