import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { LyricProviderId } from '@yimsta/contracts';
import {
  calculateLyricMatchScore,
  formatLrcTimestamp,
  renderRawLinesToElrc,
  renderRawLinesToLrc,
  type LyricProviderAdapter,
  type RawLyricLine,
  type RawLyricWord,
} from './lyrics-service.js';

export function isValidFineGrainedPayload(
  lines: RawLyricLine[],
  minLines = 4,
  minWords = 15,
): { valid: boolean; reason?: string } {
  if (!lines || lines.length === 0) {
    return { valid: false, reason: 'Empty fine-grained lyric payload' };
  }

  const substantiveLines = lines.filter((line) => {
    const lineText = (line.text || line.words.map((w) => w.text).join('')).trim();
    if (!lineText) return false;
    if (/^(作词|作曲|编曲|lyrics by|written by|produced by|title:|artist:|album:)/i.test(lineText)) {
      return false;
    }
    return true;
  });

  const totalWords = lines.reduce((acc, l) => acc + (l.words ? l.words.length : 0), 0);

  if (substantiveLines.length < minLines) {
    return {
      valid: false,
      reason: `Incomplete fine-grained payload: only ${substantiveLines.length} substantive lyric lines (minimum required: ${minLines})`,
    };
  }

  if (totalWords < minWords) {
    return {
      valid: false,
      reason: `Incomplete fine-grained payload: only ${totalWords} total words (minimum required: ${minWords})`,
    };
  }

  return { valid: true };
}

// ============================================================================
// NetEase Cloud Music (YRC + LRC)
// ============================================================================

const EAPI_KEY = Buffer.from('e82ckenh8dichen8', 'utf8');
const NETEASE_DEVICE_IDS = [
  'AA9955F5FE37BA7EAF48F8EF0C9966B28293CC8D6415CCD93549',
  '4E4C19859A30F966B0D5B0F778FF62C4E040523CBA92FE9898E0',
  'DA2748C6B386C789255E9F8E18B1AE923E6BD5662BD71B7C602F',
  '74783EEE7DE080C2E03013443455449BF921543FF4D988F0',
  'AC40CFEE74679F0835E14A4558AEDD24E3DB919A5366C21432C1',
  '2FEC4E6687130AB09826D74CCEBEEB23A35C996E22515379EEA4',
];

function aesEncryptEcb(data: Buffer, key: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function aesDecryptEcb(data: Buffer, key: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function eapiEncrypt(pathStr: string, params: unknown): string {
  const paramsJson = JSON.stringify(params);
  const pathBuf = Buffer.from(pathStr, 'utf8');
  const paramsBuf = Buffer.from(paramsJson, 'utf8');
  const signSrc = Buffer.concat([
    Buffer.from('nobody', 'utf8'),
    pathBuf,
    Buffer.from('use', 'utf8'),
    paramsBuf,
    Buffer.from('md5forencrypt', 'utf8'),
  ]);
  const sign = crypto.createHash('md5').update(signSrc).digest('hex');
  const aesSrc = Buffer.concat([
    pathBuf,
    Buffer.from('-36cd479b6b5-', 'utf8'),
    paramsBuf,
    Buffer.from('-36cd479b6b5-', 'utf8'),
    Buffer.from(sign, 'utf8'),
  ]);
  const encrypted = aesEncryptEcb(aesSrc, EAPI_KEY);
  return 'params=' + encrypted.toString('hex').toUpperCase();
}

export function eapiDecrypt(cipherBuf: Buffer): any {
  if (!cipherBuf || cipherBuf.length === 0) return null;
  const firstChar = cipherBuf[0];
  if (firstChar === 0x7b || firstChar === 0x5b) {
    try {
      return JSON.parse(cipherBuf.toString('utf8'));
    } catch {
      // fall through
    }
  }
  try {
    const decrypted = aesDecryptEcb(cipherBuf, EAPI_KEY);
    return JSON.parse(decrypted.toString('utf8'));
  } catch {
    try {
      return JSON.parse(cipherBuf.toString('utf8'));
    } catch {
      return null;
    }
  }
}

export function parseYrc(yrcText: string): RawLyricLine[] {
  if (!yrcText || typeof yrcText !== 'string') return [];

  const rawLines = yrcText.split('\n');
  const parsedLines: RawLyricLine[] = [];
  const lineRegex = /^\[(\d+),(\d+)\](.*)$/;
  const wordRegex = /\((\d+),(\d+),\d+\)([^(]*)/g;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) continue;

    const match = trimmed.match(lineRegex);
    if (!match) continue;

    const lineStartMs = parseInt(match[1], 10);
    const lineDurationMs = parseInt(match[2], 10);
    const content = match[3];

    const words: RawLyricWord[] = [];
    let wMatch: RegExpExecArray | null;
    wordRegex.lastIndex = 0;

    while ((wMatch = wordRegex.exec(content)) !== null) {
      const wStartMs = parseInt(wMatch[1], 10);
      const wDurMs = parseInt(wMatch[2], 10);
      const wText = wMatch[3];
      if (wText) {
        words.push({
          startMs: wStartMs,
          durationMs: wDurMs,
          text: wText,
        });
      }
    }

    const lineText = words.map((w) => w.text).join('').trim() || content.trim();
    parsedLines.push({
      startMs: lineStartMs,
      durationMs: lineDurationMs,
      words,
      text: lineText,
    });
  }

  return parsedLines;
}

export function formatNeteaseLrc(raw: string): string {
  if (!raw) return '';
  const lines = raw.split('\n');
  const res: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('{') && trimmed.includes('"t":')) {
      try {
        const obj = JSON.parse(trimmed);
        const tMs = typeof obj.t === 'number' ? obj.t : 0;
        const text = (obj.c || []).map((x: any) => x.tx || '').join('');
        res.push(`[${formatLrcTimestamp(tMs / 1000)}]${text}`);
        continue;
      } catch {
        // fallback to trimmed
      }
    }

    res.push(trimmed);
  }

  return res.join('\n');
}

