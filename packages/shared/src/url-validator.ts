export interface YouTubeValidationResult {
  valid: boolean;
  canonicalUrl?: string;
  videoId?: string;
  playlistId?: string;
  isPlaylist?: boolean;
  error?: string;
}

export interface ValidateYouTubeOptions {
  allowPlaylist?: boolean;
}

export interface SpotifyValidationResult {
  valid: boolean;
  type?: 'track' | 'album' | 'playlist';
  id?: string;
  canonicalUrl?: string;
  error?: string;
}

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);

const ALLOWED_SPOTIFY_HOSTS = new Set(['open.spotify.com', 'spotify.com']);

const YOUTUBE_VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const YOUTUBE_PLAYLIST_ID_REGEX = /^[a-zA-Z0-9_-]{10,64}$/;

export function isPrivateOrBlockedHost(hostOrIp?: string | null): boolean {
  if (!hostOrIp || typeof hostOrIp !== 'string') return true;
  const h = hostOrIp.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;

  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === 'local' ||
    h.endsWith('.local') ||
    h === 'internal' ||
    h.endsWith('.internal') ||
    h === 'test' ||
    h.endsWith('.test')
  ) {
    return true;
  }

  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1, 5).map(Number);
    if (octets.some((o) => o < 0 || o > 255)) return true;
    const [a, b, c, d] = octets;

    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
    if (a === 255 && b === 255 && c === 255 && d === 255) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  if (/^(?:0x[0-9a-fA-F]+|\d+)$/.test(h)) return true;

  if (
    h === '::1' ||
    h === '::' ||
    h.startsWith('::ffff:') ||
    h.startsWith('fe80:') ||
    h.startsWith('fc00:') ||
    h.startsWith('fd00:')
  ) {
    return true;
  }

  return false;
}

