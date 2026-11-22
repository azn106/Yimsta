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

const PREVIEW_ELRC = `[00:00.00] <00:00.00>Feel <00:00.50>the <00:01.00>rhythm <00:01.50>taking <00:02.00>over <00:02.50>tonight
[00:04.00] <00:04.00>Every <00:04.50>note <00:05.00>is <00:05.50>shining <00:06.00>brighter`;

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

  useEffect(() => {
    const usesCustom =
      lyricsSettings.highlighted.font === 'custom' || lyricsSettings.unhighlighted.font === 'custom';
    if (!usesCustom || !lyricsSettings.customFontName || lyricsSettings.customFontUrl) {
      return;
    }
    const match = (fontsQuery.data?.fonts ?? []).find(
      (font) => font.family === lyricsSettings.customFontName,
    );
    if (match) {
      setLyricsSettings((cur) => ({
        ...cur,
        customFontFileName: cur.customFontFileName ?? match.filename,
        customFontUrl: match.url,
      }));
    }
  }, [
    lyricsSettings.highlighted.font,
    lyricsSettings.unhighlighted.font,
    lyricsSettings.customFontName,
    lyricsSettings.customFontUrl,
    fontsQuery.data,
  ]);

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

  const updateLyricsStyle = (
    target: 'highlighted' | 'unhighlighted',
    patch: Partial<LyricsAppearanceSettings['highlighted']>,
  ) => {
    setLyricsSettings((current) => {
      const updated = { ...current[target], ...patch };
      const other = target === 'highlighted' ? 'unhighlighted' : 'highlighted';
      // Both layers must share typography metrics so the karaoke fill overlay
      // never changes glyph dimensions or causes the line to jump.
      const sharedTypography = {
        font: updated.font,
        size: updated.size,
        weight: updated.weight,
        letterSpacing: updated.letterSpacing,
        lineSpacing: updated.lineSpacing,
        textCase: updated.textCase,
      };
      return {
        ...current,
        [target]: updated,
        [other]: { ...current[other], ...sharedTypography },
      };
    });
  };

  const handleFontUpload = async (file: File | undefined) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('font', file);
    const res = await apiRequest<{ font: { filename: string; family: string; url: string } }>('/api/fonts', {
      method: 'POST',
      body: fd,
    });
    const now = Date.now();
    setLyricsSettings((cur) => ({
      ...cur,
      customFontName: res.font.family,
      customFontFileName: res.font.filename,
      customFontUrl: res.font.url,
      customFontUpdatedAt: now,
      highlighted: { ...cur.highlighted, font: 'custom' },
      unhighlighted: { ...cur.unhighlighted, font: 'custom' },
    }));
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

      <section className="p-5 rounded-3xl bg-[#12131D] border border-white/10 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-black">TV Stage Lyrics Appearance</h2>
            <p className="text-[11px] text-zinc-500 mt-1">Full lyrics styling, timing and layout controls. Changes preview live; save with the button above.</p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setLyricsSettings(DEFAULT_LYRICS_SETTINGS)} className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold">Reset defaults</button>
            <label className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold flex items-center gap-1.5 cursor-pointer">
              <Upload className="w-3.5 h-3.5 text-[#F472B6]" />
              <span>Upload Font</span>
              <input type="file" accept=".ttf,.otf,.woff,.woff2" className="hidden" onChange={(e) => handleFontUpload(e.target.files?.[0])} />
            </label>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {(['highlighted', 'unhighlighted'] as const).map((target) => {
            const style = lyricsSettings[target];
            const label = target === 'highlighted' ? 'Highlighted words' : 'Unhighlighted words';
            const update = (patch: Partial<typeof style>) => updateLyricsStyle(target, patch);
            return (
              <div key={target} className="rounded-2xl border border-white/10 bg-[#08090E]/60 p-4 space-y-3">
                <h3 className="text-xs font-black text-white">{label}</h3>
                <div className="grid grid-cols-2 gap-3">
                  <label className="text-[11px] text-zinc-400 space-y-1">
                    <span>Font family</span>
                    <select value={style.font === 'custom' ? (lyricsSettings.customFontName || 'custom') : style.font}
                      onChange={(e) => {
                        const selected = e.target.value;
                        const custom = (fontsQuery.data?.fonts ?? []).find((font) => font.family === selected);
                        setLyricsSettings((current) => ({
                          ...current,
                          customFontName: custom ? custom.family : selected === 'custom' ? current.customFontName : null,
                          customFontFileName: custom ? custom.filename : selected === 'custom' ? current.customFontFileName : null,
                          customFontUrl: custom ? custom.url : selected === 'custom' ? current.customFontUrl : null,
                          customFontUpdatedAt: custom ? Date.now() : selected === 'custom' ? current.customFontUpdatedAt : null,
                        }));
                        updateLyricsStyle(target, { font: custom || selected === 'custom' ? 'custom' : selected });
                      }}
                      className="w-full bg-[#12131D] border border-white/15 rounded-lg px-2 py-2 text-xs text-white">
                      {LYRICS_FONT_OPTIONS.filter((option) => option.value !== 'custom').map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                      {(fontsQuery.data?.fonts ?? []).map((font) => <option key={font.filename} value={font.family}>Custom: {font.family}</option>)}
                    </select>
                  </label>
                  <label className="text-[11px] text-zinc-400 space-y-1">
                    <span>Font weight</span>
                    <select value={style.weight} onChange={(e) => update({ weight: e.target.value })} className="w-full bg-[#12131D] border border-white/15 rounded-lg px-2 py-2 text-xs text-white">
                      {['300','400','500','600','700','800','900'].map((weight) => <option key={weight} value={weight}>{weight}</option>)}
                    </select>
                  </label>
                  <label className="text-[11px] text-zinc-400 space-y-1">
                    <span>Font size: {style.size}px</span>
                    <input type="range" min="16" max="96" value={style.size} onChange={(e) => update({ size: Number(e.target.value) })} className="w-full accent-[#F472B6]" />
                  </label>
                  <label className="text-[11px] text-zinc-400 space-y-1">
                    <span>Opacity: {Math.round((style.opacity ?? 1) * 100)}%</span>
                    <input type="range" min="10" max="100" value={Math.round((style.opacity ?? 1) * 100)} onChange={(e) => update({ opacity: Number(e.target.value) / 100 })} className="w-full accent-[#F472B6]" />
                  </label>
                  <label className="text-[11px] text-zinc-400 space-y-1">
                    <span>Letter spacing: {style.letterSpacing}px</span>
                    <input type="range" min="-4" max="12" step="0.5" value={style.letterSpacing} onChange={(e) => update({ letterSpacing: Number(e.target.value) })} className="w-full accent-[#F472B6]" />
                  </label>
                  <label className="text-[11px] text-zinc-400 space-y-1">
                    <span>Line spacing: {style.lineSpacing.toFixed(2)}</span>
                    <input type="range" min="0.8" max="2" step="0.05" value={style.lineSpacing} onChange={(e) => update({ lineSpacing: Number(e.target.value) })} className="w-full accent-[#F472B6]" />
                  </label>
                  <label className="text-[11px] text-zinc-400 space-y-1">
                    <span>Text case</span>
                    <select value={style.textCase} onChange={(e) => update({ textCase: e.target.value as typeof style.textCase })} className="w-full bg-[#12131D] border border-white/15 rounded-lg px-2 py-2 text-xs text-white">
                      <option value="original">Original</option><option value="lowercase">lowercase</option><option value="uppercase">UPPERCASE</option><option value="titlecase">Title Case</option>
                    </select>
                  </label>
                  <label className="text-[11px] text-zinc-400 space-y-1">
                    <span>Text colour</span>
                    <input type="color" value={style.color ?? (target === 'highlighted' ? '#F472B6' : '#d4d4d8')} onChange={(e) => update({ color: e.target.value })} className="w-full h-9 rounded-lg bg-[#12131D] border border-white/15" />
                  </label>
                </div>
              </div>
            );
          })}
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#08090E]/60 p-4 space-y-3">
          <h3 className="text-xs font-black text-white">Layout & timing</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <label className="text-[11px] text-zinc-400 space-y-1"><span>Horizontal alignment</span>
              <select value={lyricsSettings.alignment} onChange={(e) => setLyricsSettings((c) => ({ ...c, alignment: e.target.value as LyricsAppearanceSettings['alignment'] }))} className="w-full bg-[#12131D] border border-white/15 rounded-lg px-2 py-2 text-xs text-white">
                <option value="left">Left</option><option value="center">Centre</option><option value="right">Right</option>
              </select>
            </label>
            <label className="text-[11px] text-zinc-400 space-y-1"><span>Vertical position</span>
              <select value={lyricsSettings.verticalAlignment} onChange={(e) => setLyricsSettings((c) => ({ ...c, verticalAlignment: e.target.value as LyricsAppearanceSettings['verticalAlignment'] }))} className="w-full bg-[#12131D] border border-white/15 rounded-lg px-2 py-2 text-xs text-white">
                <option value="top">Top</option><option value="center">Centre</option><option value="bottom">Bottom</option>
              </select>
            </label>
            <label className="text-[11px] text-zinc-400 space-y-1"><span>LRC visible sections</span>
              <select value={lyricsSettings.lrcVisibleLines} onChange={(e) => setLyricsSettings((c) => ({ ...c, lrcVisibleLines: Number(e.target.value), visibleLines: Number(e.target.value) }))} className="w-full bg-[#12131D] border border-white/15 rounded-lg px-2 py-2 text-xs text-white">
                {[1,2,3,4,5].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <label className="text-[11px] text-zinc-400 space-y-1"><span>eLRC visible sections</span>
              <select value={lyricsSettings.elrcVisibleLines} onChange={(e) => setLyricsSettings((c) => ({ ...c, elrcVisibleLines: Number(e.target.value), visibleLines: Number(e.target.value) }))} className="w-full bg-[#12131D] border border-white/15 rounded-lg px-2 py-2 text-xs text-white">
                {[1,2,3,4,5].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <label className="text-[11px] text-zinc-400 space-y-1"><span>eLRC lead-in: {lyricsSettings.elrcDisplayLeadInMs ?? 1500} ms</span>
              <input type="range" min="1500" max="5000" step="100" value={lyricsSettings.elrcDisplayLeadInMs ?? 1500} onChange={(e) => setLyricsSettings((c) => ({ ...c, elrcDisplayLeadInMs: Number(e.target.value) }))} className="w-full accent-[#F472B6]" />
            </label>
          </div>
        </div>

        <div className="h-48 rounded-2xl bg-[#08090E] border border-white/10 p-3 flex items-center justify-center overflow-hidden">
          <AutoResponsiveLyrics
            lyrics={parseLrc(PREVIEW_ELRC, 'elrc')}
            focusIndex={0}
            lyricsSettings={lyricsSettings}
            isHighlighted
            sectionsCount={lyricsSettings.elrcVisibleLines ?? lyricsSettings.lrcVisibleLines}
            lyricsFormat="elrc"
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
