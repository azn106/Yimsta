import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  FastForward,
  Mic,
  Minus,
  Music,
  Pause,
  Play,
  Plus,
  QrCode,
  RotateCcw,
  Search,
  SkipForward,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import QRCode from 'qrcode';
import type { Socket } from 'socket.io-client';
import type {
  PlaybackCommand,
  PlaybackSyncPulse,
  ResolvedTrack,
  SessionStateDto,
  SongDto,
} from '@yimsta/contracts';
import {
  applyTextCase,
  computeActiveFocusIndex,
  DEFAULT_LYRICS_SETTINGS,
  getAlignmentClass,
  getFontFamilyStyle,
  getQueueItemDisplayState,
  parseLrc,
  resolveLyricsSettings,
  type LyricLine,
  type LyricsAppearanceSettings,
} from '@yimsta/shared';
import { StageAudioEngine } from '../engines/stage/StageAudioEngine.js';
import { apiRequest } from '../lib/api.js';
import { AutoResponsiveLyrics } from './AutoResponsiveLyrics.js';
import CompactSearchKeyboard from './CompactSearchKeyboard.js';

interface StageViewProps {
  sessionId: string;
  state: SessionStateDto;
  latestPulse: PlaybackSyncPulse | null;
  socket: Socket | null;
  isConnected: boolean;
  onCommand: (cmd: PlaybackCommand) => Promise<void>;
  onRefreshState: () => void;
  onCloseRoom: () => Promise<void>;
  onExit: () => void;
}

