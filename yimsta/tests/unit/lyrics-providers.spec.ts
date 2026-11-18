import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KugouProviderAdapter,
  LyricsService,
  MusixmatchProviderAdapter,
  NetEaseProviderAdapter,
  QQMusicProviderAdapter,
  eapiDecrypt,
  eapiEncrypt,
  formatNeteaseLrc,
  krcDecrypt,
  krcEncrypt,
  parseKrc,
  parseQrc,
  parseYrc,
  qrcDecrypt,
  qrcEncrypt,
  renderRichsyncToElrc,
  signMusixmatchRequest,
} from '@yimsta/domain';

const EAPI_KEY = Buffer.from('e82ckenh8dichen8', 'utf8');

function encryptEapiResponse(obj: unknown): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', EAPI_KEY, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(Buffer.from(JSON.stringify(obj), 'utf8')), cipher.final()]);
}

function buildSampleRawLines(prefix: string): Array<{
  startMs: number;
  wordCount: number;
}> {
  return [
    { startMs: 1000, wordCount: 4 },
    { startMs: 4000, wordCount: 4 },
    { startMs: 7000, wordCount: 4 },
    { startMs: 10000, wordCount: 4 },
    { startMs: 13000, wordCount: 4 },
  ].map((row, idx) => ({ ...row, startMs: row.startMs + idx * 100 }));
}

function buildYrcSample(): string {
  const lines = buildSampleRawLines('yrc');
  return lines
    .map((line, i) => {
      const words = Array.from({ length: line.wordCount }, (_, wIdx) => {
        const ws = line.startMs + wIdx * 300;
        return `(${ws},250,0)word${i}_${wIdx} `;
      }).join('');
      return `[${line.startMs},2000]${words}`;
    })
    .join('\n');
}

