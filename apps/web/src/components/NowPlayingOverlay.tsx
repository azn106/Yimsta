import { useEffect, useState } from 'react';
import {
  Captions,
  ChevronDown,
  ChevronUp,
  ListMusic,
  LoaderCircle,
  Music,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { parseLrc, type LyricLine } from '@yimsta/shared';
import { useJukeboxPlayback } from '../engines/jukebox/JukeboxAudioEngine.js';
import { apiRequest } from '../lib/api.js';
import EqualizerIndicator from './EqualizerIndicator.js';

export default function NowPlayingOverlay({ mode = 'overlay' }: { mode?: 'overlay' | 'panel' }) {
  const {
    currentSong,
    isPlaying,
    currentTime,
    duration,
    volume,
    isMuted,
    queue,
    queueIndex,
    isShuffle,
    repeatMode,
    togglePlay,
    seek,
    next,
    previous,
    setVolume,
    toggleMute,
    toggleShuffle,
    cycleRepeat,
    jumpToQueueIndex,
    bassLevel,
  } = useJukeboxPlayback();

  const [isExpanded, setIsExpanded] = useState(mode === 'panel');
  const [showLyrics, setShowLyrics] = useState(false);
  const [lyricsLines, setLyricsLines] = useState<LyricLine[]>([]);
  const [lyricsLoading, setLyricsLoading] = useState(false);

  useEffect(() => {
    if (!showLyrics || !currentSong?.id) return;
    setLyricsLoading(true);
    apiRequest<{ lrc: string | null; elrc: string | null }>(`/api/songs/${currentSong.id}/lyrics`)
      .then((res) => {
        const raw = res.elrc || res.lrc;
        setLyricsLines(raw ? parseLrc(raw, res.elrc ? 'elrc' : 'lrc') : []);
      })
      .catch(() => setLyricsLines([]))
      .finally(() => setLyricsLoading(false));
  }, [showLyrics, currentSong?.id]);

  if (!currentSong && queue.length === 0) {
    if (mode === 'panel') {
      return (
        <div className="h-full w-full flex flex-col items-center justify-center p-6 text-center text-zinc-500">
          <div className="w-16 h-16 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center mb-3">
            <Music className="w-7 h-7 text-zinc-500" />
          </div>
          <p className="text-sm font-bold text-zinc-300">Jukebox Idle</p>
          <p className="text-xs text-zinc-500 mt-1">Select any song from your library to play.</p>
        </div>
      );
    }
    return null;
  }

  const trackDuration = duration || currentSong?.duration || 0;
  const progress = trackDuration > 0 ? Math.min(100, (currentTime / trackDuration) * 100) : 0;
  const visibleQueue = queue.length > 0 ? queue : currentSong ? [currentSong] : [];
  const activeLyricIndex = lyricsLines.reduce(
    (acc, line, idx) => (currentTime >= line.time ? idx : acc),
    -1,
  );

  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  return (
    <>
      {mode === 'overlay' && (
        <div
          className="fixed bottom-0 left-0 right-0 xl:left-[230px] z-40 bg-[#11121A]/95 backdrop-blur-md border-t border-white/10 shadow-2xl select-none"
          role="region"
          aria-label="Compact media player"
        >
          <div className="w-full h-[2.5px] bg-white/10">
            <div className="h-full bg-[#F472B6]" style={{ width: `${progress}%` }} />
          </div>
          <div className="max-w-4xl mx-auto px-3 py-2 flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setIsExpanded(true)}
              className="flex items-center gap-3 min-w-0 flex-1 text-left"
            >
              <div className="w-10 h-10 rounded-lg bg-zinc-800 flex items-center justify-center shrink-0 overflow-hidden">
                {currentSong?.artworkUrl ? (
                  <img src={currentSong.artworkUrl} alt="" className="w-full h-full object-cover" />
                ) : (
                  <Music className="w-5 h-5 text-zinc-500" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-bold text-white truncate">
                  {currentSong?.title || 'No track'}
                </div>
                <div className="text-xs text-zinc-400 truncate">
                  {currentSong?.artist || 'Unknown Artist'}
                </div>
              </div>
            </button>
            <div className="flex items-center gap-1 shrink-0">
              <button type="button" onClick={previous} className="p-2 text-zinc-300" aria-label="Previous track">
                <SkipBack className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={togglePlay}
                className="w-10 h-10 rounded-full bg-[#F472B6] text-white flex items-center justify-center"
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5" />}
              </button>
              <button type="button" onClick={next} className="p-2 text-zinc-300" aria-label="Next track">
                <SkipForward className="w-5 h-5" />
              </button>
              <button type="button" onClick={() => setIsExpanded(true)} className="p-2 text-[#F472B6]" aria-label="Expand player">
                <ChevronUp className="w-5 h-5" />
              </button>
            </div>
          </div>
        </div>
      )}

      {(mode === 'panel' || isExpanded) && (
        <div
          className={
            mode === 'panel'
              ? 'relative flex flex-col flex-1 min-h-0 h-full w-full overflow-hidden'
              : 'fixed inset-0 z-50 flex flex-col bg-[#120d17] overflow-hidden'
          }
        >
          {currentSong?.artworkUrl && (
            <img
              src={currentSong.artworkUrl}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 w-full h-full object-cover pointer-events-none opacity-45"
              style={{ transform: 'scale(1.1)' }}
            />
          )}
          <div
            className="absolute inset-0 pointer-events-none"
            style={{
              background:
                'linear-gradient(180deg, rgba(190,24,93,0.48) 0%, rgba(157,23,77,0.58) 48%, rgba(35,12,29,0.82) 100%)',
            }}
          />
          <div className="relative z-10 flex flex-col flex-1 min-h-0">
            <header className="flex items-center justify-between px-4 py-3 shrink-0">
              <button
                type="button"
                onClick={() => setShowLyrics((s) => !s)}
                className={`w-9 h-9 rounded-full flex items-center justify-center ${
                  showLyrics ? 'bg-white text-[#8A174F]' : 'text-white/85 hover:bg-white/15'
                }`}
                title="Toggle lyrics"
              >
                <Captions className="w-5 h-5" />
              </button>
              <div className="text-center min-w-0 flex-1 px-2">
                <h2 className="text-sm font-bold text-white truncate">{currentSong?.title}</h2>
                <p className="text-xs text-white/75 truncate">{currentSong?.artist}</p>
              </div>
              {mode === 'overlay' ? (
                <button
                  type="button"
                  onClick={() => setIsExpanded(false)}
                  className="w-9 h-9 rounded-full flex items-center justify-center text-white/85 hover:bg-white/15"
                >
                  <ChevronDown className="w-5 h-5" />
                </button>
              ) : (
                <div className="w-9" />
              )}
            </header>

            <div className="px-6 pb-3 shrink-0 flex flex-col items-center">
              <div className="w-48 h-48 rounded-2xl overflow-hidden bg-black/30 border-2 border-[#F472B6]/40 shadow-2xl flex items-center justify-center mb-3 relative">
                {showLyrics ? (
                  <div className="p-4 text-center flex items-center justify-center h-full">
                    {lyricsLoading ? (
                      <LoaderCircle className="w-6 h-6 animate-spin text-pink-200" />
                    ) : activeLyricIndex >= 0 ? (
                      <p className="text-base font-bold text-white leading-snug">
                        {lyricsLines[activeLyricIndex]?.text}
                      </p>
                    ) : (
                      <p className="text-xs text-white/60">No synced lyrics loaded</p>
                    )}
                  </div>
                ) : currentSong?.artworkUrl ? (
                  <img
                    src={currentSong.artworkUrl}
                    alt={currentSong.title}
                    className={`w-full h-full object-cover ${isPlaying ? 'yk-artwork-image-breathe' : ''}`}
                    style={{ '--yk-breathe-depth': (0.012 + bassLevel * 0.04).toFixed(3) } as React.CSSProperties}
                  />
                ) : (
                  <Music className="w-10 h-10 text-white/40" />
                )}
              </div>

              <div className="w-full max-w-sm">
                <input
                  type="range"
                  min={0}
                  max={trackDuration || 100}
                  step={0.5}
                  value={currentTime}
                  onChange={(e) => seek(parseFloat(e.target.value))}
                  className="w-full h-1 rounded-full appearance-none cursor-pointer accent-[#F472B6]"
                />
                <div className="flex justify-between text-[10px] font-mono text-white/70 mt-1">
                  <span>{fmt(currentTime)}</span>
                  <span>{fmt(trackDuration)}</span>
                </div>
                <div className="flex items-center justify-center gap-5 mt-2">
                  <button
                    type="button"
                    onClick={toggleShuffle}
                    className={isShuffle ? 'text-[#F9A8D4]' : 'text-white/60 hover:text-white'}
                  >
                    <Shuffle className="w-4 h-4" />
                  </button>
                  <button type="button" onClick={previous} className="text-white/90 hover:text-white">
                    <SkipBack className="w-5 h-5" />
                  </button>
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="w-11 h-11 rounded-full bg-white text-[#8A174F] flex items-center justify-center shadow-lg"
                  >
                    {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
                  </button>
                  <button type="button" onClick={next} className="text-white/90 hover:text-white">
                    <SkipForward className="w-5 h-5" />
                  </button>
                  <button
                    type="button"
                    onClick={cycleRepeat}
                    className={repeatMode !== 'off' ? 'text-[#F9A8D4]' : 'text-white/60 hover:text-white'}
                  >
                    {repeatMode === 'one' ? <Repeat1 className="w-4 h-4" /> : <Repeat className="w-4 h-4" />}
                  </button>
                </div>
                <div className="flex items-center gap-2 mt-2 max-w-[200px] mx-auto">
                  <button type="button" onClick={toggleMute} className="text-white/70">
                    {isMuted || volume === 0 ? (
                      <VolumeX className="w-3.5 h-3.5" />
                    ) : volume < 0.5 ? (
                      <Volume1 className="w-3.5 h-3.5" />
                    ) : (
                      <Volume2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={isMuted ? 0 : volume}
                    onChange={(e) => setVolume(parseFloat(e.target.value))}
                    className="flex-1 h-1 accent-[#F472B6]"
                  />
                </div>
              </div>
            </div>

            <div className="flex-1 min-h-0 flex flex-col border-t border-white/10 bg-[#250c1d]/45">
              <div className="flex items-center gap-2 px-4 py-2.5 text-xs font-bold text-white">
                <ListMusic className="w-4 h-4 text-[#F9A8D4]" />
                <span>Up Next</span>
                <span className="text-white/60">{visibleQueue.length}</span>
              </div>
              <div className="flex-1 overflow-y-auto px-3 pb-4 space-y-1">
                {visibleQueue.map((song, idx) => {
                  const isCurrent = idx === queueIndex;
                  return (
                    <button
                      key={`${song.id}-${idx}`}
                      type="button"
                      onClick={() => jumpToQueueIndex(idx)}
                      className={`w-full flex items-center gap-2.5 p-2 rounded-xl text-left ${
                        isCurrent ? 'bg-[#F472B6]/20 border border-[#F472B6]/30' : 'hover:bg-white/10'
                      }`}
                    >
                      <div className="w-8 h-8 rounded-lg bg-black/25 flex items-center justify-center shrink-0">
                        {isCurrent ? (
                          <EqualizerIndicator isPlaying={isPlaying} />
                        ) : (
                          <Music className="w-4 h-4 text-white/45" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className={`text-xs font-semibold truncate ${isCurrent ? 'text-[#F9A8D4]' : 'text-white'}`}>
                          {song.title}
                        </p>
                        <p className="text-[11px] text-white/60 truncate">{song.artist}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