export class NetEaseProviderAdapter implements LyricProviderAdapter {
  public readonly id: LyricProviderId = 'netease';

  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  async fetchLyrics(query: {
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    leadInMs?: number;
  }) {
    const deviceId = NETEASE_DEVICE_IDS[Math.floor(Math.random() * NETEASE_DEVICE_IDS.length)];
    const header = JSON.stringify({
      os: 'pc',
      appver: '3.1.3.203419',
      deviceId,
      requestId: 0,
      osver: 'Microsoft-Windows-10--build-22000-64bit',
    });

    const sanitizedArtist = query.artist.replace(/;/g, ' ').replace(/\s+/g, ' ').trim();
    const sanitizedTitle = query.title
      .replace(/\s*[\(\[](?:feat\.?|ft\.?|featuring|with)[\s\S]*?[\)\]]/gi, '')
      .trim();
    const keyword = `${sanitizedArtist} ${sanitizedTitle}`.trim() || `${query.artist} ${query.title}`.trim();

    const searchBody = eapiEncrypt('/api/search/song/list/page', {
      keyword,
      scene: 'NORMAL',
      needCorrect: 'true',
      limit: '8',
      offset: '0',
      e_r: true,
      header,
    });

    const searchRes = await this.fetchFn('https://interface.music.163.com/eapi/search/song/list/page', {
      method: 'POST',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.3.203419',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `os=pc; deviceId=${deviceId}; appver=3.1.3.203419`,
      },
      body: searchBody,
      signal: AbortSignal.timeout(8000),
    });

    if (!searchRes.ok) return null;
    const searchData = eapiDecrypt(Buffer.from(await searchRes.arrayBuffer()));
    const resources = searchData?.data?.resources || [];
    if (!resources.length) return null;

    const candidates: Array<{
      id: number;
      name: string;
      artists: string;
      durationSec: number;
      score: number;
    }> = [];

