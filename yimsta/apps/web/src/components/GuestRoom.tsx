import { useEffect, useState } from 'react';
import { ArrowLeft, Check, ListMusic, Music, Plus, Search, Trash2, User, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { QueueItemDto, ResolvedTrack, SongDto } from '@yimsta/contracts';
import { getQueueItemDisplayState } from '@yimsta/shared';
import { apiRequest } from '../lib/api.js';

interface GuestRoomProps {
  sessionId: string;
  roomCode: string;
  guestUsername: string;
  controllerId: string;
  queue: QueueItemDto[];
  onRefreshState: () => void;
  isSessionClosed?: boolean;
}

export default function GuestRoom({
  sessionId,
  roomCode,
  guestUsername,
  controllerId,
  queue,
  onRefreshState,
  isSessionClosed,
}: GuestRoomProps) {
  const [showAddSong, setShowAddSong] = useState(false);
  const [catalogSongs, setCatalogSongs] = useState<SongDto[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [externalResults, setExternalResults] = useState<ResolvedTrack[]>([]);
  const [loadingSongs, setLoadingSongs] = useState(false);
  const [addingKeys, setAddingKeys] = useState<Set<string>>(new Set());
  const [addedKeys, setAddedKeys] = useState<Set<string>>(new Set());
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const rawCode = String(roomCode || '').replace(/\s+/g, '');
  const formattedCode = rawCode.length === 6 ? `${rawCode.slice(0, 3)} ${rawCode.slice(3)}` : rawCode;

  useEffect(() => {
    if (!showAddSong) return;
    setLoadingSongs(true);
    apiRequest<{ items: SongDto[] }>(`/api/songs?limit=200&query=${encodeURIComponent(searchQuery)}`, {
      sessionId,
    })
      .then((res) => setCatalogSongs(res.items ?? []))
      .catch(() => setCatalogSongs([]))
      .finally(() => setLoadingSongs(false));
  }, [showAddSong, searchQuery, sessionId]);

  useEffect(() => {
    if (!showAddSong || !searchQuery.trim()) {
      setExternalResults([]);
      return;
    }
    const timer = setTimeout(() => {
      apiRequest<{ tracks: ResolvedTrack[] }>('/api/downloader/resolve', {
        method: 'POST',
        sessionId,
        body: JSON.stringify({ query: searchQuery, limit: 8 }),
      })
        .then((res) => setExternalResults(res.tracks ?? []))
        .catch(() => setExternalResults([]));
    }, 350);
    return () => clearTimeout(timer);
  }, [showAddSong, searchQuery, sessionId]);

  const handleAddSong = async (songId: number) => {
    const key = `song-${songId}`;
    setAddingKeys((s) => new Set(s).add(key));
    setErrorBanner(null);
    try {
      await apiRequest(`/api/karaoke/sessions/${sessionId}/queue`, {
        method: 'POST',
        sessionId,
        body: JSON.stringify({ songId, controllerId, singerName: guestUsername }),
      });
      setAddedKeys((s) => new Set(s).add(key));
      onRefreshState();
      setTimeout(() => {
        setShowAddSong(false);
        setSearchQuery('');
      }, 450);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to add song to queue');
    } finally {
      setAddingKeys((s) => {
        const next = new Set(s);
        next.delete(key);
        return next;
      });
    }
  };

  const handleDownloadAndQueue = async (track: ResolvedTrack) => {
    const key = `dl-${track.id}`;
    setAddingKeys((s) => new Set(s).add(key));
    setErrorBanner(null);
    try {
      await apiRequest(`/api/karaoke/sessions/${sessionId}/queue`, {
        method: 'POST',
        sessionId,
        body: JSON.stringify({
          title: track.title,
          artist: track.artist,
          album: track.album ?? undefined,
          duration: track.duration,
          spotifyUrl: track.spotifyUrl,
          youtubeUrl: track.youtubeUrl,
          artworkUrl: track.artworkUrl ?? undefined,
          singerName: guestUsername,
        }),
      });
      setAddedKeys((s) => new Set(s).add(key));
      onRefreshState();
      setTimeout(() => {
        setShowAddSong(false);
        setSearchQuery('');
      }, 450);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to queue external track');
    } finally {
      setAddingKeys((s) => {
        const next = new Set(s);
        next.delete(key);
        return next;
      });
    }
  };

  const handleRemoveOwnItem = async (itemId: number) => {
    setErrorBanner(null);
    try {
      await apiRequest(`/api/karaoke/sessions/${sessionId}/queue/${itemId}`, {
        method: 'DELETE',
        sessionId,
      });
      onRefreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to remove queue item');
    }
  };

  if (isSessionClosed) {
    return (
      <div className="min-h-screen bg-[#08090E] text-white flex items-center justify-center p-6">
        <div className="w-full max-w-sm bg-[#12131D] border border-white/10 rounded-3xl p-8 text-center">
          <div className="text-[11px] font-black uppercase tracking-widest text-zinc-500 mb-2">YIMSTA</div>
          <h2 className="text-2xl font-black mb-2">SESSION ENDED</h2>
          <p className="text-xs text-zinc-400">This room has been closed by the host.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#08090E] text-white flex flex-col font-sans select-none pb-28">
      <header className="sticky top-0 z-30 px-4 py-3 bg-[#0D0E17]/95 backdrop-blur-md border-b border-white/10 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-[#F472B6]/15 border border-[#F472B6]/30 flex items-center justify-center text-[#F472B6]">
            <Music className="w-4 h-4" />
          </div>
          <span className="font-black tracking-widest text-sm">YIMSTA</span>
        </div>
        <div className="px-3 py-1 bg-[#08090E] border border-white/10 rounded-xl">
          <span className="font-mono font-black text-sm tracking-widest">{formattedCode}</span>
        </div>
        <div className="flex items-center gap-1.5 px-3 py-1 bg-white/5 border border-white/10 rounded-full text-xs font-bold">
          <User className="w-3.5 h-3.5 text-[#F472B6]" />
          <span className="truncate max-w-[90px]">{guestUsername}</span>
        </div>
      </header>

      {errorBanner && (
        <div className="mx-4 mt-3 px-4 py-2.5 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs flex items-center justify-between">
          <span>{errorBanner}</span>
          <button type="button" onClick={() => setErrorBanner(null)} className="ml-2 text-red-300">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <main className="flex-1 p-4 max-w-md mx-auto w-full flex flex-col">
        <div className="flex items-center justify-between mb-4 px-1">
          <div className="flex items-center gap-2">
            <ListMusic className="w-4 h-4 text-[#F472B6]" />
            <h2 className="text-xs font-black uppercase tracking-widest text-zinc-300">UP NEXT</h2>
          </div>
          {queue.length > 0 && (
            <span className="px-2.5 py-0.5 bg-[#F472B6]/15 border border-[#F472B6]/30 text-[#F472B6] rounded-full text-[10px] font-bold">
              {queue.length} {queue.length === 1 ? 'song' : 'songs'}
            </span>
          )}
        </div>

        {queue.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center py-16">
            <div className="w-20 h-20 rounded-3xl bg-[#12131D] border border-white/10 flex items-center justify-center text-[#F472B6] mb-5">
              <Music className="w-10 h-10" />
            </div>
            <h3 className="text-lg font-black mb-1">QUEUE IS EMPTY</h3>
            <p className="text-xs text-zinc-400 mb-6">Add a song to get started</p>
            <button
              type="button"
              onClick={() => setShowAddSong(true)}
              className="px-6 py-3.5 bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-sm rounded-2xl flex items-center gap-2"
            >
              <Plus className="w-4 h-4" />
              <span>ADD SONG</span>
            </button>
          </div>
        ) : (
          <div className="space-y-2.5">
            {queue.map((item, idx) => {
              const st = getQueueItemDisplayState(item);
              const isOwn = item.controllerId === controllerId;
              return (
                <div
                  key={item.id}
                  className={`p-3.5 rounded-2xl border flex items-center gap-3 ${
                    st === 'playing'
                      ? 'bg-[#151726] border-[#F472B6]/40 shadow-lg'
                      : 'bg-[#12131D] border-white/5'
                  }`}
                >
                  <div
                    className={`w-9 h-9 rounded-xl flex items-center justify-center text-xs font-black shrink-0 ${
                      st === 'playing' ? 'bg-[#F472B6] text-white' : 'bg-white/5 text-zinc-400'
                    }`}
                  >
                    {st === 'playing' ? <Music className="w-4 h-4 animate-bounce" /> : idx + 1}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h4 className="font-bold text-sm text-white truncate">{item.songTitle}</h4>
                    <div className="flex items-center gap-1.5 text-xs text-zinc-400 truncate mt-0.5">
                      <span className="truncate">{item.artistName}</span>
                      <span>•</span>
                      <span className="text-[#F472B6] font-semibold truncate">{item.userName || 'Guest'}</span>
                      <span className="px-1.5 py-0.5 bg-white/5 rounded text-[9px] font-bold uppercase">
                        {st}
                      </span>
                    </div>
                  </div>
                  {isOwn && st !== 'playing' && (
                    <button
                      type="button"
                      onClick={() => handleRemoveOwnItem(item.id)}
                      className="p-2 text-zinc-400 hover:text-red-400 rounded-lg"
                      title="Remove my queued song"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </main>

      <div className="fixed bottom-0 left-0 right-0 p-4 bg-gradient-to-t from-[#08090E] via-[#08090E]/90 to-transparent z-20 flex justify-center">
        <button
          type="button"
          onClick={() => setShowAddSong(true)}
          className="w-full max-w-md py-4 bg-[#F472B6] hover:bg-[#DB2777] text-white font-extrabold text-base rounded-2xl shadow-xl flex items-center justify-center gap-2"
        >
          <Plus className="w-5 h-5" />
          <span>ADD SONG</span>
        </button>
      </div>

      <AnimatePresence>
        {showAddSong && (
          <motion.div
            initial={{ opacity: 0, y: '100%' }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: '100%' }}
            className="fixed inset-0 z-50 bg-[#08090E] flex flex-col"
          >
            <div className="p-4 bg-[#0D0E17] border-b border-white/10 flex items-center justify-between">
              <button
                type="button"
                onClick={() => setShowAddSong(false)}
                className="p-2 text-zinc-400 hover:text-white bg-white/5 rounded-xl flex items-center gap-1.5 text-xs font-semibold"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Back</span>
              </button>
              <h3 className="text-base font-black text-white uppercase">ADD A SONG</h3>
              <button type="button" onClick={() => setShowAddSong(false)} className="p-2 text-zinc-400 bg-white/5 rounded-xl">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 bg-[#0F101A] border-b border-white/10">
              <div className="relative max-w-md mx-auto">
                <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Search songs or paste YouTube/Spotify URL..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  autoFocus
                  className="w-full bg-[#08090E] border border-white/15 rounded-xl pl-10 pr-4 py-3 text-sm text-white placeholder-zinc-500 focus:border-[#F472B6]"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2.5 max-w-md mx-auto w-full">
              {loadingSongs ? (
                <p className="text-center text-xs text-zinc-400 py-8">Loading catalog...</p>
              ) : (
                catalogSongs.map((song) => {
                  const key = `song-${song.id}`;
                  const isAdded = addedKeys.has(key);
                  const isAdding = addingKeys.has(key);
                  return (
                    <div
                      key={song.id}
                      className="p-3.5 bg-[#12131D] border border-white/5 rounded-2xl flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0 flex-1">
                        <h4 className="font-bold text-sm text-white truncate">{song.title}</h4>
                        <p className="text-xs text-zinc-400 truncate">{song.artist}</p>
                      </div>
                      <button
                        type="button"
                        disabled={isAdding || isAdded}
                        onClick={() => handleAddSong(song.id)}
                        className={`w-10 h-10 rounded-xl flex items-center justify-center ${
                          isAdded ? 'bg-[#F472B6] text-white' : 'bg-[#F472B6]/15 text-[#F472B6] border border-[#F472B6]/30'
                        }`}
                      >
                        {isAdded ? <Check className="w-5 h-5" /> : <Plus className="w-5 h-5" />}
                      </button>
                    </div>
                  );
                })
              )}

              {externalResults.length > 0 && (
                <div className="pt-3 space-y-2">
                  <div className="text-xs font-bold text-[#F472B6] uppercase tracking-wider">
                    Download & Queue
                  </div>
                  {externalResults.map((track) => {
                    const key = `dl-${track.id}`;
                    const isAdded = addedKeys.has(key);
                    return (
                      <div
                        key={track.id}
                        className="p-3.5 bg-[#12131D] border border-white/5 rounded-2xl flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0 flex-1">
                          <h4 className="font-bold text-sm text-white truncate">{track.title}</h4>
                          <p className="text-xs text-zinc-400 truncate">{track.artist}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleDownloadAndQueue(track)}
                          className="px-3 py-1.5 rounded-xl bg-[#F472B6]/15 text-[#F472B6] text-xs font-bold border border-[#F472B6]/30"
                        >
                          {isAdded ? 'Queued' : 'DL & Queue'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