export default function StageView({
  sessionId,
  state,
  socket,
  isConnected,
  onCommand,
  onRefreshState,
  onCloseRoom,
  onExit,
}: StageViewProps) {
  const engineRef = useRef<StageAudioEngine | null>(null);
  const [localTime, setLocalTime] = useState(0);
  const [localDuration, setLocalDuration] = useState(0);
  const [lyricsData, setLyricsData] = useState<{
    songId: number;
    lrc: string | null;
    elrc: string | null;
    lrcOffsetMs: number;
    elrcOffsetMs: number;
  } | null>(null);
  const [lyricsSettings, setLyricsSettings] = useState<LyricsAppearanceSettings>(DEFAULT_LYRICS_SETTINGS);
  const [bgmSettings, setBgmSettings] = useState<{
    enabled: boolean;
    volume: number;
    playlistId: string | null;
    audioMode: 'instrumental' | 'original';
  }>({
    enabled: false,
    volume: 25,
    playlistId: null,
    audioMode: 'instrumental',
  });
  const [bgmSongId, setBgmSongId] = useState<number | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [showKeyboard, setShowKeyboard] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [catalogSongs, setCatalogSongs] = useState<SongDto[]>([]);
  const [externalResults, setExternalResults] = useState<ResolvedTrack[]>([]);
  const [errorToast, setErrorToast] = useState<string | null>(null);

  const activeSongId = state.playback.songId;
  const currentQueueItem = state.queue.find((q) => q.id === state.playback.queueItemId) ?? null;

  // The StageAudioEngine is the playback authority. Sample its clock every
  // animation frame so word fills are smooth without adding socket traffic.
  useEffect(() => {
    if (!state.playback.playing || !activeSongId) return;
    let frameId = 0;
    const sampleAudioClock = () => {
      const engine = engineRef.current;
      if (engine) setLocalTime(engine.getCurrentTime());
      frameId = requestAnimationFrame(sampleAudioClock);
    };
    frameId = requestAnimationFrame(sampleAudioClock);
    return () => cancelAnimationFrame(frameId);
  }, [state.playback.playing, activeSongId]);
  const formattedCode =
    state.session.roomCode.length === 6
      ? `${state.session.roomCode.slice(0, 3)} ${state.session.roomCode.slice(3)}`
      : state.session.roomCode;

  const joinUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/join?code=${encodeURIComponent(state.session.roomCode)}`
      : `/join?code=${state.session.roomCode}`;

  const onCommandRef = useRef(onCommand);
  onCommandRef.current = onCommand;

  useEffect(() => {
    const engine = new StageAudioEngine(socket, {
      onLocalTime: (t, d) => {
        setLocalTime(t);
        setLocalDuration(d);
      },
      onEnded: (queueItemId) => {
        onCommandRef
          .current({
            command: 'SONG_FINISHED',
            queueItemId: queueItemId ?? undefined,
          })
          .catch(() => {});
      },
    });
    engineRef.current = engine;
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
  }, [socket]);

  useEffect(() => {
    if (!activeSongId) {
      setLocalTime(0);
      setLocalDuration(0);
      return;
    }
    setLocalTime(Math.max(0, state.playback.positionSeconds || 0));
  }, [activeSongId]);

  useEffect(() => {
    if (!state.playback.playing && activeSongId) {
      setLocalTime(Math.max(0, state.playback.positionSeconds || 0));
    }
  }, [state.playback.playing, state.playback.positionSeconds, state.playback.seekEpoch, activeSongId]);

  useEffect(() => {
    engineRef.current?.syncWithServerState(state.playback);
  }, [
    state.playback.songId,
    state.playback.playing,
    state.playback.variant,
    state.playback.queueItemId,
    state.playback.fenceToken,
    state.playback.lyricsFormat,
    state.playback.positionSeconds,
    state.playback.seekEpoch,
    state.playback.playbackEpoch,
  ]);

  useEffect(() => {
    QRCode.toDataURL(joinUrl, {
      width: 240,
      margin: 1,
      color: { dark: '#FFFFFF', light: '#08090E' },
    })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(null));
  }, [joinUrl]);

  useEffect(() => {
    apiRequest<{ settings: LyricsAppearanceSettings }>('/api/karaoke/settings/lyrics')
      .then((res) => setLyricsSettings(resolveLyricsSettings(res.settings)))
      .catch(() => {});
    apiRequest<{
      settings: { enabled: boolean; volume: number; playlistId: string | null; audioMode: 'instrumental' | 'original' };
    }>('/api/karaoke/settings/background-music')
      .then((res) => setBgmSettings(res.settings))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!bgmSettings.enabled) {
      setBgmSongId(null);
      return;
    }
    const qs = bgmSettings.playlistId ? `&playlistId=${encodeURIComponent(bgmSettings.playlistId)}` : '';
    apiRequest<{ items: SongDto[] }>(`/api/songs?limit=20${qs}`)
      .then((res) => setBgmSongId(res.items?.[0]?.id ?? null))
      .catch(() => setBgmSongId(null));
  }, [bgmSettings.enabled, bgmSettings.playlistId]);

  useEffect(() => {
    engineRef.current?.updateBackgroundMusic({
      enabled: bgmSettings.enabled,
      songId: bgmSongId,
      audioMode: bgmSettings.audioMode,
      volume: bgmSettings.volume,
      hasActiveKaraokeSong: Boolean(state.playback.songId && state.playback.playing),
    });
  }, [bgmSettings, bgmSongId, state.playback.songId, state.playback.playing]);

  useEffect(() => {
    if (!activeSongId) {
      setLyricsData(null);
      return;
    }
    let cancelled = false;
    apiRequest<{
      songId: number;
      lrc: string | null;
      elrc: string | null;
      lrcOffsetMs: number;
      elrcOffsetMs: number;
    }>(`/api/songs/${activeSongId}/lyrics`)
      .then((res) => {
        if (!cancelled) setLyricsData(res);
      })
      .catch(() => {
        if (!cancelled) setLyricsData(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSongId]);

  useEffect(() => {
    if (!showSearchModal) return;
    apiRequest<{ items: SongDto[] }>(`/api/songs?limit=40&query=${encodeURIComponent(searchQuery)}`)
      .then((res) => setCatalogSongs(res.items ?? []))
      .catch(() => setCatalogSongs([]));

    if (!searchQuery.trim()) {
      setExternalResults([]);
      return;
    }
    const t = setTimeout(() => {
      apiRequest<{ tracks: ResolvedTrack[] }>('/api/downloader/resolve', {
        method: 'POST',
        body: JSON.stringify({ query: searchQuery, limit: 6 }),
      })
        .then((res) => setExternalResults(res.tracks ?? []))
        .catch(() => setExternalResults([]));
    }, 350);
    return () => clearTimeout(t);
  }, [showSearchModal, searchQuery]);

  const activeFormat: 'lrc' | 'elrc' =
    state.playback.lyricsFormat === 'elrc' && lyricsData?.elrc
      ? 'elrc'
      : 'lrc';

  const parsedLyrics: LyricLine[] = useMemo(() => {
    const raw = activeFormat === 'elrc' ? lyricsData?.elrc || lyricsData?.lrc : lyricsData?.lrc || lyricsData?.elrc;
    return raw ? parseLrc(raw, activeFormat) : [];
  }, [lyricsData, activeFormat]);

  const currentOffsetMs =
    activeFormat === 'elrc'
      ? state.playback.elrcOffsetMs ?? lyricsData?.elrcOffsetMs ?? 0
      : state.playback.lrcOffsetMs ?? lyricsData?.lrcOffsetMs ?? 0;

  const safeEnqueue = useCallback(
    async (songId: number) => {
      try {
        await apiRequest(`/api/karaoke/sessions/${sessionId}/queue`, {
          method: 'POST',
          body: JSON.stringify({ songId }),
        });
        onRefreshState();
        setShowSearchModal(false);
      } catch (err) {
        setErrorToast(err instanceof Error ? err.message : 'Unable to queue song');
      }
    },
    [sessionId, onRefreshState],
  );

  const safeEnqueueDownload = useCallback(
    async (track: ResolvedTrack) => {
      try {
        await apiRequest(`/api/karaoke/sessions/${sessionId}/queue`, {
          method: 'POST',
          body: JSON.stringify({
            title: track.title,
            artist: track.artist,
            album: track.album ?? undefined,
            duration: track.duration,
            spotifyUrl: track.spotifyUrl,
            youtubeUrl: track.youtubeUrl,
            artworkUrl: track.artworkUrl ?? undefined,
          }),
        });
        onRefreshState();
        setShowSearchModal(false);
      } catch (err) {
        setErrorToast(err instanceof Error ? err.message : 'Unable to queue download');
      }
    },
    [sessionId, onRefreshState],
  );

  const safeRemoveQueueItem = useCallback(
    async (itemId: number) => {
      try {
        await apiRequest(`/api/karaoke/sessions/${sessionId}/queue/${itemId}`, { method: 'DELETE' });
        onRefreshState();
      } catch (err) {
        setErrorToast(err instanceof Error ? err.message : 'Failed to remove item');
      }
    },
    [sessionId, onRefreshState],
  );

  const safeCommand = useCallback(
    (cmd: PlaybackCommand) => {
      onCommand(cmd).catch((err) => {
        setErrorToast(err instanceof Error ? err.message : 'Playback command failed');
      });
    },
    [onCommand],
  );

  const handleNudgeOffset = (deltaMs: number) => {
    const nextOffset = Math.max(-30000, Math.min(30000, currentOffsetMs + deltaMs));
    safeCommand({
      command: 'SET_OFFSET',
      format: activeFormat,
      offsetMs: nextOffset,
      songId: activeSongId ?? undefined,
    });
  };

  const durationDisplay = localDuration || state.playback.durationSeconds || 0;
  const upcomingQueue = state.queue.filter((q) => q.status === 'queued');
  const { focusIndex, isHighlighted } = computeActiveFocusIndex(
    parsedLyrics,
    localTime + currentOffsetMs / 1000,
    activeFormat,
    state.playback.playing || localTime > 0.05,
  );
  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  return (
    <div className="fixed inset-0 bg-[#08090E] text-white flex flex-col overflow-hidden select-none">
      {activeSongId && (
        <img
          src={`/api/songs/${activeSongId}/artwork`}
          alt=""
          aria-hidden="true"
          onError={(e) => {
            (e.currentTarget as HTMLImageElement).style.display = 'none';
          }}
          className="absolute inset-0 w-full h-full object-cover opacity-20 pointer-events-none scale-105"
        />
      )}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            'radial-gradient(circle at 50% 40%, rgba(244, 114, 182, 0.14) 0%, rgba(8, 9, 14, 0.92) 72%)',
        }}
      />

      <header className="relative z-50 shrink-0 px-3 sm:px-4 lg:px-6 py-2.5 bg-[#0D0E17]/85 backdrop-blur-xl border-b border-white/10 flex items-center justify-between gap-3 shadow-lg shadow-black/20">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={onExit}
            className="shrink-0 p-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-zinc-300"
            aria-label="Back to rooms"
            title="Rooms"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>

          <div className="flex items-center gap-2 min-w-0 shrink-0">
            <div className="w-8 h-8 rounded-xl bg-[#F472B6] flex items-center justify-center text-white shadow-lg shadow-[#F472B6]/20">
              <Mic className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="font-black text-xs sm:text-sm tracking-[0.16em] text-white">YIMSTA</div>
              <div className="text-[10px] text-zinc-400 truncate max-w-[130px]">
                {state.session.name} · {isConnected ? 'Live' : 'Reconnecting'}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowSearchModal((open) => !open)}
            aria-expanded={showSearchModal}
            className={`shrink-0 px-3 py-2 rounded-xl text-white font-bold text-xs flex items-center gap-1.5 border transition-colors ${
              showSearchModal
                ? 'bg-[#DB2777] border-[#F472B6] shadow-lg shadow-[#F472B6]/20'
                : 'bg-[#F472B6]/90 hover:bg-[#DB2777] border-white/15'
            }`}
          >
            {showSearchModal ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
            <span>{showSearchModal ? 'Close Catalog' : 'Add Song'}</span>
          </button>

          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => setShowQrModal((open) => !open)}
              aria-expanded={showQrModal}
              aria-label="Show room join QR code"
              className="flex items-center gap-1.5 px-2.5 py-2 rounded-xl bg-white/5 border border-white/10 hover:border-[#F472B6]/50"
            >
              <QrCode className="w-4 h-4 text-[#F472B6]" />
              <span className="hidden sm:inline font-mono font-black text-xs tracking-widest">{formattedCode}</span>
            </button>
            {showQrModal && (
              <div className="absolute left-0 top-full mt-2 z-[70] w-60 rounded-2xl border border-white/15 bg-[#12131D] p-3.5 shadow-2xl shadow-black/60">
                <div className="flex items-center justify-between mb-3">
                  <span className="text-[11px] font-black uppercase tracking-widest">Join this room</span>
                  <button
                    type="button"
                    onClick={() => setShowQrModal(false)}
                    className="p-1 text-zinc-400 hover:text-white"
                    aria-label="Close QR code"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {qrDataUrl && <img src={qrDataUrl} alt="Room QR Code" className="w-44 h-44 mx-auto rounded-xl" />}
                <div className="mt-2.5 text-center font-mono font-black tracking-widest text-[#F472B6]">{formattedCode}</div>
                <p className="mt-1 text-[10px] text-zinc-500 text-center break-all">{joinUrl}</p>
              </div>
            )}
          </div>

          <div className="hidden md:flex items-center gap-2 overflow-x-auto py-1 scrollbar-none flex-1 min-w-0">
            <span className="shrink-0 text-[9px] font-black uppercase tracking-widest text-zinc-500">Up next</span>
            {upcomingQueue.length === 0 ? (
              <span className="text-[11px] text-zinc-500 italic px-1">No upcoming songs</span>
            ) : (
              upcomingQueue.map((item) => {
                const itemState = getQueueItemDisplayState(item);
                return (
                  <div
                    key={item.id}
                    className="shrink-0 min-w-[165px] max-w-[220px] px-2.5 py-1.5 rounded-xl bg-[#12131D]/80 border border-white/10 flex items-center gap-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[11px] font-bold text-white truncate">{item.songTitle} · {item.artistName}</div>
                      <div className="text-[10px] text-zinc-400 truncate">
                        <span className="text-[#F472B6]">{item.userName || 'Host'}</span>
                        <span> · {itemState}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => safeRemoveQueueItem(item.id)}
                      className="shrink-0 p-1 text-zinc-500 hover:text-red-400 rounded-lg"
                      title="Remove from queue"
                      aria-label={`Remove ${item.songTitle} from queue`}
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className={`hidden sm:inline-flex items-center gap-1.5 text-[10px] font-semibold ${
            isConnected ? 'text-emerald-400' : 'text-amber-400'
          }`}>
            <span className={`w-1.5 h-1.5 rounded-full ${isConnected ? 'bg-emerald-400' : 'bg-amber-400'}`} />
            {isConnected ? 'LIVE' : 'RECONNECTING'}
          </span>
          <button
            type="button"
            onClick={() => onCloseRoom().catch((e) => setErrorToast(e.message))}
            className="px-2.5 sm:px-3 py-2 rounded-xl bg-red-500/15 hover:bg-red-500/25 border border-red-500/30 text-red-200 text-[11px] sm:text-xs font-bold"
          >
            End Room
          </button>
        </div>
      </header>

      {errorToast && (
        <div className="relative z-30 mx-6 mt-2 px-4 py-2 rounded-xl bg-red-500/20 border border-red-500/40 text-red-100 text-xs flex items-center justify-between">
          <span>{errorToast}</span>
          <button type="button" onClick={() => setErrorToast(null)}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className={`relative z-10 flex-1 min-h-0 min-w-0 flex flex-col p-2.5 sm:p-3 lg:p-4 gap-2.5 sm:gap-3 lg:gap-4 ${showSearchModal ? '[@media(min-width:900px)_and_(min-height:501px)]:flex-row [@media(orientation:landscape)_and_(max-height:500px)]:flex-row' : ''}`}>
      <main className={`order-1 relative flex-1 min-h-0 min-w-0 flex flex-col items-center justify-center px-3 sm:px-6 py-2 sm:py-3 ${showSearchModal ? '[@media(min-width:900px)_and_(min-height:501px)]:order-2 [@media(orientation:landscape)_and_(max-height:500px)]:order-2' : ''}`}>
        {!activeSongId ? (
          <div className="text-center max-w-md space-y-4">
            <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-3xl bg-[#12131D] border border-white/10 mx-auto flex items-center justify-center text-[#F472B6]">
              <Mic className="w-10 h-10 sm:w-11 sm:h-11" />
            </div>
            <h1 className="text-2xl sm:text-3xl font-black tracking-tight">READY TO SING</h1>
            <p className="text-sm text-zinc-400">
              Scan the QR code or join at <span className="text-white font-semibold">/join</span> with room
              code <span className="font-mono font-bold text-[#F472B6]">{formattedCode}</span>
            </p>
            <button
              type="button"
              onClick={() => setShowSearchModal(true)}
              className="px-6 py-3 rounded-2xl bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-sm"
            >
              Pick First Song
            </button>
          </div>
        ) : parsedLyrics.length > 0 ? (
          <div className="w-full h-full min-h-0 flex items-center justify-center">
            <AutoResponsiveLyrics
              lyrics={parsedLyrics}
              focusIndex={focusIndex}
              lyricsSettings={lyricsSettings}
              isHighlighted={isHighlighted}
              sectionsCount={
                activeFormat === 'elrc' ? lyricsSettings.elrcVisibleLines : lyricsSettings.lrcVisibleLines
              }
              applyTextCase={(t, c) => applyTextCase(t, c ?? 'original')}
              getFontFamilyStyle={(f, c) => getFontFamilyStyle(f ?? 'ltkaraoke', c)}
              getAlignmentClass={(a) => getAlignmentClass((a as 'left' | 'center' | 'right') ?? 'center')}
              currentTime={localTime}
              lyricOffset={currentOffsetMs}
              lyricsFormat={activeFormat}
            />
          </div>
        ) : (
          <div className="text-center space-y-3">
            <Music className="w-14 h-14 text-[#F472B6] mx-auto opacity-80" />
            <h2 className="text-2xl sm:text-3xl font-black">{currentQueueItem?.songTitle}</h2>
            <p className="text-base sm:text-lg text-zinc-300">{currentQueueItem?.artistName}</p>
            <p className="text-xs text-zinc-500">Instrumental / no timed lyrics available for this track</p>
          </div>
        )}
      </main>



      {showSearchModal && (
        <aside className="order-2 flex-1 min-h-0 w-full max-h-[44%] bg-[#12131D] border border-white/10 rounded-2xl flex flex-col shadow-2xl overflow-hidden [@media(min-width:900px)_and_(min-height:501px)]:order-1 [@media(min-width:900px)_and_(min-height:501px)]:flex-none [@media(min-width:900px)_and_(min-height:501px)]:w-1/3 [@media(min-width:900px)_and_(min-height:501px)]:min-w-[280px] [@media(min-width:900px)_and_(min-height:501px)]:max-w-[460px] [@media(min-width:900px)_and_(min-height:501px)]:max-h-none [@media(orientation:landscape)_and_(max-height:500px)]:order-1 [@media(orientation:landscape)_and_(max-height:500px)]:flex-none [@media(orientation:landscape)_and_(max-height:500px)]:w-[42%] [@media(orientation:landscape)_and_(max-height:500px)]:min-w-[230px] [@media(orientation:landscape)_and_(max-height:500px)]:max-w-[360px] [@media(orientation:landscape)_and_(max-height:500px)]:h-full [@media(orientation:landscape)_and_(max-height:500px)]:max-h-none">
            <div className="px-3.5 py-2.5 sm:px-4 sm:py-3 border-b border-white/10 flex items-center justify-between gap-2 bg-[#0D0E17]">
              <div className="min-w-0"><h3 className="text-sm font-black">SONG CATALOG</h3><p className="text-[10px] text-zinc-400">Search and add songs to the live queue</p></div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowKeyboard((k) => !k)}
                  className="px-3 py-1 rounded-lg bg-white/5 text-xs font-semibold text-zinc-300"
                >
                  {showKeyboard ? 'Hide TV Keyboard' : 'TV Keyboard'}
                </button>
                <button type="button" onClick={() => setShowSearchModal(false)} className="p-1.5 text-zinc-400">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>
            <div className="p-2.5 sm:p-3 border-b border-white/10">
              <div className="relative">
                <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search library or resolve Spotify / YouTube..."
                  autoFocus
                  className="w-full bg-[#08090E] border border-white/15 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white"
                />
              </div>
              {showKeyboard && (
                <div className="mt-3">
                  <CompactSearchKeyboard
                    onChar={(ch) => setSearchQuery((q) => q + ch)}
                    onBackspace={() => setSearchQuery((q) => q.slice(0, -1))}
                    onSpace={() => setSearchQuery((q) => q + ' ')}
                    onDone={() => setShowKeyboard(false)}
                  />
                </div>
              )}
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2.5 sm:p-3 space-y-2">
              {catalogSongs.map((s) => (
                <div
                  key={s.id}
                  className="p-3 rounded-xl bg-[#08090E] border border-white/10 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-white truncate">{s.title}</div>
                    <div className="text-xs text-zinc-400 truncate">{s.artist}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => safeEnqueue(s.id)}
                    className="px-3 py-1.5 rounded-lg bg-[#F472B6] text-white text-xs font-bold shrink-0 flex items-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Queue</span>
                  </button>
                </div>
              ))}
              {externalResults.length > 0 && (
                <div className="pt-3 space-y-2">
                  <div className="text-xs font-bold uppercase tracking-wider text-[#F472B6]">
                    Download & Queue
                  </div>
                  {externalResults.map((track) => (
                    <div
                      key={track.id}
                      className="p-3 rounded-xl bg-[#08090E] border border-white/10 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-bold text-white truncate">{track.title}</div>
                        <div className="text-xs text-zinc-400 truncate">{track.artist}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => safeEnqueueDownload(track)}
                        className="px-3 py-1.5 rounded-lg bg-[#F472B6]/20 border border-[#F472B6]/40 text-[#F472B6] text-xs font-bold shrink-0 flex items-center gap-1"
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                        <span>DL & Queue</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
        </aside>
      )}
      </div>

      <footer className="relative z-20 shrink-0 px-4 sm:px-6 py-3 bg-[#0D0E17]/95 border-t border-white/10">
        <div className="max-w-5xl mx-auto space-y-3">
          <div className="text-center min-w-0">
            <div className="text-sm font-bold text-white truncate">
              {currentQueueItem ? currentQueueItem.songTitle : 'Idle Stage'}
            </div>
            <div className="text-[11px] text-zinc-400 truncate">
              {currentQueueItem
                ? `${currentQueueItem.artistName}${currentQueueItem.userName ? ` · ${currentQueueItem.userName}` : ''}`
                : 'Waiting for queued track'}
            </div>
          </div>

          <div className="flex items-center gap-2.5 w-full">
            <span className="text-[10px] sm:text-[11px] font-mono text-zinc-400 w-9 text-right">{fmt(localTime)}</span>
            <input
              type="range"
              min={0}
              max={durationDisplay || 100}
              step={0.5}
              value={localTime}
              disabled={!activeSongId}
              onChange={(e) => {
                const pos = parseFloat(e.target.value);
                engineRef.current?.seek(pos);
                onCommand({ command: 'SEEK', positionSeconds: pos }).catch(() => {});
              }}
              className="flex-1 min-w-0 h-1.5 accent-[#F472B6] cursor-pointer"
              aria-label="Seek playback"
            />
            <span className="text-[10px] sm:text-[11px] font-mono text-zinc-400 w-9">{fmt(durationDisplay)}</span>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={() => {
                engineRef.current?.seek(0);
                safeCommand({ command: 'RESTART' });
              }}
              disabled={!activeSongId}
              className="p-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-200 disabled:opacity-40"
              title="Restart song"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => safeCommand({ command: state.playback.playing ? 'PAUSE' : 'PLAY' })}
              disabled={!activeSongId && upcomingQueue.length === 0}
              className="w-11 h-11 rounded-full bg-[#F472B6] hover:bg-[#DB2777] text-white flex items-center justify-center disabled:opacity-40 shadow-lg shadow-[#F472B6]/20"
              title={state.playback.playing ? 'Pause' : 'Play'}
            >
              {state.playback.playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
            </button>
            <button
              type="button"
              onClick={() => safeCommand({ command: 'SKIP' })}
              disabled={!activeSongId && upcomingQueue.length === 0}
              className="p-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-200 disabled:opacity-40"
              title="Skip song"
            >
              <SkipForward className="w-4 h-4" />
            </button>

            <span className="hidden sm:block w-px h-7 bg-white/10 mx-1" />

            <button
              type="button"
              onClick={() =>
                safeCommand({
                  command: 'SET_VARIANT',
                  variant: state.playback.variant === 'instrumental' ? 'original' : 'instrumental',
                  positionSeconds: localTime,
                  playing: state.playback.playing,
                })
              }
              disabled={!activeSongId}
              className={`px-3 py-2 rounded-xl text-xs font-bold border flex items-center gap-1.5 ${
                state.playback.variant === 'instrumental'
                  ? 'bg-[#F472B6]/15 border-[#F472B6]/40 text-[#F472B6]'
                  : 'bg-white/5 border-white/15 text-zinc-200'
              }`}
            >
              <Volume2 className="w-4 h-4" />
              <span>{state.playback.variant === 'instrumental' ? 'Karaoke' : 'Original'}</span>
            </button>

            <div className="flex items-center gap-1 bg-white/5 border border-white/10 rounded-xl px-2 py-1.5 text-[11px]">
              <button type="button" onClick={() => handleNudgeOffset(-100)} className="p-0.5 hover:text-[#F472B6]" title="Lyrics 100ms earlier">
                <Minus className="w-3 h-3" />
              </button>
              <span className="font-mono w-14 text-center">{currentOffsetMs}ms</span>
              <button type="button" onClick={() => handleNudgeOffset(100)} className="p-0.5 hover:text-[#F472B6]" title="Lyrics 100ms later">
                <FastForward className="w-3 h-3" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => safeCommand({ command: 'SET_LYRICS_FORMAT', format: activeFormat === 'elrc' ? 'lrc' : 'elrc' })}
              className="px-3 py-2 rounded-xl bg-white/5 border border-white/10 text-[11px] font-bold uppercase"
            >
              {activeFormat}
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}