import crypto from 'node:crypto';
import type { ResolvedTrack } from '@yimsta/contracts';
import {
  isUrlOrUri,
  isValidArtworkUrl,
  validateAndCanonicalizeYouTubeUrl,
  validateSpotifyUrl,
} from '@yimsta/shared';
import type { ExternalResolverPort } from './pipeline-service.js';

export interface CanonicalSongMetadata {
  title: string;
  artist: string;
  artists?: string[];
  album?: string;
  albumArtist?: string;
  artworkUrl?: string;
  duration?: number;
  trackNumber?: number;
  totalTracks?: number;
  discNumber?: number;
  releaseYear?: number;
  releaseDate?: string;
  genre?: string;
  spotifyId?: string;
  isrc?: string;
  inputUrl?: string;
  sourceType?: 'search' | 'spotify' | 'youtube' | 'custom';
  audioSourceUrl?: string;
  audioVideoId?: string;
  provenance?: string;
  confidence?: number;
}

export interface TrackIntent {
  rawTitle: string;
  coreTitle: string;
  mainArtist: string;
  featuredArtists: string[];
  allArtists: string[];
  isRemix: boolean;
  isLive: boolean;
  isKaraoke: boolean;
  isInstrumental: boolean;
  isAcoustic: boolean;
  isCover: boolean;
}

const PLAYLIST_ALBUM_PLACEHOLDERS = new Set([
  'spotify playlist',
  'youtube playlist',
  'youtube search',
  'playlist',
  'unknown album',
  'single',
  '',
]);

export function cleanString(str: string): string {
  if (!str) return '';
  return str
    .toLowerCase()
    .replace(/[\(\)\[\]\{\}\-_–—]/g, ' ')
    .replace(/[^\w\s]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectTrackIntent(title: string, artist: string): TrackIntent {
  let effectiveTitle = (title || '').trim();
  let effectiveArtist = (artist || '').trim();

  effectiveTitle = effectiveTitle.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();

  if (!effectiveArtist) {
    const byMatch = effectiveTitle.match(/^(.*?)\s+(?:by|from)\s+(.*)$/i);
    if (byMatch) {
      effectiveTitle = byMatch[1].trim();
      effectiveArtist = byMatch[2].trim();
    } else {
      const dashMatch = effectiveTitle.match(/^(.*?)\s*[-–—:]\s*(.*)$/);
      if (dashMatch) {
        effectiveArtist = dashMatch[1].trim();
        effectiveTitle = dashMatch[2].trim();
      } else {
        const featInMiddle = effectiveTitle.match(
          /^(.*?)\s+(?:featuring|feat\.?|ft\.?|with)\s+(.*)$/i,
        );
        if (featInMiddle) {
          const mainA = featInMiddle[1].trim();
          const rest = featInMiddle[2].trim();
          const restWords = rest.split(/\s+/);
          if (restWords.length > 1) {
            effectiveTitle = restWords.slice(-1)[0];
            effectiveArtist = `${mainA} feat. ${restWords.slice(0, -1).join(' ')}`;
          } else {
            effectiveTitle = mainA;
            effectiveArtist = rest;
          }
        }
      }
    }
  }

  effectiveTitle = effectiveTitle.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();

  const rawTitle = effectiveTitle;
  const rawArtist = effectiveArtist;

  const lowerTitle = rawTitle.toLowerCase();
  const lowerArtist = rawArtist.toLowerCase();

  const isRemix =
    /\b(remix|remixed|club mix|extended mix|vip mix|dub mix|mix)\b/i.test(lowerTitle) &&
    !/\b(original mix)\b/i.test(lowerTitle);
  const isLive = /\b(live|live at|live in|live from|in concert|unplugged)\b/i.test(lowerTitle);
  const isKaraoke =
    /\b(karaoke|sing-along|sing along|instrumental version)\b/i.test(lowerTitle) ||
    /\b(karaoke)\b/i.test(lowerArtist);
  const isInstrumental =
    /\b(instrumental|inst|backing track)\b/i.test(lowerTitle) && !isKaraoke;
  const isAcoustic = /\b(acoustic|stripped|unplugged)\b/i.test(lowerTitle);
  const isCover =
    /\b(cover|tribute|in the style of|originally performed by|made famous by)\b/i.test(
      lowerTitle,
    ) || /\b(tribute|karaoke band|all-stars|orchestra)\b/i.test(lowerArtist);

  const featuredArtists: string[] = [];
  const featMatch =
    rawTitle.match(/[\(\[\{]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^\]\)\}]+)[\)\]\}]/i) ||
    rawTitle.match(/\s+(?:feat\.?|ft\.?|featuring|with)\s+([^-,()]+)/i) ||
    rawArtist.match(/[\(\[\{]?\s*(?:feat\.?|ft\.?|featuring|with)\s+([^\]\)\}]+)[\)\]\}]?/i);

  if (featMatch && featMatch[1]) {
    const rawFeat = featMatch[1].trim();
    const parts = rawFeat
      .split(/[,&/]|(?:\s+and\s+)/i)
      .map((s) => s.trim())
      .filter(Boolean);
    featuredArtists.push(...parts);
  }

  const artistParts = rawArtist
    .split(/[,&/]|(?:\s+(?:feat\.?|ft\.?|featuring|with|and)\s+)/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const mainArtist = artistParts[0] || rawArtist || 'Unknown Artist';
  const additionalArtists = artistParts.slice(1);
  for (const a of additionalArtists) {
    if (!featuredArtists.includes(a)) {
      featuredArtists.push(a);
    }
  }

  let coreTitle = rawTitle
    .replace(/[\(\[\{]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^\]\)\}]+[\)\]\}]/gi, '')
    .replace(/\s+(?:feat\.?|ft\.?|featuring|with)\s+[^-,()]+/gi, '')
    .replace(
      /[\(\[\{]\s*(?:official\s+|hd\s+|4k\s+|hq\s+|cdq\s+|remaster(?:ed)?\s+|audio\s+|video\s+|music\s+|lyric(?:s)?\s*)*(?:video|audio|visualizer|lyric(?:s)?(?:\s+video)?|hd|4k|hq|cdq|explicit|clean|remaster(?:ed)?|hq\/cdq|cdq\/hq)\s*[\)\]\}]/gi,
      '',
    )
    .replace(/\s*-\s*(?:official\s+)?(?:music\s+)?(?:video|audio|lyrics)\s*$/gi, '')
    .trim();

  if (!coreTitle) coreTitle = rawTitle;

  const allArtists = Array.from(new Set([mainArtist, ...featuredArtists])).filter(Boolean);

  return {
    rawTitle,
    coreTitle,
    mainArtist,
    featuredArtists,
    allArtists,
    isRemix,
    isLive,
    isKaraoke,
    isInstrumental,
    isAcoustic,
    isCover,
  };
}

export function normalizeCanonicalMetadata(
  raw: Partial<CanonicalSongMetadata>,
): CanonicalSongMetadata {
  const title = (raw.title || '').trim() || 'Unknown Title';
  const artist = (raw.artist || '').trim() || 'Unknown Artist';

  const intent = detectTrackIntent(title, artist);

  let duration: number | undefined = undefined;
  if (typeof raw.duration === 'number' && !isNaN(raw.duration) && raw.duration > 0) {
    duration = raw.duration > 10000 ? Math.round(raw.duration / 1000) : Math.round(raw.duration);
  }

  let album: string | undefined = undefined;
  if (raw.album && typeof raw.album === 'string') {
    const trimmedAlbum = raw.album.trim();
    if (trimmedAlbum && !PLAYLIST_ALBUM_PLACEHOLDERS.has(trimmedAlbum.toLowerCase())) {
      album = trimmedAlbum;
    }
  }

  let artworkUrl: string | undefined = undefined;
  if (raw.artworkUrl && typeof raw.artworkUrl === 'string') {
    const trimmedArt = raw.artworkUrl.trim();
    if (isValidArtworkUrl(trimmedArt)) {
      artworkUrl = trimmedArt;
    }
  }

  const trackNumber =
    typeof raw.trackNumber === 'number' && raw.trackNumber > 0
      ? Math.floor(raw.trackNumber)
      : undefined;

  const discNumber =
    typeof raw.discNumber === 'number' && raw.discNumber > 0
      ? Math.floor(raw.discNumber)
      : undefined;

  const releaseYear =
    typeof raw.releaseYear === 'number' && raw.releaseYear > 1900 && raw.releaseYear < 2100
      ? Math.floor(raw.releaseYear)
      : undefined;

  const artistsList =
    Array.isArray(raw.artists) && raw.artists.length > 0
      ? Array.from(new Set(raw.artists.map((a) => String(a).trim()).filter(Boolean)))
      : intent.allArtists;

  return {
    title,
    artist,
    artists: artistsList,
    album,
    albumArtist: raw.albumArtist?.trim() || artistsList[0] || intent.mainArtist,
    artworkUrl,
    duration,
    trackNumber,
    totalTracks: raw.totalTracks,
    discNumber,
    releaseYear,
    releaseDate: raw.releaseDate,
    genre: raw.genre?.trim() || undefined,
    spotifyId: raw.spotifyId,
    isrc: raw.isrc,
    inputUrl: raw.inputUrl,
    sourceType: raw.sourceType || 'search',
    audioSourceUrl: raw.audioSourceUrl,
    audioVideoId: raw.audioVideoId,
    provenance: raw.provenance,
    confidence: raw.confidence,
  };
}