    for (const res of resources) {
      const song = res?.baseInfo?.simpleSongData;
      if (!song?.id) continue;
      const candTitle = String(song.name || '');
      const candArtist = Array.isArray(song.ar) ? song.ar.map((a: any) => a.name).join(', ') : '';
      const candDurationSec = (song.dt || 0) / 1000;
      const match = calculateLyricMatchScore(
        query.title,
        query.artist,
        candTitle,
        candArtist,
        query.durationSec,
        candDurationSec || undefined,
      );
      if (match.durationPassed && match.isValid && match.score >= 50) {
        candidates.push({
          id: song.id,
          name: candTitle,
          artists: candArtist,
          durationSec: candDurationSec,
          score: match.score,
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    let fallbackLrc: {
      lrcContent: string;
      candTitle: string;
      candArtist: string;
      candDurationSec?: number;
    } | null = null;

    for (const cand of candidates.slice(0, 3)) {
      const lyricBody = eapiEncrypt('/api/song/lyric/v1', {
        id: cand.id,
        lv: -1,
        tv: -1,
        rv: -1,
        yv: -1,
        e_r: true,
        header,
      });

      const lyricRes = await this.fetchFn('https://interface.music.163.com/eapi/song/lyric/v1', {
        method: 'POST',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.3.203419',
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `os=pc; deviceId=${deviceId}; appver=3.1.3.203419`,
        },
        body: lyricBody,
        signal: AbortSignal.timeout(8000),
      });

      if (!lyricRes.ok) continue;
      const lyricData = eapiDecrypt(Buffer.from(await lyricRes.arrayBuffer()));

      const rawYrc = lyricData?.yrc?.lyric;
      if (rawYrc && typeof rawYrc === 'string' && rawYrc.includes('[')) {
        const lines = parseYrc(rawYrc);
        if (isValidFineGrainedPayload(lines).valid) {
          const elrcContent = renderRawLinesToElrc(lines, query.leadInMs ?? 500) ?? undefined;
          const lrcContent =
            renderRawLinesToLrc(lines) ??
            (typeof lyricData?.lrc?.lyric === 'string'
              ? formatNeteaseLrc(lyricData.lrc.lyric)
              : undefined);
          return {
            elrcContent,
            lrcContent: lrcContent || undefined,
            candTitle: cand.name,
            candArtist: cand.artists,
            candDurationSec: cand.durationSec || undefined,
          };
        }
      }

      if (!fallbackLrc && typeof lyricData?.lrc?.lyric === 'string') {
        const lrcText = formatNeteaseLrc(lyricData.lrc.lyric.trim());
        const validLines = lrcText.split('\n').filter((l) => {
          const content = l.replace(/^\[\d+:\d+(?:\.\d+)?\]/, '').trim();
          return (
            content.length > 0 &&
            !content.startsWith('作词') &&
            !content.startsWith('作曲') &&
            !content.startsWith('编曲') &&
            !content.includes('纯音乐') &&
            !content.includes('没有填词')
          );
        });
        if (validLines.length >= 3) {
          fallbackLrc = {
            lrcContent: lrcText,
            candTitle: cand.name,
            candArtist: cand.artists,
            candDurationSec: cand.durationSec || undefined,
          };
        }
      }
    }

    return fallbackLrc;
  }
}

// ============================================================================
// QQ Music (QRC)
// ============================================================================

const QRC_KEY = Buffer.from('!@#)(*$%123ZXC!@!@#)(NHL', 'utf8');
const DES_ENCRYPT = 1;
const DES_DECRYPT = 0;

const SBOX = [
  [
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
  ],
  [
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
  ],
  [
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
  ],
  [
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
  ],
  [
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
  ],
  [
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
  ],
  [
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
  ],
  [
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
  ],
];

function bitnum(a: Buffer | Uint8Array, b: number, c: number): number {
  const byteIdx = Math.floor(b / 32) * 4 + 3 - Math.floor((b % 32) / 8);
  return (((a[byteIdx] >> (7 - (b % 8))) & 1) << c) >>> 0;
}
function bitnumIntr(a: number, b: number, c: number): number {
  return (((a >>> (31 - b)) & 1) << c) >>> 0;
}
function bitnumIntl(a: number, b: number, c: number): number {
  return ((((a << b) >>> 0) & 0x80000000) >>> c) >>> 0;
}
function sboxBit(a: number): number {
  return ((a & 32) | ((a & 31) >> 1) | ((a & 1) << 4)) >>> 0;
}

function initialPermutation(input: Buffer | Uint8Array): [number, number] {
  const s0 =
    bitnum(input, 57, 31) | bitnum(input, 49, 30) | bitnum(input, 41, 29) | bitnum(input, 33, 28) |
    bitnum(input, 25, 27) | bitnum(input, 17, 26) | bitnum(input, 9, 25) | bitnum(input, 1, 24) |
    bitnum(input, 59, 23) | bitnum(input, 51, 22) | bitnum(input, 43, 21) | bitnum(input, 35, 20) |
    bitnum(input, 27, 19) | bitnum(input, 19, 18) | bitnum(input, 11, 17) | bitnum(input, 3, 16) |
    bitnum(input, 61, 15) | bitnum(input, 53, 14) | bitnum(input, 45, 13) | bitnum(input, 37, 12) |
    bitnum(input, 29, 11) | bitnum(input, 21, 10) | bitnum(input, 13, 9) | bitnum(input, 5, 8) |
    bitnum(input, 63, 7) | bitnum(input, 55, 6) | bitnum(input, 47, 5) | bitnum(input, 39, 4) |
    bitnum(input, 31, 3) | bitnum(input, 23, 2) | bitnum(input, 15, 1) | bitnum(input, 7, 0);

  const s1 =
    bitnum(input, 56, 31) | bitnum(input, 48, 30) | bitnum(input, 40, 29) | bitnum(input, 32, 28) |
    bitnum(input, 24, 27) | bitnum(input, 16, 26) | bitnum(input, 8, 25) | bitnum(input, 0, 24) |
    bitnum(input, 58, 23) | bitnum(input, 50, 22) | bitnum(input, 42, 21) | bitnum(input, 34, 20) |
    bitnum(input, 26, 19) | bitnum(input, 18, 18) | bitnum(input, 10, 17) | bitnum(input, 2, 16) |
    bitnum(input, 60, 15) | bitnum(input, 52, 14) | bitnum(input, 44, 13) | bitnum(input, 36, 12) |
    bitnum(input, 28, 11) | bitnum(input, 20, 10) | bitnum(input, 12, 9) | bitnum(input, 4, 8) |
    bitnum(input, 62, 7) | bitnum(input, 54, 6) | bitnum(input, 46, 5) | bitnum(input, 38, 4) |
    bitnum(input, 30, 3) | bitnum(input, 22, 2) | bitnum(input, 14, 1) | bitnum(input, 6, 0);

  return [s0 >>> 0, s1 >>> 0];
}

function inversePermutation(s0: number, s1: number): Buffer {
  const data = Buffer.alloc(8);
  data[3] = (bitnumIntr(s1, 7, 7) | bitnumIntr(s0, 7, 6) | bitnumIntr(s1, 15, 5) |
    bitnumIntr(s0, 15, 4) | bitnumIntr(s1, 23, 3) | bitnumIntr(s0, 23, 2) |
    bitnumIntr(s1, 31, 1) | bitnumIntr(s0, 31, 0)) >>> 0;
  data[2] = (bitnumIntr(s1, 6, 7) | bitnumIntr(s0, 6, 6) | bitnumIntr(s1, 14, 5) |
    bitnumIntr(s0, 14, 4) | bitnumIntr(s1, 22, 3) | bitnumIntr(s0, 22, 2) |
    bitnumIntr(s1, 30, 1) | bitnumIntr(s0, 30, 0)) >>> 0;
  data[1] = (bitnumIntr(s1, 5, 7) | bitnumIntr(s0, 5, 6) | bitnumIntr(s1, 13, 5) |
    bitnumIntr(s0, 13, 4) | bitnumIntr(s1, 21, 3) | bitnumIntr(s0, 21, 2) |
    bitnumIntr(s1, 29, 1) | bitnumIntr(s0, 29, 0)) >>> 0;
  data[0] = (bitnumIntr(s1, 4, 7) | bitnumIntr(s0, 4, 6) | bitnumIntr(s1, 12, 5) |
    bitnumIntr(s0, 12, 4) | bitnumIntr(s1, 20, 3) | bitnumIntr(s0, 20, 2) |
    bitnumIntr(s1, 28, 1) | bitnumIntr(s0, 28, 0)) >>> 0;
  data[7] = (bitnumIntr(s1, 3, 7) | bitnumIntr(s0, 3, 6) | bitnumIntr(s1, 11, 5) |
    bitnumIntr(s0, 11, 4) | bitnumIntr(s1, 19, 3) | bitnumIntr(s0, 19, 2) |
    bitnumIntr(s1, 27, 1) | bitnumIntr(s0, 27, 0)) >>> 0;
  data[6] = (bitnumIntr(s1, 2, 7) | bitnumIntr(s0, 2, 6) | bitnumIntr(s1, 10, 5) |
    bitnumIntr(s0, 10, 4) | bitnumIntr(s1, 18, 3) | bitnumIntr(s0, 18, 2) |
    bitnumIntr(s1, 26, 1) | bitnumIntr(s0, 26, 0)) >>> 0;
  data[5] = (bitnumIntr(s1, 1, 7) | bitnumIntr(s0, 1, 6) | bitnumIntr(s1, 9, 5) |
    bitnumIntr(s0, 9, 4) | bitnumIntr(s1, 17, 3) | bitnumIntr(s0, 17, 2) |
    bitnumIntr(s1, 25, 1) | bitnumIntr(s0, 25, 0)) >>> 0;
  data[4] = (bitnumIntr(s1, 0, 7) | bitnumIntr(s0, 0, 6) | bitnumIntr(s1, 8, 5) |
    bitnumIntr(s0, 8, 4) | bitnumIntr(s1, 16, 3) | bitnumIntr(s0, 16, 2) |
    bitnumIntr(s1, 24, 1) | bitnumIntr(s0, 24, 0)) >>> 0;
  return data;
}

function desF(state: number, key: number[]): number {
  const t1 = (bitnumIntl(state, 31, 0) | (((state & 0xf0000000) >>> 1) >>> 0) | bitnumIntl(state, 4, 5) |
    bitnumIntl(state, 3, 6) | (((state & 0x0f000000) >>> 3) >>> 0) | bitnumIntl(state, 8, 11) |
    bitnumIntl(state, 7, 12) | (((state & 0x00f00000) >>> 5) >>> 0) | bitnumIntl(state, 12, 17) |
    bitnumIntl(state, 11, 18) | (((state & 0x000f0000) >>> 7) >>> 0) | bitnumIntl(state, 16, 23)) >>> 0;

  const t2 = (bitnumIntl(state, 15, 0) | (((state & 0x0000f000) << 15) >>> 0) | bitnumIntl(state, 20, 5) |
    bitnumIntl(state, 19, 6) | (((state & 0x00000f00) << 13) >>> 0) | bitnumIntl(state, 24, 11) |
    bitnumIntl(state, 23, 12) | (((state & 0x000000f0) << 11) >>> 0) | bitnumIntl(state, 28, 17) |
    bitnumIntl(state, 27, 18) | (((state & 0x0000000f) << 9) >>> 0) | bitnumIntl(state, 0, 23)) >>> 0;

  const lrgstate = [
    (t1 >>> 24) & 0xff,
    (t1 >>> 16) & 0xff,
    (t1 >>> 8) & 0xff,
    (t2 >>> 24) & 0xff,
    (t2 >>> 16) & 0xff,
    (t2 >>> 8) & 0xff,
  ];
  for (let i = 0; i < 6; i++) lrgstate[i] ^= key[i];

  const st = (
    ((SBOX[0][sboxBit(lrgstate[0] >> 2)] << 28) >>> 0) |
    ((SBOX[1][sboxBit(((lrgstate[0] & 0x03) << 4) | (lrgstate[1] >> 4))] << 24) >>> 0) |
    ((SBOX[2][sboxBit(((lrgstate[1] & 0x0f) << 2) | (lrgstate[2] >> 6))] << 20) >>> 0) |
    ((SBOX[3][sboxBit(lrgstate[2] & 0x3f)] << 16) >>> 0) |
    ((SBOX[4][sboxBit(lrgstate[3] >> 2)] << 12) >>> 0) |
    ((SBOX[5][sboxBit(((lrgstate[3] & 0x03) << 4) | (lrgstate[4] >> 4))] << 8) >>> 0) |
    ((SBOX[6][sboxBit(((lrgstate[4] & 0x0f) << 2) | (lrgstate[5] >> 6))] << 4) >>> 0) |
    SBOX[7][sboxBit(lrgstate[5] & 0x3f)]
  ) >>> 0;

  return (
    bitnumIntl(st, 15, 0) | bitnumIntl(st, 6, 1) | bitnumIntl(st, 19, 2) |
    bitnumIntl(st, 20, 3) | bitnumIntl(st, 28, 4) | bitnumIntl(st, 11, 5) |
    bitnumIntl(st, 27, 6) | bitnumIntl(st, 16, 7) | bitnumIntl(st, 0, 8) |
    bitnumIntl(st, 14, 9) | bitnumIntl(st, 22, 10) | bitnumIntl(st, 25, 11) |
    bitnumIntl(st, 4, 12) | bitnumIntl(st, 17, 13) | bitnumIntl(st, 30, 14) |
    bitnumIntl(st, 9, 15) | bitnumIntl(st, 1, 16) | bitnumIntl(st, 7, 17) |
    bitnumIntl(st, 23, 18) | bitnumIntl(st, 13, 19) | bitnumIntl(st, 31, 20) |
    bitnumIntl(st, 26, 21) | bitnumIntl(st, 2, 22) | bitnumIntl(st, 8, 23) |
    bitnumIntl(st, 18, 24) | bitnumIntl(st, 12, 25) | bitnumIntl(st, 29, 26) |
    bitnumIntl(st, 5, 27) | bitnumIntl(st, 21, 28) | bitnumIntl(st, 10, 29) |
    bitnumIntl(st, 3, 30) | bitnumIntl(st, 24, 31)
  ) >>> 0;
}

function desCrypt(input: Buffer | Uint8Array, keyRounds: number[][]): Buffer {
  let [s0, s1] = initialPermutation(input);
  for (let idx = 0; idx < 15; idx++) {
    const prevS1 = s1;
    s1 = (desF(s1, keyRounds[idx]) ^ s0) >>> 0;
    s0 = prevS1;
  }
  s0 = (desF(s1, keyRounds[15]) ^ s0) >>> 0;
  return inversePermutation(s0, s1);
}

const KEY_RND_SHIFT = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const KEY_PERM_C = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35];
const KEY_PERM_D = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3];
const KEY_COMPRESSION = [
  13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36,
  46, 54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31,
];

