import { describe, expect, it } from 'vitest';
import { verifyYouTubeTrackMetadata } from '../../apps/worker/src/download-processor.js';
import type { DownloadTrackJobRecord } from '@yimsta/db';

const expectedTrack = {
  title: 'Snooze',
  artist: 'SZA, Justin Bieber',
  duration: 202,
} as DownloadTrackJobRecord;

describe('YouTube source metadata verification', () => {
  it('accepts a matching official artist Topic channel', () => {
    expect(() =>
      verifyYouTubeTrackMetadata(
        {
          track: 'Snooze (Official Audio)',
          artist: 'SZA',
          channel: 'SZA - Topic',
          duration: 202,
        },
        expectedTrack,
      ),
    ).not.toThrow();
  });

  it('accepts a matching artist recording published by a recognised official label', () => {
    expect(() =>
      verifyYouTubeTrackMetadata(
        {
          track: 'Snooze',
          artist: 'SZA',
          uploader: 'Atlantic Records',
          duration: 202,
        },
        expectedTrack,
      ),
    ).not.toThrow();
  });

  it('rejects a matching artist uploaded by an unrelated channel', () => {
    expect(() =>
      verifyYouTubeTrackMetadata(
        {
          track: 'Snooze',
          artist: 'SZA',
          uploader: 'Random Music Uploads',
          duration: 202,
        },
        expectedTrack,
      ),
    ).toThrow(/uploader\/channel/i);
  });

  it('rejects a different artist even when the uploader is an official label', () => {
    expect(() =>
      verifyYouTubeTrackMetadata(
        {
          track: 'Snooze',
          artist: 'Another Artist',
          uploader: 'Atlantic Records',
          duration: 202,
        },
        expectedTrack,
      ),
    ).toThrow(/requested artist/i);
  });

  it('rejects a source with missing or invalid duration metadata', () => {
    for (const duration of [undefined, 0, Number.NaN]) {
      expect(() =>
        verifyYouTubeTrackMetadata(
          {
            track: 'Snooze',
            artist: 'SZA',
            channel: 'SZA - Topic',
            duration,
          },
          expectedTrack,
        ),
      ).toThrow(/missing a reliable duration/i);
    }
  });

  it('rejects a recording with a materially different duration', () => {
    expect(() =>
      verifyYouTubeTrackMetadata(
        {
          track: 'Snooze',
          artist: 'SZA',
          channel: 'SZA - Topic',
          duration: 260,
        },
        expectedTrack,
      ),
    ).toThrow(/duration/i);
  });
});