/**
 * Cleans YouTube "- Topic" channel metadata into clean artist/title pairs.
 */
export function normalizeTopicTrackMetadata(rawTitle: string, rawUploader: string): {
  title: string;
  artist: string;
  artists: string[];
} {
  let uploader = (rawUploader || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\bVEVO$/i, '')
    .replace(/\s+Official$/i, '')
    .trim();

  let title = (rawTitle || '').trim();
  let artist = uploader || 'Unknown Artist';

  const dashMatch = title.match(/^(.+?)\s*[-–—]\s*(.+)$/);
  if (dashMatch) {
    const candArtist = dashMatch[1].trim();
    const candTitle = dashMatch[2].trim();
    if (!uploader || cleanString(candArtist).includes(cleanString(uploader)) || cleanString(uploader).includes(cleanString(candArtist))) {
      artist = candArtist;
      title = candTitle;
    } else if (/youtube|various|unknown/i.test(uploader)) {
      artist = candArtist;
      title = candTitle;
    }
  }

  const intent = detectTrackIntent(title, artist);
  return {
    title: intent.coreTitle || title,
    artist: artist || intent.mainArtist,
    artists: intent.allArtists,
  };
}

// ---------------------------------------------------------------------------
// Spotify Resolver
// ---------------------------------------------------------------------------

export interface SpotifyResolvedTrack {
  title: string;
  artist: string;
  artists?: string[];
  albumArtist?: string;
  album: string;
  trackNumber?: number;
  totalTracks?: number;
  discNumber?: number;
  releaseYear?: number;
  releaseDate?: string;
  genre?: string;
  isrc?: string;
  duration?: number;
  artworkUrl?: string;
  spotifyId?: string;
  sourceUrl?: string;
  provenance?: string;
}

export interface SpotifyResolvedEntity {
  type: 'track' | 'album' | 'playlist';
  id?: string;
  spotifyId?: string;
  title: string;
  artist?: string;
  artworkUrl?: string;
  totalTracks: number;
  tracks: SpotifyResolvedTrack[];
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export function extractEmbedArtworkFromEntity(entity: any): string | null {
  if (!entity) return null;
  let bestCoverUrl: string | null = null;
  let bestCoverRes = 0;

  const coverArtSources = entity.coverArt?.sources;
  if (Array.isArray(coverArtSources) && coverArtSources.length > 0) {
    const validSources = coverArtSources.filter(
      (s: any) => s && typeof s.url === 'string' && isValidArtworkUrl(s.url),
    );
    if (validSources.length > 0) {
      validSources.sort((a: any, b: any) => {
        const resA =
          (Number(a.width) || 0) * (Number(a.height) || 0) ||
          Number(a.width) ||
          Number(a.height) ||
          0;
        const resB =
          (Number(b.width) || 0) * (Number(b.height) || 0) ||
          Number(b.width) ||
          Number(b.height) ||
          0;
        return resB - resA;
      });
      bestCoverUrl = validSources[0].url;
      bestCoverRes = (Number(validSources[0].width) || 0) * (Number(validSources[0].height) || 0);
    }
  }

  const visualIdentityImage = entity.visualIdentity?.image;
  if (visualIdentityImage) {
    const imageList = Array.isArray(visualIdentityImage)
      ? visualIdentityImage
      : [visualIdentityImage];
    const validImages = imageList.filter(
      (img: any) => img && typeof img.url === 'string' && isValidArtworkUrl(img.url),
    );
    if (validImages.length > 0) {
      validImages.sort((a: any, b: any) => {
        const resA =
          (Number(a.maxWidth) || 0) * (Number(a.maxHeight) || 0) ||
          Number(a.maxWidth) ||
          Number(a.maxHeight) ||
          0;
        const resB =
          (Number(b.maxWidth) || 0) * (Number(b.maxHeight) || 0) ||
          Number(b.maxWidth) ||
          Number(b.maxHeight) ||
          0;
        return resB - resA;
      });
      const highestVisualRes =
        (Number(validImages[0].maxWidth) || 0) * (Number(validImages[0].maxHeight) || 0);
      if (!bestCoverUrl || highestVisualRes > bestCoverRes) {
        bestCoverUrl = validImages[0].url;
      }
    }
  }

  return bestCoverUrl && isValidArtworkUrl(bestCoverUrl) ? bestCoverUrl : null;
}

const trackResolutionCache = new Map<string, SpotifyResolvedTrack>();
let cachedWebPlayerToken: { accessToken: string; expiresAt: number } | null = null;

export function resetSpotifyResolverCaches(): void {
  trackResolutionCache.clear();
  cachedWebPlayerToken = null;
}

const SPOTIFY_TOTP_SECRETS = [
  { secret: ',7/*F("rLJ2oxaKL^f+E1xvP@N', version: 61 },
  { secret: 'OmE{ZA.J^":0FG\\Uz?[@WW', version: 60 },
  { secret: '{iOFn;4}<1PFYKPV?5{%u14]M>/V0hDH', version: 59 },
];

function generateSpotifyTOTP(
  secretStr: string,
  timestamp = Date.now(),
  period = 30,
  digits = 6,
): string {
  const chars = secretStr.split('').map((ch, idx) => ch.charCodeAt(0) ^ ((idx % 33) + 9));
  const secretBuf = Buffer.from(chars.join(''), 'utf8');
  const counter = Math.floor(timestamp / 1000 / period);
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secretBuf).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const otp = binary % 10 ** digits;
  return otp.toString().padStart(digits, '0');
}