export function isValidArtworkUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return false;
  if (/[\r\n\t\0\s]/.test(trimmed)) return false;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return false;
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!hostname || !hostname.includes('.')) return false;
    if (isPrivateOrBlockedHost(hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function isUrlOrUri(input: string): boolean {
  if (!input || typeof input !== 'string') return false;
  const trimmed = input.trim();
  if (!trimmed) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//i.test(trimmed)) return true;
  if (/^spotify:(?:track|album|playlist):/i.test(trimmed)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:[^ ]/i.test(trimmed) && !trimmed.includes(' ')) return true;
  if (trimmed.startsWith('//')) return true;
  if (/^(?:www\.|m\.|music\.)?youtube\.com\//i.test(trimmed)) return true;
  if (/^youtu\.be\//i.test(trimmed)) return true;
  if (/^(?:open\.)?spotify\.com\//i.test(trimmed)) return true;
  if (!trimmed.includes(' ') && /@/i.test(trimmed) && trimmed.includes('/')) return true;
  if (!trimmed.includes(' ') && (trimmed.includes('/') || trimmed.includes('?'))) {
    try {
      const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
      if (parsed.hostname.includes('.') || isPrivateOrBlockedHost(parsed.hostname)) return true;
    } catch {}
  }
  return false;
}

export function validateAndCanonicalizeYouTubeUrl(
  rawUrl: string,
  options: ValidateYouTubeOptions = {},
): YouTubeValidationResult {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, error: 'URL must be a non-empty string' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return { valid: false, error: 'URL cannot be empty' };
  if (/[\r\n\t\0\s]/.test(trimmed)) {
    return { valid: false, error: 'URL contains invalid whitespace or control characters' };
  }
  if (trimmed.startsWith('-')) {
    return { valid: false, error: 'URL cannot begin with command-line flags' };
  }

  let parsed: URL;
  try {
    let toParse = trimmed;
    if (toParse.startsWith('//')) toParse = `https:${toParse}`;
    else if (!toParse.includes('://')) toParse = `https://${toParse}`;
    parsed = new URL(toParse);
  } catch {
    return { valid: false, error: 'Malformed URL structure' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: `Invalid protocol "${parsed.protocol}". Only HTTP and HTTPS are permitted.`,
    };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'URLs with embedded user credentials are strictly prohibited' };
  }

  const rawHostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!ALLOWED_YOUTUBE_HOSTS.has(rawHostname)) {
    return {
      valid: false,
      error: `Disallowed host "${rawHostname}". Only official YouTube domains are permitted.`,
    };
  }
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    return {
      valid: false,
      error: `Disallowed port "${parsed.port}". Only default HTTP/HTTPS ports are permitted.`,
    };
  }

  const allowPlaylist = options.allowPlaylist ?? false;

  if (rawHostname === 'youtu.be') {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 0) return { valid: false, error: 'Missing video ID in youtu.be URL' };
    const candidateId = segments[0];
    if (!YOUTUBE_VIDEO_ID_REGEX.test(candidateId)) {
      return { valid: false, error: 'Invalid YouTube video ID format in youtu.be URL' };
    }
    const candidateList = parsed.searchParams.get('list');
    let playlistId: string | undefined;
    if (candidateList) {
      if (!YOUTUBE_PLAYLIST_ID_REGEX.test(candidateList)) {
        return { valid: false, error: 'Invalid playlist ID format' };
      }
      if (allowPlaylist) playlistId = candidateList;
    }
    const canonicalUrl = playlistId
      ? `https://www.youtube.com/watch?v=${candidateId}&list=${playlistId}`
      : `https://www.youtube.com/watch?v=${candidateId}`;
    return {
      valid: true,
      canonicalUrl,
      videoId: candidateId,
      playlistId,
      isPlaylist: Boolean(playlistId),
    };
  }

  const pathname = parsed.pathname;
  if (pathname === '/watch' || pathname.startsWith('/watch/')) {
    const candidateId = parsed.searchParams.get('v');
    if (!candidateId || !YOUTUBE_VIDEO_ID_REGEX.test(candidateId)) {
      return { valid: false, error: 'Missing or invalid YouTube video ID ("v" parameter)' };
    }
    const candidateList = parsed.searchParams.get('list');
    let playlistId: string | undefined;
    if (candidateList) {
      if (!YOUTUBE_PLAYLIST_ID_REGEX.test(candidateList)) {
        return { valid: false, error: 'Invalid playlist ID format' };
      }
      if (allowPlaylist) playlistId = candidateList;
    }
    const canonicalUrl = playlistId
      ? `https://www.youtube.com/watch?v=${candidateId}&list=${playlistId}`
      : `https://www.youtube.com/watch?v=${candidateId}`;
    return {
      valid: true,
      canonicalUrl,
      videoId: candidateId,
      playlistId,
      isPlaylist: Boolean(playlistId),
    };
  }

  const segments = pathname.split('/').filter(Boolean);
  const prefix = segments[0]?.toLowerCase();
  if ((prefix === 'shorts' || prefix === 'embed' || prefix === 'v') && segments[1]) {
    const candidateId = segments[1];
    if (!YOUTUBE_VIDEO_ID_REGEX.test(candidateId)) {
      return { valid: false, error: `Invalid YouTube video ID format in /${prefix}/ path` };
    }
    return {
      valid: true,
      canonicalUrl: `https://www.youtube.com/watch?v=${candidateId}`,
      videoId: candidateId,
      isPlaylist: false,
    };
  }

  if (pathname === '/playlist' || pathname.startsWith('/playlist/')) {
    if (!allowPlaylist) {
      return {
        valid: false,
        error: 'Playlist URLs are not permitted for single-track audio downloads',
      };
    }
    const candidateList = parsed.searchParams.get('list');
    if (!candidateList || !YOUTUBE_PLAYLIST_ID_REGEX.test(candidateList)) {
      return { valid: false, error: 'Missing or invalid playlist ID in playlist URL' };
    }
    const candidateId = parsed.searchParams.get('v');
    const videoId = candidateId && YOUTUBE_VIDEO_ID_REGEX.test(candidateId) ? candidateId : undefined;
    const canonicalUrl = videoId
      ? `https://www.youtube.com/watch?v=${videoId}&list=${candidateList}`
      : `https://www.youtube.com/playlist?list=${candidateList}`;
    return {
      valid: true,
      canonicalUrl,
      videoId,
      playlistId: candidateList,
      isPlaylist: true,
    };
  }

  return {
    valid: false,
    error: `Unsupported YouTube path "${pathname}".`,
  };
}

export function validateSpotifyUrl(input: string): SpotifyValidationResult {
  if (!input || typeof input !== 'string') {
    return { valid: false, error: 'Input must be a non-empty string' };
  }
  const trimmed = input.trim();
  if (!trimmed) return { valid: false, error: 'Input cannot be empty' };
  if (/[\r\n\t\0\s]/.test(trimmed)) {
    return { valid: false, error: 'Spotify URL contains invalid whitespace or control characters' };
  }

  const uriMatch = trimmed.match(/^spotify:(track|album|playlist):([a-zA-Z0-9]{15,35})$/i);
  if (uriMatch) {
    const type = uriMatch[1].toLowerCase() as 'track' | 'album' | 'playlist';
    const id = uriMatch[2];
    return { valid: true, type, id, canonicalUrl: `https://open.spotify.com/${type}/${id}` };
  }

  let parsed: URL;
  try {
    const toParse = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
    parsed = new URL(toParse);
  } catch {
    return { valid: false, error: 'Malformed Spotify URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only HTTP and HTTPS protocols are permitted' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'URLs with embedded user credentials are not permitted' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!ALLOWED_SPOTIFY_HOSTS.has(hostname)) {
    return { valid: false, error: `Disallowed Spotify host "${hostname}"` };
  }
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    return { valid: false, error: `Disallowed port "${parsed.port}"` };
  }

  const match = parsed.pathname.match(
    /^(?:\/[a-zA-Z0-9_-]+)?\/(track|album|playlist)\/([a-zA-Z0-9]{15,35})/i,
  );
  if (!match) {
    return { valid: false, error: 'URL does not point to a valid Spotify track, album, or playlist' };
  }

  const type = match[1].toLowerCase() as 'track' | 'album' | 'playlist';
  const id = match[2];
  return { valid: true, type, id, canonicalUrl: `https://open.spotify.com/${type}/${id}` };
}
