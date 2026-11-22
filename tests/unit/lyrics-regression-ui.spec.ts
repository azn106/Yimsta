// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import React, { act } from '../../apps/web/node_modules/react/index.js';
import { createRoot } from '../../apps/web/node_modules/react-dom/client.js';
import { QueryClient, QueryClientProvider } from '../../apps/web/node_modules/@tanstack/react-query/build/modern/index.js';
import type { PlaybackSyncPulse, SessionStateDto } from '@yimsta/contracts';
import {
  applyTextCase,
  DEFAULT_LYRICS_SETTINGS,
  getAlignmentClass,
  getFontFamilyStyle,
  parseLrc,
  type LyricsAppearanceSettings,
} from '@yimsta/shared';
import { ReadOnlyDisplayView } from '../../apps/web/src/pages/RoomSession.js';
import { AutoResponsiveLyrics } from '../../apps/web/src/components/AutoResponsiveLyrics.js';
import { resetCustomFontRegistryForTests } from '../../apps/web/src/lib/custom-font.js';
import Settings from '../../apps/web/src/pages/Settings.js';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function installDomGlobals() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
    setTimeout(() => cb(performance.now()), 0) as unknown as number,
  );
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
}

describe('Lyrics Port UI Regression Fixes (Hooks & Custom Font Registration)', () => {
  afterEach(() => {
    resetCustomFontRegistryForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  describe('Fix 1 — ReadOnlyDisplayView hook order when transitioning to closed', () => {
    it('renders active lyrics cleanly and transitions to isClosed=true without React hook-order errors', async () => {
      installDomGlobals();

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('/api/karaoke/settings/lyrics')) {
            return new Response(JSON.stringify({ settings: DEFAULT_LYRICS_SETTINGS }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url.includes('/lyrics')) {
            return new Response(
              JSON.stringify({
                lrc: '[00:01.00] First line\n[00:04.00] Second line',
                elrc: '[00:01.00] <00:01.00>First <00:02.00>line',
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          return new Response('{}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }),
      );

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const state: SessionStateDto = {
        session: {
          id: 'sess-hook',
          roomCode: 'HOOK12',
          name: 'Hook Test Room',
          hostUserId: 1,
          status: 'active',
          lastHostHeartbeatAt: new Date().toISOString(),
          fenceToken: 1,
          createdAt: new Date().toISOString(),
          closedAt: null,
        },
        playback: {
          sessionId: 'sess-hook',
          queueItemId: 10,
          songId: 42,
          playing: true,
          positionSeconds: 1.2,
          durationSeconds: 180,
          variant: 'instrumental',
          lyricsFormat: 'elrc',
          lrcOffsetMs: 0,
          elrcOffsetMs: 0,
          fenceToken: 1,
          sentAtMs: Date.now(),
          seekEpoch: 1,
          playbackEpoch: 1,
        },
        queue: [],
        degradedCoordination: false,
      };
      const pulse: PlaybackSyncPulse = { ...state.playback };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(
          React.createElement(ReadOnlyDisplayView, {
            sessionId: 'sess-hook',
            state,
            pulse,
            isClosed: false,
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(container.textContent).toContain('Hook Test Room');
      expect(container.textContent).toContain('First');

      await act(async () => {
        root.render(
          React.createElement(ReadOnlyDisplayView, {
            sessionId: 'sess-hook',
            state: { ...state, session: { ...state.session, status: 'closed' } },
            pulse,
            isClosed: true,
          }),
        );
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(container.textContent).toContain('SESSION ENDED');
      expect(container.textContent).toContain('HOOK12');

      const hookOrderErrors = errorSpy.mock.calls.filter((args) =>
        args.join(' ').toLowerCase().includes('more hooks') ||
        args.join(' ').toLowerCase().includes('fewer hooks') ||
        args.join(' ').toLowerCase().includes('rendered fewer'),
      );
      expect(hookOrderErrors).toHaveLength(0);

      await act(async () => {
        root.unmount();
      });
    });
  });

  describe('Fix 4 — Custom FontFace registration, cleanup, fallback, and Settings cleanup', () => {
    it('registers custom FontFace on mount, cleans up on switch/unmount, and falls back to ltkaraoke on error or missing URL', async () => {
      installDomGlobals();

      const addedFaces = new Set<unknown>();
      const deletedFaces: unknown[] = [];
      let shouldFailLoad = false;

      const fakeFontsSet = {
        add: vi.fn((face: unknown) => {
          addedFaces.add(face);
        }),
        delete: vi.fn((face: unknown) => {
          addedFaces.delete(face);
          deletedFaces.push(face);
        }),
        ready: Promise.resolve(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: fakeFontsSet,
      });

      const constructedFaces: Array<{ family: string; source: string }> = [];
      vi.stubGlobal(
        'FontFace',
        vi.fn(function FakeFontFace(family: string, source: string) {
          const instance = {
            family,
            source,
            load: vi.fn(async () => {
              if (shouldFailLoad) throw new Error('Font network failure');
              return instance;
            }),
          };
          constructedFaces.push({ family, source });
          return instance;
        }),
      );

      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(JSON.stringify({ fonts: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );

      const sampleLyrics = parseLrc('[00:01.00] Hello world', 'lrc');
      const customSettings: LyricsAppearanceSettings = {
        ...DEFAULT_LYRICS_SETTINGS,
        highlighted: { ...DEFAULT_LYRICS_SETTINGS.highlighted, font: 'custom' },
        unhighlighted: { ...DEFAULT_LYRICS_SETTINGS.unhighlighted, font: 'custom' },
        customFontName: 'StageDisplayFont',
        customFontFileName: 'StageDisplayFont.woff2',
        customFontUrl: '/api/fonts/StageDisplayFont.woff2',
        customFontUpdatedAt: 100,
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      const renderLyrics = (settings: LyricsAppearanceSettings) =>
        React.createElement(AutoResponsiveLyrics, {
          lyrics: sampleLyrics,
          focusIndex: 0,
          lyricsSettings: settings,
          isHighlighted: true,
          sectionsCount: 2,
          applyTextCase: (t, c) => applyTextCase(t, c ?? 'original'),
          getFontFamilyStyle: (f, c) => getFontFamilyStyle(f ?? 'ltkaraoke', c),
          getAlignmentClass: (a) => getAlignmentClass((a as 'left' | 'center' | 'right') ?? 'center'),
          isPreview: true,
        });

      // 1. Custom font loads cleanly via FontFace API and applies font-family
      await act(async () => {
        root.render(renderLyrics(customSettings));
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(constructedFaces).toEqual([
        { family: 'StageDisplayFont', source: 'url("/api/fonts/StageDisplayFont.woff2")' },
      ]);
      expect(addedFaces.size).toBe(1);
      const lineP = container.querySelector('p');
      expect(lineP?.style.fontFamily).toContain('StageDisplayFont');

      // 2. Switching back to built-in font deletes obsolete FontFace and applies LTKaraoke
      await act(async () => {
        root.render(renderLyrics(DEFAULT_LYRICS_SETTINGS));
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(deletedFaces).toHaveLength(1);
      expect(addedFaces.size).toBe(0);
      expect(container.querySelector('p')?.style.fontFamily).toContain('LTKaraoke');

      // 3. Failing FontFace load falls back cleanly to LTKaraoke without crashing
      shouldFailLoad = true;
      await act(async () => {
        root.render(
          renderLyrics({
            ...customSettings,
            customFontName: 'BrokenFont',
            customFontUrl: '/api/fonts/BrokenFont.woff2',
            customFontUpdatedAt: 200,
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(addedFaces.size).toBe(0);
      expect(container.querySelector('p')?.style.fontFamily).toContain('LTKaraoke');

      // 4. Legacy settings lacking customFontUrl fall back cleanly to LTKaraoke when unavailable
      await act(async () => {
        root.render(
          renderLyrics({
            ...DEFAULT_LYRICS_SETTINGS,
            highlighted: { ...DEFAULT_LYRICS_SETTINGS.highlighted, font: 'custom' },
            unhighlighted: { ...DEFAULT_LYRICS_SETTINGS.unhighlighted, font: 'custom' },
            customFontName: 'MissingLegacyFont',
            customFontFileName: null,
            customFontUrl: null,
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.querySelector('p')?.style.fontFamily).toContain('LTKaraoke');

      await act(async () => {
        root.unmount();
      });
    });

    it('renders Settings without retired fade sliders and persists full custom font fields on upload', async () => {
      installDomGlobals();

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url === '/api/fonts' && init?.method === 'POST') {
            return new Response(
              JSON.stringify({
                ok: true,
                font: {
                  filename: 'NeonShow.woff2',
                  family: 'NeonShow',
                  url: '/api/fonts/NeonShow.woff2',
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url === '/api/fonts') {
            return new Response(
              JSON.stringify({
                fonts: [{ filename: 'NeonShow.woff2', family: 'NeonShow', url: '/api/fonts/NeonShow.woff2' }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url === '/api/libraries') {
            return new Response(JSON.stringify({ libraries: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === '/api/health') {
            return new Response(
              JSON.stringify({
                ok: true,
                mode: 'memory',
                dependencies: {
                  database: { ok: true },
                  redis: { ok: true, mode: 'memory' },
                  storage: { ok: true },
                  audioEngine: { ok: true, status: 'ok' },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url === '/api/karaoke/settings/lyrics' && (!init || init.method === undefined)) {
            return new Response(JSON.stringify({ settings: DEFAULT_LYRICS_SETTINGS }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === '/api/karaoke/settings/lyrics' && init?.method === 'PUT') {
            return new Response(JSON.stringify({ settings: DEFAULT_LYRICS_SETTINGS }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === '/api/karaoke/settings/karaoke-defaults') {
            return new Response(
              JSON.stringify({ settings: { audioMode: 'instrumental', lyricsMode: 'elrc' } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url === '/api/karaoke/settings/background-music') {
            return new Response(
              JSON.stringify({
                settings: {
                  enabled: false,
                  volume: 25,
                  playlistId: null,
                  audioMode: 'instrumental',
                  crossfadeEnabled: false,
                  crossfadeDuration: 6,
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url === '/api/lyrics/providers') {
            return new Response(JSON.stringify({ providers: ['netease', 'lrclib'], musixmatchToken: null }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        }),
      );

      vi.stubGlobal(
        'FontFace',
        vi.fn(function FakeFontFace(family: string, source: string) {
          const face = { family, source, load: vi.fn(async () => face) };
          return face;
        }),
      );

      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client: qc },
            React.createElement(Settings),
          ),
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(container.textContent).toContain('eLRC lead-in');
      expect(container.textContent).not.toContain('eLRC fade duration');
      expect(container.textContent).not.toContain('eLRC fade overlap');

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      expect(fileInput).toBeTruthy();

      const fakeFontFile = new File(['dummy'], 'NeonShow.woff2', { type: 'font/woff2' });
      Object.defineProperty(fileInput, 'files', { value: [fakeFontFile], configurable: true });

      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
      });

      const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Save Settings'),
      );
      expect(saveBtn).toBeTruthy();

      await act(async () => {
        saveBtn!.click();
        await new Promise((r) => setTimeout(r, 30));
      });

      const fetchMock = vi.mocked(globalThis.fetch);
      const putCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/karaoke/settings/lyrics' && init?.method === 'PUT',
      );
      expect(putCall).toBeTruthy();
      const body = JSON.parse(String(putCall![1]!.body));
      expect(body.settings.customFontName).toBe('NeonShow');
      expect(body.settings.customFontFileName).toBe('NeonShow.woff2');
      expect(body.settings.customFontUrl).toBe('/api/fonts/NeonShow.woff2');
      expect(body.settings.highlighted.font).toBe('custom');
      expect(body.settings.unhighlighted.font).toBe('custom');

      await act(async () => {
        root.unmount();
      });
    });
  });
});
