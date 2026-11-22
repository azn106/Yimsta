import { useEffect, useState } from 'react';
import type { LyricsAppearanceSettings } from '@yimsta/shared';

interface CustomFontEntry {
  key: string;
  family: string;
  url: string;
  refCount: number;
  status: 'loading' | 'loaded' | 'failed';
  face: FontFace | null;
  listeners: Set<(status: 'loading' | 'loaded' | 'failed') => void>;
}

const fontRegistry = new Map<string, CustomFontEntry>();

function buildEntryKey(family: string, url: string, updatedAt?: number | null): string {
  return `${family}::${url}::${updatedAt ?? ''}`;
}

function escapeFontUrl(url: string): string {
  return url.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function retainCustomFont(
  family: string,
  url: string,
  updatedAt: number | null | undefined,
  onStatus: (ready: boolean) => void,
): () => void {
  const key = buildEntryKey(family, url, updatedAt);
  let entry = fontRegistry.get(key);

  if (!entry) {
    entry = {
      key,
      family,
      url,
      refCount: 0,
      status: 'loading',
      face: null,
      listeners: new Set(),
    };
    fontRegistry.set(key, entry);

    if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) {
      entry.status = 'failed';
    } else {
      try {
        const face = new FontFace(family, `url("${escapeFontUrl(url)}")`);
        entry.face = face;
        void Promise.resolve(face.load())
          .then((loadedFace) => {
            const current = fontRegistry.get(key);
            if (!current || current !== entry || current.refCount <= 0) {
              return;
            }
            const resolvedFace = loadedFace || face;
            current.face = resolvedFace;
            document.fonts.add(resolvedFace);
            current.status = 'loaded';
            for (const listener of current.listeners) listener('loaded');
          })
          .catch(() => {
            const current = fontRegistry.get(key);
            if (!current || current !== entry) return;
            if (current.face && document?.fonts) {
              try {
                document.fonts.delete(current.face);
              } catch {}
            }
            current.face = null;
            current.status = 'failed';
            for (const listener of current.listeners) listener('failed');
          });
      } catch {
        entry.face = null;
        entry.status = 'failed';
      }
    }
  }

  entry.refCount += 1;
  const listener = (status: 'loading' | 'loaded' | 'failed') => {
    onStatus(status === 'loaded');
  };
  entry.listeners.add(listener);
  onStatus(entry.status === 'loaded');

  return () => {
    const current = fontRegistry.get(key);
    if (!current) return;
    current.listeners.delete(listener);
    current.refCount = Math.max(0, current.refCount - 1);
    if (current.refCount === 0) {
      if (current.face && typeof document !== 'undefined' && document.fonts) {
        try {
          document.fonts.delete(current.face);
        } catch {}
      }
      fontRegistry.delete(key);
    }
  };
}

/**
 * Registers, loads, and cleans up custom FontFace instances in `document.fonts`
 * for the active lyrics appearance settings. Falls back (`ready = false`)
 * when custom font metadata is incomplete or loading fails.
 */
export function useCustomLyricsFont(lyricsSettings: LyricsAppearanceSettings): {
  customFontReady: boolean;
  resolvedUrl: string | null;
} {
  const usesCustomFont =
    lyricsSettings.highlighted.font === 'custom' || lyricsSettings.unhighlighted.font === 'custom';
  const customFontName = lyricsSettings.customFontName?.trim() || null;
  const explicitUrl =
    lyricsSettings.customFontUrl?.trim() ||
    (lyricsSettings.customFontFileName?.trim()
      ? `/api/fonts/${encodeURIComponent(lyricsSettings.customFontFileName.trim())}`
      : null);
  const updatedAt = lyricsSettings.customFontUpdatedAt ?? null;

  const [resolvedFallbackUrl, setResolvedFallbackUrl] = useState<string | null>(null);
  const [customFontReady, setCustomFontReady] = useState<boolean>(false);

  // Legacy migration fallback when older saved settings only persisted customFontName.
  useEffect(() => {
    if (!usesCustomFont || !customFontName || explicitUrl) {
      setResolvedFallbackUrl(null);
      return;
    }
    if (typeof fetch !== 'function') {
      setResolvedFallbackUrl(null);
      return;
    }
    let cancelled = false;
    void fetch('/api/fonts')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { fonts?: Array<{ family: string; url: string }> } | null) => {
        if (cancelled) return;
        const match = data?.fonts?.find((f) => f.family === customFontName);
        setResolvedFallbackUrl(match?.url ?? null);
      })
      .catch(() => {
        if (!cancelled) setResolvedFallbackUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [usesCustomFont, customFontName, explicitUrl]);

  const effectiveUrl = explicitUrl || resolvedFallbackUrl;

  useEffect(() => {
    if (!usesCustomFont || !customFontName || !effectiveUrl) {
      setCustomFontReady(false);
      return;
    }
    return retainCustomFont(customFontName, effectiveUrl, updatedAt, setCustomFontReady);
  }, [usesCustomFont, customFontName, effectiveUrl, updatedAt]);

  return {
    customFontReady: Boolean(usesCustomFont && customFontName && effectiveUrl && customFontReady),
    resolvedUrl: effectiveUrl,
  };
}

export function resetCustomFontRegistryForTests(): void {
  for (const entry of fontRegistry.values()) {
    if (entry.face && typeof document !== 'undefined' && document.fonts) {
      try {
        document.fonts.delete(entry.face);
      } catch {}
    }
  }
  fontRegistry.clear();
}
