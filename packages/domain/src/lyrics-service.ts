import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type { LyricProviderId } from '@yimsta/contracts';
import { parseLrc } from '@yimsta/shared';
import { resolveSidecarStemPath } from './library-paths.js';

export interface RawLyricWord {
  text: string;
  startMs: number;
  durationMs: number;
}

export interface RawLyricLine {
  startMs: number;
  durationMs: number;
  words: RawLyricWord[];
  text: string;
}

export interface LyricMatchEvaluation {
  score: number;
  durationPassed: boolean;
  isValid: boolean;
  reason: string;
  titleScore: number;
  artistScore: number;
}

export interface LyricCascadeResult {
  success: boolean;
  provider?: LyricProviderId;
  format?: 'elrc' | 'lrc';
  content?: string;
  lrcContent?: string;
  elrcContent?: string;
  elrcProvider?: LyricProviderId;
  lrcProvider?: LyricProviderId;
  attempts: Array<{ provider: LyricProviderId; ok: boolean; reason: string }>;
}

export function normalizeLyricComparisonText(str: string): string {
  if (!str) return '';
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘ʻʼ`]/g, "'")
    .replace(/[“”«»]/g, '"')
    .replace(/[–—−‐]/g, '-')
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanLyricMatchTitle(title: string): string {
  const stripped = (title || '')
    .replace(
      /\s*[\(\[](?:feat\.?|ft\.?|featuring|with|remastered|remaster|radio edit|original mix|deluxe|bonus track|official|audio|video|music video|explicit|clean|anniversary|live|mono|stereo|album version|extended)[\s\S]*?[\)\]]/gi,
      '',
    )
    .replace(
      /\s*-\s*(?:feat\.?|ft\.?|featuring|with|remastered|remaster|radio edit|original mix|deluxe|bonus track|official|audio|video|music video|explicit|clean|anniversary|live|mono|stereo|album version|extended)[\s\S]*$/gi,
      '',
    )
    .trim();
  return normalizeLyricComparisonText(stripped || title);
}

export function textSimilarityRatio(a: string, b: string): number {
  const s1 = a.trim().toLowerCase();
  const s2 = b.trim().toLowerCase();
  if (s1 === s2) return 1;
  if (!s1 || !s2) return 0;
  const matrix: number[][] = Array.from({ length: s1.length + 1 }, (_, i) => [i]);
  for (let j = 0; j <= s2.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost,
      );
    }
  }
  const dist = matrix[s1.length][s2.length];
  return Math.max(0, (Math.max(s1.length, s2.length) - dist) / Math.max(s1.length, s2.length));
}

export function calculateLyricMatchScore(
  queryTitle: string,
  queryArtist: string,
  candTitle: string,
  candArtist: string,
  queryDurationSec?: number,
  candDurationSec?: number,
): LyricMatchEvaluation {
  let durationPassed = true;
  let durationPenalty = 0;
  if (
    queryDurationSec &&
    candDurationSec &&
    queryDurationSec > 0 &&
    candDurationSec > 0
  ) {
    const diff = Math.abs(queryDurationSec - candDurationSec);
    if (diff > 6.0) {
      return {
        score: 0,
        durationPassed: false,
        isValid: false,
        titleScore: 0,
        artistScore: 0,
        reason: `Duration difference ${diff.toFixed(1)}s exceeds 6.0s tolerance`,
      };
    }
    if (diff > 3.0) durationPenalty = (diff - 3.0) * 8;
  }

  const tSim = Math.max(
    textSimilarityRatio(normalizeLyricComparisonText(queryTitle), normalizeLyricComparisonText(candTitle)),
    textSimilarityRatio(cleanLyricMatchTitle(queryTitle), cleanLyricMatchTitle(candTitle)),
  );
  const aSim = textSimilarityRatio(
    normalizeLyricComparisonText(queryArtist),
    normalizeLyricComparisonText(candArtist),
  );
  const titleScore = Math.round(tSim * 100);
  const artistScore = Math.round(aSim * 100);

  if (tSim < 0.45) {
    return {
      score: 0,
      durationPassed,
      isValid: false,
      titleScore,
      artistScore,
      reason: `Title mismatch (${titleScore}% < 45%)`,
    };
  }
  if (aSim < 0.3) {
    return {
      score: Math.min(34, Math.round(titleScore * 0.5)),
      durationPassed,
      isValid: false,
      titleScore,
      artistScore,
      reason: `Artist mismatch (${artistScore}% < 30%)`,
    };
  }

  let base = titleScore * 0.6 + artistScore * 0.4 - durationPenalty;
  if (tSim >= 0.9 && aSim >= 0.8) base = Math.max(base, 90);
  const score = Math.max(0, Math.min(100, Math.round(base)));
  return {
    score,
    durationPassed,
    isValid: score >= 50,
    titleScore,
    artistScore,
    reason: `Score ${score} (title ${titleScore}%, artist ${artistScore}%)`,
  };
}

export function formatLrcTimestamp(seconds: number): string {
  const s = Math.max(0, seconds);
  const min = String(Math.floor(s / 60)).padStart(2, '0');
  const rem = (s % 60).toFixed(2).padStart(5, '0');
  return `${min}:${rem}`;
}

export function renderRawLinesToElrc(lines: RawLyricLine[], leadInMs = 500): string | null {
  if (!lines.length) return null;
  const leadInSec = Math.max(0, Math.min(5000, leadInMs)) / 1000;
  const out: string[] = [];

  for (const line of lines) {
    const tokens: string[] = [];
    let firstStartSec: number | null = null;
    for (const w of line.words) {
      const text = w.text.trim();
      if (!text) continue;
      const startSec = w.startMs / 1000;
      if (firstStartSec === null) firstStartSec = startSec;
      tokens.push(`<${formatLrcTimestamp(startSec)}>${text}`);
    }
    const baseSec = firstStartSec ?? line.startMs / 1000;
    const outer = formatLrcTimestamp(Math.max(0, baseSec - leadInSec));
    if (tokens.length > 0) out.push(`[${outer}] ${tokens.join(' ')}`);
    else if (line.text.trim()) out.push(`[${outer}] ${line.text.trim()}`);
  }
  return out.length ? out.join('\n') : null;
}

export function renderRawLinesToLrc(lines: RawLyricLine[]): string | null {
  if (!lines.length) return null;
  const out: string[] = [];
  for (const line of lines) {
    const formatted = formatLrcTimestamp(line.startMs / 1000);
    const text = (line.text || line.words.map((w) => w.text).join('')).trim();
    if (text) out.push(`[${formatted}]${text}`);
  }
  return out.length ? out.join('\n') : null;
}

export function isSubstantiveLrc(content: string): boolean {
  if (!content || typeof content !== 'string') return false;
  const parsed = parseLrc(content, 'elrc');
  if (parsed.length < 3) return false;
  const substantive = parsed.filter((l) => {
    const t = l.text.trim();
    if (!t) return false;
    return !/^(作词|作曲|编曲|lyrics by|written by|produced by|title:|artist:|album:|纯音乐|没有填词)/i.test(
      t,
    );
  });
  return substantive.length >= 3;
}

export interface LyricProviderAdapter {
  id: LyricProviderId;
  fetchLyrics(query: {
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    leadInMs?: number;
  }): Promise<{
    elrcContent?: string;
    lrcContent?: string;
    candTitle?: string;
    candArtist?: string;
    candDurationSec?: number;
  } | null>;
}

export class LrcLibProviderAdapter implements LyricProviderAdapter {
  public readonly id: LyricProviderId = 'lrclib';

  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  async fetchLyrics(query: {
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    leadInMs?: number;
  }) {
    const params = new URLSearchParams({
      track_name: query.title,
      artist_name: query.artist,
    });
    if (query.album) params.set('album_name', query.album);
    if (query.durationSec && query.durationSec > 0) {
      params.set('duration', String(query.durationSec));
    }
    const res = await this.fetchFn(`https://lrclib.net/api/get?${params.toString()}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    if (!data?.syncedLyrics) return null;
    return {
      lrcContent: String(data.syncedLyrics),
      candTitle: data.trackName ?? query.title,
      candArtist: data.artistName ?? query.artist,
      candDurationSec: typeof data.duration === 'number' ? data.duration : undefined,
    };
  }
}

