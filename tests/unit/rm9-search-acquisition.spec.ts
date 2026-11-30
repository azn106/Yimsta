import { describe, expect, it, vi } from 'vitest';
import { DefaultExternalResolver, matchSpotifyTrackToYouTube, resetSpotifyResolverCaches, resolveSpotifyPlaylist, searchSpotifyPlaylists, scoreCandidate } from '@yimsta/domain';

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

  it('resolves a public Spotify playlist anonymously and preserves playlist artwork separately', async () => {
    resetSpotifyResolverCaches();
    const calls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      calls.push(url.toString());
      if (url.hostname === 'open.spotify.com') {
        return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: { pageProps: { state: { settings: { session: {
            accessToken: 'anonymous-token',
            accessTokenExpirationTimestampMs: Date.now() + 600_000,
          } } } } },
        })}</script>`, { status: 200 });
      }
      if (url.hostname === 'api-partner.spotify.com') {
        return new Response(JSON.stringify({ data: { playlistV2: {
          uri: 'spotify:playlist:3cEYpjA9oz9GiPac4AsH4n',
          name: 'Chill Mix',
          ownerV2: { data: { name: 'Playlist Owner' } },
          images: { items: [{ sources: [{ url: 'https://i.scdn.co/image/PLAYLIST_COVER_DO_NOT_USE', width: 640 }] }] },
          content: { totalCount: 1, items: [{
            uid: 'slot-1',
            itemV2: { data: {
              __typename: 'Track',
              uri: 'spotify:track:t1',
              name: 'Snooze',
              trackDuration: { totalMilliseconds: 202000 },
              trackNumber: 3,
              artists: { items: [{ profile: { name: 'SZA' } }] },
              albumOfTrack: {
                name: 'SOS',
                date: { isoString: '2022-12-09T00:00:00Z' },
                tracks: { totalCount: 23 },
                coverArt: { sources: [{ url: 'https://i.scdn.co/image/TRACK_SOS_COVER', width: 640 }] },
              },
            } },
          }] },
        } } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const playlist = await resolveSpotifyPlaylist('3cEYpjA9oz9GiPac4AsH4n', fetchFn);
    expect(playlist).toMatchObject({ title: 'Chill Mix', artist: 'Playlist Owner', totalTracks: 1 });
    expect(playlist.artworkUrl).toBe('https://i.scdn.co/image/PLAYLIST_COVER_DO_NOT_USE');
    expect(playlist.tracks).toHaveLength(1);
    expect(playlist.tracks[0]).toMatchObject({
      title: 'Snooze',
      artist: 'SZA',
      album: 'SOS',
      artworkUrl: 'https://i.scdn.co/image/TRACK_SOS_COVER',
    });
    expect(calls.some((url) => url.includes('accounts.spotify.com'))).toBe(false);
    expect(calls.some((url) => url.includes('/v1/playlists/'))).toBe(false);
    resetSpotifyResolverCaches();
  });

  it('searches public Spotify playlists anonymously by name', async () => {
    resetSpotifyResolverCaches();
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === 'open.spotify.com') {
        return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: { pageProps: { state: { settings: { session: {
            accessToken: 'anonymous-token',
            accessTokenExpirationTimestampMs: Date.now() + 600_000,
          } } } } },
        })}</script>`, { status: 200 });
      }
      if (url.hostname === 'api-partner.spotify.com') {
        return new Response(JSON.stringify({ data: { searchV2: { playlists: { items: [{
          data: {
            uri: 'spotify:playlist:public123',
            name: 'Road Trip Mix',
            ownerV2: { data: { name: 'Public Owner' } },
            images: { items: [{ sources: [{ url: 'https://i.scdn.co/image/cover', width: 640 }] }] },
            content: { totalCount: 42 },
          },
        }] } } } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const results = await searchSpotifyPlaylists('road trip', 5, fetchFn);
    expect(results).toEqual([expect.objectContaining({
      id: 'public123',
      title: 'Road Trip Mix',
      owner: 'Public Owner',
      artworkUrl: 'https://i.scdn.co/image/cover',
      totalTracks: 42,
      sourceUrl: 'https://open.spotify.com/playlist/public123',
    })]);
    resetSpotifyResolverCaches();
  });

  it('does not require or call Spotify OAuth credentials', async () => {
    const oldId = process.env.SPOTIFY_CLIENT_ID;
    const oldSecret = process.env.SPOTIFY_CLIENT_SECRET;
    delete process.env.SPOTIFY_CLIENT_ID;
    delete process.env.SPOTIFY_CLIENT_SECRET;
    resetSpotifyResolverCaches();
    const fetchFn = vi.fn(async () => new Response('<html></html>', { status: 200 }));
    try {
      await expect(resolveSpotifyPlaylist('testplaylist123', fetchFn as typeof fetch))
        .rejects.toThrow('did not expose its session payload');
      expect(fetchFn).toHaveBeenCalledTimes(1);
    } finally {
      if (oldId === undefined) delete process.env.SPOTIFY_CLIENT_ID;
      else process.env.SPOTIFY_CLIENT_ID = oldId;
      if (oldSecret === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
      else process.env.SPOTIFY_CLIENT_SECRET = oldSecret;
      resetSpotifyResolverCaches();
    }
  });

});
