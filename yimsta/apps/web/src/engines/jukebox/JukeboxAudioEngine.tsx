import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { SongDto } from '@yimsta/contracts';
import { getAuthToken } from '../../lib/auth.js';

export type RepeatMode = 'off' | 'all' | 'one';

export interface JukeboxTrack {
  id: number;
  title: string;
  artist: string;
  album: string | null;
  duration: number;
  artworkUrl: string | null;
}

interface JukeboxContextValue {
  currentSong: JukeboxTrack | null;
  queue: JukeboxTrack[];
  queueIndex: number;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  isMuted: boolean;
  isShuffle: boolean;
  repeatMode: RepeatMode;
  bassLevel: number;
  transientLevel: number;
  isLeaderTab: boolean;
  playSong: (song: JukeboxTrack | SongDto, list?: Array<JukeboxTrack | SongDto>) => void;
  togglePlay: () => void;
  seek: (seconds: number) => void;
  next: () => void;
  previous: () => void;
  setVolume: (v: number) => void;
  toggleMute: () => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  jumpToQueueIndex: (index: number) => void;
  clearPlayback: () => void;
}

const JukeboxContext = createContext<JukeboxContextValue | null>(null);

function normalizeTrack(song: JukeboxTrack | SongDto): JukeboxTrack {
  return {
    id: song.id,
    title: song.title,
    artist: song.artist,
    album: song.album,
    duration: song.duration,
    artworkUrl: song.artworkUrl,
  };
}