export async function getSpotifyWebPlayerToken(
  forceRefresh = false,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const now = Date.now();
  if (!forceRefresh && cachedWebPlayerToken && cachedWebPlayerToken.expiresAt > now + 30_000) {
    return cachedWebPlayerToken.accessToken;
  }

  if (process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET) {
    try {
      const basicAuth = Buffer.from(
        `${process.env.SPOTIFY_CLIENT_ID}:${process.env.SPOTIFY_CLIENT_SECRET}`,
      ).toString('base64');
      const credRes = await fetchFn('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(8000),
      });
      if (credRes.ok) {
        const credData = (await credRes.json()) as any;
        if (credData.access_token) {
          cachedWebPlayerToken = {
            accessToken: credData.access_token,
            expiresAt: now + (credData.expires_in || 3600) * 1000,
          };
          return credData.access_token;
        }
      }
    } catch {
      // Fallback to web player TOTP
    }
  }

  for (const s of SPOTIFY_TOTP_SECRETS) {
    try {
      const totp = generateSpotifyTOTP(s.secret, now);
      const params = new URLSearchParams({
        reason: 'transport',
        productType: 'web_player',
        totp,
        totpServer: 'unavailable',
        totpVer: String(s.version),
      });
      const res = await fetchFn(`https://open.spotify.com/api/token?${params.toString()}`, {
        headers: {
          'User-Agent': USER_AGENT,
          Referer: 'https://open.spotify.com/',
          Origin: 'https://open.spotify.com',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        if (data.accessToken) {
          const expiresAt =
            typeof data.accessTokenExpirationTimestampMs === 'number'
              ? data.accessTokenExpirationTimestampMs
              : now + 3600_000;
          cachedWebPlayerToken = { accessToken: data.accessToken, expiresAt };
          return data.accessToken;
        }
      }
    } catch {
      // Try next secret
    }
  }

  throw new Error('Failed to obtain Spotify access token');
}

function parsePathfinderItems(
  items: any[],
  offset: number,
  allTracks: SpotifyResolvedTrack[],
  seenSlots: Set<number>,
  seenUids?: Set<string>,
): SpotifyResolvedTrack[] {
  const result: SpotifyResolvedTrack[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const slotIndex = offset + i;
    if (seenSlots.has(slotIndex)) continue;
    seenSlots.add(slotIndex);

    const itemUid = item?.uid;
    if (itemUid && seenUids) {
      if (seenUids.has(itemUid)) continue;
      seenUids.add(itemUid);
    }

    const t = item?.itemV2?.data;
    if (!t || t.__typename !== 'Track') continue;

    const spotifyId = t.uri ? String(t.uri).replace('spotify:track:', '') : undefined;
    const title = t.name || 'Unknown Title';
    const artistsList: string[] =
      t.artists?.items?.map((a: any) => a.profile?.name).filter(Boolean) || [];
    const artist = artistsList.join(', ') || 'Unknown Artist';

    // CRITICAL: NEVER assign playlist name or playlist artwork as track album/artwork!
    const album = t.albumOfTrack?.name || 'Single';
    const sources: any[] = t.albumOfTrack?.coverArt?.sources || [];
    const bestSource = sources
      .filter((s) => s?.url && isValidArtworkUrl(s.url))
      .sort((a, b) => (Number(b.width) || 0) - (Number(a.width) || 0))[0];
    const artworkUrl = bestSource?.url;

    const releaseDateRaw =
      typeof t.albumOfTrack?.date?.isoString === 'string' ? t.albumOfTrack.date.isoString : undefined;
    let releaseYear: number | undefined;
    if (releaseDateRaw) {
      releaseYear = new Date(releaseDateRaw).getFullYear();
    }

    let duration: number | undefined;
    if (t.trackDuration?.totalMilliseconds) {
      duration = Math.round(t.trackDuration.totalMilliseconds / 1000);
    }

    result.push({
      title,
      artist,
      artists: artistsList.length > 0 ? artistsList : [artist],
      albumArtist: artistsList[0] || artist,
      album,
      duration,
      artworkUrl,
      releaseYear,
      releaseDate: releaseDateRaw ? releaseDateRaw.slice(0, 10) : undefined,
      trackNumber: typeof t.trackNumber === 'number' ? t.trackNumber : allTracks.length + result.length + 1,
      totalTracks:
        typeof t.albumOfTrack?.tracks?.totalCount === 'number'
          ? t.albumOfTrack.tracks.totalCount
          : undefined,
      discNumber: t.discNumber || 1,
      spotifyId,
      provenance: 'spotify',
    });
  }

  return result;
}

export async function resolveSpotifyTrack(
  id: string,
  fetchFn: typeof fetch = fetch,
): Promise<SpotifyResolvedEntity> {
  if (trackResolutionCache.has(id)) {
    const cached = trackResolutionCache.get(id)!;
    return {
      type: 'track',
      id,
      spotifyId: id,
      title: cached.title,
      artist: cached.artist,
      artworkUrl: cached.artworkUrl,
      totalTracks: 1,
      tracks: [{ ...cached }],
    };
  }

  let title = 'Unknown Title';
  let artist = 'Unknown Artist';
  let artistsList: string[] = [];
  let albumArtist: string | undefined;
  let album = 'Single';
  let duration = 0;
  let artworkUrl = '';
  let releaseYear: number | undefined;
  let releaseDate: string | undefined;
  let trackNumber = 1;
  let totalTracks: number | undefined;
  let discNumber = 1;
  let genre: string | undefined;

  try {
    const embedUrl = `https://open.spotify.com/embed/track/${id}`;
    const res = await fetchFn(embedUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });

    if (res.ok) {
      const html = await res.text();
      const nextDataMatch = html.match(
        /<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/,
      );
      if (nextDataMatch) {
        const data = JSON.parse(nextDataMatch[1]);
        const entity = data.props?.pageProps?.state?.data?.entity;
        if (entity) {
          title = entity.name || entity.title || title;
          artistsList = Array.isArray(entity.artists)
            ? entity.artists.map((a: any) => a.name).filter(Boolean)
            : [];
          artist = artistsList.join(', ') || entity.subtitle || artist;
          albumArtist = artistsList[0] || undefined;
          album = entity.album?.name || entity.albumTitle || album;
          if (entity.duration) {
            duration = Math.round(entity.duration / 1000);
          }
          const extractedArt = extractEmbedArtworkFromEntity(entity);
          if (extractedArt) {
            artworkUrl = extractedArt;
          }
          if (entity.releaseDate?.isoString || typeof entity.releaseDate === 'string') {
            const rawDate =
              typeof entity.releaseDate === 'string'
                ? entity.releaseDate
                : entity.releaseDate.isoString;
            if (rawDate) {
              releaseDate = String(rawDate).slice(0, 10);
              const parsedYear = new Date(rawDate).getFullYear();
              if (!isNaN(parsedYear)) releaseYear = parsedYear;
            }
          }
        }
      }
    }
  } catch {
    // Fallback below
  }

  if (
    title !== 'Unknown Title' &&
    (album === 'Single' || !artworkUrl || !releaseYear || !genre)
  ) {
    try {
      const itunesRes = await fetchFn(
        `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${title}`)}&entity=song&limit=3`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (itunesRes.ok) {
        const itunesData = (await itunesRes.json()) as any;
        const cleanedT = cleanString(title);
        const match =
          itunesData.results?.find((r: any) => {
            const rTitle = cleanString(r.trackName);
            return rTitle.includes(cleanedT) || cleanedT.includes(rTitle);
          }) || itunesData.results?.[0];

        if (match) {
          album = album === 'Single' && match.collectionName ? match.collectionName : album;
          if (!albumArtist && match.collectionArtistName) {
            albumArtist = String(match.collectionArtistName).trim() || undefined;
          }
          if (!artworkUrl && match.artworkUrl100 && isValidArtworkUrl(match.artworkUrl100)) {
            artworkUrl = match.artworkUrl100.replace('100x100bb', '600x600bb');
          }
          if (match.releaseDate) {
            if (!releaseDate) releaseDate = String(match.releaseDate).slice(0, 10);
            if (!releaseYear) releaseYear = new Date(match.releaseDate).getFullYear();
          }
          if (!duration && match.trackTimeMillis) {
            duration = Math.round(match.trackTimeMillis / 1000);
          }
          if (typeof match.trackNumber === 'number' && match.trackNumber > 0) {
            trackNumber = match.trackNumber;
          }
          if (typeof match.trackCount === 'number' && match.trackCount > 0) {
            totalTracks = match.trackCount;
          }
          if (typeof match.discNumber === 'number' && match.discNumber > 0) {
            discNumber = match.discNumber;
          }
          if (!genre && typeof match.primaryGenreName === 'string' && match.primaryGenreName.trim()) {
            genre = match.primaryGenreName.trim();
          }
        }
      }
    } catch {
      // Optional enrichment
    }
  }

  const normalizedTrackArtists =
    artistsList.length > 0 ? artistsList : detectTrackIntent(title, artist).allArtists;

  const track: SpotifyResolvedTrack = {
    title,
    artist,
    artists: normalizedTrackArtists,
    albumArtist: albumArtist || normalizedTrackArtists[0] || artist,
    album,
    duration,
    artworkUrl: artworkUrl || undefined,
    releaseYear,
    releaseDate,
    trackNumber,
    totalTracks,
    discNumber,
    genre,
    spotifyId: id,
    provenance: 'spotify',
  };

  if (title !== 'Unknown Title') {
    trackResolutionCache.set(id, track);
  }

  return {
    type: 'track',
    id,
    spotifyId: id,
    title,
    artist,
    artworkUrl: artworkUrl || undefined,
    totalTracks: 1,
    tracks: [track],
  };
}

export async function resolveSpotifyAlbum(
  id: string,
  fetchFn: typeof fetch = fetch,
): Promise<SpotifyResolvedEntity> {
  let albumTitle = 'Spotify Album';
  let albumArtist = 'Unknown Artist';
  let artworkUrl = '';
  let releaseYear: number | undefined;
  let releaseDate: string | undefined;
  const tracks: SpotifyResolvedTrack[] = [];

  try {
    const oembedRes = await fetchFn(
      `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/album/${id}`)}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (oembedRes.ok) {
      const oembedData = (await oembedRes.json()) as any;
      albumTitle = oembedData.title || albumTitle;
      if (isValidArtworkUrl(oembedData.thumbnail_url)) {
        artworkUrl = oembedData.thumbnail_url;
      }
    }
  } catch {
    // Continue to embed
  }

  try {
    const res = await fetchFn(`https://open.spotify.com/embed/album/${id}`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) {
      const html = await res.text();
      const nextDataMatch = html.match(
        /<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/,
      );
      if (nextDataMatch) {
        const data = JSON.parse(nextDataMatch[1]);
        const entity = data.props?.pageProps?.state?.data?.entity;
        if (entity) {
          albumTitle = entity.name || entity.title || albumTitle;
          albumArtist =
            entity.artists?.map((a: any) => a.name).join(', ') ||
            entity.subtitle ||
            albumArtist;
          const art = extractEmbedArtworkFromEntity(entity);
          if (art) artworkUrl = art;
          if (entity.releaseDate) {
            const rawDate =
              typeof entity.releaseDate === 'string'
                ? entity.releaseDate
                : entity.releaseDate.isoString;
            if (rawDate) {
              releaseDate = String(rawDate).slice(0, 10);
              const parsedY = new Date(rawDate).getFullYear();
              if (!isNaN(parsedY)) releaseYear = parsedY;
            }
          }
          if (Array.isArray(entity.trackList) && entity.trackList.length > 0) {
            const total = entity.trackList.length;
            entity.trackList.forEach((t: any, idx: number) => {
              const trackArtist = t.subtitle || albumArtist;
              tracks.push({
                title: t.title || t.name || `Track ${idx + 1}`,
                artist: trackArtist,
                artists: detectTrackIntent(t.title || '', trackArtist).allArtists,
                albumArtist,
                album: albumTitle,
                trackNumber: t.trackNumber || idx + 1,
                totalTracks: total,
                discNumber: t.discNumber || 1,
                duration: t.duration ? Math.round(t.duration / 1000) : undefined,
                artworkUrl: artworkUrl || undefined,
                releaseYear,
                releaseDate,
                spotifyId: t.uri ? String(t.uri).replace('spotify:track:', '') : undefined,
                provenance: 'spotify',
              });
            });
          }
        }
      }
    }
  } catch {
    // Fallback to iTunes
  }

  if (tracks.length === 0 && albumTitle !== 'Spotify Album') {
    try {
      const itunesRes = await fetchFn(
        `https://itunes.apple.com/search?term=${encodeURIComponent(albumTitle)}&entity=song&limit=100`,
        { signal: AbortSignal.timeout(8000) },
      );
      if (itunesRes.ok) {
        const itunesData = (await itunesRes.json()) as any;
        if (itunesData.results?.length) {
          albumArtist = itunesData.results[0].artistName || albumArtist;
          if (!artworkUrl && isValidArtworkUrl(itunesData.results[0].artworkUrl100)) {
            artworkUrl = itunesData.results[0].artworkUrl100.replace('100x100bb', '600x600bb');
          }
          itunesData.results.forEach((item: any, idx: number) => {
            const itemArtist = item.artistName || albumArtist;
            tracks.push({
              title: item.trackName || `Track ${idx + 1}`,
              artist: itemArtist,
              artists: detectTrackIntent(item.trackName || '', itemArtist).allArtists,
              albumArtist: item.collectionArtistName || albumArtist,
              album: item.collectionName || albumTitle,
              trackNumber: item.trackNumber || idx + 1,
              totalTracks: item.trackCount || itunesData.results.length,
              discNumber: item.discNumber || 1,
              releaseYear: item.releaseDate
                ? new Date(item.releaseDate).getFullYear()
                : releaseYear,
              releaseDate: item.releaseDate ? String(item.releaseDate).slice(0, 10) : releaseDate,
              genre: item.primaryGenreName || undefined,
              duration: Math.round((item.trackTimeMillis || 0) / 1000),
              artworkUrl:
                item.artworkUrl100 && isValidArtworkUrl(item.artworkUrl100)
                  ? item.artworkUrl100.replace('100x100bb', '600x600bb')
                  : artworkUrl || undefined,
              provenance: 'itunes',
            });
          });
        }
      }
    } catch {
      // Ignore
    }
  }

  return {
    type: 'album',
    id,
    spotifyId: id,
    title: albumTitle,
    artist: albumArtist,
    artworkUrl: artworkUrl || undefined,
    totalTracks: tracks.length,
    tracks,
  };
}

