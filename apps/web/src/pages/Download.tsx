import { FormEvent, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Download as DownloadIcon, LoaderCircle, Search, Trash2, X } from 'lucide-react';
import type { ResolvedTrack } from '@yimsta/contracts';
import { apiRequest } from '../lib/api.js';

interface DownloadJobView {
  id: string;
  query: string | null;
  status: string;
  progress: number;
  errorMessage?: string | null;
  createdAt: string;
}

export default function Download() {
  const qc = useQueryClient();
  const [query, setQuery] = useState('');
  const [resolving, setResolving] = useState(false);
  const [resolved, setResolved] = useState<ResolvedTrack[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [clearingHistory, setClearingHistory] = useState(false);

  const jobsQuery = useQuery({
    queryKey: ['download-jobs'],
    queryFn: () => apiRequest<{ jobs: DownloadJobView[] }>('/api/downloader/jobs'),
    refetchInterval: 3000,
  });

  const handleResolve = async (e: FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    setResolving(true);
    setStatusMsg(null);
    try {
      const res = await apiRequest<{ tracks: ResolvedTrack[] }>('/api/downloader/resolve', {
        method: 'POST',
        body: JSON.stringify({ query: query.trim(), limit: 15 }),
      });
      setResolved(res.tracks ?? []);
      setSelectedIds(new Set((res.tracks ?? []).slice(0, 1).map((t) => t.id)));
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to resolve query');
    } finally {
      setResolving(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleQueueSelected = async () => {
    const picked = resolved.filter((t) => selectedIds.has(t.id));
    if (!picked.length) return;
    try {
      await apiRequest('/api/downloader/jobs', {
        method: 'POST',
        body: JSON.stringify({
          urlOrQuery: query.trim(),
          tracks: picked.map((t) => ({
            title: t.title,
            artist: t.artist,
            album: t.album ?? undefined,
            duration: t.duration,
            spotifyUrl: t.spotifyUrl,
            youtubeUrl: t.youtubeUrl,
            artworkUrl: t.artworkUrl ?? undefined,
          })),
        }),
      });
      setStatusMsg(`Queued ${picked.length} track(s) for background download & Demucs stem separation.`);
      setResolved([]);
      setQuery('');
      await qc.invalidateQueries({ queryKey: ['download-jobs'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to enqueue download job');
    }
  };

  const handleCancelJob = async (jobId: string) => {
    await apiRequest(`/api/downloader/jobs/${jobId}`, { method: 'DELETE' });
    await qc.invalidateQueries({ queryKey: ['download-jobs'] });
  };

  const handleClearHistory = async () => {
    const confirmed = window.confirm(
      'Clear all completed, failed and cancelled download history? Active jobs will not be affected.',
    );
    if (!confirmed) return;

    setClearingHistory(true);
    try {
      const result = await apiRequest<{ deletedJobs: number }>('/api/downloader/jobs/history', {
        method: 'DELETE',
      });
      setStatusMsg(`Cleared ${result.deletedJobs} history entr${result.deletedJobs === 1 ? 'y' : 'ies'}. Active jobs were left untouched.`);
      await qc.invalidateQueries({ queryKey: ['download-jobs'] });
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to clear download history');
    } finally {
      setClearingHistory(false);
    }
  };

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-black text-white">Download Music Pipeline</h1>
        <p className="text-xs text-zinc-400">
          Resolve YouTube or Spotify tracks/playlists and process stems asynchronously via BullMQ workers.
        </p>
      </div>

      {statusMsg && (
        <div className="px-4 py-2.5 rounded-xl bg-[#F472B6]/15 border border-[#F472B6]/35 text-pink-200 text-xs flex justify-between">
          <span>{statusMsg}</span>
          <button type="button" onClick={() => setStatusMsg(null)}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <form onSubmit={handleResolve} className="flex gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Paste YouTube URL, Spotify URL, or type artist - song..."
            className="w-full bg-[#12131D] border border-white/15 rounded-xl pl-10 pr-4 py-3 text-sm text-white"
          />
        </div>
        <button
          type="submit"
          disabled={resolving}
          className="px-5 py-3 rounded-xl bg-[#F472B6] hover:bg-[#DB2777] text-white font-bold text-sm flex items-center gap-2 disabled:opacity-50"
        >
          {resolving ? <LoaderCircle className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
          <span>Resolve</span>
        </button>
      </form>

      {resolved.length > 0 && (
        <div className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-black uppercase tracking-wider text-zinc-300">
              Resolved Tracks ({resolved.length})
            </h2>
            <button
              type="button"
              onClick={handleQueueSelected}
              disabled={selectedIds.size === 0}
              className="px-4 py-2 rounded-xl bg-[#F472B6] text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-40"
            >
              <DownloadIcon className="w-4 h-4" />
              <span>Download Selected ({selectedIds.size})</span>
            </button>
          </div>
          <div className="space-y-2">
            {resolved.map((track) => {
              const checked = selectedIds.has(track.id);
              return (
                <button
                  key={track.id}
                  type="button"
                  onClick={() => toggleSelect(track.id)}
                  className={`w-full p-3 rounded-xl border flex items-center justify-between gap-3 text-left ${
                    checked ? 'bg-[#F472B6]/15 border-[#F472B6]/40' : 'bg-[#08090E] border-white/5'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-white truncate">{track.title}</div>
                    <div className="text-xs text-zinc-400 truncate">
                      {track.artist} {track.album ? `• ${track.album}` : ''} • {track.source}
                    </div>
                  </div>
                  <div
                    className={`w-6 h-6 rounded-lg flex items-center justify-center border ${
                      checked ? 'bg-[#F472B6] border-[#F472B6] text-white' : 'border-white/20'
                    }`}
                  >
                    {checked && <Check className="w-3.5 h-3.5" />}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <section className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-black uppercase tracking-wider text-zinc-300">Background Pipeline Jobs</h2>
          {(jobsQuery.data?.jobs ?? []).some((job) =>
            ['completed', 'ready', 'failed', 'cancelled'].includes(job.status),
          ) && (
            <button
              type="button"
              onClick={handleClearHistory}
              disabled={clearingHistory}
              className="px-3 py-1.5 rounded-lg border border-white/10 text-xs font-semibold text-zinc-400 hover:text-red-300 hover:border-red-400/30 disabled:opacity-50"
            >
              {clearingHistory ? 'Clearing…' : 'Clear All'}
            </button>
          )}
        </div>
        {(jobsQuery.data?.jobs ?? []).length === 0 ? (
          <p className="text-xs text-zinc-500 py-6 text-center">No active or recent download jobs.</p>
        ) : (
          <div className="space-y-2">
            {(jobsQuery.data?.jobs ?? []).map((job) => (
              <div
                key={job.id}
                className="p-3.5 rounded-2xl bg-[#08090E] border border-white/5 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-white truncate">{job.query || job.id}</div>
                  <div className="text-xs text-zinc-400">
                    Status: <span className="text-[#F472B6] font-semibold uppercase">{job.status}</span> •{' '}
                    {job.progress}%
                    {job.errorMessage ? ` — ${job.errorMessage}` : ''}
                  </div>
                </div>
                {job.status !== 'completed' && job.status !== 'cancelled' && (
                  <button
                    type="button"
                    onClick={() => handleCancelJob(job.id)}
                    className="p-2 rounded-lg text-zinc-400 hover:text-red-400"
                    title="Cancel job"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