function keySchedule(key: Buffer, mode: number): number[][] {
  const schedule: number[][] = Array.from({ length: 16 }, () => new Array(6).fill(0));
  let c = 0;
  for (let i = 0; i < 28; i++) c = (c + bitnum(key, KEY_PERM_C[i], 31 - i)) >>> 0;
  let d = 0;
  for (let i = 0; i < 28; i++) d = (d + bitnum(key, KEY_PERM_D[i], 31 - i)) >>> 0;

  for (let i = 0; i < 16; i++) {
    const shift = KEY_RND_SHIFT[i];
    c = (((c << shift) | (c >>> (28 - shift))) & 0xfffffff0) >>> 0;
    d = (((d << shift) | (d >>> (28 - shift))) & 0xfffffff0) >>> 0;

    const togen = mode === DES_DECRYPT ? 15 - i : i;
    for (let j = 0; j < 6; j++) schedule[togen][j] = 0;
    for (let j = 0; j < 24; j++) {
      schedule[togen][Math.floor(j / 8)] |= bitnumIntr(c, KEY_COMPRESSION[j], 7 - (j % 8));
    }
    for (let j = 24; j < 48; j++) {
      schedule[togen][Math.floor(j / 8)] |= bitnumIntr(d, KEY_COMPRESSION[j] - 27, 7 - (j % 8));
    }
  }
  return schedule;
}

function tripleDesKeySetup(key: Buffer, mode: number): number[][][] {
  if (mode === DES_ENCRYPT) {
    return [
      keySchedule(key.subarray(0, 8), DES_ENCRYPT),
      keySchedule(key.subarray(8, 16), DES_DECRYPT),
      keySchedule(key.subarray(16, 24), DES_ENCRYPT),
    ];
  }
  return [
    keySchedule(key.subarray(16, 24), DES_DECRYPT),
    keySchedule(key.subarray(8, 16), DES_ENCRYPT),
    keySchedule(key.subarray(0, 8), DES_DECRYPT),
  ];
}

export function qrcEncrypt(plainText: string): string {
  const compressed = zlib.deflateSync(Buffer.from(plainText, 'utf8'));
  const padLen = (8 - (compressed.length % 8)) % 8;
  const padded = Buffer.concat([compressed, Buffer.alloc(padLen, 0)]);
  const schedule = tripleDesKeySetup(QRC_KEY, DES_ENCRYPT);
  const out: Buffer[] = [];
  for (let i = 0; i < padded.length; i += 8) {
    let cur: Buffer = Buffer.from(padded.subarray(i, i + 8));
    for (let r = 0; r < 3; r++) {
      cur = desCrypt(cur, schedule[r]);
    }
    out.push(cur);
  }
  return Buffer.concat(out).toString('hex').toUpperCase();
}

