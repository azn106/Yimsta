import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Disc, Download, Music, Play, QrCode, Radio, Tv } from 'lucide-react';
import type { SessionStateDto, SongDto } from '@yimsta/contracts';
import { apiRequest } from '../lib/api.js';
import { useJukeboxPlayback } from '../engines/jukebox/JukeboxAudioEngine.js';

export default function Home() {
  const { playSong } = useJukeboxPlayback();
  const navigate = useNavigate();

  const songsQuery = useQuery({
    queryKey: ['home-songs'],
    queryFn: () => apiRequest<{ items: SongDto[]; total: number }>('/api/songs?sort=recent&order=desc&limit=12'),
  });

  const sessionsQuery = useQuery({
    queryKey: ['home-sessions'],
    queryFn: () => apiRequest<{ sessions: Array<SessionStateDto['session']> }>('/api/karaoke/sessions'),
  });

  const songs = songsQuery.data?.items ?? [];
  const sessions = sessionsQuery.data?.sessions ?? [];

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-8">
      <div className="rounded-3xl bg-gradient-to-br from-[#F472B6]/20 via-[#12131D] to-[#0D0E17] border border-white/10 p-6 sm:p-8 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6">
        <div className="space-y-2">
          <span className="px-2.5 py-1 rounded-full bg-[#F472B6]/15 border border-[#F472B6]/30 text-[#F472B6] text-[10px] font-black uppercase tracking-widest">
            Yimsta Entertainment
          </span>
          <h1 className="text-3xl font-black tracking-tight text-white">Karaoke & Jukebox Studio</h1>
          <p className="text-sm text-zinc-400 max-w-xl">
            Host synchronized TV stage karaoke rooms with guest QR queues, dual-stem vocals/instrumental playback,
            and word-by-word eLRC lyrics.
          </p>
        </div>
        <div className="flex flex-wrap gap-3 shrink-0">
          <button
            type="button"
            onClick={() => navigate('/rooms')}
            className="px-5 py-3 rounded-2xl bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-sm flex items-center gap-2 shadow-lg shadow-[#F472B6]/20"
          >
            <Radio className="w-4 h-4" />
            <span>Open Karaoke Room</span>
          </button>
          <Link
            to="/join"
            className="px-5 py-3 rounded-2xl bg-white/5 hover:bg-white/10 border border-white/10 text-white font-bold text-sm flex items-center gap-2"
          >
            <QrCode className="w-4 h-4 text-[#F472B6]" />
            <span>Join Code</span>
          </Link>
        </div>
      </div>

      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Link
          to="/library"
          className="p-5 rounded-2xl bg-[#12131D] border border-white/10 hover:border-[#F472B6]/40 transition-colors space-y-2"
        >
          <Music className="w-6 h-6 text-[#F472B6]" />
          <div className="text-base font-bold text-white">Jukebox Library</div>
          <p className="text-xs text-zinc-400">
            {songsQuery.data?.total ?? 0} indexed songs ready for continuous playback or lyrics inspection.
          </p>
        </Link>
        <Link
          to="/rooms"
          className="p-5 rounded-2xl bg-[#12131D] border border-white/10 hover:border-[#F472B6]/40 transition-colors space-y-2"
        >
          <Tv className="w-6 h-6 text-[#F472B6]" />
          <div className="text-base font-bold text-white">Active Rooms ({sessions.length})</div>
          <p className="text-xs text-zinc-400">
            Launch authoritative TV Stage displays and multi-phone Host Remote controllers.
          </p>
        </Link>
        <Link
          to="/download"
          className="p-5 rounded-2xl bg-[#12131D] border border-white/10 hover:border-[#F472B6]/40 transition-colors space-y-2"
        >
          <Download className="w-6 h-6 text-[#F472B6]" />
          <div className="text-base font-bold text-white">Music Pipeline</div>
          <p className="text-xs text-zinc-400">
            Acquire songs via YouTube/Spotify and isolate Demucs vocal/instrumental stems.
          </p>
        </Link>
      </section>

      {sessions.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-black uppercase tracking-wider text-zinc-300">Active Sessions</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {sessions.map((s) => (
              <div
                key={s.id}
                className="p-4 rounded-2xl bg-[#12131D] border border-white/10 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-sm font-bold text-white truncate">{s.name}</div>
                  <div className="text-xs font-mono text-[#F472B6]">{s.roomCode}</div>
                </div>
                <button
                  type="button"
                  onClick={() => navigate(`/rooms/${s.id}?role=stage`)}
                  className="px-3 py-1.5 rounded-xl bg-[#F472B6] text-white text-xs font-bold shrink-0"
                >
                  Open Stage
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-black uppercase tracking-wider text-zinc-300">Recent Tracks</h2>
          <Link to="/library?tab=songs" className="text-xs font-bold text-[#F472B6] hover:underline">
            Browse All
          </Link>
        </div>

        {songsQuery.isLoading ? (
          <div className="flex items-center gap-2 text-xs text-zinc-400 py-8">
            <Disc className="w-4 h-4 animate-spin text-[#F472B6]" />
            <span>Loading recent songs...</span>
          </div>
        ) : songs.length === 0 ? (
          <div className="p-8 rounded-2xl bg-[#12131D] border border-white/5 text-center text-xs text-zinc-400">
            No songs found yet. Configure a music library in Settings or download tracks.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {songs.map((song) => (
              <div
                key={song.id}
                className="p-3.5 rounded-2xl bg-[#12131D] border border-white/5 hover:border-white/15 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-white truncate">{song.title}</div>
                  <div className="text-xs text-zinc-400 truncate">{song.artist}</div>
                </div>
                <button
                  type="button"
                  onClick={() => playSong(song, songs)}
                  className="w-9 h-9 rounded-full bg-[#F472B6]/15 hover:bg-[#F472B6] text-[#F472B6] hover:text-white flex items-center justify-center transition-colors shrink-0"
                  title="Play in Jukebox"
                >
                  <Play className="w-4 h-4 ml-0.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
