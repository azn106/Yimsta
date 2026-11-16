import { FormEvent, useEffect, useState } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Captions,
  Disc,
  Heart,
  ListMusic,
  Mic,
  Music,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { SongDto, UserSummary } from '@yimsta/contracts';
import { apiRequest } from '../lib/api.js';
import { useJukeboxPlayback } from '../engines/jukebox/JukeboxAudioEngine.js';

export default function Library() {
  const outletCtx = useOutletContext<{ user?: UserSummary } | null>();
  const user = outletCtx?.user;
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = (searchParams.get('tab') || 'songs') as
    | 'home'
    | 'songs'
    | 'albums'
    | 'artists'
    | 'playlists';
  const qc = useQueryClient();
  const { playSong } = useJukeboxPlayback();

  const [queryText, setQueryText] = useState('');
  const [sortBy, setSortBy] = useState<'title' | 'artist' | 'album' | 'recent' | 'duration'>('title');
  const [audioModeFilter, setAudioModeFilter] = useState<'' | 'original' | 'instrumental'>('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [selectedArtistId, setSelectedArtistId] = useState<number | null>(null);
  const [selectedAlbumId, setSelectedAlbumId] = useState<number | null>(null);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<number | null>(null);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [inspectedSong, setInspectedSong] = useState<SongDto | null>(null);
  const [lyricsEditorFormat, setLyricsEditorFormat] = useState<'lrc' | 'elrc'>('lrc');
  const [lyricsEditorContent, setLyricsEditorContent] = useState('');
  const [offsetMs, setOffsetMs] = useState(0);
  const [replaceUrl, setReplaceUrl] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);

  const songsQuery = useQuery({
    queryKey: [
      'library-songs',
      queryText,
      sortBy,
      audioModeFilter,
      favoritesOnly,
      selectedArtistId,
      selectedAlbumId,
      selectedPlaylistId,
    ],
    queryFn: () => {
      const p = new URLSearchParams({
        sort: sortBy,
        limit: '200',
      });
      if (queryText.trim()) p.set('query', queryText.trim());
      if (audioModeFilter) p.set('audioMode', audioModeFilter);
      if (favoritesOnly) p.set('favoritesOnly', 'true');
      if (selectedArtistId) p.set('artistId', String(selectedArtistId));
      if (selectedAlbumId) p.set('albumId', String(selectedAlbumId));
      if (selectedPlaylistId) p.set('playlistId', String(selectedPlaylistId));
      return apiRequest<{ items: SongDto[]; total: number }>(`/api/songs?${p.toString()}`);
    },
  });

  const favoritesQuery = useQuery({
    queryKey: ['favorites'],
    queryFn: () => apiRequest<{ songIds: number[] }>('/api/favorites'),
  });

  const artistsQuery = useQuery({
    queryKey: ['artists'],
    queryFn: () => apiRequest<{ artists: Array<{ id: number; name: string }> }>('/api/artists'),
    enabled: activeTab === 'artists',
  });

  const albumsQuery = useQuery({
    queryKey: ['albums'],
    queryFn: () => apiRequest<{ albums: Array<{ id: number; name: string }> }>('/api/albums'),
    enabled: activeTab === 'albums',
  });

  const playlistsQuery = useQuery({
    queryKey: ['playlists'],
    queryFn: () =>
      apiRequest<{ playlists: Array<{ id: number; name: string; description: string | null }> }>('/api/playlists'),
  });

  useEffect(() => {
    if (!inspectedSong) return;
    apiRequest<{
      lrc: string | null;
      elrc: string | null;
      lrcOffsetMs: number;
      elrcOffsetMs: number;
    }>(`/api/songs/${inspectedSong.id}/lyrics`)
      .then((res) => {
        if (lyricsEditorFormat === 'elrc') {
          setLyricsEditorContent(res.elrc || '');
          setOffsetMs(res.elrcOffsetMs || 0);
        } else {
          setLyricsEditorContent(res.lrc || '');
          setOffsetMs(res.lrcOffsetMs || 0);
        }
      })
      .catch(() => {});
  }, [inspectedSong?.id, lyricsEditorFormat]);

  const songs = songsQuery.data?.items ?? [];
  const favSet = new Set(favoritesQuery.data?.songIds ?? []);

  const toggleFavorite = async (songId: number) => {
    if (favSet.has(songId)) {
      await apiRequest(`/api/favorites/${songId}`, { method: 'DELETE' });
    } else {
      await apiRequest(`/api/favorites/${songId}`, { method: 'POST' });
    }
    await qc.invalidateQueries({ queryKey: ['favorites'] });
  };

  const handleCreatePlaylist = async (e: FormEvent) => {
    e.preventDefault();
    if (!newPlaylistName.trim()) return;
    await apiRequest('/api/playlists', {
      method: 'POST',
      body: JSON.stringify({ name: newPlaylistName.trim() }),
    });
    setNewPlaylistName('');
    await qc.invalidateQueries({ queryKey: ['playlists'] });
  };

  const handleDeletePlaylist = async (id: number) => {
    await apiRequest(`/api/playlists/${id}`, { method: 'DELETE' });
    if (selectedPlaylistId === id) setSelectedPlaylistId(null);
    await qc.invalidateQueries({ queryKey: ['playlists'] });
  };

  const handleAddToPlaylist = async (playlistId: number, songId: number) => {
    await apiRequest(`/api/playlists/${playlistId}/songs`, {
      method: 'POST',
      body: JSON.stringify({ songIds: [songId] }),
    });
    setFeedback('Added track to playlist');
  };

  const handleSaveLyrics = async () => {
    if (!inspectedSong) return;
    await apiRequest(`/api/songs/${inspectedSong.id}/lyrics`, {
      method: 'PUT',
      body: JSON.stringify({ format: lyricsEditorFormat, content: lyricsEditorContent }),
    });
    await apiRequest(`/api/songs/${inspectedSong.id}/lyrics/offset`, {
      method: 'PUT',
      body: JSON.stringify({ format: lyricsEditorFormat, offsetMs }),
    });
    setFeedback('Lyrics and offset saved');
    await qc.invalidateQueries({ queryKey: ['library-songs'] });
  };

  const handleFetchLyrics = async () => {
    if (!inspectedSong) return;
    const res = await apiRequest<{ success: boolean; provider?: string; content?: string; format?: 'lrc' | 'elrc' }>(
      `/api/songs/${inspectedSong.id}/lyrics/fetch`,
      { method: 'POST' },
    );
    if (res.success && res.content) {
      if (res.format) setLyricsEditorFormat(res.format);
      setLyricsEditorContent(res.content);
      setFeedback(`Fetched lyrics via ${res.provider}`);
      await qc.invalidateQueries({ queryKey: ['library-songs'] });
    } else {
      setFeedback('No online lyrics found across configured providers');
    }
  };

  const handleReplaceAudio = async () => {
    if (!inspectedSong || !replaceUrl.trim()) return;
    await apiRequest(`/api/songs/${inspectedSong.id}/replace-audio`, {
      method: 'POST',
      body: JSON.stringify({ youtubeUrl: replaceUrl.trim(), reSeparateInstrumental: true }),
    });
    setReplaceUrl('');
    setFeedback('Replacement job queued for background worker');
  };

  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black text-white">Jukebox Library</h1>
          <p className="text-xs text-zinc-400">Browse catalog tracks, albums, artists, playlists & lyrics</p>
        </div>
        <div className="flex flex-wrap gap-1.5 bg-[#12131D] p-1 rounded-2xl border border-white/10">
          {(['songs', 'albums', 'artists', 'playlists'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => {
                setSelectedArtistId(null);
                setSelectedAlbumId(null);
                setSelectedPlaylistId(null);
                setSearchParams({ tab });
              }}
              className={`px-4 py-1.5 rounded-xl text-xs font-bold capitalize transition-colors ${
                activeTab === tab || (activeTab === 'home' && tab === 'songs')
                  ? 'bg-[#F472B6] text-white'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div className="px-4 py-2.5 rounded-xl bg-[#F472B6]/15 border border-[#F472B6]/35 text-pink-200 text-xs flex justify-between">
          <span>{feedback}</span>
          <button type="button" onClick={() => setFeedback(null)}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {activeTab === 'artists' && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {(artistsQuery.data?.artists ?? []).map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => {
                setSelectedArtistId(a.id);
                setSearchParams({ tab: 'songs' });
              }}
              className="p-4 rounded-2xl bg-[#12131D] border border-white/10 hover:border-[#F472B6]/50 text-left flex items-center gap-3"
            >
              <Mic className="w-5 h-5 text-[#F472B6] shrink-0" />
              <span className="text-sm font-bold text-white truncate">{a.name}</span>
            </button>
          ))}
        </div>
      )}

      {activeTab === 'albums' && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {(albumsQuery.data?.albums ?? []).map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => {
                setSelectedAlbumId(a.id);
                setSearchParams({ tab: 'songs' });
              }}
              className="p-4 rounded-2xl bg-[#12131D] border border-white/10 hover:border-[#F472B6]/50 text-left flex items-center gap-3"
            >
              <Disc className="w-5 h-5 text-[#F472B6] shrink-0" />
              <span className="text-sm font-bold text-white truncate">{a.name}</span>
            </button>
          ))}
        </div>
      )}

      {activeTab === 'playlists' && (
        <div className="space-y-4">
          <form onSubmit={handleCreatePlaylist} className="flex gap-2 max-w-md">
            <input
              type="text"
              placeholder="New playlist name..."
              value={newPlaylistName}
              onChange={(e) => setNewPlaylistName(e.target.value)}
              className="flex-1 bg-[#12131D] border border-white/15 rounded-xl px-4 py-2 text-sm text-white"
            />
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-[#F472B6] text-white text-xs font-bold flex items-center gap-1"
            >
              <Plus className="w-4 h-4" />
              <span>Create</span>
            </button>
          </form>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {(playlistsQuery.data?.playlists ?? []).map((p) => (
              <div
                key={p.id}
                className="p-4 rounded-2xl bg-[#12131D] border border-white/10 flex items-center justify-between gap-3"
              >
                <button
                  type="button"
                  onClick={() => {
                    setSelectedPlaylistId(p.id);
                    setSearchParams({ tab: 'songs' });
                  }}
                  className="min-w-0 flex-1 text-left flex items-center gap-3"
                >
                  <ListMusic className="w-5 h-5 text-[#F472B6] shrink-0" />
                  <span className="text-sm font-bold text-white truncate">{p.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDeletePlaylist(p.id)}
                  className="p-1.5 text-zinc-400 hover:text-red-400"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {(activeTab === 'songs' || activeTab === 'home') && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                placeholder="Search title, artist, album..."
                className="w-full bg-[#12131D] border border-white/10 rounded-xl pl-10 pr-4 py-2.5 text-sm text-white"
              />
            </div>

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              className="bg-[#12131D] border border-white/10 rounded-xl px-3 py-2.5 text-xs text-white"
            >
              <option value="title">Sort: Title</option>
              <option value="artist">Sort: Artist</option>
              <option value="album">Sort: Album</option>
              <option value="recent">Sort: Recent</option>
              <option value="duration">Sort: Duration</option>
            </select>

            <select
              value={audioModeFilter}
              onChange={(e) => setAudioModeFilter(e.target.value as typeof audioModeFilter)}
              className="bg-[#12131D] border border-white/10 rounded-xl px-3 py-2.5 text-xs text-white"
            >
              <option value="">All Tracks</option>
              <option value="instrumental">Karaoke Ready Only</option>
              <option value="original">Original Stems</option>
            </select>

            <button
              type="button"
              onClick={() => setFavoritesOnly((f) => !f)}
              className={`px-3.5 py-2.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 ${
                favoritesOnly
                  ? 'bg-[#F472B6]/20 border-[#F472B6]/40 text-[#F472B6]'
                  : 'bg-[#12131D] border-white/10 text-zinc-400'
              }`}
            >
              <Heart className="w-3.5 h-3.5" />
              <span>Favorites</span>
            </button>
          </div>

          <div className="space-y-2">
            {songs.length === 0 ? (
              <div className="p-10 rounded-2xl bg-[#12131D] border border-white/5 text-center text-xs text-zinc-400">
                No matching tracks.
              </div>
            ) : (
              songs.map((song) => {
                const isFav = favSet.has(song.id);
                return (
                  <div
                    key={song.id}
                    className="p-3.5 rounded-2xl bg-[#12131D] border border-white/5 hover:border-white/15 flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <button
                        type="button"
                        onClick={() => playSong(song, songs)}
                        className="w-10 h-10 rounded-xl bg-[#F472B6]/15 hover:bg-[#F472B6] text-[#F472B6] hover:text-white flex items-center justify-center shrink-0 transition-colors"
                      >
                        <Play className="w-4 h-4 ml-0.5" />
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-bold text-white truncate">{song.title}</div>
                        <div className="text-xs text-zinc-400 truncate">
                          {song.artist}
                          {song.album ? ` • ${song.album}` : ''}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {song.hasInstrumental && (
                        <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-bold">
                          Karaoke
                        </span>
                      )}
                      {(song.hasElrc || song.hasLrc) && (
                        <span className="px-2 py-0.5 rounded bg-[#F472B6]/15 text-[#F472B6] text-[10px] font-bold">
                          {song.hasElrc ? 'eLRC' : 'LRC'}
                        </span>
                      )}
                      <span className="text-xs font-mono text-zinc-500 w-10 text-right">{fmt(song.duration)}</span>
                      <button
                        type="button"
                        onClick={() => toggleFavorite(song.id)}
                        className={`p-2 rounded-lg ${isFav ? 'text-[#F472B6]' : 'text-zinc-500 hover:text-white'}`}
                      >
                        <Heart className="w-4 h-4" fill={isFav ? 'currentColor' : 'none'} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setInspectedSong(song)}
                        className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-semibold text-zinc-300 flex items-center gap-1"
                      >
                        <Captions className="w-3.5 h-3.5" />
                        <span>Inspect</span>
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      {inspectedSong && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl bg-[#12131D] border border-white/15 rounded-3xl p-6 space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-black text-white">{inspectedSong.title}</h2>
                <p className="text-xs text-zinc-400">{inspectedSong.artist}</p>
              </div>
              <button type="button" onClick={() => setInspectedSong(null)} className="text-zinc-400">
                <X className="w-5 h-5" />
              </button>
            </div>

            {(playlistsQuery.data?.playlists ?? []).length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-zinc-400 font-semibold">Add to playlist:</span>
                {(playlistsQuery.data?.playlists ?? []).map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => handleAddToPlaylist(pl.id, inspectedSong.id)}
                    className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-[#F472B6]/20 text-xs font-semibold"
                  >
                    + {pl.name}
                  </button>
                ))}
              </div>
            )}

            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setLyricsEditorFormat('lrc')}
                    className={`px-3 py-1 rounded-lg text-xs font-bold ${
                      lyricsEditorFormat === 'lrc' ? 'bg-[#F472B6] text-white' : 'bg-white/5 text-zinc-400'
                    }`}
                  >
                    LRC
                  </button>
                  <button
                    type="button"
                    onClick={() => setLyricsEditorFormat('elrc')}
                    className={`px-3 py-1 rounded-lg text-xs font-bold ${
                      lyricsEditorFormat === 'elrc' ? 'bg-[#F472B6] text-white' : 'bg-white/5 text-zinc-400'
                    }`}
                  >
                    eLRC
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <label className="text-xs text-zinc-400">Offset (ms):</label>
                  <input
                    type="number"
                    value={offsetMs}
                    onChange={(e) => setOffsetMs(parseInt(e.target.value, 10) || 0)}
                    className="w-24 bg-[#08090E] border border-white/15 rounded-lg px-2 py-1 text-xs font-mono text-white"
                  />
                  <button
                    type="button"
                    onClick={handleFetchLyrics}
                    className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-bold flex items-center gap-1"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-[#F472B6]" />
                    <span>Auto Fetch</span>
                  </button>
                </div>
              </div>

              <textarea
                rows={8}
                value={lyricsEditorContent}
                onChange={(e) => setLyricsEditorContent(e.target.value)}
                placeholder="[00:12.34] Paste or fetch synced LRC / eLRC lyrics..."
                className="w-full bg-[#08090E] border border-white/15 rounded-xl p-3 text-xs font-mono text-white"
              />

              <button
                type="button"
                onClick={handleSaveLyrics}
                className="px-4 py-2 rounded-xl bg-[#F472B6] text-white text-xs font-bold"
              >
                Save Lyrics & Offset
              </button>
            </div>

            {user?.role === 'admin' && (
              <div className="pt-4 border-t border-white/10 space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-zinc-300">
                  <RefreshCw className="w-3.5 h-3.5 text-[#F472B6]" />
                  <span>Admin: Replace Audio from YouTube URL (Atomic Staging)</span>
                </div>
                <div className="flex gap-2">
                  <input
                    type="url"
                    value={replaceUrl}
                    onChange={(e) => setReplaceUrl(e.target.value)}
                    placeholder="https://www.youtube.com/watch?v=..."
                    className="flex-1 bg-[#08090E] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={handleReplaceAudio}
                    className="px-4 py-2 rounded-xl bg-white/10 hover:bg-[#F472B6] text-xs font-bold"
                  >
                    Replace Audio
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