export function qrcDecrypt(encryptedHexOrBuffer: string | Buffer): string {
  const buf =
    typeof encryptedHexOrBuffer === 'string'
      ? Buffer.from(encryptedHexOrBuffer, 'hex')
      : encryptedHexOrBuffer;
  const schedule = tripleDesKeySetup(QRC_KEY, DES_DECRYPT);
  const decryptedBlocks: Buffer[] = [];

  for (let i = 0; i < buf.length; i += 8) {
    const block = buf.subarray(i, i + 8);
    if (block.length === 8) {
      let cur: Buffer = Buffer.from(block);
      for (let r = 0; r < 3; r++) cur = desCrypt(cur, schedule[r]);
      decryptedBlocks.push(cur);
    }
  }

  const decrypted = Buffer.concat(decryptedBlocks);
  return zlib.inflateSync(decrypted).toString('utf8');
}

export function parseQrc(qrcText: string): RawLyricLine[] {
  if (!qrcText || typeof qrcText !== 'string') return [];

  let contentText = qrcText;
  const xmlMatch = qrcText.match(/LyricContent="([^"]+)"/);
  if (xmlMatch) contentText = xmlMatch[1];

  const rawLines = contentText.split('\n');
  const parsedLines: RawLyricLine[] = [];
  const lineRegex = /^\[(\d+),(\d+)\](.*)$/;
  const wordRegex = /(?:\[\d+,\d+\])?((?:(?!\(\d+,\d+\)).)*)\((\d+),(\d+)\)/g;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^\[[a-zA-Z]+:.*\]$/.test(trimmed)) continue;

    const match = trimmed.match(lineRegex);
    if (!match) continue;

    const lineStartMs = parseInt(match[1], 10);
    const lineDurationMs = parseInt(match[2], 10);
    const content = match[3];

    const words: RawLyricWord[] = [];
    let wMatch: RegExpExecArray | null;
    wordRegex.lastIndex = 0;

    while ((wMatch = wordRegex.exec(content)) !== null) {
      const wText = wMatch[1];
      if (wText === '\r') continue;
      words.push({
        text: wText,
        startMs: parseInt(wMatch[2], 10),
        durationMs: parseInt(wMatch[3], 10),
      });
    }

    const lineText = words.map((w) => w.text).join('').trim() || content.trim();
    parsedLines.push({
      startMs: lineStartMs,
      durationMs: lineDurationMs,
      words,
      text: lineText,
    });
  }

  return parsedLines;
}

export class QQMusicProviderAdapter implements LyricProviderAdapter {
  public readonly id: LyricProviderId = 'qqmusic';
  private sessionCache: { uid: string; sid: string; userip: string } | null = null;

  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  private async getSession(): Promise<{ uid: string; sid: string; userip: string }> {
    if (this.sessionCache) return this.sessionCache;
    const comm = {
      ct: 11,
      cv: '1003006',
      v: '1003006',
      os_ver: '15',
      phonetype: '24122RKC7C',
      rom: 'Redmi/miro/miro:15/AE3A.240806.005/OS2.0.105.0.VOMCNXM:user/release-keys',
      tmeAppID: 'qqmusiclight',
      nettype: 'NETWORK_WIFI',
      udid: '0',
    };
    try {
      const sessRes = await this.fetchFn('https://u.y.qq.com/cgi-bin/musicu.fcg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          comm,
          request: {
            method: 'GetSession',
            module: 'music.getSession.session',
            param: { caller: 0, uid: '0', vkey: 0 },
          },
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (sessRes.ok) {
        const data = (await sessRes.json()) as any;
        const s = data?.request?.data?.session;
        if (s) {
          this.sessionCache = { uid: s.uid || '0', sid: s.sid || '0', userip: s.userip || '' };
          return this.sessionCache;
        }
      }
    } catch {
      // use anonymous defaults
    }
    this.sessionCache = { uid: '0', sid: '0', userip: '' };
    return this.sessionCache;
  }

  async fetchLyrics(query: {
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    leadInMs?: number;
  }) {
    const session = await this.getSession();
    const comm = {
      ct: 11,
      cv: '1003006',
      v: '1003006',
      os_ver: '15',
      phonetype: '24122RKC7C',
      rom: 'Redmi/miro/miro:15/AE3A.240806.005/OS2.0.105.0.VOMCNXM:user/release-keys',
      tmeAppID: 'qqmusiclight',
      nettype: 'NETWORK_WIFI',
      udid: '0',
      uid: session.uid,
      sid: session.sid,
      userip: session.userip,
    };

    const searchRes = await this.fetchFn('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Referer: 'https://y.qq.com/',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        comm,
        request: {
          method: 'DoSearchForQQMusicLite',
          module: 'music.search.SearchCgiService',
          param: {
            search_id: `${Date.now()}`,
            remoteplace: 'search.android.keyboard',
            query: `${query.title} ${query.artist}`.trim(),
            search_type: 0,
            num_per_page: 8,
            page_num: 1,
            highlight: 0,
            nqc_flag: 0,
            page_id: 1,
            grp: 1,
          },
        },
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (!searchRes.ok) return null;
    const searchData = (await searchRes.json()) as any;
    const songList = searchData?.request?.data?.body?.item_song || [];
    if (!songList.length) return null;

    const candidates: Array<{
      id: number;
      mid: string;
      name: string;
      singers: string;
      durationSec: number;
      score: number;
    }> = [];

    for (const song of songList) {
      if (!song?.id || !song?.mid) continue;
      const candTitle = String(song.title || song.name || '');
      const candArtist = Array.isArray(song.singer)
        ? song.singer.map((s: any) => s.name).join(', ')
        : '';
      const candDurationSec = Number(song.interval || 0);
      const match = calculateLyricMatchScore(
        query.title,
        query.artist,
        candTitle,
        candArtist,
        query.durationSec,
        candDurationSec || undefined,
      );
      if (match.durationPassed && match.isValid && match.score >= 50) {
        candidates.push({
          id: song.id,
          mid: song.mid,
          name: candTitle,
          singers: candArtist,
          durationSec: candDurationSec,
          score: match.score,
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates.slice(0, 3)) {
      const lyricRes = await this.fetchFn('https://u.y.qq.com/cgi-bin/musicu.fcg', {
        method: 'POST',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Referer: 'https://y.qq.com/',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          comm,
          request: {
            method: 'GetPlayLyricInfo',
            module: 'music.musichallSong.PlayLyricInfo',
            param: {
              songMID: cand.mid,
              songID: cand.id,
              qrc: 1,
              qrc_t: 0,
              roma: 1,
              trans: 1,
              crypt: 1,
            },
          },
        }),
        signal: AbortSignal.timeout(8000),
      });

      if (!lyricRes.ok) continue;
      const lyricData = (await lyricRes.json()) as any;
      const lyricInfo = lyricData?.request?.data || lyricData?.playLyricInfo?.data;
      const hexLyric = lyricInfo?.lyric;
      if (!hexLyric || typeof hexLyric !== 'string' || hexLyric.length <= 16) continue;

      try {
        const decryptedQrc = qrcDecrypt(hexLyric);
        const lines = parseQrc(decryptedQrc);
        if (!isValidFineGrainedPayload(lines).valid) continue;

        return {
          elrcContent: renderRawLinesToElrc(lines, query.leadInMs ?? 500) ?? undefined,
          lrcContent: renderRawLinesToLrc(lines) ?? undefined,
          candTitle: cand.name,
          candArtist: cand.singers,
          candDurationSec: cand.durationSec || undefined,
        };
      } catch {
        continue;
      }
    }

    return null;
  }
}

// ============================================================================
// Kugou (KRC)
// ============================================================================

const KRC_KEY = Buffer.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47,
  0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
]);
const KUGOU_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';

function generateKugouSignature(params: Record<string, string | number>): string {
  const keys = Object.keys(params).sort();
  let str = '';
  for (const k of keys) str += `${k}=${params[k]}`;
  return crypto.createHash('md5').update(`${KUGOU_SALT}${str}${KUGOU_SALT}`).digest('hex');
}

export function krcEncrypt(plainText: string): Buffer {
  const compressed = zlib.deflateSync(Buffer.from(plainText, 'utf8'));
  const xorBuf = Buffer.alloc(compressed.length);
  for (let i = 0; i < compressed.length; i++) {
    xorBuf[i] = compressed[i] ^ KRC_KEY[i % KRC_KEY.length];
  }
  return Buffer.concat([Buffer.from('krc1', 'ascii'), xorBuf]);
}

export function krcDecrypt(data: Buffer): string {
  if (data.length < 4) throw new Error('KRC payload too short');
  const body = data.subarray(4);
  const xorBuf = Buffer.alloc(body.length);
  for (let i = 0; i < body.length; i++) {
    xorBuf[i] = body[i] ^ KRC_KEY[i % KRC_KEY.length];
  }
  return zlib.inflateSync(xorBuf).toString('utf8');
}

export function parseKrc(krcText: string): RawLyricLine[] {
  if (!krcText || typeof krcText !== 'string') return [];

  const rawLines = krcText.split('\n');
  const parsedLines: RawLyricLine[] = [];
  const lineRegex = /^\[(\d+),(\d+)\](.*)$/;
  const wordRegex = /<(\d+),(\d+),\d+>([^<]*)/g;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^\[[a-zA-Z]+:.*\]$/.test(trimmed)) continue;