export async function resolveSpotifyPlaylist(
  id: string,
  fetchFn: typeof fetch = fetch,
): Promise<SpotifyResolvedEntity> {
  let playlistTitle = 'Spotify Playlist';
  let playlistArtworkUrl = '';
  const seenSlots = new Set<number>();
  const seenUids = new Set<string>();
  const allTracks: SpotifyResolvedTrack[] = [];
  let expectedTotal = 0;

  try {
    const oembedRes = await fetchFn(
      `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/playlist/${id}`)}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (oembedRes.ok) {
      const oembedData = (await oembedRes.json()) as any;
      playlistTitle = oembedData.title || playlistTitle;
      if (isValidArtworkUrl(oembedData.thumbnail_url)) {
        playlistArtworkUrl = oembedData.thumbnail_url;
      }
    }
  } catch {
    // Continue
  }

  let graphQLSucceeded = false;
  try {
    let token = await getSpotifyWebPlayerToken(false, fetchFn);
    let offset = 0;
    const limit = 100;
    const sha256Hash = '21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf';

    while (true) {
      const operationName = offset === 0 ? 'fetchPlaylist' : 'fetchPlaylistContents';
      const queryParams = new URLSearchParams({
        operationName,
        variables: JSON.stringify({
          uri: `spotify:playlist:${id}`,
          offset,
          limit,
          enableWatchFeedEntrypoint: false,
          includeEpisodeContentRatingsV2: false,
        }),
        extensions: JSON.stringify({
          persistedQuery: { version: 1, sha256Hash },
        }),
      });

      const makeRequest = (authToken: string) =>
        fetchFn(
          `https://api-partner.spotify.com/pathfinder/v1/query?${queryParams.toString()}`,
          {
            headers: {
              Authorization: `Bearer ${authToken}`,
              'User-Agent': USER_AGENT,
              Origin: 'https://open.spotify.com',
              Referer: 'https://open.spotify.com/',
            },
            signal: AbortSignal.timeout(15000),
          },
        );

      let res = await makeRequest(token);
      if (res.status === 401) {
        token = await getSpotifyWebPlayerToken(true, fetchFn);
        res = await makeRequest(token);
      }
      if (res.status === 429) {
        const retryHeader = res.headers.get('retry-after');
        const waitSec = retryHeader
          ? Math.min(10, Math.max(1, parseInt(retryHeader, 10) || 1))
          : 1;
        await new Promise((r) => setTimeout(r, waitSec * 1000));
        res = await makeRequest(token);
      }
      if (res.status >= 500) {
        await new Promise((r) => setTimeout(r, 600));
        res = await makeRequest(token);
      }
      if (!res.ok) {
        throw new Error(`Spotify Pathfinder HTTP ${res.status}`);
      }

      const json = (await res.json()) as any;
      if (json.errors?.length) {
        throw new Error(`Spotify Pathfinder GraphQL error: ${json.errors[0]?.message}`);
      }
      const pl = json?.data?.playlistV2;
      if (!pl) throw new Error('Missing playlistV2 in Spotify response');

      if (offset === 0) {
        playlistTitle = pl.name || playlistTitle;
        expectedTotal = pl.content?.totalCount || 0;
        const sources = pl.images?.items?.[0]?.sources;
        if (Array.isArray(sources) && sources.length > 0) {
          const validSources = sources.filter(
            (s: any) => s?.url && isValidArtworkUrl(s.url),
          );
          if (validSources.length > 0) {
            validSources.sort((a: any, b: any) => (Number(b.width) || 0) - (Number(a.width) || 0));
            playlistArtworkUrl = validSources[0].url;
          }
        }
      }

      const rawItems = pl.content?.items || [];
      if (rawItems.length === 0) {
        if (expectedTotal > 0 && offset < expectedTotal) {
          throw new Error(
            `Spotify playlist pagination ended prematurely at ${offset}/${expectedTotal}`,
          );
        }
        break;
      }

      const prevCount = allTracks.length;
      const parsedPage = parsePathfinderItems(rawItems, offset, allTracks, seenSlots, seenUids);
      allTracks.push(...parsedPage);
      offset += rawItems.length;

      if (offset >= expectedTotal || rawItems.length < limit) break;
      if (allTracks.length === prevCount && parsedPage.length === 0 && rawItems.length === 0) {
        break;
      }
    }

    if (expectedTotal > 0 && allTracks.length === 0) {
      throw new Error(`Spotify playlist had ${expectedTotal} items but 0 playable tracks`);
    }
    graphQLSucceeded = true;
  } catch (err: any) {
    if (allTracks.length > 0 || expectedTotal > 0) {
      throw new Error(`Failed to complete playlist pagination: ${err?.message || err}`);
    }
  }

  if (!graphQLSucceeded && allTracks.length === 0) {
    try {
      const res = await fetchFn(`https://open.spotify.com/embed/playlist/${id}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const html = await res.text();
        const nextDataMatch = html.match(
          /<script id="__NEXT_DATA__" type="application\/json">([^<]+)<\/script>/,
        );
        if (nextDataMatch) {
          const data = JSON.parse(nextDataMatch[1]);
          const entity = data.props?.pageProps?.state?.data?.entity;
          if (entity) {
            playlistTitle = entity.name || entity.title || playlistTitle;
            if (!playlistArtworkUrl || !isValidArtworkUrl(playlistArtworkUrl)) {
              const art = extractEmbedArtworkFromEntity(entity);
              if (art) playlistArtworkUrl = art;
            }
            if (Array.isArray(entity.trackList)) {
              for (const [idx, t] of entity.trackList.entries()) {
                const spotifyId = t.uri ? String(t.uri).replace('spotify:track:', '') : undefined;
                allTracks.push({
                  title: t.title || t.name || `Track ${idx + 1}`,
                  artist: t.subtitle || 'Unknown Artist',
                  // CRITICAL: NEVER inherit playlistTitle or playlistArtworkUrl onto tracks!
                  album: 'Single',
                  trackNumber: idx + 1,
                  duration: t.duration ? Math.round(t.duration / 1000) : undefined,
                  artworkUrl: undefined,
                  spotifyId,
                });
              }
            }
          }
        }
      }
    } catch {
      // Ignore embed failure
    }
  }

  // Enrich missing album/artwork cleanly on individual tracks (never copying playlist metadata)
  const concurrency = 5;
  for (let i = 0; i < allTracks.length; i += concurrency) {
    const batch = allTracks.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (t, batchIdx) => {
        const idx = i + batchIdx;
        if (t.album && t.album !== 'Single' && t.artworkUrl) return;
        if (t.spotifyId) {
          try {
            const trRes = await resolveSpotifyTrack(t.spotifyId, fetchFn);
            const tr = trRes.tracks[0];
            if (tr) {
              allTracks[idx] = {
                ...t,
                title: tr.title !== 'Unknown Title' ? tr.title : t.title,
                artist: tr.artist !== 'Unknown Artist' ? tr.artist : t.artist,
                artists: tr.artists ?? t.artists,
                albumArtist: tr.albumArtist ?? t.albumArtist,
                album: tr.album && tr.album !== 'Single' ? tr.album : t.album || 'Single',
                artworkUrl: tr.artworkUrl || t.artworkUrl,
                trackNumber: tr.trackNumber ?? t.trackNumber,
                totalTracks: tr.totalTracks ?? t.totalTracks,
                discNumber: tr.discNumber ?? t.discNumber,
                releaseYear: tr.releaseYear || t.releaseYear,
                releaseDate: tr.releaseDate || t.releaseDate,
                genre: tr.genre || t.genre,
                isrc: tr.isrc || t.isrc,
                duration: tr.duration || t.duration,
                provenance: tr.provenance || t.provenance,
              };
            }
          } catch {
            // Keep existing track metadata
          }
        }
      }),
    );
  }

  return {
    type: 'playlist',
    id,
    spotifyId: id,
    title: playlistTitle,
    artworkUrl: playlistArtworkUrl || undefined,
    totalTracks: allTracks.length,
    tracks: allTracks,
  };
}

export async function resolveSpotifyEntity(
  urlOrUri: string,
  fetchFn: typeof fetch = fetch,
): Promise<SpotifyResolvedEntity> {
  const checked = validateSpotifyUrl(urlOrUri);
  if (!checked.valid || !checked.type || !checked.id) {
    throw new Error(checked.error || 'Invalid Spotify URL or URI');
  }
  if (checked.type === 'track') return resolveSpotifyTrack(checked.id, fetchFn);
  if (checked.type === 'album') return resolveSpotifyAlbum(checked.id, fetchFn);
  return resolveSpotifyPlaylist(checked.id, fetchFn);
}

// ---------------------------------------------------------------------------
// YouTube Matching & Scoring Engine
// ---------------------------------------------------------------------------

export interface SpotifyTrackMeta {
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  releaseYear?: number;
}

export interface YouTubeCandidate {
  id: string;
  url: string;
  title: string;
  artist: string;
  album?: string;
  duration: number;
  durationText?: string;
  isTopic?: boolean;
  isOfficial?: boolean;
  hasOfficialAudioBadge?: boolean;
  thumbnailUrl?: string;
}

export interface MatchedResult {
  candidate: YouTubeCandidate;
  score: number;
  durationDiff: number;
  isCloseDuration: boolean;
  isLowConfidence?: boolean;
}

export function parseDurationSeconds(text?: string): number {
  if (!text) return 0;
  const clean = text.trim().replace(/[^\d:]/g, '');
  const parts = clean.split(':').map((p) => parseInt(p, 10));
  if (parts.some(isNaN) || parts.length === 0) return 0;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

export function isTopicChannel(uploader: string, queryOrArtist: string): boolean {
  const cleanUploader = cleanString(uploader);
  const cleanTarget = cleanString(queryOrArtist);
  if (!cleanUploader.includes('topic')) return false;
  const topicBase = cleanUploader.replace(/\btopic\b/g, '').trim();
  if (!topicBase) return false;
  if (cleanTarget) {
    if (cleanTarget.includes(topicBase) || topicBase.includes(cleanTarget)) return true;
    const tokens = topicBase.split(' ').filter((w) => w.length > 2);
    if (tokens.length > 0 && tokens.every((t) => cleanTarget.includes(t))) return true;
    return false;
  }
  return true;
}

const KNOWN_OFFICIAL_LABELS = [
  'vevo',
  'sony music',
  'warner music',
  'universal music',
  'rca records',
  'atlantic records',
  'columbia records',
  'interscope',
  'def jam',
  'republic records',
  'epic records',
  'capitol records',
  'virgin records',
  'island records',
  'elektra',
  'geffen records',
  'motown',
  'fueled by ramen',
  'spinnin records',
  'monstercat',
  'ultra records',
];

export function isOfficialArtistOrLabel(uploader: string, queryOrArtist: string): boolean {
  const cleanUploader = cleanString(uploader.replace(/([a-z])([A-Z])/g, '$1 $2'));
  const cleanTarget = cleanString(queryOrArtist);
  if (!cleanUploader) return false;

  if (cleanUploader.includes('vevo')) {
    const vevoBase = cleanUploader.replace(/vevo/g, '').trim();
    if (!cleanTarget || !vevoBase) return false;
    const artistTokens = vevoBase.split(' ').filter((w) => w.length > 2);
    return (
      cleanTarget.includes(vevoBase) ||
      (artistTokens.length > 0 && artistTokens.every((t) => cleanTarget.includes(t)))
    );
  }

  for (const label of KNOWN_OFFICIAL_LABELS) {
    if (cleanUploader.includes(label)) return true;
  }

  if (cleanTarget) {
    if (cleanTarget.includes(cleanUploader) || cleanUploader.includes(cleanTarget)) return true;
    const uploaderTokens = cleanUploader
      .split(' ')
      .filter((w) => w.length > 2 && w !== 'official');
    if (uploaderTokens.length > 0 && uploaderTokens.every((t) => cleanTarget.includes(t))) {
      return true;
    }
  }

  return false;
}

export async function searchYouTubeCandidates(
  query: string,
  fetchFn: typeof fetch = fetch,
): Promise<YouTubeCandidate[]> {
  const candidates: YouTubeCandidate[] = [];
  const seenIds = new Set<string>();

  // 1. YouTube Music WEB_REMIX Songs filter
  try {
    const ytMusicRes = await fetchFn(
      'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          Referer: 'https://music.youtube.com/',
          Origin: 'https://music.youtube.com',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: '1.20240401.01.00',
              hl: 'en',
              gl: 'US',
            },
          },
          query,
          params: 'Eg-KAQwIABAAGAEgASgB',
        }),
        signal: AbortSignal.timeout(8000),
      },
    );

    if (ytMusicRes.ok) {
      const data = (await ytMusicRes.json()) as any;
      const sectionList =
        data.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
          ?.sectionListRenderer?.contents || data.contents?.sectionListRenderer?.contents;

      if (Array.isArray(sectionList)) {
        for (const sec of sectionList) {
          const items =
            sec.itemSectionRenderer?.contents ||
            sec.musicShelfRenderer?.contents ||
            sec.musicCardShelfRenderer?.contents ||
            [];

          for (const item of items) {
            const r = item.musicResponsiveListItemRenderer;
            if (!r) continue;
            const videoId =
              r.playlistItemData?.videoId ||
              r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
                ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
              r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
                ?.navigationEndpoint?.watchEndpoint?.videoId;

            if (!videoId || seenIds.has(videoId)) continue;

            const title =
              r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
                ?.text || '';
            const col1Runs =
              r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
            const col2Runs =
              r.flexColumns?.[2]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
            const fixedRuns =
              r.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs || [];

            const allRuns = [...col1Runs, ...col2Runs, ...fixedRuns];
            let durationText = '';
            let artist = '';
            let album = '';

            for (const run of allRuns) {
              const txt = run.text?.trim();
              if (txt && /^\d+:\d{2}(:\d{2})?$/.test(txt)) {
                durationText = txt;
              }
            }

            const artistRuns = col1Runs.filter((x: any) => {
              const pageType =
                x.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
                  ?.browseEndpointContextMusicConfig?.pageType;
              if (pageType === 'MUSIC_PAGE_TYPE_ARTIST') return true;
              return (
                x.text &&
                x.text !== ' • ' &&
                !x.text.includes('plays') &&
                !x.text.includes('views') &&
                x.text !== 'Song' &&
                x.text !== 'Video' &&
                !/^\d+:\d{2}(:\d{2})?$/.test(x.text?.trim() || '')
              );
            });
            if (artistRuns.length > 0) {
              artist = artistRuns.map((a: any) => a.text).join(', ');
            }

            const albumRun = col1Runs.find(
              (x: any) =>
                x.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
                  ?.browseEndpointContextMusicConfig?.pageType === 'MUSIC_PAGE_TYPE_ALBUM',
            );
            if (albumRun?.text) album = albumRun.text;

            const musicVideoType =
              r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
                ?.navigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs
                ?.watchEndpointMusicConfig?.musicVideoType;
            const isArtistChannel = col1Runs.some(
              (x: any) =>
                x.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
                  ?.browseEndpointContextMusicConfig?.pageType === 'MUSIC_PAGE_TYPE_ARTIST',
            );
            const isUserChannel = col1Runs.some(
              (x: any) =>
                x.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
                  ?.browseEndpointContextMusicConfig?.pageType === 'MUSIC_PAGE_TYPE_USER_CHANNEL',
            );

            const lowerTitle = title.toLowerCase();
            let isTopic = isTopicChannel(artist, query);
            let isOfficial = false;
            if (isUserChannel || musicVideoType === 'MUSIC_VIDEO_TYPE_UGC') {
              isTopic = false;
              isOfficial = false;
            } else if (isTopic) {
              isOfficial = true;
            } else if (
              isArtistChannel ||
              musicVideoType === 'MUSIC_VIDEO_TYPE_OMV' ||
              musicVideoType === 'MUSIC_VIDEO_TYPE_ATV'
            ) {
              isOfficial = isOfficialArtistOrLabel(artist, query);
            }

            const thumb =
              r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url || '';

            seenIds.add(videoId);
            candidates.push({
              id: videoId,
              url: `https://www.youtube.com/watch?v=${videoId}`,
              title,
              artist,
              album,
              duration: parseDurationSeconds(durationText),
              durationText,
              isTopic,
              isOfficial,
              hasOfficialAudioBadge:
                lowerTitle.includes('official audio') || lowerTitle.includes('official video'),
              thumbnailUrl: thumb,
            });
          }
        }
      }
    }
  } catch {
    // Fallback to WEB search below
  }

  // 2. YouTube InnerTube WEB search
  try {
    const ytRes = await fetchFn('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({
        context: {
          client: {
            hl: 'en',
            gl: 'US',
            clientName: 'WEB',
            clientVersion: '2.20240401.00.00',
          },
        },
        query: `${query} audio`,
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (ytRes.ok) {
      const data = (await ytRes.json()) as any;
      const contents =
        data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
          ?.contents;
      if (Array.isArray(contents)) {
        for (const section of contents) {
          const items = section.itemSectionRenderer?.contents;
          if (!Array.isArray(items)) continue;
          for (const item of items) {
            const v = item.videoRenderer;
            if (!v || !v.videoId) continue;

            const title = v.title?.runs?.[0]?.text || '';
            const uploader = v.ownerText?.runs?.[0]?.text || '';
            const durationText = v.lengthText?.simpleText || '';
            const durSec = parseDurationSeconds(durationText);
            const lowerTitle = title.toLowerCase();

            const isTopic = isTopicChannel(uploader, query);
            const isOfficial = isTopic || isOfficialArtistOrLabel(uploader, query);
            const thumb = v.thumbnail?.thumbnails?.slice(-1)[0]?.url || '';

            if (seenIds.has(v.videoId)) {
              const existing = candidates.find((c) => c.id === v.videoId);
              if (existing) {
                if (existing.duration === 0 && durSec > 0) {
                  existing.duration = durSec;
                  existing.durationText = durationText;
                }
                if (isOfficial) existing.isOfficial = true;
                if (isTopic) existing.isTopic = true;
                if (!existing.thumbnailUrl && thumb) existing.thumbnailUrl = thumb;
              }
              continue;
            }

            seenIds.add(v.videoId);
            candidates.push({
              id: v.videoId,
              url: `https://www.youtube.com/watch?v=${v.videoId}`,
              title,
              artist: uploader,
              duration: durSec,
              durationText,
              isTopic,
              isOfficial,
              hasOfficialAudioBadge:
                lowerTitle.includes('official audio') || lowerTitle.includes('official video'),
              thumbnailUrl: thumb,
            });
          }
        }
      }
    }
  } catch {
    // Ignore WEB search network failures
  }

  return candidates;
}

