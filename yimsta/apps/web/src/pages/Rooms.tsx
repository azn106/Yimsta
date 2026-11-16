import { FormEvent, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Monitor, Plus, QrCode, Radio, Smartphone, Tv, X } from 'lucide-react';
import type { SessionStateDto } from '@yimsta/contracts';
import { apiRequest } from '../lib/api.js';

export default function Rooms() {
  const [roomName, setRoomName] = useState('Friday Karaoke');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();
  const qc = useQueryClient();

  const sessionsQuery = useQuery({
    queryKey: ['karaoke-sessions'],
    queryFn: () => apiRequest<{ sessions: Array<SessionStateDto['session']> }>('/api/karaoke/sessions'),
    refetchInterval: 5000,
  });

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setCreating(true);
    try {
      const res = await apiRequest<{ session: SessionStateDto['session'] }>('/api/karaoke/sessions', {
        method: 'POST',
        body: JSON.stringify({ name: roomName.trim() || 'Yimsta Room' }),
      });
      await qc.invalidateQueries({ queryKey: ['karaoke-sessions'] });
      navigate(`/rooms/${res.session.id}?role=stage`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create room');
    } finally {
      setCreating(false);
    }
  };

  const handleClose = async (sessionId: string) => {
    await apiRequest(`/api/karaoke/sessions/${sessionId}/close`, { method: 'POST' });
    await qc.invalidateQueries({ queryKey: ['karaoke-sessions'] });
  };

  const sessions = sessionsQuery.data?.sessions ?? [];

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black text-white">Karaoke Rooms</h1>
          <p className="text-xs text-zinc-400">
            TV Stage holds primary playback audio; Host Remotes & Displays stay synchronized without double audio.
          </p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/join')}
          className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold flex items-center gap-2"
        >
          <QrCode className="w-4 h-4 text-[#F472B6]" />
          <span>Guest Join Page</span>
        </button>
      </div>

      {error && (
        <div className="px-4 py-2.5 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs flex justify-between">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <form
        onSubmit={handleCreate}
        className="p-5 rounded-3xl bg-[#12131D] border border-white/10 flex flex-col sm:flex-row gap-3 items-stretch sm:items-end"
      >
        <div className="flex-1">
          <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
            New Room Name
          </label>
          <input
            type="text"
            value={roomName}
            onChange={(e) => setRoomName(e.target.value)}
            className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-2.5 text-sm text-white"
          />
        </div>
        <button
          type="submit"
          disabled={creating}
          className="px-5 py-2.5 rounded-xl bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50"
        >
          <Plus className="w-4 h-4" />
          <span>{creating ? 'Creating...' : 'Create & Launch TV Stage'}</span>
        </button>
      </form>

      <section className="space-y-3">
        <h2 className="text-sm font-black uppercase tracking-wider text-zinc-300">
          Active Rooms ({sessions.length})
        </h2>
        {sessions.length === 0 ? (
          <div className="p-10 rounded-3xl bg-[#12131D] border border-white/5 text-center text-xs text-zinc-400">
            <Radio className="w-8 h-8 mx-auto mb-2 text-zinc-500" />
            No active karaoke rooms. Create one above to begin!
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {sessions.map((session) => (
              <div
                key={session.id}
                className="p-5 rounded-3xl bg-[#12131D] border border-white/10 flex flex-col justify-between gap-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-lg font-black text-white">{session.name}</h3>
                    <div className="text-xs text-zinc-400 mt-0.5">
                      Room Code:{' '}
                      <span className="font-mono font-black text-[#F472B6] tracking-wider">
                        {session.roomCode}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleClose(session.id)}
                    className="px-3 py-1 rounded-lg bg-red-500/15 text-red-300 text-xs font-bold"
                  >
                    Close
                  </button>
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => navigate(`/rooms/${session.id}?role=stage`)}
                    className="flex-1 px-3 py-2 rounded-xl bg-[#F472B6] text-white text-xs font-bold flex items-center justify-center gap-1.5"
                  >
                    <Tv className="w-3.5 h-3.5" />
                    <span>TV Stage</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate(`/rooms/${session.id}?role=host_remote`)}
                    className="flex-1 px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold flex items-center justify-center gap-1.5"
                  >
                    <Smartphone className="w-3.5 h-3.5 text-[#F472B6]" />
                    <span>Host Remote</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate(`/rooms/${session.id}?role=display`)}
                    className="px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold flex items-center justify-center gap-1.5"
                  >
                    <Monitor className="w-3.5 h-3.5" />
                    <span>Display</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
