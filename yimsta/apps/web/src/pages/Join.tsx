import { FormEvent, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Mic, Monitor, User } from 'lucide-react';
import { apiRequest } from '../lib/api.js';
import { setGuestToken } from '../lib/auth.js';

export default function Join() {
  const [searchParams] = useSearchParams();
  const [roomCode, setRoomCode] = useState((searchParams.get('code') || '').toUpperCase());
  const [displayName, setDisplayName] = useState('');
  const [clientType, setClientType] = useState<'singer' | 'display'>('singer');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const handleJoin = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const normalizedCode = roomCode.replace(/\s+/g, '').toUpperCase();
      const res = await apiRequest<{
        sessionId: string;
        roomCode: string;
        controllerId: string;
        displayName: string;
        clientType: 'singer' | 'display';
        guestJwt: string;
      }>('/api/karaoke/sessions/join', {
        method: 'POST',
        body: JSON.stringify({
          roomCode: normalizedCode,
          displayName: displayName.trim() || (clientType === 'display' ? 'Display Screen' : 'Singer'),
          clientType,
          audioOutput: false,
        }),
      });

      setGuestToken(res.sessionId, res.guestJwt);
      try {
        sessionStorage.setItem(
          `yimsta_guest_meta_${res.sessionId}`,
          JSON.stringify({
            controllerId: res.controllerId,
            displayName: res.displayName,
            clientType: res.clientType,
            roomCode: res.roomCode,
          }),
        );
      } catch {}

      navigate(`/rooms/${res.sessionId}?role=${res.clientType === 'display' ? 'display' : 'guest'}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to join room');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#08090E] text-white flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-[#12131D] border border-white/10 rounded-3xl p-7 shadow-2xl space-y-6">
        <div className="text-center">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#F472B6] to-[#DB2777] flex items-center justify-center mx-auto mb-3 shadow-lg shadow-[#F472B6]/20">
            <Mic className="w-7 h-7 text-white" />
          </div>
          <h1 className="text-2xl font-black">Join Karaoke Party</h1>
          <p className="text-xs text-zinc-400 mt-1">Enter the 6-character room code shown on the TV screen</p>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs">{error}</div>
        )}

        <form onSubmit={handleJoin} className="space-y-4">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
              Room Code
            </label>
            <input
              type="text"
              required
              value={roomCode}
              onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
              placeholder="ABC123"
              className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-3 text-center font-mono text-xl font-black tracking-widest text-white focus:border-[#F472B6]"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setClientType('singer')}
              className={`p-3 rounded-xl border text-xs font-bold flex flex-col items-center gap-1 ${
                clientType === 'singer'
                  ? 'bg-[#F472B6]/15 border-[#F472B6]/50 text-[#F472B6]'
                  : 'bg-[#08090E] border-white/10 text-zinc-400'
              }`}
            >
              <User className="w-4 h-4" />
              <span>Singer Phone</span>
            </button>
            <button
              type="button"
              onClick={() => setClientType('display')}
              className={`p-3 rounded-xl border text-xs font-bold flex flex-col items-center gap-1 ${
                clientType === 'display'
                  ? 'bg-[#F472B6]/15 border-[#F472B6]/50 text-[#F472B6]'
                  : 'bg-[#08090E] border-white/10 text-zinc-400'
              }`}
            >
              <Monitor className="w-4 h-4" />
              <span>Lyrics Display</span>
            </button>
          </div>

          {clientType === 'singer' && (
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
                Your Name
              </label>
              <input
                type="text"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Alex"
                className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-2.5 text-sm text-white focus:border-[#F472B6]"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3.5 rounded-xl bg-[#F472B6] hover:bg-[#DB2777] text-white font-black text-sm disabled:opacity-50"
          >
            {loading ? 'Joining...' : 'Join Room'}
          </button>
        </form>

        <div className="pt-3 border-t border-white/10 text-center">
          <Link to="/login" className="text-xs text-zinc-400 hover:text-white">
            Host sign in
          </Link>
        </div>
      </div>
    </div>
  );
}
