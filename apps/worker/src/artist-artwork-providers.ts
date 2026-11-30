import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export type ArtistArtworkProviderSource = 'fanart.tv' | 'theaudiodb';

export interface ArtistArtworkCandidate {
  musicbrainzId: string;
  imageUrl: string;
  source: ArtistArtworkProviderSource;
}

export interface ArtistArtworkProviderConfig {
  fanartTvApiKey?: string;
  fanartTvClientKey?: string;
  audioDbApiKey?: string;
  userAgent?: string;
  minimumMusicBrainzIntervalMs?: number;
  fetchImpl?: typeof fetch;
  /** Shared Redis store used to enforce the provider limit across all worker processes. */
  musicBrainzRateLimitStore?: {
    set(key: string, value: string, expiryMode: 'PX', ttl: number, existenceMode: 'NX'): Promise<string | null>;
  };
}

interface MusicBrainzArtist {
  id?: string;
  name?: string;
  score?: number;
}

function normalizeArtistName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('en')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export class ArtistArtworkProviders {
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  private readonly minimumMusicBrainzIntervalMs: number;
  private readonly musicBrainzRateLimitStore?: ArtistArtworkProviderConfig['musicBrainzRateLimitStore'];

  constructor(private readonly config: ArtistArtworkProviderConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.userAgent = config.userAgent ?? 'Yimsta/1.0 (https://github.com/azn106/Yimsta)';
    this.minimumMusicBrainzIntervalMs = Math.max(1000, config.minimumMusicBrainzIntervalMs ?? 1100);
    this.musicBrainzRateLimitStore = config.musicBrainzRateLimitStore;
  }

  private async requestJson<T>(url: string, headers: Record<string, string> = {}): Promise<T | null> {
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    // A missing record is a valid negative lookup. Rate limits, provider outages,
    // authentication failures and network/parse errors must fail the BullMQ job so
    // retries can run instead of recording a false "no artwork" cooldown.
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Artwork metadata provider returned HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }

  private async acquireMusicBrainzRequestSlot(): Promise<void> {
    // A Redis NX+PX lease is the cross-process request gate. We deliberately do not
    // release it after the HTTP call: its TTL spaces request starts even if a worker
    // crashes or a response takes longer than expected. Redis errors fail closed.
    if (!this.musicBrainzRateLimitStore) {
      throw new Error('A shared Redis rate-limit store is required for MusicBrainz requests');
    }
    const key = 'yimsta:provider-rate-limit:musicbrainz';
    const token = crypto.randomUUID();
    while (true) {
      const acquired = await this.musicBrainzRateLimitStore.set(
        key,
        token,
        'PX',
        this.minimumMusicBrainzIntervalMs + 250,
        'NX',
      );
      if (acquired === 'OK') return;
      await delay(100);
    }
  }

  private async musicBrainzRequest(url: string): Promise<unknown | null> {
    await this.acquireMusicBrainzRequestSlot();
    return this.requestJson(url, { 'user-agent': this.userAgent });
  }

  async resolveMusicBrainzArtist(name: string, knownMusicBrainzId?: string | null): Promise<string | null> {
    const wanted = normalizeArtistName(name);
    if (!wanted || wanted === 'unknown artist') return null;

    if (knownMusicBrainzId && /^[0-9a-f-]{36}$/i.test(knownMusicBrainzId)) {
      const known = await this.musicBrainzRequest(
        `https://musicbrainz.org/ws/2/artist/${encodeURIComponent(knownMusicBrainzId)}?fmt=json`,
      ) as { id?: string; name?: string } | null;
      if (
        known?.id?.toLowerCase() === knownMusicBrainzId.toLowerCase() &&
        typeof known.name === 'string' &&
        normalizeArtistName(known.name) === wanted
      ) {
        return known.id;
      }
    }

    const query = encodeURIComponent(`artist:"${name}"`);
    const data = await this.musicBrainzRequest(
      `https://musicbrainz.org/ws/2/artist/?query=${query}&fmt=json&limit=10`,
    ) as { artists?: MusicBrainzArtist[] } | null;
    const exact = (data?.artists ?? []).filter((artist) =>
      typeof artist.id === 'string' &&
      typeof artist.name === 'string' &&
      normalizeArtistName(artist.name) === wanted &&
      Number(artist.score ?? 0) >= 95,
    );
    // Same-name artists are ambiguous without a stronger identity signal.
    if (exact.length !== 1) return null;
    return exact[0]!.id!;
  }

  async findPortrait(musicbrainzId: string): Promise<ArtistArtworkCandidate | null> {
    if (!/^[0-9a-f-]{36}$/i.test(musicbrainzId)) return null;

    if (this.config.fanartTvApiKey) {
      const url = new URL(`https://webservice.fanart.tv/v3.2/music/${musicbrainzId}`);
      url.searchParams.set('api_key', this.config.fanartTvApiKey);
      if (this.config.fanartTvClientKey) {
        url.searchParams.set('client_key', this.config.fanartTvClientKey);
      }
      const data = await this.requestJson<{ artistthumb?: Array<{ url?: string; likes?: string | number }> }>(
        url.toString(),
      );
      const portraits = (data?.artistthumb ?? [])
        .filter((entry) => typeof entry.url === 'string' && /^https:\/\//i.test(entry.url))
        .sort((a, b) => Number(b.likes ?? 0) - Number(a.likes ?? 0));
      if (portraits[0]?.url) {
        return { musicbrainzId, imageUrl: portraits[0].url, source: 'fanart.tv' };
      }
    }

    if (this.config.audioDbApiKey) {
      const url = `https://www.theaudiodb.com/api/v1/json/${encodeURIComponent(this.config.audioDbApiKey)}/artist-mb.php?i=${encodeURIComponent(musicbrainzId)}`;
      const data = await this.requestJson<{ artists?: Array<{ strArtistThumb?: string | null }> }>(url);
      const imageUrl = data?.artists?.find((artist) =>
        typeof artist.strArtistThumb === 'string' && /^https:\/\//i.test(artist.strArtistThumb),
      )?.strArtistThumb;
      if (imageUrl) {
        return { musicbrainzId, imageUrl, source: 'theaudiodb' };
      }
    }

    return null;
  }

  async findArtistPortrait(name: string, knownMusicBrainzId?: string | null): Promise<ArtistArtworkCandidate | null> {
    const musicbrainzId = await this.resolveMusicBrainzArtist(name, knownMusicBrainzId);
    if (!musicbrainzId) return null;
    return this.findPortrait(musicbrainzId);
  }
}
