import { describe, expect, it, vi } from 'vitest';
import { DefaultExternalResolver, matchSpotifyTrackToYouTube } from '@yimsta/domain';

describe('RM9 catalogue search and source matching', () => {
  it('uses upstream offsets and returns catalogue metadata without leaking raw YouTube videos', async () => {
    let requestedUrl = '';
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({
        resultCount: 2,
        results: [
          {
            trackId: 21,
            trackName: 'Song A',
            artistName: 'Artist A',
            collectionName: 'Album A',
            trackTimeMillis: 180000,
          },
          {
            trackId: 22,
            trackName: 'Song B',
            artistName: 'Artist B',
            collectionName: 'Album B',
            trackTimeMillis: 190000,
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const resolver = new DefaultExternalResolver(fetchFn as typeof fetch);

    const results = await resolver.resolveQuery('artist song', 2, 20);

    const url = new URL(requestedUrl);
    expect(url.searchParams.get('limit')).toBe('2');
    expect(url.searchParams.get('offset')).toBe('20');
    expect(results).toHaveLength(2);
    expect(results.map((track) => track.title)).toEqual(['Song A', 'Song B']);
    expect(results.every((track) => track.youtubeUrl === undefined)).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects low-confidence YouTube candidates rather than returning an arbitrary recording', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      contents: { sectionListRenderer: { contents: [] } },
      twoColumnSearchResultsRenderer: {
        primaryContents: { sectionListRenderer: { contents: [] } },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    await expect(matchSpotifyTrackToYouTube(
      { title: 'A very specific song', artist: 'A very specific artist', duration: 240 },
      { fetchFn: fetchFn as typeof fetch },
    )).resolves.toBeNull();
  });
  it('does not treat a label-wide channel as verification for an unrelated artist', async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('music.youtube.com')) {
        return new Response(JSON.stringify({ contents: { sectionListRenderer: { contents: [] } } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        contents: {
          twoColumnSearchResultsRenderer: {
            primaryContents: {
              sectionListRenderer: {
                contents: [{
                  itemSectionRenderer: {
                    contents: [{
                      videoRenderer: {
                        videoId: 'abcdefghijk',
                        title: { runs: [{ text: 'Wrong Song Official Audio' }] },
                        ownerText: { runs: [{ text: 'Sony Music' }] },
                        lengthText: { simpleText: '3:00' },
                        thumbnail: { thumbnails: [] },
                      },
                    }],
                  },
                }],
              },
            },
          },
        },
      }), { status: 200 });
    });

    const { searchYouTubeCandidates } = await import('@yimsta/domain');
    const candidates = await searchYouTubeCandidates('SZA - Snooze', fetchFn as typeof fetch, 'SZA');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.isOfficial).toBe(false);
    expect(candidates[0]?.isTopic).toBe(false);
  });

  it('recognizes an exact matching Topic channel, not a partial artist-name collision', async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('music.youtube.com')) {
        return new Response(JSON.stringify({ contents: { sectionListRenderer: { contents: [] } } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        contents: {
          twoColumnSearchResultsRenderer: {
            primaryContents: {
              sectionListRenderer: {
                contents: [{
                  itemSectionRenderer: {
                    contents: ['SZA - Topic', 'SZA Fan Topic'].map((name, index) => ({
                      videoRenderer: {
                        videoId: index === 0 ? 'abcdefghijk' : 'lmnopqrstuv',
                        title: { runs: [{ text: 'Snooze' }] },
                        ownerText: { runs: [{ text: name }] },
                        lengthText: { simpleText: '3:00' },
                        thumbnail: { thumbnails: [] },
                      },
                    })),
                  },
                }],
              },
            },
          },
        },
      }), { status: 200 });
    });

    const { searchYouTubeCandidates } = await import('@yimsta/domain');
    const candidates = await searchYouTubeCandidates('SZA - Snooze', fetchFn as typeof fetch, 'SZA');
    expect(candidates.find((candidate) => candidate.id === 'abcdefghijk')?.isTopic).toBe(true);
    expect(candidates.find((candidate) => candidate.id === 'lmnopqrstuv')?.isTopic).toBe(false);
  });

});