function buildQrcSample(): string {
  const lines = buildSampleRawLines('qrc');
  const body = lines
    .map((line, i) => {
      const words = Array.from({ length: line.wordCount }, (_, wIdx) => {
        const ws = line.startMs + wIdx * 300;
        return `word${i}_${wIdx} (${ws},250)`;
      }).join('');
      return `[${line.startMs},2000]${words}`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="utf-8"?><QrcInfos><Lyric_1 LyricType="1" LyricContent="${body}"/></QrcInfos>`;
}

function buildKrcSample(): string {
  const lines = buildSampleRawLines('krc');
  return lines
    .map((line, i) => {
      const words = Array.from({ length: line.wordCount }, (_, wIdx) => {
        const offset = wIdx * 300;
        return `<${offset},250,0>word${i}_${wIdx} `;
      }).join('');
      return `[${line.startMs},2000]${words}`;
    })
    .join('\n');
}

describe('Stage 6: 5-Provider Decryptors & Dual-Format Lyrics Cascade', () => {
  it('encrypts/decrypts NetEase eapi payloads and parses YRC + JSON-line LRC', () => {
    const encryptedBody = eapiEncrypt('/api/song/lyric/v1', { id: 12345, yv: -1 });
    expect(encryptedBody.startsWith('params=')).toBe(true);
    const hexPayload = encryptedBody.slice('params='.length);
    expect(hexPayload).toMatch(/^[0-9A-F]+$/);

    const encRes = encryptEapiResponse({ code: 200, yrc: { lyric: '[1000,500](1000,200,0)Hi' } });
    expect(eapiDecrypt(encRes)).toMatchObject({ code: 200 });
    expect(eapiDecrypt(Buffer.from('{"ok":true}'))).toEqual({ ok: true });

    const yrcLines = parseYrc(buildYrcSample());
    expect(yrcLines).toHaveLength(5);
    expect(yrcLines[0].words.length).toBeGreaterThanOrEqual(4);
    expect(yrcLines[0].startMs).toBe(1000);

    const formatted = formatNeteaseLrc(
      '{"t":1500,"c":[{"tx":"Hello "},{"tx":"world"}]}\n[00:05.00]Second line',
    );
    expect(formatted).toContain('[00:01.50]Hello world');
    expect(formatted).toContain('[00:05.00]Second line');
  });

  it('encrypts/decrypts QQ Music QRC 3DES+zlib payloads and parses word timings', () => {
    const sample = buildQrcSample();
    const hexEncrypted = qrcEncrypt(sample);
    expect(hexEncrypted).toMatch(/^[0-9A-F]+$/);
    const decrypted = qrcDecrypt(hexEncrypted);
    expect(decrypted).toBe(sample);

    const lines = parseQrc(decrypted);
    expect(lines).toHaveLength(5);
    expect(lines[0].words).toHaveLength(4);
    expect(lines[0].words[1].text.trim()).toBe('word0_1');
  });

  it('encrypts/decrypts Kugou KRC XOR+zlib payloads and resolves word offsets relative to line start', () => {
    const sample = buildKrcSample();
    const encrypted = krcEncrypt(sample);
    expect(encrypted.subarray(0, 4).toString('ascii')).toBe('krc1');
    const decrypted = krcDecrypt(encrypted);
    expect(decrypted).toBe(sample);

    const lines = parseKrc(decrypted);
    expect(lines).toHaveLength(5);
    expect(lines[0].words[0].startMs).toBe(1000);
    expect(lines[0].words[1].startMs).toBe(1300);
  });

  it('signs Musixmatch requests with HMAC-SHA256 and renders Richsync to eLRC with clamped leadInMs', () => {
    const signed = signMusixmatchRequest(
      'https://apic-desktop.musixmatch.com/ws/1.1/matcher.track.get',
      { q_track: 'Snooze', q_artist: 'SZA', app_id: 'web-desktop-app-v1.0' },
      1700000000,
    );
    expect(signed).toContain('timestamp=1700000000');
    expect(signed).toContain('signature_protocol=sha256');
    expect(signed).toContain('signature=');

    const rendered = renderRichsyncToElrc(
      [
        {
          ts: 2.0,
          te: 4.5,
          l: [
            { c: 'I', o: 0.0 },
            { c: ' ', o: 0.2 },
            { c: 'can', o: 0.25 },
            { c: "'t", o: 0.45 },
            { c: ' ', o: 0.6 },
            { c: 'lose', o: 0.7 },
          ],
          x: "I can't lose",
        },
      ],
      500,
    );
    expect(rendered).toBe("[00:01.50] <00:02.00>I <00:02.25>can't <00:02.70>lose");

    // Lead-in clamping below 0 -> [00:00.00] and capped at 5000ms
    const clampedZero = renderRichsyncToElrc([{ ts: 1.0, te: 2.0, l: [{ c: 'Now', o: 0 }] }], 99999);
    expect(clampedZero).toBe('[00:00.00] <00:01.00>Now');
  });

  it('fetches & validates lyrics via NetEase, QQMusic, Kugou, and Musixmatch (with 401 refresh & token formats)', async () => {
    // 1. NetEase mock
    const neteaseFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/search/song/list/page')) {
        return new Response(
          encryptEapiResponse({
            data: {
              resources: [
                {
                  baseInfo: {
                    simpleSongData: {
                      id: 901,
                      name: 'Snooze',
                      ar: [{ name: 'SZA' }],
                      dt: 202000,
                    },
                  },
                },
              ],
            },
          }),
        );
      }
      return new Response(
        encryptEapiResponse({
          yrc: { lyric: buildYrcSample() },
          lrc: { lyric: '[00:01.00]L1\n[00:04.00]L2\n[00:07.00]L3' },
        }),
      );
    }) as typeof fetch;

    const neteaseRes = await new NetEaseProviderAdapter(neteaseFetch).fetchLyrics({
      title: 'Snooze',
      artist: 'SZA',
      durationSec: 202,
      leadInMs: 400,
    });
    expect(neteaseRes?.elrcContent).toContain('<00:01.00>');
    expect(neteaseRes?.lrcContent).toContain('[00:01.00]');

    // 2. QQMusic mock
    const qqFetch = (async (_input: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const method = body?.request?.method;
      if (method === 'GetSession') {
        return new Response(JSON.stringify({ request: { data: { session: { uid: '1', sid: '2', userip: '127.0.0.1' } } } }));
      }
      if (method === 'DoSearchForQQMusicLite') {
        return new Response(
          JSON.stringify({
            request: {
              data: {
                body: {
                  item_song: [{ id: 101, mid: 'm101', title: 'Snooze', singer: [{ name: 'SZA' }], interval: 202 }],
                },
              },
            },
          }),
        );
      }
      return new Response(JSON.stringify({ request: { data: { lyric: qrcEncrypt(buildQrcSample()) } } }));
    }) as typeof fetch;

    const qqRes = await new QQMusicProviderAdapter(qqFetch).fetchLyrics({
      title: 'Snooze',
      artist: 'SZA',
      durationSec: 202,
    });
    expect(qqRes?.elrcContent).toContain('word0_0');

    // 3. Kugou mock
    const kugouFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('search/song')) {
        return new Response(
          JSON.stringify({
            data: {
              info: [{ hash: 'abc123', songname: 'Snooze', singername: 'SZA', duration: 202 }],
            },
          }),
        );
      }
      if (url.includes('lyrics.kugou.com/v1/search')) {
        return new Response(JSON.stringify({ candidates: [{ id: '9', accesskey: 'ak9' }] }));
      }
      return new Response(JSON.stringify({ content: krcEncrypt(buildKrcSample()).toString('base64') }));
    }) as typeof fetch;

    const kugouRes = await new KugouProviderAdapter(kugouFetch).fetchLyrics({
      title: 'Snooze',
      artist: 'SZA',
      durationSec: 202,
    });
    expect(kugouRes?.elrcContent).toContain('word0_0');

    // 4. Musixmatch token formats (plain string -> 401 -> refresh -> JSON persisted)
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-mxm-'));
    try {
      const tokenFile = path.join(tmpDir, 'mxm_token.txt');
      await fs.writeFile(tokenFile, 'stale-plain-token', 'utf8');

      let matcherCalls = 0;
      const mxmFetch = (async (input: string | URL) => {
        const url = String(input);
        if (url.includes('token.get')) {
          return new Response(
            JSON.stringify({
              message: { header: { status_code: 200 }, body: { user_token: 'fresh-mxm-token' } },
            }),
          );
        }
        if (url.includes('matcher.track.get')) {
          matcherCalls++;
          if (matcherCalls === 1) {
            expect(url).toContain('usertoken=stale-plain-token');
            return new Response(JSON.stringify({ message: { header: { status_code: 401 } } }));
          }
          expect(url).toContain('usertoken=fresh-mxm-token');
          return new Response(
            JSON.stringify({
              message: {
                header: { status_code: 200 },
                body: { track: { track_id: 555, track_name: 'Snooze', artist_name: 'SZA', track_length: 202 } },
              },
            }),
          );
        }
        if (url.includes('track.richsync.get')) {
          return new Response(
            JSON.stringify({
              message: {
                header: { status_code: 200 },
                body: {
                  richsync: {
                    richsync_body: JSON.stringify([
                      { ts: 2, te: 4, l: [{ c: 'I', o: 0 }, { c: ' ', o: 0.1 }, { c: 'can', o: 0.2 }] },
                      { ts: 5, te: 7, l: [{ c: 'snooze', o: 0 }, { c: ' ', o: 0.2 }, { c: 'now', o: 0.3 }] },
                      { ts: 8, te: 10, l: [{ c: 'line', o: 0 }, { c: ' ', o: 0.1 }, { c: 'three', o: 0.2 }] },
                    ]),
                  },
                },
              },
            }),
          );
        }
        return new Response(
          JSON.stringify({
            message: {
              header: { status_code: 200 },
              body: { subtitle: { subtitle_body: '[00:02.00]I can\n[00:05.00]snooze now\n[00:08.00]line three' } },
            },
          }),
        );
      }) as typeof fetch;

      const mxm = new MusixmatchProviderAdapter(tokenFile, mxmFetch);
      const mxmRes = await mxm.fetchLyrics({ title: 'Snooze', artist: 'SZA', durationSec: 202 });
      expect(mxmRes?.elrcContent).toContain('<00:02.00>I');
      expect(mxmRes?.lrcContent).toContain('[00:02.00]I can');

      const savedTokenRaw = await fs.readFile(tokenFile, 'utf8');
      expect(JSON.parse(savedTokenRaw).token).toBe('fresh-mxm-token');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs dual-format provider cascade, stops once both eLRC and LRC are satisfied, and writes atomic sidecars', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-lrc-cascade-'));
    try {
      const called: string[] = [];
      const service = new LyricsService(
        [
          {
            id: 'netease',
            async fetchLyrics() {
              called.push('netease');
              return {
                elrcContent:
                  '[00:01.00] <00:01.50>First <00:02.00>line\n' +
                  '[00:04.00] <00:04.50>Second <00:05.00>line\n' +
                  '[00:07.00] <00:07.50>Third <00:08.00>line',
                candTitle: 'Snooze',
                candArtist: 'SZA',
                candDurationSec: 202,
              };
            },
          },
          {
            id: 'qqmusic',
            async fetchLyrics() {
              called.push('qqmusic');
              // Wrong artist should be rejected by cascade scoring
              return {
                lrcContent: '[00:01.00]Wrong\n[00:02.00]Wrong\n[00:03.00]Wrong',
                candTitle: 'Snooze',
                candArtist: 'Completely Different Artist',
                candDurationSec: 202,
              };
            },
          },
          {
            id: 'lrclib',
            async fetchLyrics() {
              called.push('lrclib');
              return {
                lrcContent: '[00:01.50]First line\n[00:04.50]Second line\n[00:07.50]Third line',
                candTitle: 'Snooze',
                candArtist: 'SZA',
                candDurationSec: 202,
              };
            },
          },
          {
            id: 'musixmatch',
            async fetchLyrics() {
              called.push('musixmatch');
              return null;
            },
          },
        ],
        path.join(tmpDir, 'mxm.txt'),
      );

      const res = await service.runProviderCascade(
        { title: 'Snooze', artist: 'SZA', durationSec: 202 },
        ['netease', 'qqmusic', 'lrclib', 'musixmatch'],
        { leadInMs: 500 },
      );

      expect(res.success).toBe(true);
      expect(res.elrcProvider).toBe('netease');
      expect(res.lrcProvider).toBe('lrclib');
      expect(res.elrcContent).toContain('<00:01.50>First');
      expect(res.lrcContent).toContain('[00:01.50]First line');
      // Early stop: musixmatch never called once both eLRC and LRC were captured
      expect(called).toEqual(['netease', 'qqmusic', 'lrclib']);

      const audioPath = path.join(tmpDir, 'SZA - Snooze.mp3');
      await fs.writeFile(audioPath, 'audio-stub');
      const elrcPath = await service.writeSidecarLyric({
        audioFilePath: audioPath,
        format: 'elrc',
        content: res.elrcContent!,
      });
      const lrcPath = await service.writeSidecarLyric({
        audioFilePath: audioPath,
        format: 'lrc',
        content: res.lrcContent!,
      });

      expect(elrcPath.endsWith('.elrc.lrc')).toBe(true);
      expect(lrcPath.endsWith('.lrc')).toBe(true);
      expect(await fs.readFile(elrcPath, 'utf8')).toBe(res.elrcContent);
      expect(await fs.readFile(lrcPath, 'utf8')).toBe(res.lrcContent);

      const dirEntries = await fs.readdir(tmpDir);
      expect(dirEntries.some((name) => name.includes('.tmp-'))).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
