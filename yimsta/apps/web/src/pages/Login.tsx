import { FormEvent, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { LogIn, Mic, QrCode } from 'lucide-react';
import { queryClient, apiRequest } from '../lib/api.js';
import { setAuthToken } from '../lib/auth.js';

export default function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await apiRequest<{ token: string }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      if (res.token) setAuthToken(res.token);
      await queryClient.invalidateQueries({ queryKey: ['auth-me'] });
      navigate('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#08090E] text-white flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-[#12131D] border border-white/10 rounded-3xl p-8 shadow-2xl space-y-6">
        <div className="flex flex-col items-center text-center">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#F472B6] to-[#DB2777] flex items-center justify-center mb-3 shadow-lg shadow-[#F472B6]/20">
            <Mic className="w-7 h-7 text-white" />
          </div>
          <h1 className="text-2xl font-black tracking-tight">Sign in to Yimsta</h1>
          <p className="text-xs text-zinc-400 mt-1">Host console & karaoke media library</p>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs">{error}</div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
              Username
            </label>
            <input
              type="text"
              required
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-2.5 text-sm text-white focus:border-[#F472B6]"
            />
          </div>
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
              Password
            </label>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-2.5 text-sm text-white focus:border-[#F472B6]"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full py-3 rounded-xl bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-sm flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <LogIn className="w-4 h-4" />
            <span>{loading ? 'Signing in...' : 'Sign In'}</span>
          </button>
        </form>

        <div className="pt-4 border-t border-white/10 text-center">
          <Link
            to="/join"
            className="inline-flex items-center gap-2 text-xs font-bold text-[#F472B6] hover:underline"
          >
            <QrCode className="w-4 h-4" />
            <span>Joining a party? Join as Guest</span>
          </Link>
        </div>
      </div>
    </div>
  );
}