    const match = trimmed.match(lineRegex);
    if (!match) continue;

    const lineStartMs = parseInt(match[1], 10);
    const lineDurationMs = parseInt(match[2], 10);
    const content = match[3];

    const words: RawLyricWord[] = [];
    let wMatch: RegExpExecArray | null;
    wordRegex.lastIndex = 0;

    while ((wMatch = wordRegex.exec(content)) !== null) {
      const offsetMs = parseInt(wMatch[1], 10);
      const wDurMs = parseInt(wMatch[2], 10);
      const wText = wMatch[3];
      if (wText) {
        words.push({
          text: wText,
          startMs: lineStartMs + offsetMs,
          durationMs: wDurMs,
        });
      }
    }

    const lineText = words.map((w) => w.text).join('').trim() || content.trim();
    parsedLines.push({
      startMs: lineStartMs,
      durationMs: lineDurationMs,
      words,
      text: lineText,
    });
  }

  return parsedLines;
}

export class KugouProviderAdapter implements LyricProviderAdapter {
  public readonly id: LyricProviderId = 'kugou';

  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  async fetchLyrics(query: {
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    leadInMs?: number;
  }) {
    const sanitizedArtist = query.artist.replace(/;/g, ' ').replace(/\s+/g, ' ').trim();
    const sanitizedTitle = query.title
      .replace(/\s*[\(\[](?:feat\.?|ft\.?|featuring|with)[\s\S]*?[\)\]]/gi, '')
      .trim();
    const keyword = `${sanitizedArtist} - ${sanitizedTitle}`.trim() || `${query.artist} - ${query.title}`.trim();

    let songList: any[] = [];
    try {
      const mobileUrl = `http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(keyword)}&page=1&pagesize=15`;
      const searchRes = await this.fetchFn(mobileUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (searchRes.ok) {
        const data = (await searchRes.json()) as any;
        songList = data?.data?.info || [];
      }
    } catch {
      // fall through to complexsearch
    }

    if (songList.length === 0) {
      const nowSec = Math.floor(Date.now() / 1000);
      const mid = crypto.createHash('md5').update(String(Date.now())).digest('hex');
      const searchParams: Record<string, string | number> = {
        appid: 1005,
        bitrate: 0,
        callback: '',
        clienttime: nowSec,
        clientver: 1000,
        filter: 10,
        inputtype: 0,
        iscorrection: 1,
        isfp: 0,
        keyword,
        mid,
        page: 1,
        pagesize: 10,
        platform: 'pc',
        privilege_filter: 0,
        srcappid: 2919,
        tag: 'em',
        userid: 0,
        uuid: mid,
      };
      searchParams.signature = generateKugouSignature(searchParams);
      const queryStr = Object.keys(searchParams)
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(searchParams[k]))}`)
        .join('&');
      try {
        const searchRes = await this.fetchFn(`http://complexsearch.kugou.com/v2/search/song?${queryStr}`, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          },
          signal: AbortSignal.timeout(8000),
        });
        if (searchRes.ok) {
          const data = (await searchRes.json()) as any;
          songList = data?.data?.lists || [];
        }
      } catch {
        // ignore
      }
    }

    if (!songList.length) return null;

    const candidates: Array<{
      fileHash: string;
      songName: string;
      singerName: string;
      durationSec: number;
      score: number;
    }> = [];

    for (const song of songList) {
      const hash = song.hash || song.sqhash || song['320hash'] || song.FileHash || song.HQFileHash || song.SQFileHash;
      if (!hash) continue;
      const rawSongName = String(song.songname || song.SongName || '').replace(/<\/?em>/g, '');
      const rawSingerName = String(song.singername || song.SingerName || '').replace(/<\/?em>/g, '');
      const durationSec = Number(song.duration || song.Duration || 0);
      const match = calculateLyricMatchScore(
        query.title,
        query.artist,
        rawSongName,
        rawSingerName,
        query.durationSec,
        durationSec || undefined,
      );
      if (match.durationPassed && match.isValid && match.score >= 50) {
        candidates.push({
          fileHash: String(hash),
          songName: rawSongName,
          singerName: rawSingerName,
          durationSec,
          score: match.score,
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates.slice(0, 3)) {
      const nowMs = Date.now();
      const mid = crypto.createHash('md5').update(String(nowMs)).digest('hex');
      const searchLyricParams: Record<string, string | number> = {
        album_audio_id: 0,
        appid: '3116',
        clientver: '11070',
        duration: Math.round(cand.durationSec * 1000),
        hash: cand.fileHash,
        keyword: `${cand.singerName} - ${cand.songName}`,
        lrctxt: '1',
        man: 'no',
        ver: '1',
      };
      searchLyricParams.signature = generateKugouSignature(searchLyricParams);
      const queryStr = Object.keys(searchLyricParams)
        .map((k) => `${k}=${encodeURIComponent(String(searchLyricParams[k]))}`)
        .join('&');

      const lyricSearchRes = await this.fetchFn(`https://lyrics.kugou.com/v1/search?${queryStr}`, {
        headers: {
          'User-Agent': 'Android14-1070-11070-201-0-Lyric-wifi',
          'KG-Rec': '1',
          'KG-RC': '1',
          'KG-CLIENTTIMEMS': String(nowMs),
          mid,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!lyricSearchRes.ok) continue;

      const lyricSearchData = (await lyricSearchRes.json()) as any;
      const firstCandidate = lyricSearchData?.candidates?.[0];
      if (!firstCandidate) continue;

      const dlParams: Record<string, string | number> = {
        accesskey: firstCandidate.accesskey,
        appid: '3116',
        charset: 'utf8',
        client: 'mobi',
        clientver: '11070',
        fmt: 'krc',
        id: firstCandidate.id,
        ver: '1',
      };
      dlParams.signature = generateKugouSignature(dlParams);
      const dlQuery = Object.keys(dlParams)
        .map((k) => `${k}=${encodeURIComponent(String(dlParams[k]))}`)
        .join('&');

      const downloadRes = await this.fetchFn(`http://lyrics.kugou.com/download?${dlQuery}`, {
        headers: {
          'User-Agent': 'Android14-1070-11070-201-0-Lyric-wifi',
          'KG-Rec': '1',
          'KG-RC': '1',
          'KG-CLIENTTIMEMS': String(Date.now()),
          mid,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!downloadRes.ok) continue;

      const downloadData = (await downloadRes.json()) as any;
      const b64Content = downloadData?.content;
      if (!b64Content || typeof b64Content !== 'string') continue;

      try {
        const decryptedKrc = krcDecrypt(Buffer.from(b64Content, 'base64'));
        const lines = parseKrc(decryptedKrc);
        if (!isValidFineGrainedPayload(lines).valid) continue;

        return {
          elrcContent: renderRawLinesToElrc(lines, query.leadInMs ?? 500) ?? undefined,
          lrcContent: renderRawLinesToLrc(lines) ?? undefined,
          candTitle: cand.songName,
          candArtist: cand.singerName,
          candDurationSec: cand.durationSec || undefined,
        };
      } catch {
        continue;
      }
    }

    return null;
  }
}

// ============================================================================
// Musixmatch (Richsync eLRC + Subtitle LRC)
// ============================================================================

const MUSIXMATCH_HMAC_SECRET = 'IEJ5E8XFaHQvIQNfs7IC';
const MUSIXMATCH_BASE_URL = 'https://apic-desktop.musixmatch.com/ws/1.1';
const MUSIXMATCH_APP_ID = 'web-desktop-app-v1.0';

export interface MusixmatchRichsyncChunk {
  c?: string;
  o?: number;
}

export interface MusixmatchRichsyncLine {
  ts: number;
  te: number;
  l?: MusixmatchRichsyncChunk[];
  x?: string;
}

export function signMusixmatchRequest(
  url: string,
  params: Record<string, string | number | boolean | undefined>,
  timestampSec = Math.floor(Date.now() / 1000),
): string {
  const fullParams: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) fullParams[k] = String(v);
  }
  fullParams.timestamp = String(timestampSec);

  const queryStr = Object.keys(fullParams)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(fullParams[k])}`)
    .join('&');
  const fullUrl = `${url}?${queryStr}`;
  const signature = crypto
    .createHmac('sha256', MUSIXMATCH_HMAC_SECRET)
    .update(fullUrl)
    .digest('base64url');
  return `${fullUrl}&signature=${encodeURIComponent(signature)}&signature_protocol=sha256`;
}

export function renderRichsyncToElrc(
  lines: MusixmatchRichsyncLine[],
  leadInMs = 500,
): string | null {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const safeLeadInMs = Math.max(0, Math.min(5000, Number.isFinite(leadInMs) ? leadInMs : 500));
  const safeLeadInSec = safeLeadInMs / 1000;
  const outputLines: string[] = [];

  for (const line of lines) {
    const lineTs = Number(line.ts) || 0;
    const wordTokens: string[] = [];
    let firstWordTs: number | null = null;
    let currentWord = '';
    let currentWordOffset: number | null = null;

    if (Array.isArray(line.l) && line.l.length > 0) {
      for (const chunk of line.l) {
        const text = chunk.c || '';
        const offset = Number(chunk.o) || 0;
        if (text.trim() === '') {
          if (currentWord) {
            const wordTs = lineTs + (currentWordOffset ?? 0);
            if (firstWordTs === null) firstWordTs = wordTs;
            wordTokens.push(`<${formatLrcTimestamp(wordTs)}>${currentWord}`);
            currentWord = '';
            currentWordOffset = null;
          }
        } else {
          if (currentWordOffset === null) currentWordOffset = offset;
          currentWord += text;
        }
      }
      if (currentWord && currentWordOffset !== null) {
        const wordTs = lineTs + currentWordOffset;
        if (firstWordTs === null) firstWordTs = wordTs;
        wordTokens.push(`<${formatLrcTimestamp(wordTs)}>${currentWord}`);
      }
    }

    const baseTs = firstWordTs !== null ? firstWordTs : lineTs;
    const outerLineTs = Math.max(0, Math.round((baseTs - safeLeadInSec) * 100) / 100);
    const outerLineFormatted = formatLrcTimestamp(outerLineTs);

    if (wordTokens.length > 0) {
      outputLines.push(`[${outerLineFormatted}] ${wordTokens.join(' ')}`);
    } else if (line.x && line.x.trim()) {
      const fallbackOuterTs = Math.max(0, Math.round((lineTs - safeLeadInSec) * 100) / 100);
      outputLines.push(
        `[${formatLrcTimestamp(fallbackOuterTs)}] <${formatLrcTimestamp(lineTs)}>${line.x.trim()}`,
      );
    } else {
      outputLines.push(`[${outerLineFormatted}]`);
    }
  }

  return outputLines.length > 0 ? outputLines.join('\n') : null;
}

export class MusixmatchProviderAdapter implements LyricProviderAdapter {
  public readonly id: LyricProviderId = 'musixmatch';
  private cachedToken: string | null = null;
  private tokenExpiresAt = 0;

  constructor(
    private readonly tokenCachePath: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private loadPersistedToken(): { token: string; expiresAt: number } | null {
    try {
      if (!fsSync.existsSync(this.tokenCachePath)) return null;
      const raw = fsSync.readFileSync(this.tokenCachePath, 'utf8').trim();
      if (!raw) return null;
      if (raw.startsWith('{')) {
        const data = JSON.parse(raw) as { token?: string; expiresAt?: number };
        if (data.token && (data.expiresAt ? Date.now() < data.expiresAt : true)) {
          return { token: data.token.trim(), expiresAt: data.expiresAt ?? 0 };
        }
        return null;
      }
      return { token: raw, expiresAt: 0 };
    } catch {
      return null;
    }
  }

  private async savePersistedToken(token: string, expiresAt: number): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.tokenCachePath), { recursive: true });
      await fs.writeFile(this.tokenCachePath, JSON.stringify({ token, expiresAt }), 'utf8');
    } catch {
      // non-fatal
    }
  }

  private clearPersistedToken(): void {
    this.cachedToken = null;
    this.tokenExpiresAt = 0;
    try {
      if (fsSync.existsSync(this.tokenCachePath)) {
        fsSync.rmSync(this.tokenCachePath, { force: true });
      }
    } catch {
      // ignore
    }
  }

  async getToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (!forceRefresh) {
      if (this.cachedToken && (this.tokenExpiresAt === 0 || now < this.tokenExpiresAt)) {
        return this.cachedToken;
      }
      const persisted = this.loadPersistedToken();
      if (persisted?.token) {
        this.cachedToken = persisted.token;
        this.tokenExpiresAt = persisted.expiresAt || 0;
        return this.cachedToken;
      }
      const envToken = process.env.MUSIXMATCH_USER_TOKEN || process.env.MUSIXMATCH_TOKEN;
      if (envToken && envToken.trim()) {
        this.cachedToken = envToken.trim();
        this.tokenExpiresAt = now + 7 * 24 * 60 * 60 * 1000;
        await this.savePersistedToken(this.cachedToken, this.tokenExpiresAt);
        return this.cachedToken;
      }
    } else {
      this.clearPersistedToken();
    }

    const signedUrl = signMusixmatchRequest(`${MUSIXMATCH_BASE_URL}/token.get`, {
      app_id: MUSIXMATCH_APP_ID,
      format: 'json',
      guid: crypto.randomUUID(),
      lang: 'en',
    });

    const res = await this.fetchFn(signedUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      throw new Error(`Musixmatch token request HTTP ${res.status}`);
    }

    const data = (await res.json()) as any;
    const token = data?.message?.body?.user_token;
    if (!token || typeof token !== 'string') {
      const hint = data?.message?.header?.hint || 'unknown';
      throw new Error(`Failed to acquire Musixmatch token (hint: ${hint})`);
    }

    this.cachedToken = token;
    this.tokenExpiresAt = now + 24 * 60 * 60 * 1000;
    await this.savePersistedToken(this.cachedToken, this.tokenExpiresAt);
    return this.cachedToken;
  }

  private async apiGet(
    method: string,
    params: Record<string, string | number | boolean | undefined>,
    isRetry = false,
  ): Promise<any> {
    const token = await this.getToken();
    const signedUrl = signMusixmatchRequest(`${MUSIXMATCH_BASE_URL}/${method}`, {
      app_id: MUSIXMATCH_APP_ID,
      format: 'json',
      usertoken: token,
      ...params,
    });

    const res = await this.fetchFn(signedUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      return { message: { header: { status_code: res.status } } };
    }

    const data = (await res.json()) as any;
    const statusCode = data?.message?.header?.status_code;
    if (statusCode === 401 && !isRetry) {
      await this.getToken(true);
      return this.apiGet(method, params, true);
    }

    return data;
  }

  async fetchLyrics(query: {
    title: string;
    artist: string;
    album?: string;
    durationSec?: number;
    leadInMs?: number;
  }) {
    const trimmedTitle = query.title.trim();
    const trimmedArtist = query.artist.trim();
    if (!trimmedTitle || !trimmedArtist) return null;

    let elrcContent: string | undefined;
    let lrcContent: string | undefined;
    let candTitle: string | undefined;
    let candArtist: string | undefined;
    let candDurationSec: number | undefined;

    const matchData = await this.apiGet('matcher.track.get', {
      q_artist: trimmedArtist,
      q_track: trimmedTitle,
    });

    const track =
      matchData?.message?.header?.status_code === 200 ? matchData?.message?.body?.track : null;

    if (track?.track_id) {
      candTitle = track.track_name || trimmedTitle;
      candArtist = track.artist_name || trimmedArtist;
      candDurationSec = typeof track.track_length === 'number' ? track.track_length : undefined;

      const richData = await this.apiGet('track.richsync.get', {
        track_id: String(track.track_id),
      });
      if (richData?.message?.header?.status_code === 200) {
        let richBody = richData?.message?.body?.richsync?.richsync_body;
        if (typeof richBody === 'string') {
          try {
            richBody = JSON.parse(richBody);
          } catch {
            richBody = null;
          }
        }
        const rendered = richBody
          ? renderRichsyncToElrc(richBody, query.leadInMs ?? 500)
          : null;
        if (rendered) elrcContent = rendered;
      }
    }

    const subData = await this.apiGet('matcher.subtitle.get', {
      q_track: trimmedTitle,
      q_artist: trimmedArtist,
      subtitle_format: 'lrc',
    });
    if (subData?.message?.header?.status_code === 200) {
      const subBody = subData?.message?.body?.subtitle?.subtitle_body;
      if (typeof subBody === 'string') {
        const trimmedSub = subBody.trim();
        if (trimmedSub.includes('[') && trimmedSub.includes(']')) {
          lrcContent = trimmedSub;
        }
      }
    }

    if (!elrcContent && !lrcContent) return null;

    return {
      elrcContent,
      lrcContent,
      candTitle: candTitle ?? trimmedTitle,
      candArtist: candArtist ?? trimmedArtist,
      candDurationSec,
    };
  }
}
