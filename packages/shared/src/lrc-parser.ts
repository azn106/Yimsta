import type { LyricWord } from './lyrics-progress.js';

export interface ParsedLyricLine {
  time: number;
  text: string;
  words?: LyricWord[];
}

export type LyricLine = ParsedLyricLine;

export function parseLrc(lrc: string, format: 'lrc' | 'elrc' = 'elrc'): ParsedLyricLine[] {
  if (!lrc || typeof lrc !== 'string') return [];

  const lines = lrc.split(/\r?\n/);
  const result: ParsedLyricLine[] = [];
  let offsetMs = 0;

  for (const raw of lines) {
    const trimmed = raw.trim();
    const offsetMatch = trimmed.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i);
    if (offsetMatch) {
      const val = parseInt(offsetMatch[1], 10);
      if (Number.isFinite(val)) offsetMs = val;
    }
  }

  const timeTagRegex = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  const wordRegex = /<(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?>([^<]*)/g;

  const parseTimestamp = (minStr: string, secStr: string, fracStr?: string): number => {
    const min = parseInt(minStr, 10);
    const sec = parseInt(secStr, 10);
    const ms = fracStr ? parseInt(fracStr.padEnd(3, '0').slice(0, 3), 10) : 0;
    return Math.max(0, min * 60 + sec + (ms + offsetMs) / 1000);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^\[[a-zA-Z]+:[^\]]*\]$/.test(trimmed)) continue;

    timeTagRegex.lastIndex = 0;
    const lineTimes: number[] = [];
    let match: RegExpExecArray | null;
    while ((match = timeTagRegex.exec(trimmed)) !== null) {
      lineTimes.push(parseTimestamp(match[1], match[2], match[3]));
    }

    if (lineTimes.length === 0) continue;

    const content = trimmed.replace(timeTagRegex, '').trim();
    const words: LyricWord[] = [];
    if (format === 'elrc') {
      wordRegex.lastIndex = 0;
      let wMatch: RegExpExecArray | null;
      while ((wMatch = wordRegex.exec(content)) !== null) {
        const wordText = wMatch[4].replace(timeTagRegex, '').trim();
        if (!wordText) continue;
        words.push({
          text: wordText,
          start: parseTimestamp(wMatch[1], wMatch[2], wMatch[3]),
        });
      }
    }

    const cleanText = content
      .replace(/<\d{1,3}:\d{2}(?:\.\d{1,3})?>/g, '')
      .replace(timeTagRegex, '')
      .trim();

    if (format === 'elrc' && words.length > 0) {
      result.push({
        time: lineTimes[0],
        text: words.map((w) => w.text).join(' '),
        words,
      });
    } else if (cleanText) {
      for (const time of lineTimes) {
        result.push({
          time,
          text: cleanText,
        });
      }
    }
  }

  return result.sort((a, b) => a.time - b.time);
}

export function isLrcContentValid(content: string): boolean {
  if (!content || typeof content !== 'string') return false;
  const parsed = parseLrc(content, 'elrc');
  const substantive = parsed.filter((line) => {
    const t = line.text.trim();
    if (!t) return false;
    return !/^(作词|作曲|编曲|lyrics by|written by|produced by|title:|artist:|album:|纯音乐|没有填词)/i.test(
      t,
    );
  });
  return substantive.length >= 3;
}
