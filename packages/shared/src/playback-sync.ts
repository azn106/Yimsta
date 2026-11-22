import type { ParsedLyricLine } from './lrc-parser.js';
import { getLineSingingStartTime } from './lyrics-progress.js';

export interface SyncPulseLike {
  sessionId: string;
  queueItemId: number | null;
  songId: number | null;
  playing: boolean;
  positionSeconds: number;
  durationSeconds: number;
  fenceToken: number;
  seekEpoch?: number;
  playbackEpoch?: number;
}

export interface SessionStateLike<TPulse extends SyncPulseLike = SyncPulseLike> {
  session: {
    id: string;
    fenceToken: number;
  };
  playback: TPulse;
}

export function getLyricDisplayStartTime(
  lyric: ParsedLyricLine | undefined,
  lyricsFormat?: 'elrc' | 'lrc',
): number {
  if (!lyric) return Number.POSITIVE_INFINITY;
  if (lyricsFormat === 'elrc') {
    return getLineSingingStartTime(lyric);
  }
  return lyric.time;
}

export interface LineFadeMetrics {
  fadeStartTime: number;
  fadeEndTime: number;
  fadeDuration: number;
  fadeProgress: number;
  lineOpacity: number;
}

/**
 * Mirrors Yimly Karaoke's AutoResponsiveLyrics whole-line fade timing:
 * Each line fades out across [nextLineStartTime, max(lineSingingEndTime, replacementStartTime - displayLeadInSec)].
 */
export function computeLineFadeMetrics(params: {
  lyrics: ParsedLyricLine[];
  lineIndex: number;
  sectionCount: number;
  adjustedTime: number;
  displayLeadInSec: number;
  lyricsFormat?: 'elrc' | 'lrc';
  highOpacity?: number;
  lineSingingEndTime: number;
}): LineFadeMetrics {
  const {
    lyrics,
    lineIndex,
    sectionCount,
    adjustedTime,
    displayLeadInSec,
    lyricsFormat,
    highOpacity = 1,
    lineSingingEndTime,
  } = params;

  const fadeStartTime = getLyricDisplayStartTime(lyrics[lineIndex + 1], lyricsFormat);
  const replacementStartTime = getLyricDisplayStartTime(
    lyrics[lineIndex + sectionCount],
    lyricsFormat,
  );
  const fadeEndTime = Math.max(lineSingingEndTime, replacementStartTime - displayLeadInSec);
  const fadeDuration = Math.max(0.001, fadeEndTime - fadeStartTime);
  const fadeProgress = Number.isFinite(fadeEndTime)
    ? Math.max(0, Math.min(1, (adjustedTime - fadeStartTime) / fadeDuration))
    : 0;
  const lineOpacity = highOpacity * (1 - fadeProgress);

  return {
    fadeStartTime,
    fadeEndTime,
    fadeDuration,
    fadeProgress,
    lineOpacity,
  };
}

export function computeActiveFocusIndex(
  lyrics: ParsedLyricLine[],
  adjustedTime: number,
  lyricsFormat: 'lrc' | 'elrc',
  isPlaybackActive: boolean,
): { activeLyricIndex: number; focusIndex: number; isHighlighted: boolean } {
  if (!lyrics.length) {
    return { activeLyricIndex: -1, focusIndex: 0, isHighlighted: false };
  }

  const getTarget = (line: ParsedLyricLine | undefined): number => {
    if (!line) return 0;
    return lyricsFormat === 'elrc' ? getLineSingingStartTime(line) : line.time;
  };

  const firstTarget = getTarget(lyrics[0]);
  let activeLyricIndex = -1;
  if (isPlaybackActive && adjustedTime >= firstTarget) {
    activeLyricIndex = lyrics.findIndex((line, idx) => {
      const nextLine = lyrics[idx + 1];
      const thisTarget = getTarget(line);
      const nextTarget = nextLine ? getTarget(nextLine) : Number.POSITIVE_INFINITY;
      return adjustedTime >= thisTarget && adjustedTime < nextTarget;
    });
  }

  return {
    activeLyricIndex,
    focusIndex: activeLyricIndex >= 0 ? activeLyricIndex : 0,
    isHighlighted: activeLyricIndex >= 0,
  };
}

export function shouldAcceptPlaybackSyncPulse<
  TPulse extends SyncPulseLike,
  TState extends SessionStateLike<TPulse>,
>(
  pulse: TPulse | null | undefined,
  sessionState: TState | null | undefined,
): boolean {
  if (!pulse) return false;
  if (!sessionState) return true;
  if (pulse.sessionId !== sessionState.session.id) return false;
  if (pulse.fenceToken < sessionState.session.fenceToken) return false;
  if (
    sessionState.playback.playbackEpoch !== undefined &&
    pulse.playbackEpoch !== undefined &&
    pulse.playbackEpoch < sessionState.playback.playbackEpoch
  ) {
    return false;
  }
  if (
    sessionState.playback.seekEpoch !== undefined &&
    pulse.seekEpoch !== undefined &&
    pulse.seekEpoch < sessionState.playback.seekEpoch
  ) {
    return false;
  }
  // If room state is paused and an epochless/older unpaused pulse arrives, never un-pause displays.
  if (!sessionState.playback.playing && pulse.playing && pulse.playbackEpoch === undefined) {
    return false;
  }
  if (pulse.songId !== sessionState.playback.songId) return false;
  if (pulse.queueItemId !== sessionState.playback.queueItemId) return false;
  return true;
}

export function reconcileDisplayPulse<
  TPulse extends SyncPulseLike,
  TState extends SessionStateLike<TPulse>,
>(sessionState: TState, latestPulse: TPulse | null): TPulse {
  if (latestPulse && shouldAcceptPlaybackSyncPulse(latestPulse, sessionState)) {
    return latestPulse;
  }
  return sessionState.playback;
}

export function computeExtrapolatedPlaybackTime(params: {
  positionSeconds: number;
  playing: boolean;
  durationSeconds: number;
  elapsedMs: number;
}): number {
  const base = Math.max(0, params.positionSeconds || 0);
  const raw = params.playing ? base + Math.max(0, params.elapsedMs) / 1000 : base;
  return params.durationSeconds > 0 ? Math.min(params.durationSeconds, raw) : raw;
}
