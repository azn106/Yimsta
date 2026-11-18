import { FormEvent, useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderPlus, Music, RefreshCw, Save, Server, Sliders, Trash2, Upload } from 'lucide-react';
import {
  applyTextCase,
  DEFAULT_LYRICS_SETTINGS,
  getAlignmentClass,
  getFontFamilyStyle,
  LYRICS_FONT_OPTIONS,
  parseLrc,
  resolveLyricsSettings,
  type LyricsAppearanceSettings,
} from '@yimsta/shared';
import type { LyricProviderId } from '@yimsta/contracts';
import { AutoResponsiveLyrics } from '../components/AutoResponsiveLyrics.js';
import { apiRequest } from '../lib/api.js';

const PREVIEW_LRC = `[00:00.00] Feel the rhythm taking over tonight
[00:04.00] Every note is shining brighter in the neon light`;

export default function Settings() {
  const qc = useQueryClient();
  const [libName, setLibName] = useState('');
  const [libPath, setLibPath] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);

  const [lyricsSettings, setLyricsSettings] = useState<LyricsAppearanceSettings>(DEFAULT_LYRICS_SETTINGS);
  const [karaokeDefaults, setKaraokeDefaults] = useState<{
    audioMode: 'instrumental' | 'original';
    lyricsMode: 'elrc' | 'lrc';
  }>({ audioMode: 'instrumental', lyricsMode: 'elrc' });
  const [bgm, setBgm] = useState({
    enabled: false,
    volume: 25,
    playlistId: null as string | null,
    audioMode: 'instrumental' as 'instrumental' | 'original',
    crossfadeEnabled: false,
    crossfadeDuration: 6,
  });
  const [providers, setProviders] = useState<LyricProviderId[]>([
    'netease',
    'qqmusic',
    'kugou',
    'musixmatch',
    'lrclib',
  ]);
  const [musixmatchToken, setMusixmatchToken] = useState('');

  const librariesQuery = useQuery({
    queryKey: ['libraries'],
    queryFn: () => apiRequest<{ libraries: Array<{ id: number; name: string; path: string }> }>('/api/libraries'),
  });

  const fontsQuery = useQuery({
    queryKey: ['fonts'],
    queryFn: () => apiRequest<{ fonts: Array<{ filename: string; family: string; url: string }> }>('/api/fonts'),
  });

  const healthQuery = useQuery({
    queryKey: ['system-health'],
    queryFn: () =>
      apiRequest<{
        ok: boolean;
        mode: string;
        dependencies: {
          database: { ok: boolean };
          redis: { ok: boolean; mode: string };
          storage: { ok: boolean };
          audioEngine: { ok: boolean; status: string };
        };
      }>('/api/health'),
  });

  useEffect(() => {
    apiRequest<{ settings: LyricsAppearanceSettings }>('/api/karaoke/settings/lyrics')
      .then((res) => setLyricsSettings(resolveLyricsSettings(res.settings)))
      .catch(() => {});
    apiRequest<{ settings: typeof karaokeDefaults }>('/api/karaoke/settings/karaoke-defaults')
      .then((res) => setKaraokeDefaults(res.settings))
      .catch(() => {});
    apiRequest<{ settings: typeof bgm }>('/api/karaoke/settings/background-music')
      .then((res) => setBgm(res.settings))
      .catch(() => {});
    apiRequest<{ providers: LyricProviderId[]; musixmatchToken?: string | null }>('/api/lyrics/providers')
      .then((res) => {
        setProviders(res.providers);
        setMusixmatchToken(res.musixmatchToken || '');
      })
      .catch(() => {});
  }, []);

  const handleAddLibrary = async (e: FormEvent) => {
    e.preventDefault();
    if (!libName.trim() || !libPath.trim()) return;
    await apiRequest('/api/libraries', {
      method: 'POST',
      body: JSON.stringify({ name: libName.trim(), path: libPath.trim() }),
    });
    setLibName('');
    setLibPath('');
    setFeedback('Library added and scanned');
    await qc.invalidateQueries({ queryKey: ['libraries'] });
  };

  const handleScanLibrary = async (id: number) => {
    await apiRequest(`/api/libraries/${id}/scan`, { method: 'POST' });
    setFeedback('Library scan triggered');
  };

  const handleDeleteLibrary = async (id: number) => {
    await apiRequest(`/api/libraries/${id}`, { method: 'DELETE' });
    await qc.invalidateQueries({ queryKey: ['libraries'] });
  };

  const handleSaveAll = async () => {
    await apiRequest('/api/karaoke/settings/lyrics', {
      method: 'PUT',
      body: JSON.stringify({ settings: lyricsSettings }),
    });
    await apiRequest('/api/karaoke/settings/karaoke-defaults', {
      method: 'PUT',
      body: JSON.stringify({ settings: karaokeDefaults }),
    });
    await apiRequest('/api/karaoke/settings/background-music', {
      method: 'PUT',
      body: JSON.stringify({ settings: bgm }),
    });
    await apiRequest('/api/lyrics/providers', {
      method: 'PUT',
      body: JSON.stringify({ providers, musixmatchToken: musixmatchToken || null, leadInMs: 500 }),
    });
    setFeedback('Settings saved');
  };

  const handleFontUpload = async (file: File | undefined) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('font', file);
    const res = await apiRequest<{ font: { family: string } }>('/api/fonts', {
      method: 'POST',
      body: fd,
    });
    setLyricsSettings((cur) => ({ ...cur, customFontName: res.font.family }));
    setFeedback(`Uploaded custom font ${res.font.family}`);
    await qc.invalidateQueries({ queryKey: ['fonts'] });
  };

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black text-white">Settings</h1>
          <p className="text-xs text-zinc-400">
            Configure media libraries, karaoke defaults, stage lyrics appearance, and custom fonts.
          </p>
        </div>
        <button
          type="button"
          onClick={handleSaveAll}
          className="px-5 py-2.5 rounded-xl bg-[#F472B6] hover:bg-[#DB2777] text-white text-xs font-bold flex items-center gap-2"
        >
          <Save className="w-4 h-4" />
          <span>Save Settings</span>
        </button>
      </div>

      {feedback && (
        <div className="px-4 py-2.5 rounded-xl bg-[#F472B6]/15 border border-[#F472B6]/35 text-pink-200 text-xs">
          {feedback}
        </div>
      )}

      <section className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-4">
        <div className="flex items-center gap-2 text-sm font-black">
          <FolderPlus className="w-4 h-4 text-[#F472B6]" />
          <span>Music Libraries</span>
        </div>

        <form onSubmit={handleAddLibrary} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <input
            type="text"
            placeholder="Library Name"
            value={libName}
            onChange={(e) => setLibName(e.target.value)}
            className="bg-[#08090E] border border-white/15 rounded-xl px-3.5 py-2 text-sm text-white"
          />
          <input
            type="text"
            placeholder="/data/media/library"
            value={libPath}
            onChange={(e) => setLibPath(e.target.value)}
            className="bg-[#08090E] border border-white/15 rounded-xl px-3.5 py-2 text-sm font-mono text-white"
          />
          <button type="submit" className="px-4 py-2 rounded-xl bg-[#F472B6] text-white text-xs font-bold">
            Add & Scan Library
          </button>
        </form>

        <div className="space-y-2">
          {(librariesQuery.data?.libraries ?? []).map((lib) => (
            <div
              key={lib.id}
              className="p-3 rounded-xl bg-[#08090E] border border-white/5 flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="text-sm font-bold text-white">{lib.name}</div>
                <div className="text-xs font-mono text-zinc-400 truncate">{lib.path}</div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleScanLibrary(lib.id)}
                  className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-semibold flex items-center gap-1"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Scan</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteLibrary(lib.id)}
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-red-400"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-4">
          <div className="flex items-center gap-2 text-sm font-black">
            <Sliders className="w-4 h-4 text-[#F472B6]" />
            <span>Karaoke Defaults</span>
          </div>
          <div className="space-y-3">
            <div>
              <label className="block text-xs text-zinc-400 mb-1">Default Audio Stem</label>
              <select
                value={karaokeDefaults?.audioMode ?? 'instrumental'}
                onChange={(e) =>
                  setKaraokeDefaults((c) => ({ ...c, audioMode: e.target.value as 'instrumental' | 'original' }))
                }
                className="w-full bg-[#08090E] border border-white/15 rounded-xl px-3 py-2 text-sm text-white"
              >
                <option value="instrumental">Instrumental (Karaoke Mode)</option>
                <option value="original">Original Audio</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-zinc-400 mb-1">Default Lyrics Format</label>
              <select
                value={karaokeDefaults?.lyricsMode ?? 'elrc'}
                onChange={(e) => setKaraokeDefaults((c) => ({ ...c, lyricsMode: e.target.value as 'elrc' | 'lrc' }))}
                className="w-full bg-[#08090E] border border-white/15 rounded-xl px-3 py-2 text-sm text-white"
              >
                <option value="elrc">Word-by-Word eLRC (fallback LRC)</option>
                <option value="lrc">Standard Line LRC</option>
              </select>
            </div>
          </div>
        </div>

        <div className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-4">
          <div className="flex items-center gap-2 text-sm font-black">
            <Music className="w-4 h-4 text-[#F472B6]" />
            <span>Background Stage Music</span>
          </div>
          <label className="flex items-center justify-between text-sm">
            <span>Enable Idle Background Music</span>
            <input
              type="checkbox"
              checked={bgm?.enabled ?? false}
              onChange={(e) => setBgm((c) => ({ ...c, enabled: e.target.checked }))}
              className="accent-[#F472B6]"
            />
          </label>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Volume ({bgm?.volume ?? 25}%)</label>
            <input
              type="range"
              min={0}
              max={100}
              value={bgm?.volume ?? 25}
              onChange={(e) => setBgm((c) => ({ ...c, volume: parseInt(e.target.value, 10) }))}
              className="w-full accent-[#F472B6]"
            />
          </div>
        </div>
      </section>

      <section className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-black">TV Stage Lyrics Appearance</h2>
          <label className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold flex items-center gap-1.5 cursor-pointer">
            <Upload className="w-3.5 h-3.5 text-[#F472B6]" />
            <span>Upload Font (.ttf/.woff2)</span>
            <input
              type="file"
              accept=".ttf,.otf,.woff,.woff2"
              className="hidden"
              onChange={(e) => handleFontUpload(e.target.files?.[0])}
            />
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Highlight Size ({lyricsSettings?.highlighted?.size ?? 32}px)</label>
            <input
              type="range"
              min={24}
              max={84}
              value={lyricsSettings?.highlighted?.size ?? 32}
              onChange={(e) =>
                setLyricsSettings((c) => ({
                  ...c,
                  highlighted: { ...(c?.highlighted ?? {}), size: parseInt(e.target.value, 10) },
                }))
              }
              className="w-full accent-[#F472B6]"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Highlight Color</label>
            <input
              type="color"
              value={lyricsSettings?.highlighted?.color ?? '#F472B6'}
              onChange={(e) =>
                setLyricsSettings((c) => ({
                  ...c,
                  highlighted: { ...(c?.highlighted ?? {}), color: e.target.value },
                }))
              }
              className="w-full h-9 rounded-lg bg-[#08090E] border border-white/15"
            />
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Visible Lines</label>
            <select
              value={lyricsSettings?.visibleLines ?? 2}
              onChange={(e) => {
                const count = parseInt(e.target.value, 10);
                setLyricsSettings((c) => ({
                  ...c,
                  visibleLines: count,
                  lrcVisibleLines: count,
                  elrcVisibleLines: count,
                }));
              }}
              className="w-full bg-[#08090E] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            >
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n} Section{n > 1 ? 's' : ''}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Font Family</label>
            <select
              value={lyricsSettings?.customFontName || lyricsSettings?.highlighted?.font || 'ltkaraoke'}
              onChange={(e) => {
                const val = e.target.value;
                const isCustom = (fontsQuery.data?.fonts ?? []).some((f) => f.family === val);
                setLyricsSettings((c) => ({
                  ...c,
                  customFontName: isCustom ? val : null,
                  highlighted: { ...(c?.highlighted ?? {}), font: isCustom ? 'custom' : val },
                }));
              }}
              className="w-full bg-[#08090E] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            >
              {LYRICS_FONT_OPTIONS.filter((opt) => opt.value !== 'custom').map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
              {(fontsQuery.data?.fonts ?? []).map((f) => (
                <option key={f.filename} value={f.family}>
                  Custom: {f.family}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="h-44 rounded-2xl bg-[#08090E] border border-white/10 p-3 flex items-center justify-center overflow-hidden">
          <AutoResponsiveLyrics
            lyrics={parseLrc(PREVIEW_LRC, 'lrc')}
            focusIndex={0}
            lyricsSettings={lyricsSettings}
            isHighlighted
            sectionsCount={lyricsSettings.visibleLines}
            applyTextCase={(t, c) => applyTextCase(t, c ?? 'original')}
            getFontFamilyStyle={(f, c) => getFontFamilyStyle(f ?? 'ltkaraoke', c)}
            getAlignmentClass={(a) => getAlignmentClass((a as 'left' | 'center' | 'right') ?? 'center')}
            isPreview
          />
        </div>
      </section>

      <section className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-3">
        <div className="flex items-center gap-2 text-sm font-black">
          <Server className="w-4 h-4 text-[#F472B6]" />
          <span>System Health & Coordination</span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div className="p-3 rounded-xl bg-[#08090E] border border-white/5">
            <div className="text-zinc-400">Mode</div>
            <div className="font-bold text-white mt-0.5 uppercase">{healthQuery.data?.mode ?? 'loading'}</div>
          </div>
          <div className="p-3 rounded-xl bg-[#08090E] border border-white/5">
            <div className="text-zinc-400">Database</div>
            <div className="font-bold text-emerald-400 mt-0.5">
              {healthQuery.data?.dependencies.database.ok ? 'Healthy' : 'Degraded'}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#08090E] border border-white/5">
            <div className="text-zinc-400">Coordination</div>
            <div className="font-bold text-white mt-0.5">{healthQuery.data?.dependencies.redis.mode ?? '—'}</div>
          </div>
          <div className="p-3 rounded-xl bg-[#08090E] border border-white/5">
            <div className="text-zinc-400">Audio Engine</div>
            <div className="font-bold text-white mt-0.5">
              {healthQuery.data?.dependencies.audioEngine.status ?? '—'}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