export class LyricsService {
  constructor(
    private readonly providers: LyricProviderAdapter[],
    private readonly musixmatchTokenPath: string,
  ) {}

  async runProviderCascade(
    query: { title: string; artist: string; album?: string; durationSec?: number },
    order: LyricProviderId[] = ['netease', 'qqmusic', 'kugou', 'musixmatch', 'lrclib'],
    options?: {
      leadInMs?: number;
      needElrc?: boolean;
      needLrc?: boolean;
    },
  ): Promise<LyricCascadeResult> {
    const attempts: LyricCascadeResult['attempts'] = [];
    const leadInMs = Math.max(0, Math.min(5000, options?.leadInMs ?? 500));
    let needElrc = options?.needElrc !== false;
    let needLrc = options?.needLrc !== false;

    let elrcContent: string | undefined;
    let elrcProvider: LyricProviderId | undefined;
    let lrcContent: string | undefined;
    let lrcProvider: LyricProviderId | undefined;

    for (const providerId of order) {
      if (!needElrc && !needLrc) break;

      const adapter = this.providers.find((p) => p.id === providerId);
      if (!adapter) {
        attempts.push({ provider: providerId, ok: false, reason: 'Provider adapter not configured' });
        continue;
      }
      try {
        const res = await adapter.fetchLyrics({ ...query, leadInMs });
        if (!res || (!res.elrcContent && !res.lrcContent)) {
          attempts.push({ provider: providerId, ok: false, reason: 'No lyrics returned' });
          continue;
        }
        if (res.candTitle && res.candArtist) {
          const score = calculateLyricMatchScore(
            query.title,
            query.artist,
            res.candTitle,
            res.candArtist,
            query.durationSec,
            res.candDurationSec,
          );
          if (!score.isValid) {
            attempts.push({ provider: providerId, ok: false, reason: score.reason });
            continue;
          }
        }

        let matchedAny = false;
        const rejectReasons: string[] = [];

        if (needElrc && res.elrcContent) {
          if (isSubstantiveLrc(res.elrcContent)) {
            elrcContent = res.elrcContent;
            elrcProvider = providerId;
            needElrc = false;
            matchedAny = true;
          } else {
            rejectReasons.push('eLRC insufficient timed lines (< 3)');
          }
        }

        if (needLrc && res.lrcContent) {
          if (isSubstantiveLrc(res.lrcContent)) {
            lrcContent = res.lrcContent;
            lrcProvider = providerId;
            needLrc = false;
            matchedAny = true;
          } else {
            rejectReasons.push('LRC insufficient timed lines (< 3)');
          }
        }

        if (!matchedAny) {
          const fallbackRaw = res.elrcContent || res.lrcContent;
          const fallbackReason =
            rejectReasons.join('; ') ||
            (fallbackRaw && !isSubstantiveLrc(fallbackRaw)
              ? 'Insufficient timed lines (< 3)'
              : 'Already satisfied');
          attempts.push({ provider: providerId, ok: false, reason: fallbackReason });
          continue;
        }

        attempts.push({ provider: providerId, ok: true, reason: 'Matched' });
      } catch (err) {
        attempts.push({
          provider: providerId,
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!elrcContent && !lrcContent) {
      return { success: false, attempts };
    }

    const primaryProvider = elrcProvider ?? lrcProvider;
    const primaryFormat: 'elrc' | 'lrc' = elrcContent ? 'elrc' : 'lrc';
    return {
      success: true,
      provider: primaryProvider,
      format: primaryFormat,
      content: elrcContent ?? lrcContent,
      elrcContent,
      lrcContent,
      elrcProvider,
      lrcProvider,
      attempts,
    };
  }

  async writeSidecarLyric(params: {
    audioFilePath: string;
    format: 'lrc' | 'elrc';
    content: string;
  }): Promise<string> {
    const stemPath = resolveSidecarStemPath(params.audioFilePath);
    const dir = path.dirname(stemPath);
    const base = path.basename(stemPath);
    const ext = params.format === 'elrc' ? '.elrc.lrc' : '.lrc';
    const target = `${stemPath}${ext}`;
    await fs.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${base}${ext}.tmp-${process.pid}-${Date.now()}`);
    await fs.writeFile(tmp, params.content, 'utf8');
    await fs.rename(tmp, target);
    return target;
  }

  async readCachedMusixmatchToken(): Promise<string | null> {
    if (!fsSync.existsSync(this.musixmatchTokenPath)) return null;
    try {
      const raw = (await fs.readFile(this.musixmatchTokenPath, 'utf8')).trim();
      if (!raw) return null;
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as { token?: string; expiresAt?: number };
        if (parsed.token && (!parsed.expiresAt || Date.now() < parsed.expiresAt)) {
          return parsed.token.trim();
        }
        return null;
      }
      return raw;
    } catch {
      return null;
    }
  }
}