export function scoreCandidate(
  spotifyTrack: SpotifyTrackMeta,
  candidate: YouTubeCandidate,
): MatchedResult {
  let score = 0;

  const targetIntent = detectTrackIntent(spotifyTrack.title, spotifyTrack.artist);
  const candIntent = detectTrackIntent(candidate.title, candidate.artist);

  const cleanTargetCoreTitle = cleanString(targetIntent.coreTitle);
  const cleanCandCoreTitle = cleanString(candIntent.coreTitle);
  const cleanTargetArtist = cleanString(targetIntent.mainArtist);
  const cleanCandArtist = cleanString(
    (candidate.artist || '').replace(/([a-z])([A-Z])/g, '$1 $2'),
  );
  const cleanCandTitle = cleanString(candidate.title);

  // 1. Core Title Similarity
  if (cleanCandCoreTitle === cleanTargetCoreTitle) {
    score += 100;
  } else if (
    cleanCandTitle.includes(cleanTargetCoreTitle) ||
    cleanCandCoreTitle.includes(cleanTargetCoreTitle)
  ) {
    score += 80;
  } else {
    const targetWords = cleanTargetCoreTitle.split(' ').filter((w) => w.length > 2);
    const matchedWords = targetWords.filter((w) => cleanCandTitle.includes(w));
    if (targetWords.length > 0) {
      const ratio = matchedWords.length / targetWords.length;
      if (ratio >= 0.7) score += Math.round(ratio * 70);
      else if (ratio >= 0.5) score += Math.round(ratio * 50);
      else score -= 40;
    }
  }

  // 2. Primary & Featured Artist Agreement
  let primaryArtistMatched = false;
  const hasTargetArtist = Boolean(
    cleanTargetArtist && cleanTargetArtist !== 'unknown artist',
  );
  if (!hasTargetArtist) {
    primaryArtistMatched = true;
  } else if (
    cleanCandArtist.includes(cleanTargetArtist) ||
    cleanCandTitle.includes(cleanTargetArtist)
  ) {
    score += 50;
    primaryArtistMatched = true;
  } else {
    const artistTokens = cleanTargetArtist.split(' ').filter((w) => w.length > 2);
    const matchedTokens = artistTokens.filter(
      (t) => cleanCandArtist.includes(t) || cleanCandTitle.includes(t),
    );
    if (artistTokens.length > 0 && matchedTokens.length / artistTokens.length >= 0.5) {
      score += 35;
      primaryArtistMatched = true;
    }
  }

  if (hasTargetArtist && !primaryArtistMatched) {
    score -= 110;
  }

  if (targetIntent.featuredArtists.length > 0) {
    for (const feat of targetIntent.featuredArtists) {
      const cleanFeat = cleanString(feat);
      if (cleanFeat && (cleanCandTitle.includes(cleanFeat) || cleanCandArtist.includes(cleanFeat))) {
        score += 15;
        break;
      }
    }
  }

  // 3. Official Release / Topic / Label Bonuses
  if (candidate.isTopic && primaryArtistMatched) score += 50;
  else if (candidate.isTopic) score += 20;

  if (candidate.isOfficial) score += 35;
  if (candidate.isOfficial && cleanString(candidate.artist).includes('vevo')) score += 25;
  if (candidate.hasOfficialAudioBadge || cleanCandTitle.includes('official audio')) score += 15;

  // 4. Version Intent Penalties
  if (candIntent.isCover || candIntent.isKaraoke || candIntent.isInstrumental) {
    if (!targetIntent.isCover && !targetIntent.isKaraoke && !targetIntent.isInstrumental) {
      score -= 250;
    }
  }

  const unwantedPhrases = [
    'in the style of',
    'made famous by',
    'originally performed by',
    'backing track',
    'karaoke version',
  ];
  for (const phrase of unwantedPhrases) {
    if (cleanCandTitle.includes(phrase) && !cleanTargetCoreTitle.includes(phrase)) {
      score -= 250;
    }
  }

  if (candIntent.isLive && !targetIntent.isLive) score -= 160;
  else if (candIntent.isLive && targetIntent.isLive) score += 40;

  if (candIntent.isRemix && !targetIntent.isRemix) score -= 160;
  else if (candIntent.isRemix && targetIntent.isRemix) score += 40;

  if (candIntent.isAcoustic && !targetIntent.isAcoustic) score -= 90;

  const alteredTerms = [
    'slowed',
    'reverb',
    'sped up',
    'speed up',
    'nightcore',
    '8d audio',
    '8d',
    'bass boosted',
  ];
  for (const term of alteredTerms) {
    if (cleanCandTitle.includes(term)) score -= 200;
  }

  if (
    cleanCandTitle.includes('1 hour') ||
    cleanCandTitle.includes('playlist') ||
    cleanCandTitle.includes('full album')
  ) {
    score -= 250;
  }

  // 5. Duration Alignment
  let durationDiff = 999;
  let isCloseDuration = false;
  if (spotifyTrack.duration && spotifyTrack.duration > 0 && candidate.duration > 0) {
    durationDiff = Math.abs(candidate.duration - spotifyTrack.duration);
    if (durationDiff <= 2) {
      score += 35;
      isCloseDuration = true;
    } else if (durationDiff <= 6) {
      score += 25;
      isCloseDuration = true;
    } else if (durationDiff <= 12) {
      score += 15;
      isCloseDuration = true;
    } else if (durationDiff <= 25) {
      score += 5;
    } else if (durationDiff <= 30) {
      score -= 20;
    } else {
      score -= 180;
    }

    if (spotifyTrack.album && candidate.album) {
      const targetAlbum = cleanString(spotifyTrack.album);
      const candidateAlbum = cleanString(candidate.album);
      if (targetAlbum && candidateAlbum && targetAlbum === candidateAlbum) {
        score += 20;
      }
    }
  }

  return {
    candidate,
    score,
    durationDiff,
    isCloseDuration,
  };
}

