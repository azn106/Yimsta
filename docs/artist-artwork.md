# Artist artwork pipeline (RM7)

Yimsta resolves an artist's identity through MusicBrainz before requesting artwork. A MusicBrainz match is accepted only when there is one exact normalized artist-name match with a score of at least 95; ambiguous same-name matches are rejected. MusicBrainz requests use a descriptive User-Agent and acquire a shared Redis `SET NX PX` request lease at the HTTP request boundary. The lease is held for the configured interval plus a network-scheduling safety margin, so the limit applies across worker processes and also spaces multiple MusicBrainz lookups made by one artwork job. Redis failures fail closed: Yimsta does not bypass the provider limit with a process-local fallback. The artwork queue also retains global concurrency 1 to avoid unnecessary concurrent artwork jobs; queue concurrency is not relied on as the provider rate limiter.

## Provider order

1. Fanart.tv v3.2, using the MusicBrainz artist ID and the `artistthumb` portrait collection. When several portraits exist, the worker selects the highest-like candidate.
2. TheAudioDB artist-by-MusicBrainz-ID endpoint, used only when Fanart.tv has no usable portrait and an TheAudioDB key is configured.

No provider key is hardcoded. Configure these optional environment variables for the worker:

- `FANART_TV_API_KEY` — Fanart.tv project API key (primary provider).
- `FANART_TV_CLIENT_KEY` — optional Fanart.tv personal client key.
- `AUDIODB_API_KEY` — optional TheAudioDB fallback key.

If neither provider key is configured, artwork refresh scheduling remains disabled. MusicBrainz identity lookups are therefore not made unnecessarily.

## Storage and API

The worker downloads image bytes only through the existing SSRF-hardened `fetchArtworkSafely` helper. It accepts JPEG, PNG, and WebP signatures up to 10 MB and writes the portrait atomically into the artist's registered library folder:

- `<Library>/<Artist>/artist.jpg`
- `<Library>/<Artist>/artist.png`
- `<Library>/<Artist>/artist.webp`

The actual validated image format determines the extension. Existing audio and sidecar files are not moved or rewritten. The database stores the library ID and relative artwork path, provider/source URL, verified status, MusicBrainz ID, last-fetch time, and next refresh time. A failed fetch leaves the currently referenced portrait and metadata intact.

The API serves portraits from `GET /api/artists/:id/artwork`, validating that the stored relative path remains inside the registered library root. Older shared-cache artist artwork paths remain supported.

The worker checks for missing or expired artwork on startup and every six hours. Successful portraits are refreshed after 30 days; unresolved identities are retried after one day, and artists without provider artwork after seven days.

## Deployment

Apply database migrations through the normal Yimsta startup/migration process. Migration `0013_artist_artwork_metadata.sql` adds the provider, refresh, and library-path fields. No existing song or artist folders are migrated or moved.
