import { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  Copy,
  ListMusic,
  Monitor,
  Music,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Search,
  SkipForward,
  Trash2,
  Tv,
  Volume2,
  X,
} from 'lucide-react';
import type {
  PlaybackCommand,
  PlaybackSyncPulse,
  ResolvedTrack,
  SessionStateDto,
  SongDto,
} from '@yimsta/contracts';
import { getQueueItemDisplayState } from '@yimsta/shared';
import { apiRequest } from '../lib/api.js';

interface HostRemoteViewProps {
  sessionId: string;
  state: SessionStateDto;
  latestPulse: PlaybackSyncPulse | null;
  isConnected: boolean;
  onCommand: (cmd: PlaybackCommand) => Promise<void>;
  onRefreshState: () => void;
  onCloseRoom: () => Promise<void>;
  onSwitchToStage: () => void;
  onExit: () => void;
}

/**
 * Host Remote controller panel.
 * IMPORTANT: Never mounts any karaoke `<audio>` tag — audio clock stays solely on TV Stage.
 */
export default function HostRemoteView({
  sessionId,
  state,
  latestPulse,
  isConnected,
  onCommand,
  onRefreshState,
  onCloseRoom,
  onSwitchToStage,
  onExit,
}: HostRemoteViewProps) {
  const [showAddModal, setShowAddModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [catalogSongs, setCatalogSongs] = useState<SongDto[]>([]);
  const [externalResults, setExternalResults] = useState<ResolvedTrack[]>([]);
  const [copied, setCopied] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const pulse = latestPulse ?? state.playback;
  const currentItem = state.queue.find((q) => q.id === pulse.queueItemId) ?? null;
  const formattedCode =
    state.session.roomCode.length === 6
      ? `${state.session.roomCode.slice(0, 3)} ${state.session.roomCode.slice(3)}`
      : state.session.roomCode;

  const joinUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/join?code=${encodeURIComponent(state.session.roomCode)}`
      : `/join?code=${state.session.roomCode}`;

  useEffect(() => {
    if (!showAddModal) return;
    apiRequest<{ items: SongDto[] }>(`/api/songs?limit=40&query=${encodeURIComponent(searchQuery)}`)
      .then((res) => setCatalogSongs(res.items ?? []))
      .catch(() => setCatalogSongs([]));

    if (!searchQuery.trim()) {
      setExternalResults([]);
      return;
    }
    const timer = setTimeout(() => {
      apiRequest<{ tracks: ResolvedTrack[] }>('/api/downloader/resolve', {
        method: 'POST',
        body: JSON.stringify({ query: searchQuery, limit: 6 }),
      })
        .then((res) => setExternalResults(res.tracks ?? []))
        .catch(() => setExternalResults([]));
    }, 350);
    return () => clearTimeout(timer);
  }, [showAddModal, searchQuery]);

  const sendCommand = async (cmd: PlaybackCommand) => {
    setErrorBanner(null);
    try {
      await onCommand(cmd);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Command failed');
    }
  };

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setErrorBanner('Copy failed; share room code ' + formattedCode);
    }
  };

  const handleMove = async (idx: number, delta: -1 | 1) => {
    const queued = state.queue.filter((q) => q.status === 'queued');
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= queued.length) return;
    const ids = queued.map((q) => q.id);
    const [moved] = ids.splice(idx, 1);
    ids.splice(targetIdx, 0, moved);
    try {
      await apiRequest(`/api/karaoke/sessions/${sessionId}/queue/reorder`, {
        method: 'PUT',
        body: JSON.stringify({ orderedItemIds: ids }),
      });
      onRefreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Reorder failed');
    }
  };

  const handleRemove = async (itemId: number) => {
    try {
      await apiRequest(`/api/karaoke/sessions/${sessionId}/queue/${itemId}`, { method: 'DELETE' });
      onRefreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to remove item');
    }
  };

  const handleEnqueue = async (songId: number) => {
    try {
      await apiRequest(`/api/karaoke/sessions/${sessionId}/queue`, {
        method: 'POST',
        body: JSON.stringify({ songId }),
      });
      onRefreshState();
      setShowAddModal(false);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to enqueue song');
    }
  };

  const handleEnqueueDownload = async (track: ResolvedTrack) => {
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
      setShowAddModal(false);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to queue download');
    }
  };

  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const queuedItems = state.queue.filter((q) => q.status === 'queued');

  return (
    <div className="min-h-screen bg-[#08090E] text-white flex flex-col">
      <header className="px-4 py-3.5 bg-[#0D0E17] border-b border-white/10 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onExit}
            className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div>
            <div className="flex items-center gap-2">
              <Radio className="w-4 h-4 text-[#F472B6]" />
              <span className="font-black text-sm">{state.session.name}</span>
              <span className="px-2 py-0.5 rounded-md bg-white/5 border border-white/10 text-[10px] font-bold uppercase text-zinc-300">
                Host Remote (No Audio)
              </span>
            </div>
            <div className="text-xs text-zinc-400">
              Code <span className="font-mono font-bold text-[#F472B6]">{formattedCode}</span> •{' '}
              {isConnected ? 'Connected' : 'Connecting...'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={handleCopyLink}
            className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold flex items-center gap-1.5"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied Link' : 'Share Join Link'}</span>
          </button>
          <button
            type="button"
            onClick={onSwitchToStage}
            className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold flex items-center gap-1.5"
          >
            <Tv className="w-3.5 h-3.5 text-[#F472B6]" />
            <span>Open TV Stage</span>
          </button>
          <a
            href={`/rooms/${sessionId}?role=display`}
            className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold flex items-center gap-1.5"
          >
            <Monitor className="w-3.5 h-3.5" />
            <span>Display View</span>
          </a>
          <button
            type="button"
            onClick={() => onCloseRoom().catch((e) => setErrorBanner(e.message))}
            className="px-3 py-1.5 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs font-bold"
          >
            End Room
          </button>
        </div>
      </header>

      {errorBanner && (
        <div className="mx-4 mt-3 px-4 py-2 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs flex justify-between">
          <span>{errorBanner}</span>
          <button type="button" onClick={() => setErrorBanner(null)}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <main className="flex-1 max-w-4xl w-full mx-auto p-4 space-y-5">
        <section className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[11px] font-bold uppercase tracking-wider text-[#F472B6]">
                Now Controlling Stage Playback
              </div>
              <h2 className="text-xl font-black text-white truncate mt-0.5">
                {currentItem ? currentItem.songTitle : 'No active track'}
              </h2>
              <p className="text-sm text-zinc-400 truncate">
                {currentItem
                  ? `${currentItem.artistName}${currentItem.userName ? ` • Singer: ${currentItem.userName}` : ''}`
                  : 'Add songs or start playback'}
              </p>
            </div>
            <div className="text-right font-mono text-xs text-zinc-400 shrink-0">
              {fmt(pulse.positionSeconds)} / {fmt(pulse.durationSeconds)}
            </div>
          </div>

          <input
            type="range"
            min={0}
            max={pulse.durationSeconds || 100}
            step={1}
            value={pulse.positionSeconds}
            disabled={!pulse.songId}
            onChange={(e) => sendCommand({ command: 'SEEK', positionSeconds: parseFloat(e.target.value) })}
            className="w-full h-1.5 accent-[#F472B6]"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => sendCommand({ command: 'RESTART' })}
                disabled={!pulse.songId}
                className="p-2.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-40"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => sendCommand({ command: pulse.playing ? 'PAUSE' : 'PLAY' })}
                className="px-5 py-2.5 rounded-xl bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-sm flex items-center gap-2"
              >
                {pulse.playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                <span>{pulse.playing ? 'Pause Stage' : 'Play Stage'}</span>
              </button>
              <button
                type="button"
                onClick={() => sendCommand({ command: 'SKIP' })}
                className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-sm font-semibold flex items-center gap-1.5"
              >
                <SkipForward className="w-4 h-4" />
                <span>Skip</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  sendCommand({
                    command: 'SET_VARIANT',
                    variant: pulse.variant === 'instrumental' ? 'original' : 'instrumental',
                    positionSeconds: pulse.positionSeconds,
                    playing: pulse.playing,
                  })
                }
                disabled={!pulse.songId}
                className="px-3.5 py-2 rounded-xl bg-white/5 border border-white/10 text-xs font-bold flex items-center gap-1.5"
              >
                <Volume2 className="w-4 h-4 text-[#F472B6]" />
                <span>{pulse.variant === 'instrumental' ? 'Karaoke Audio' : 'Original Audio'}</span>
              </button>

              <button
                type="button"
                onClick={() => setShowAddModal(true)}
                className="px-4 py-2 rounded-xl bg-[#F472B6]/15 border border-[#F472B6]/35 text-[#F472B6] text-xs font-bold flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>Add Song</span>
              </button>
            </div>
          </div>
        </section>

        <section className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-black uppercase tracking-widest text-zinc-300">
              <ListMusic className="w-4 h-4 text-[#F472B6]" />
              <span>Room Queue ({state.queue.length})</span>
            </div>
          </div>

          {state.queue.length === 0 ? (
            <div className="py-10 text-center text-zinc-500 text-sm">
              <Music className="w-8 h-8 mx-auto mb-2 opacity-50" />
              Queue is empty. Add tracks above or let guests scan the QR code.
            </div>
          ) : (
            <div className="space-y-2">
              {state.queue.map((item) => {
                const st = getQueueItemDisplayState(item);
                const qIdx = queuedItems.findIndex((q) => q.id === item.id);
                return (
                  <div
                    key={item.id}
                    className={`p-3 rounded-2xl border flex items-center justify-between gap-3 ${
                      st === 'playing'
                        ? 'bg-[#F472B6]/15 border-[#F472B6]/40'
                        : 'bg-[#08090E] border-white/5'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold text-white truncate">{item.songTitle}</div>
                      <div className="text-xs text-zinc-400 truncate">
                        {item.artistName} • <span className="text-[#F472B6]">{item.userName || 'Host'}</span> •{' '}
                        <span className="uppercase text-[10px] font-bold">{st}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {item.status === 'queued' && qIdx >= 0 && (
                        <>
                          <button
                            type="button"
                            disabled={qIdx === 0}
                            onClick={() => handleMove(qIdx, -1)}
                            className="p-1.5 rounded-lg bg-white/5 text-zinc-300 disabled:opacity-30"
                            title="Move up"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={qIdx === queuedItems.length - 1}
                            onClick={() => handleMove(qIdx, 1)}
                            className="p-1.5 rounded-lg bg-white/5 text-zinc-300 disabled:opacity-30"
                            title="Move down"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                      {st !== 'playing' && (
                        <button
                          type="button"
                          onClick={() => handleRemove(item.id)}
                          className="p-1.5 rounded-lg bg-white/5 text-zinc-400 hover:text-red-400"
                          title="Remove"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>

      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
          <div className="w-full max-w-xl bg-[#12131D] border border-white/15 rounded-3xl flex flex-col max-h-[85vh] overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
              <h3 className="text-base font-black">Queue Song</h3>
              <button type="button" onClick={() => setShowAddModal(false)} className="text-zinc-400">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 border-b border-white/10">
              <div className="relative">
                <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search catalog or YouTube / Spotify..."
                  autoFocus
                  className="w-full bg-[#08090E] border border-white/15 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white"
                />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-2">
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
                    onClick={() => handleEnqueue(s.id)}
                    className="px-3 py-1.5 rounded-lg bg-[#F472B6] text-white text-xs font-bold shrink-0"
                  >
                    Add
                  </button>
                </div>
              ))}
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
                    onClick={() => handleEnqueueDownload(track)}
                    className="px-3 py-1.5 rounded-lg bg-[#F472B6]/20 border border-[#F472B6]/40 text-[#F472B6] text-xs font-bold shrink-0"
                  >
                    DL & Queue
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
