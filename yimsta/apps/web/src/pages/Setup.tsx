import { FormEvent, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FolderPlus, Mic } from 'lucide-react';
import type { UserSummary } from '@yimsta/contracts';
import { apiRequest } from '../lib/api.js';
import { setAuthToken } from '../lib/auth.js';

export default function Setup({ onSetupComplete }: { onSetupComplete?: () => void }) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [libraryName, setLibraryName] = useState('Main Karaoke Library');
  const [libraryPath, setLibraryPath] = useState('/data/media/library');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setLoading(true);
    try {
      const res = await apiRequest<{ user: UserSummary; token: string }>('/api/setup', {
        method: 'POST',
        body: JSON.stringify({ username, password, libraryName, libraryPath }),
      });
      if (res.token) setAuthToken(res.token);
      onSetupComplete?.();
      navigate('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Setup failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#08090E] text-white flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-[#12131D] border border-white/10 rounded-3xl p-8 shadow-2xl space-y-6">
        <div className="flex flex-col items-center text-center">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#F472B6] to-[#DB2777] flex items-center justify-center mb-3 shadow-lg shadow-[#F472B6]/20">
            <Mic className="w-7 h-7 text-white" />
          </div>
          <h1 className="text-2xl font-black tracking-tight">Welcome to Yimsta</h1>
          <p className="text-xs text-zinc-400 mt-1">Create your administrator account and primary music library</p>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs">{error}</div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
              Admin Username
            </label>
            <input
              type="text"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-2.5 text-sm text-white focus:border-[#F472B6]"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
                Confirm
              </label>
              <input
                type="password"
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-2.5 text-sm text-white focus:border-[#F472B6]"
              />
            </div>
          </div>

          <div className="pt-2 border-t border-white/10 space-y-3">
            <div className="flex items-center gap-2 text-xs font-bold text-[#F472B6]">
              <FolderPlus className="w-4 h-4" />
              <span>Initial Media Library</span>
            </div>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
                Library Name
              </label>
              <input
                type="text"
                required
                value={libraryName}
                onChange={(e) => setLibraryName(e.target.value)}
                className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-2.5 text-sm text-white focus:border-[#F472B6]"
              />
            </div>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-400 mb-1.5">
                Directory Path
              </label>
              <input
                type="text"
                required
                value={libraryPath}
                onChange={(e) => setLibraryPath(e.target.value)}
                className="w-full bg-[#08090E] border border-white/15 rounded-xl px-4 py-2.5 text-sm font-mono text-white focus:border-[#F472B6]"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3 rounded-xl bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-sm transition-colors disabled:opacity-50"
          >
            {loading ? 'Setting up Yimsta...' : 'Complete Setup'}
          </button>
        </form>
      </div>
    </div>
  );
}
