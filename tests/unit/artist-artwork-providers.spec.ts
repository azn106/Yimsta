import { describe, expect, it, vi } from 'vitest';
import { ArtistArtworkProviders } from '../../apps/worker/src/artist-artwork-providers.js';

const MBID = '01234567-89ab-cdef-0123-456789abcdef';

function createSharedRateLimitStore() {
  const expirations = new Map<string, number>();
  const acquisitions: number[] = [];
  return {
    acquisitions,
    async set(key: string, _value: string, _expiryMode: 'PX', ttl: number, _existenceMode: 'NX') {
      const now = Date.now();
      const expiresAt = expirations.get(key) ?? 0;
      if (expiresAt > now) return null;
      expirations.set(key, now + ttl);
      acquisitions.push(now);
      return 'OK';
    },
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('ArtistArtworkProviders', () => {
  it('accepts only one exact high-confidence MusicBrainz artist match', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({
      artists: [
        { id: MBID, name: 'Beyoncé', score: 100 },
        { id: '11234567-89ab-cdef-0123-456789abcdef', name: 'Beyonce Tribute', score: 99 },
      ],
    }));
    const providers = new ArtistArtworkProviders({ fetchImpl, minimumMusicBrainzIntervalMs: 1000, musicBrainzRateLimitStore: createSharedRateLimitStore() });
    await expect(providers.resolveMusicBrainzArtist('Beyoncé')).resolves.toBe(MBID);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('musicbrainz.org/ws/2/artist/');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toMatchObject({
      'user-agent': 'Yimsta/1.0 (https://github.com/azn106/Yimsta)',
    });
  });

  it('rejects ambiguous exact-name MusicBrainz matches', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      artists: [
        { id: MBID, name: 'The Artist', score: 100 },
        { id: '11234567-89ab-cdef-0123-456789abcdef', name: 'The Artist', score: 100 },
      ],
    }));
    const providers = new ArtistArtworkProviders({ fetchImpl, minimumMusicBrainzIntervalMs: 1000, musicBrainzRateLimitStore: createSharedRateLimitStore() });
    await expect(providers.resolveMusicBrainzArtist('The Artist')).resolves.toBeNull();
  });

  it('selects the most-liked Fanart.tv artistthumb portrait', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({
      artistthumb: [
        { url: 'https://images.example/low.jpg', likes: '2' },
        { url: 'https://images.example/high.jpg', likes: '19' },
      ],
    }));
    const providers = new ArtistArtworkProviders({
      fanartTvApiKey: 'test-project-key',
      fetchImpl,
    });
    await expect(providers.findPortrait(MBID)).resolves.toEqual({
      musicbrainzId: MBID,
      imageUrl: 'https://images.example/high.jpg',
      source: 'fanart.tv',
    });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('api_key=test-project-key');
  });

  it('uses TheAudioDB only when Fanart.tv has no usable portrait', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes('fanart.tv')) return jsonResponse({ artistthumb: [] });
      return jsonResponse({ artists: [{ strArtistThumb: 'https://images.example/fallback.jpg' }] });
    });
    const providers = new ArtistArtworkProviders({
      fanartTvApiKey: 'test-project-key',
      audioDbApiKey: 'test-audiodb-key',
      fetchImpl,
    });
    await expect(providers.findPortrait(MBID)).resolves.toEqual({
      musicbrainzId: MBID,
      imageUrl: 'https://images.example/fallback.jpg',
      source: 'theaudiodb',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not send MusicBrainz requests for ambiguous or unknown artist labels', async () => {
    const fetchImpl = vi.fn();
    const providers = new ArtistArtworkProviders({ fetchImpl, musicBrainzRateLimitStore: createSharedRateLimitStore() });
    await expect(providers.resolveMusicBrainzArtist('Unknown Artist')).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('spaces two MusicBrainz lookups inside one artwork job', async () => {
    const rateLimitStore = createSharedRateLimitStore();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/artist/01234567-89ab-cdef-0123-456789abcdef?')) {
        return jsonResponse({ id: '11234567-89ab-cdef-0123-456789abcdef', name: 'Different Artist' });
      }
      return jsonResponse({ artists: [{ id: MBID, name: 'The Artist', score: 100 }] });
    });
    const providers = new ArtistArtworkProviders({
      fetchImpl,
      minimumMusicBrainzIntervalMs: 1000,
      musicBrainzRateLimitStore: rateLimitStore,
    });

    await expect(providers.resolveMusicBrainzArtist('The Artist', MBID)).resolves.toBe(MBID);
    expect(rateLimitStore.acquisitions).toHaveLength(2);
    expect(rateLimitStore.acquisitions[1]! - rateLimitStore.acquisitions[0]!).toBeGreaterThanOrEqual(990);
  });

  it('enforces the MusicBrainz interval across separate provider instances', async () => {
    const sharedStore = createSharedRateLimitStore();
    const starts: number[] = [];
    const fetchImpl = vi.fn(async () => {
      starts.push(Date.now());
      return jsonResponse({ artists: [{ id: MBID, name: 'The Artist', score: 100 }] });
    });
    const firstWorker = new ArtistArtworkProviders({
      fetchImpl,
      minimumMusicBrainzIntervalMs: 1000,
      musicBrainzRateLimitStore: sharedStore,
    });
    const secondWorker = new ArtistArtworkProviders({
      fetchImpl,
      minimumMusicBrainzIntervalMs: 1000,
      musicBrainzRateLimitStore: sharedStore,
    });

    await Promise.all([
      firstWorker.resolveMusicBrainzArtist('The Artist'),
      secondWorker.resolveMusicBrainzArtist('The Artist'),
    ]);
    expect(starts).toHaveLength(2);
    expect(Math.abs(starts[1]! - starts[0]!)).toBeGreaterThanOrEqual(990);
  });


  it('propagates provider rate limits and server failures for BullMQ retry', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'temporarily unavailable' }, 503));
    const providers = new ArtistArtworkProviders({
      fanartTvApiKey: 'test-project-key',
      fetchImpl,
    });

    await expect(providers.findPortrait(MBID)).rejects.toThrow('HTTP 503');
  });

  it('does not convert network failures into a permanent no-artwork result', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network unavailable');
    });
    const providers = new ArtistArtworkProviders({
      fanartTvApiKey: 'test-project-key',
      fetchImpl,
    });

    await expect(providers.findPortrait(MBID)).rejects.toThrow('network unavailable');
  });

});
