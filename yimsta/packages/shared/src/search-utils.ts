export interface SearchableSong {
  id: number;
  title: string;
  artist?: string | null;
  artists?: Array<{ id?: number; name: string } | string>;
  album?: string | null;
  duration?: number;
  hasLrc?: boolean;
  hasElrc?: boolean;
  hasInstrumental?: boolean;
}

export function normalizeSearchText(text?: string | null): string {
  if (!text) return '';
  return text
    .toString()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035']/g, '')
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036"]/g, '')
    .replace(/[-_./\\()[\]{}:;,!?*+~#@&|–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchSong(song: SearchableSong, query: string): boolean {
  if (!query || !query.trim()) return true;
  const normQuery = normalizeSearchText(query);
  if (!normQuery) return true;
  const queryTokens = normQuery.split(' ').filter(Boolean);

  let extraArtists = '';
  if (Array.isArray(song.artists)) {
    extraArtists = song.artists
      .map((a) => (typeof a === 'string' ? a : a?.name || ''))
      .filter(Boolean)
      .join(' ');
  }

  const combined = `${song.title || ''} ${song.artist || ''} ${extraArtists} ${song.album || ''}`;
  const normTarget = normalizeSearchText(combined);

  if (normTarget.includes(normQuery)) return true;
  return queryTokens.every((token) => normTarget.includes(token));
}

export function filterSongs<T extends SearchableSong>(songsList: T[], query: string): T[] {
  if (!query || !query.trim()) return songsList;
  return songsList.filter((song) => matchSong(song, query));
}

export function parseArtists(
  rawArtist?: string | null,
  rawArtists?: (string | null | undefined)[] | null,
): string[] {
  const result: string[] = [];
  const seenLower = new Set<string>();

  const processChunk = (chunk: string) => {
    if (!chunk) return;
    const parts = chunk.split(
      /\s*;\s*|\s*,\s*|\s+&\s+|\s+\+\s+|\s+(?:feat(?:uring)?\.?|ft\.?)\s+/i,
    );
    for (const rawPart of parts) {
      const part = rawPart.trim();
      if (!part) continue;
      const lower = part.toLocaleLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        result.push(part);
      }
    }
  };

  if (Array.isArray(rawArtists)) {
    for (const artist of rawArtists) {
      if (typeof artist === 'string') processChunk(artist);
    }
  }
  if (typeof rawArtist === 'string') processChunk(rawArtist);

  return result.length ? result : ['Unknown Artist'];
}

export function formatArtistDisplay(
  artistList: Array<{ name: string } | string> | string | undefined | null,
): string {
  if (!artistList) return 'Unknown Artist';
  if (typeof artistList === 'string') {
    return parseArtists(artistList).join(' · ');
  }
  if (Array.isArray(artistList)) {
    const names = artistList
      .map((a) => (typeof a === 'string' ? a : a.name))
      .map((n) => n.trim())
      .filter(Boolean);
    return names.length > 0 ? names.join(' · ') : 'Unknown Artist';
  }
  return 'Unknown Artist';
}
