import { describe, expect, it } from 'vitest';
import { isLyricsSidecarPath } from '../../apps/worker/src/library-watcher.js';

describe('library lyrics sidecar detection', () => {
  it('recognizes canonical LRC and eLRC sidecars and the legacy eLRC suffix', () => {
    expect(isLyricsSidecarPath('Song Title.lrc')).toBe(true);
    expect(isLyricsSidecarPath('Song Title.elrc')).toBe(true);
    expect(isLyricsSidecarPath('Song Title.elrc.lrc')).toBe(true);
    expect(isLyricsSidecarPath('Song Title.mp3')).toBe(false);
    expect(isLyricsSidecarPath('artist.jpg')).toBe(false);
  });
});