const MIN_CONFIDENCE_THRESHOLD = 60;
const MIN_ACCEPTABLE_SCORE = 40;

export async function matchSpotifyTrackToYouTube(
  spotifyTrack: SpotifyTrackMeta,
  options: { minConfidence?: number; fetchFn?: typeof fetch } = {},
): Promise<MatchedResult | null> {
  const minConfidence = options.minConfidence ?? MIN_CONFIDENCE_THRESHOLD;
  const fetchFn = options.fetchFn ?? fetch;
  const targetIntent = detectTrackIntent(spotifyTrack.title, spotifyTrack.artist);
  const primaryQuery = `${spotifyTrack.artist} - ${spotifyTrack.title}`;

  const allCandidates: YouTubeCandidate[] = [];
  const seenIds = new Set<string>();

  const primaryCandidates = await searchYouTubeCandidates(primaryQuery, fetchFn);
  for (const c of primaryCandidates) {
    if (!seenIds.has(c.id)) {
      seenIds.add(c.id);
      allCandidates.push(c);
    }
  }

  let scored = allCandidates
    .map((c) => scoreCandidate(spotifyTrack, c))
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0 || scored[0].score < minConfidence) {
    const alternativeQueries = [
      `${targetIntent.mainArtist} ${targetIntent.coreTitle}`,
      `${targetIntent.coreTitle} ${targetIntent.mainArtist}`,
      `${targetIntent.mainArtist} - ${targetIntent.coreTitle} official audio`,
    ];
    if (targetIntent.featuredArtists.length > 0) {
      alternativeQueries.push(
        `${targetIntent.mainArtist} ${targetIntent.featuredArtists[0]} ${targetIntent.coreTitle}`,
      );
    }

    for (const altQuery of alternativeQueries) {
      if (altQuery === primaryQuery) continue;
      try {
        const altCandidates = await searchYouTubeCandidates(altQuery, fetchFn);
        for (const c of altCandidates) {
          if (!seenIds.has(c.id)) {
            seenIds.add(c.id);
            allCandidates.push(c);
          }
        }
      } catch {
        // Ignore single alt query failure
      }

      scored = allCandidates
        .map((c) => scoreCandidate(spotifyTrack, c))
        .sort((a, b) => b.score - a.score);
      if (scored.length > 0 && scored[0].score >= minConfidence) break;
    }
  }

  if (scored.length === 0) return null;
  const best = scored[0];
  if (best.score >= minConfidence) return best;
  if (best.score >= MIN_ACCEPTABLE_SCORE) {
    return { ...best, isLowConfidence: true };
  }
  return null;
}