export const JukeboxAudioProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const preloadRef = useRef<HTMLAudioElement | null>(null);
  const tabIdRef = useRef<string>(Math.random().toString(36).slice(2));
  const channelRef = useRef<BroadcastChannel | null>(null);

  const [queue, setQueue] = useState<JukeboxTrack[]>([]);
  const [queueIndex, setQueueIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(0.9);
  const [isMuted, setIsMuted] = useState(false);
  const [isShuffle, setIsShuffle] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('off');
  const [bassLevel, setBassLevel] = useState(0);
  const [transientLevel, setTransientLevel] = useState(0);
  const [isLeaderTab, setIsLeaderTab] = useState(true);

  const currentSong = queue[queueIndex] ?? null;

  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.crossOrigin = 'anonymous';
    audioRef.current = audio;

    const preload = new Audio();
    preload.preload = 'auto';
    preloadRef.current = preload;

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const bc = new BroadcastChannel('yimsta_jukebox_playback');
        channelRef.current = bc;
        bc.onmessage = (ev) => {
          if (ev.data?.type === 'CLAIM_LEADER' && ev.data?.tabId !== tabIdRef.current) {
            setIsLeaderTab(false);
            audio.pause();
            setIsPlaying(false);
          }
        };
      } catch {}
    }

    return () => {
      audio.pause();
      audio.src = '';
      preload.src = '';
      channelRef.current?.close();
    };
  }, []);

  const claimLeader = useCallback(() => {
    setIsLeaderTab(true);
    try {
      channelRef.current?.postMessage({ type: 'CLAIM_LEADER', tabId: tabIdRef.current });
    } catch {}
  }, []);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !currentSong) return;

    const token = getAuthToken() || '';
    const src = `/api/songs/${currentSong.id}/audio?variant=original${token ? `&token=${encodeURIComponent(token)}` : ''}`;
    if (!audio.src.includes(`/api/songs/${currentSong.id}/audio`)) {
      audio.src = src;
      audio.currentTime = 0;
      setCurrentTime(0);
      setDuration(currentSong.duration || 0);
    }

    if (isPlaying && isLeaderTab) {
      audio.play().catch(() => {});
    }

    // Preload next track cleanly
    const nextTrack = queue[queueIndex + 1];
    if (nextTrack && preloadRef.current) {
      preloadRef.current.src = `/api/songs/${nextTrack.id}/audio?variant=original${token ? `&token=${encodeURIComponent(token)}` : ''}`;
    }

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: currentSong.title,
          artist: currentSong.artist,
          album: currentSong.album ?? 'Yimsta Jukebox',
          artwork: currentSong.artworkUrl
            ? [{ src: currentSong.artworkUrl, sizes: '512x512', type: 'image/jpeg' }]
            : [],
        });
      } catch {}
    }
  }, [currentSong?.id, isPlaying, isLeaderTab, queue, queueIndex]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = isMuted ? 0 : volume;
  }, [volume, isMuted]);

  const next = useCallback(() => {
    if (!queue.length) return;
    if (repeatMode === 'one' && audioRef.current) {
      audioRef.current.currentTime = 0;
      audioRef.current.play().catch(() => {});
      return;
    }
    if (isShuffle && queue.length > 1) {
      let idx = Math.floor(Math.random() * queue.length);
      if (idx === queueIndex) idx = (idx + 1) % queue.length;
      setQueueIndex(idx);
      setIsPlaying(true);
      return;
    }
    if (queueIndex + 1 < queue.length) {
      setQueueIndex(queueIndex + 1);
      setIsPlaying(true);
    } else if (repeatMode === 'all') {
      setQueueIndex(0);
      setIsPlaying(true);
    } else {
      setIsPlaying(false);
    }
  }, [queue.length, queueIndex, repeatMode, isShuffle]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const onTimeUpdate = () => setCurrentTime(audio.currentTime || 0);
    const onLoadedMetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      }
    };
    const onEnded = () => next();

    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('ended', onEnded);
    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('ended', onEnded);
    };
  }, [next]);

  // Subtle rhythm pulse estimation when playing without requiring intrusive microphone permissions
  useEffect(() => {
    if (!isPlaying) {
      setBassLevel(0);
      setTransientLevel(0);
      return;
    }
    const timer = setInterval(() => {
      const t = audioRef.current?.currentTime ?? 0;
      setBassLevel(0.25 + 0.25 * Math.sin(t * 4.2));
      setTransientLevel(0.18 + 0.2 * Math.abs(Math.sin(t * 2.1)));
    }, 120);
    return () => clearInterval(timer);
  }, [isPlaying]);

  const playSong = useCallback(
    (song: JukeboxTrack | SongDto, list?: Array<JukeboxTrack | SongDto>) => {
      claimLeader();
      const target = normalizeTrack(song);
      const nextQueue = list?.length ? list.map(normalizeTrack) : [target];
      const idx = Math.max(0, nextQueue.findIndex((s) => s.id === target.id));
      setQueue(nextQueue);
      setQueueIndex(idx);
      setIsPlaying(true);
    },
    [claimLeader],
  );

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !currentSong) return;
    if (isPlaying) {
      audio.pause();
      setIsPlaying(false);
    } else {
      claimLeader();
      audio.play().catch(() => {});
      setIsPlaying(true);
    }
  }, [isPlaying, currentSong, claimLeader]);

  const seek = useCallback((seconds: number) => {
    if (audioRef.current) {
      audioRef.current.currentTime = Math.max(0, seconds);
      setCurrentTime(Math.max(0, seconds));
    }
  }, []);

  const previous = useCallback(() => {
    if (!queue.length) return;
    if (audioRef.current && audioRef.current.currentTime > 3) {
      audioRef.current.currentTime = 0;
      return;
    }
    setQueueIndex((i) => (i > 0 ? i - 1 : repeatMode === 'all' ? queue.length - 1 : 0));
    setIsPlaying(true);
  }, [queue.length, repeatMode]);

  const setVolume = useCallback((v: number) => {
    const clamped = Math.max(0, Math.min(1, v));
    setVolumeState(clamped);
    if (clamped > 0) setIsMuted(false);
  }, []);

  const toggleMute = useCallback(() => setIsMuted((m) => !m), []);
  const toggleShuffle = useCallback(() => setIsShuffle((s) => !s), []);
  const cycleRepeat = useCallback(
    () => setRepeatMode((r) => (r === 'off' ? 'all' : r === 'all' ? 'one' : 'off')),
    [],
  );
  const jumpToQueueIndex = useCallback(
    (index: number) => {
      if (index >= 0 && index < queue.length) {
        claimLeader();
        setQueueIndex(index);
        setIsPlaying(true);
      }
    },
    [queue.length, claimLeader],
  );

  const clearPlayback = useCallback(() => {
    audioRef.current?.pause();
    setQueue([]);
    setQueueIndex(0);
    setIsPlaying(false);
    setCurrentTime(0);
  }, []);

  return (
    <JukeboxContext.Provider
      value={{
        currentSong,
        queue,
        queueIndex,
        isPlaying,
        currentTime,
        duration,
        volume,
        isMuted,
        isShuffle,
        repeatMode,
        bassLevel,
        transientLevel,
        isLeaderTab,
        playSong,
        togglePlay,
        seek,
        next,
        previous,
        setVolume,
        toggleMute,
        toggleShuffle,
        cycleRepeat,
        jumpToQueueIndex,
        clearPlayback,
      }}
    >
      {children}
    </JukeboxContext.Provider>
  );
};

export function useJukeboxPlayback(): JukeboxContextValue {
  const ctx = useContext(JukeboxContext);
  if (!ctx) throw new Error('useJukeboxPlayback must be used inside JukeboxAudioProvider');
  return ctx;
}
