import { FormEvent, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Shield, Trash2, UserPlus } from 'lucide-react';
import type { UserSummary } from '@yimsta/contracts';
import { apiRequest } from '../lib/api.js';

export default function Users() {
  const qc = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'user' | 'admin'>('user');
  const [error, setError] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: ['admin-users'],
    queryFn: () => apiRequest<{ users: UserSummary[] }>('/api/users'),
  });

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiRequest('/api/users', {
        method: 'POST',
        body: JSON.stringify({ username, password, role }),
      });
      setUsername('');
      setPassword('');
      await qc.invalidateQueries({ queryKey: ['admin-users'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create user');
    }
  };

  const handleToggleRole = async (u: UserSummary) => {
    setError(null);
    try {
      await apiRequest(`/api/users/${u.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: u.role === 'admin' ? 'user' : 'admin' }),
      });
      await qc.invalidateQueries({ queryKey: ['admin-users'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update role');
    }
  };

  const handleDelete = async (id: number) => {
    setError(null);
    try {
      await apiRequest(`/api/users/${id}`, { method: 'DELETE' });
      await qc.invalidateQueries({ queryKey: ['admin-users'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete user');
    }
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-black text-white">Users & Access</h1>
        <p className="text-xs text-zinc-400">
          Manage host & administrator accounts. The last remaining administrator is protected from deletion or demotion.
        </p>
      </div>

      {error && (
        <div className="px-4 py-2.5 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs">{error}</div>
      )}

      <form
        onSubmit={handleCreate}
        className="p-5 rounded-3xl bg-[#12131D] border border-white/10 grid grid-cols-1 sm:grid-cols-4 gap-3"
      >
        <input
          type="text"
          required
          placeholder="Username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          className="bg-[#08090E] border border-white/15 rounded-xl px-3.5 py-2 text-sm text-white"
        />
        <input
          type="password"
          required
          placeholder="Password (min 6)"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="bg-[#08090E] border border-white/15 rounded-xl px-3.5 py-2 text-sm text-white"
        />
        <select
          value={role}
          onChange={(e) => setRole(e.target.value as 'user' | 'admin')}
          className="bg-[#08090E] border border-white/15 rounded-xl px-3 py-2 text-sm text-white"
        >
          <option value="user">User (Host)</option>
          <option value="admin">Admin</option>
        </select>
        <button
          type="submit"
          className="px-4 py-2 rounded-xl bg-[#F472B6] text-white text-xs font-bold flex items-center justify-center gap-1.5"
        >
          <UserPlus className="w-4 h-4" />
          <span>Add User</span>
        </button>
      </form>

      <div className="space-y-2">
        {(usersQuery.data?.users ?? []).map((u) => (
          <div
            key={u.id}
            className="p-4 rounded-2xl bg-[#12131D] border border-white/10 flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-white/5 flex items-center justify-center text-sm font-black text-[#F472B6]">
                {u.username[0]?.toUpperCase()}
              </div>
              <div>
                <div className="text-sm font-bold text-white">{u.username}</div>
                <div className="text-xs text-zinc-400 uppercase">{u.role}</div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleToggleRole(u)}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-semibold flex items-center gap-1"
              >
                <Shield className="w-3.5 h-3.5 text-[#F472B6]" />
                <span>{u.role === 'admin' ? 'Make User' : 'Make Admin'}</span>
              </button>
              <button
                type="button"
                onClick={() => handleDelete(u.id)}
                className="p-2 rounded-lg text-zinc-400 hover:text-red-400"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