// ---------------------------------------------------------------------------
// YouTube URL Resolution (Video & Playlist) + ExternalResolverPort
// ---------------------------------------------------------------------------

async function resolveYouTubePlaylistItems(
  playlistId: string,
  fetchFn: typeof fetch = fetch,
): Promise<ResolvedTrack[]> {
  try {
    const res = await fetchFn('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({
        context: {
          client: {
            hl: 'en',
            gl: 'US',
            clientName: 'WEB',
            clientVersion: '2.20240401.00.00',
          },
        },
        browseId: playlistId.startsWith('VL') ? playlistId : `VL${playlistId}`,
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) return [];
    const data = (await res.json()) as any;
    const tabs = data.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
    const tracks: ResolvedTrack[] = [];
    const seen = new Set<string>();

    const visit = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node.playlistVideoRenderer?.videoId) {
        const v = node.playlistVideoRenderer;
        const vid = String(v.videoId);
        if (!seen.has(vid)) {
          seen.add(vid);
          const rawTitle = v.title?.runs?.[0]?.text || `YouTube Video (${vid})`;
          const rawUploader = v.shortBylineText?.runs?.[0]?.text || 'YouTube';
          const normalized = normalizeTopicTrackMetadata(rawTitle, rawUploader);
          const durSec = v.lengthSeconds
            ? parseInt(String(v.lengthSeconds), 10) || 0
            : parseDurationSeconds(v.lengthText?.simpleText);
          const thumb = v.thumbnail?.thumbnails?.slice(-1)[0]?.url;
          tracks.push({
            id: `yt_${vid}`,
            title: normalized.title,
            artist: normalized.artist,
            artists: normalized.artists,
            album: null,
            duration: durSec,
            source: 'youtube',
            youtubeUrl: `https://www.youtube.com/watch?v=${vid}`,
            artworkUrl: isValidArtworkUrl(thumb) ? thumb : null,
          });
        }
      }
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
      } else {
        for (const val of Object.values(node)) visit(val);
      }
    };
    visit(tabs);
    return tracks;
  } catch {
    return [];
  }
}

