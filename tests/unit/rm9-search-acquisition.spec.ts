import { describe, expect, it, vi } from 'vitest';
import { DefaultExternalResolver, matchSpotifyTrackToYouTube, resetSpotifyResolverCaches, resolveSpotifyPlaylist, scoreCandidate } from '@yimsta/domain';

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

  it('does not treat the artist name in a video title as uploader identity', async () => {
    const result = scoreCandidate(
      { title: 'Snooze', artist: 'SZA', duration: 180 },
      {
        id: 'abcdefghijk',
        url: 'https://www.youtube.com/watch?v=abcdefghijk',
        title: 'SZA - Snooze Official Audio',
        artist: 'Sony Music',
        duration: 180,
        durationText: '3:00',
        isTopic: false,
        isOfficial: false,
        hasOfficialAudioBadge: true,
        thumbnailUrl: '',
      },
    );
    expect(result.score).toBeLessThan(60);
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

  it('resolves Spotify playlists through the supported API with real offset pagination', async () => {
    const oldId = process.env.SPOTIFY_CLIENT_ID;
    const oldSecret = process.env.SPOTIFY_CLIENT_SECRET;
    process.env.SPOTIFY_CLIENT_ID = 'test-client-id';
    process.env.SPOTIFY_CLIENT_SECRET = 'test-client-secret';
    resetSpotifyResolverCaches();
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === 'accounts.spotify.com') {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.pathname === '/v1/playlists/test-playlist') {
        return new Response(JSON.stringify({ name: 'Test Playlist', images: [], tracks: { total: 101 } }), { status: 200 });
      }
      if (url.pathname === '/v1/playlists/test-playlist/tracks') {
        const offset = Number(url.searchParams.get('offset') || 0);
        const count = offset === 0 ? 100 : 1;
        const items = Array.from({ length: count }, (_, index) => ({
          track: {
            id: `track-${offset + index}`,
            name: `Song ${offset + index}`,
            artists: [{ name: 'Artist' }],
            album: { name: 'Album', artists: [{ name: 'Artist' }], release_date: '2020-01-01', total_tracks: 12, images: [] },
            duration_ms: 180000,
            track_number: (offset + index) % 12 + 1,
            disc_number: 1,
            external_ids: { isrc: 'USABC2000001' },
          },
        }));
        return new Response(JSON.stringify({ items, total: 101, offset, limit: 100 }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    try {
      const playlist = await resolveSpotifyPlaylist('test-playlist', fetchFn as typeof fetch);
      expect(playlist.title).toBe('Test Playlist');
      expect(playlist.tracks).toHaveLength(101);
      expect(playlist.tracks[100]).toMatchObject({ title: 'Song 100', artist: 'Artist', album: 'Album', isrc: 'USABC2000001' });
      const trackOffsets = fetchFn.mock.calls
        .map(([input]) => new URL(String(input)))
        .filter((url) => url.pathname.endsWith('/tracks'))
        .map((url) => url.searchParams.get('offset'));
      expect(trackOffsets).toEqual(['0', '100']);
      expect(fetchFn.mock.calls.some(([input]) => String(input).includes('api-partner.spotify.com'))).toBe(false);
    } finally {
      if (oldId === undefined) delete process.env.SPOTIFY_CLIENT_ID;
      else process.env.SPOTIFY_CLIENT_ID = oldId;
      if (oldSecret === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
      else process.env.SPOTIFY_CLIENT_SECRET = oldSecret;
      resetSpotifyResolverCaches();
    }
  });

  it('does not fall back to embedded Spotify web-player credentials when API credentials are absent', async () => {
    const oldId = process.env.SPOTIFY_CLIENT_ID;
    const oldSecret = process.env.SPOTIFY_CLIENT_SECRET;
    delete process.env.SPOTIFY_CLIENT_ID;
    delete process.env.SPOTIFY_CLIENT_SECRET;
    resetSpotifyResolverCaches();
    const fetchFn = vi.fn();
    try {
      await expect(resolveSpotifyPlaylist('test-playlist', fetchFn as typeof fetch))
        .rejects.toThrow('requires SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET');
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      if (oldId === undefined) delete process.env.SPOTIFY_CLIENT_ID;
      else process.env.SPOTIFY_CLIENT_ID = oldId;
      if (oldSecret === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
      else process.env.SPOTIFY_CLIENT_SECRET = oldSecret;
      resetSpotifyResolverCaches();
    }
  });

});