async function resolveYouTubeSingleVideo(
  videoId: string,
  canonicalUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<ResolvedTrack> {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
    const res = await fetchFn(oembedUrl, { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const data = (await res.json()) as any;
      const rawTitle = String(data.title || `YouTube Track (${videoId})`);
      const rawAuthor = String(data.author_name || 'YouTube');
      const normalized = normalizeTopicTrackMetadata(rawTitle, rawAuthor);
      const art = isValidArtworkUrl(data.thumbnail_url) ? String(data.thumbnail_url) : null;
      return {
        id: `yt_${videoId}`,
        title: normalized.title,
        artist: normalized.artist,
        artists: normalized.artists,
        album: null,
        duration: 0,
        source: 'youtube',
        youtubeUrl: canonicalUrl,
        artworkUrl: art,
      };
    }
  } catch {
    // Fallback below
  }

  return {
    id: `yt_${videoId}`,
    title: `YouTube Track (${videoId})`,
    artist: 'YouTube',
    artists: ['YouTube'],
    album: null,
    duration: 0,
    source: 'youtube',
    youtubeUrl: canonicalUrl,
    artworkUrl: null,
  };
}

export class DefaultExternalResolver implements ExternalResolverPort {
  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  async resolveQuery(query: string, limit = 50, offset = 0): Promise<ResolvedTrack[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    // 1. URL / URI resolution (Spotify or YouTube)
    if (isUrlOrUri(trimmed)) {
      const sp = validateSpotifyUrl(trimmed);
      if (sp.valid) {
        const entity = await resolveSpotifyEntity(trimmed, this.fetchFn);
        const mapped: ResolvedTrack[] = entity.tracks.map((tr, i) => {
          const canon = normalizeCanonicalMetadata({
            title: tr.title,
            artist: tr.artist,
            artists: tr.artists,
            albumArtist: tr.albumArtist,
            album: tr.album,
            duration: tr.duration,
            artworkUrl: tr.artworkUrl,
            trackNumber: tr.trackNumber,
            totalTracks: tr.totalTracks,
            discNumber: tr.discNumber,
            releaseYear: tr.releaseYear,
            releaseDate: tr.releaseDate,
            genre: tr.genre,
            isrc: tr.isrc,
            spotifyId: tr.spotifyId,
            provenance: tr.provenance || 'spotify',
            sourceType: 'spotify',
          });
          return {
            id: `sp_${tr.spotifyId || `${entity.id || 'pl'}_${i}`}`,
            title: canon.title,
            artist: canon.artist,
            artists: canon.artists ?? [canon.artist],
            albumArtist: canon.albumArtist ?? null,
            album: canon.album ?? null,
            trackNumber: canon.trackNumber ?? null,
            totalTracks: canon.totalTracks ?? null,
            discNumber: canon.discNumber ?? null,
            releaseYear: canon.releaseYear ?? null,
            releaseDate: canon.releaseDate ?? null,
            genre: canon.genre ?? null,
            isrc: canon.isrc ?? null,
            spotifyId: canon.spotifyId ?? null,
            provenance: canon.provenance ?? 'spotify',
            duration: canon.duration ?? 0,
            source: 'spotify',
            spotifyUrl: tr.spotifyId
              ? `https://open.spotify.com/track/${tr.spotifyId}`
              : sp.canonicalUrl,
            artworkUrl: canon.artworkUrl ?? null,
          };
        });
        return mapped.slice(offset, offset + limit);
      }

      const yt = validateAndCanonicalizeYouTubeUrl(trimmed, { allowPlaylist: true });
      if (yt.valid) {
        if (yt.isPlaylist && yt.playlistId) {
          const plTracks = await resolveYouTubePlaylistItems(yt.playlistId, this.fetchFn);
          if (plTracks.length > 0) {
            return plTracks.slice(offset, offset + limit);
          }
        }
        if (yt.videoId && yt.canonicalUrl) {
          const single = await resolveYouTubeSingleVideo(
            yt.videoId,
            `https://www.youtube.com/watch?v=${yt.videoId}`,
            this.fetchFn,
          );
          return offset === 0 ? [single] : [];
        }
      }
      return [];
    }

    // 2. Text search returns catalogue metadata only. YouTube is resolved later by
    // the worker's scored matcher; raw YouTube/InnerTube results are never shown as
    // catalogue search results.
    const pageLimit = Math.min(50, Math.max(1, Math.floor(limit || 10)));
    const pageOffset = Math.min(200, Math.max(0, Math.floor(offset || 0)));
    const fetchLimit = Math.min(200, pageLimit + pageOffset);
    const unquoted = trimmed.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
    const queryVariants = new Set<string>([trimmed]);
    if (unquoted && unquoted !== trimmed) queryVariants.add(unquoted);

    const dashParts = unquoted.match(/^(.+?)\s*[-–—]\s*(.+)$/);
    if (dashParts) {
      const left = dashParts[1].trim();
      const right = dashParts[2].trim();
      if (left && right) {
        queryVariants.add(left + ' ' + right);
        queryVariants.add(right + ' ' + left);
      }
    }

    const words = unquoted.split(/\s+/).filter(Boolean);
    for (let split = 1; split < words.length && queryVariants.size < 8; split += 1) {
      const left = words.slice(0, split).join(' ').trim();
      const right = words.slice(split).join(' ').trim();
      if (left && right) queryVariants.add(right + ' ' + left);
    }

    const featureMatch = unquoted.match(/^(.*?)\s+(?:feat\.?|ft\.?|featuring|with)\s+(.*?)$/i);
    if (featureMatch) {
      const lead = featureMatch[1].trim();
      const feature = featureMatch[2].trim();
      if (lead) queryVariants.add(lead);
      if (feature) queryVariants.add(feature + ' ' + lead);
    }

    const searchQueries = [...queryVariants].map((q) => q.trim()).filter(Boolean).slice(0, 8);
    const queryTerms = cleanString(unquoted)
      .split(/\s+/)
      .filter((word) => word.length > 1 && !['the', 'and', 'with', 'feat', 'ft', 'featuring', 'official', 'audio', 'song', 'track'].includes(word));
    const explicitlyRequestsAlternate = /\b(karaoke|cover|tribute|instrumental|backing)\b/i.test(unquoted);
    const results: ResolvedTrack[] = [];
    const seenKeys = new Set<string>();

    const itunesPages = await Promise.all(
      searchQueries.map(async (searchQuery) => {
        try {
          const url =
            'https://itunes.apple.com/search?term=' + encodeURIComponent(searchQuery) +
            '&entity=song&limit=' + fetchLimit + '&offset=0';
          const response = await this.fetchFn(url, { signal: AbortSignal.timeout(8000) });
          if (!response.ok) return [];
          const payload = (await response.json()) as { results?: any[] };
          return Array.isArray(payload.results) ? payload.results : [];
        } catch {
          return [];
        }
      }),
    );

    for (const items of itunesPages) {
      for (const item of items) {
        const rawTitle = typeof item.trackName === 'string' ? item.trackName.trim() : '';
        const rawArtist = typeof item.artistName === 'string' ? item.artistName.trim() : '';
        if (!rawTitle || !rawArtist) continue;

        const candidateText = rawTitle + ' ' + rawArtist;
        if (
          !explicitlyRequestsAlternate &&
          /\b(karaoke|cover|tribute|made famous by|in the style of|instrumental|backing track)\b/i.test(candidateText)
        ) {
          continue;
        }

        const cleanTitle = cleanString(rawTitle);
        const cleanArtist = cleanString(rawArtist);
        if (queryTerms.length > 0 && !queryTerms.every((term) => cleanTitle.includes(term) || cleanArtist.includes(term))) {
          continue;
        }

        const dedupKey = cleanArtist + '::' + cleanTitle;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);

        const releaseDate =
          typeof item.releaseDate === 'string' && item.releaseDate.trim()
            ? item.releaseDate.slice(0, 10)
            : undefined;
        const releaseYear = releaseDate ? new Date(releaseDate).getFullYear() : undefined;
        const artworkUrl =
          typeof item.artworkUrl100 === 'string'
            ? item.artworkUrl100.replace('100x100bb', '600x600bb')
            : undefined;
        const canon = normalizeCanonicalMetadata({
          title: rawTitle,
          artist: rawArtist,
          album: item.collectionName,
          albumArtist: item.collectionArtistName,
          trackNumber: item.trackNumber,
          totalTracks: item.trackCount,
          discNumber: item.discNumber,
          releaseYear,
          releaseDate,
          genre: item.primaryGenreName,
          duration: item.trackTimeMillis,
          artworkUrl: artworkUrl && isValidArtworkUrl(artworkUrl) ? artworkUrl : undefined,
          provenance: 'itunes',
          sourceType: 'search',
        });

        results.push({
          id: 'itunes_' + (item.trackId ?? results.length),
          title: canon.title,
          artist: canon.artist,
          artists: canon.artists ?? [canon.artist],
          albumArtist: canon.albumArtist ?? null,
          album: canon.album ?? null,
          trackNumber: canon.trackNumber ?? null,
          totalTracks: canon.totalTracks ?? null,
          discNumber: canon.discNumber ?? null,
          releaseYear: canon.releaseYear ?? null,
          releaseDate: canon.releaseDate ?? null,
          genre: canon.genre ?? null,
          isrc: canon.isrc ?? null,
          provenance: 'itunes',
          duration: canon.duration ?? 0,
          source: 'itunes',
          artworkUrl: canon.artworkUrl ?? null,
        });
      }
    }

    return results.slice(pageOffset, pageOffset + pageLimit);
  }
}
