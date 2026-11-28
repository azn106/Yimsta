# Yimsta Frontend Integration Specification

Status: source-audited against the backend-only Yimsta repository. The live OpenAPI document remains the authoritative HTTP schema.

## Boundary and base URLs

- Backend repository: this repository (azn106/Yimsta).
- HTTP base path: /api.
- OpenAPI landing page: /api/docs.
- OpenAPI JSON: /api/docs.json.
- Socket.IO namespace: default namespace on the backend origin.
- The frontend is a separate application/repository. It must not connect directly to PostgreSQL, Redis, BullMQ, Docker volumes or backend filesystem paths.
- Use HTTP for durable commands and reads. Use Socket.IO for room state and pipeline notifications. Re-fetch authoritative state after reconnects.

The current authentication cookie is HTTP-only and SameSite=Lax. Send browser requests with credentials enabled. Host the frontend and API on the same site (for example, sibling subdomains), and set APP_ORIGIN to the exact frontend origin. Do not use a different registrable domain without a separate cookie/CSRF design review.

## HTTP route inventory

The controller source and /api/docs.json define exact DTOs, validation and response schemas. The /api/docs page is a small HTML landing page linking to the JSON document; it is not an interactive Swagger UI.

### Setup and authentication

| Method | Route | Purpose |
|---|---|---|
| GET | /api/setup/status | Determine whether first-run setup is required |
| POST | /api/setup | Create initial administrator and initial library configuration |
| POST | /api/auth/login | Authenticate and issue the HTTP-only cookie |
| POST | /api/auth/logout | Clear the authentication cookie |
| GET | /api/auth/me | Current authenticated user |
| GET | /api/users | List users (admin) |
| POST | /api/users | Create user (admin) |
| PATCH | /api/users/:id | Update user (admin) |
| DELETE | /api/users/:id | Delete user (admin) |

### Platform, health and settings

| Method | Route | Purpose |
|---|---|---|
| GET | /api/health | Database, Redis, storage, audio-engine and optional-provider readiness |
| GET | /api/docs | OpenAPI documentation landing page |
| GET | /api/docs.json | Machine-readable OpenAPI JSON document |
| GET / PUT | /api/settings | Application settings |
| GET / PUT | /api/karaoke/settings/lyrics | Lyrics appearance defaults |
| GET / PUT | /api/karaoke/settings/background-music | Background music/Jukebox settings |
| GET / PUT | /api/karaoke/settings/karaoke-defaults | Karaoke defaults |
| GET | /api/fonts | Available fonts |
| POST | /api/fonts | Upload font (admin) |
| GET | /api/fonts/:filename | Serve font |
| DELETE | /api/fonts/:filename | Delete font (admin) |

The health response exposes configuration booleans, never secret values:
- Spotify client credentials configured (the built-in public fallback is also reported).
- Musixmatch token configured.
- Fanart.tv key configured.
- MusicBrainz lookup availability.
Missing optional credentials must be shown as optional-provider warnings, not as total backend failure. The audioEngine dependency also reports cudaRequired, cudaAvailable, deviceName, model and warmLoaded when the engine exposes them. The worker dependency reports BullMQ worker connectivity and workerCount. Surface worker and GPU/model readiness separately from general API health.

### Library and catalogue

| Method | Route | Purpose |
|---|---|---|
| GET / POST | /api/libraries | List/create libraries |
| POST | /api/libraries/:id/scan | Scan/import library files |
| DELETE | /api/libraries/:id | Delete library metadata (review confirmation in UI) |
| GET | /api/songs | Browse/search catalogue |
| GET | /api/songs/:id | Song metadata |
| POST | /api/songs/:id/stream-ticket | Issue short-lived audio stream ticket |
| HEAD / GET | /api/songs/:id/audio | Validate/stream audio using the ticket |
| GET | /api/songs/:id/artwork | Song artwork |
| GET | /api/artists | Artist catalogue |
| GET | /api/artists/:id/artwork | Artist artwork |
| POST | /api/artists/:id/refresh-artwork | Refresh artist artwork using configured providers |
| GET | /api/albums | Album catalogue |
| GET | /api/albums/:id/artwork | Album artwork |
| GET / POST | /api/playlists | List/create playlists |
| GET / PATCH / DELETE | /api/playlists/:id | Read/update/delete playlist |
| POST | /api/playlists/:id/songs | Add playlist songs |
| DELETE | /api/playlists/:id/songs/:songId | Remove playlist song |
| POST | /api/playlists/:id/share | Share playlist |
| GET | /api/favorites | List favourites |
| POST / DELETE | /api/favorites/:songId | Add/remove favourite |

For audio playback, request a stream ticket first and then stream through the API. Never expose a host filesystem path or version-store path to the browser.

### Lyrics

| Method | Route | Purpose |
|---|---|---|
| GET | /api/songs/:id/lyrics | Read LRC/eLRC and offsets |
| PUT | /api/songs/:id/lyrics | Save manually edited LRC or eLRC |
| PUT | /api/songs/:id/lyrics/offset | Update format-specific timing offset |
| POST | /api/songs/:id/lyrics/fetch | Run provider cascade and persist available lyrics |
| GET / PUT | /api/lyrics/providers | Read/update lyric-provider settings (admin for update) |

LRC and eLRC are separate formats and sidecars. Do not convert eLRC to line-only LRC in the client.

### Search, acquisition and replacement

| Method | Route | Purpose |
|---|---|---|
| POST | /api/downloader/resolve | Search/resolve catalogue metadata; authenticated users and bound room guests |
| GET | /api/downloader/jobs | List the authenticated user's download jobs |
| POST | /api/downloader/jobs | Create a host/user download job |
| DELETE | /api/downloader/jobs/history | Clear the caller's terminal job history (admin clears all) |
| DELETE | /api/downloader/jobs/:id | Cancel an owned download job (admin may cancel any) |
| POST | /api/songs/:id/replace-audio | Replace original audio; backend always regenerates instrumental |
| POST | /api/songs/:id/replace-instrumental | Regenerate instrumental from current original |
| GET | /api/songs/:id/replacement-jobs | List replacement jobs |
| GET | /api/replacement-jobs/:jobId | Read replacement job |
| DELETE | /api/songs/:id/replacement-jobs/:jobId | Cancel replacement |
| DELETE | /api/replacement-jobs/:jobId | Cancel replacement |

Text search returns catalogue results, not raw YouTube search results. The default result limit is 50 (maximum 50). Once a user selects a track, the worker performs high-confidence YouTube source matching and yt-dlp metadata verification. The frontend must not invent or pass a guessed YouTube URL.

### Karaoke sessions and room queue

| Method | Route | Purpose |
|---|---|---|
| GET / POST | /api/karaoke/sessions | List/create sessions |
| POST | /api/karaoke/sessions/join | Join by room code and obtain bound guest credentials |
| POST | /api/karaoke/sessions/:id/leave | Leave session |
| GET | /api/karaoke/sessions/:id/state | Fetch authoritative session/playback/queue state |
| POST | /api/karaoke/sessions/:id/heartbeat | Host/stage heartbeat |
| POST | /api/karaoke/sessions/:id/queue | Add existing song or create on-demand download placeholder |
| DELETE | /api/karaoke/sessions/:id/queue/:itemId | Remove queue item |
| PATCH | /api/karaoke/sessions/:id/queue | Reorder queue |
| POST | /api/karaoke/sessions/:id/command | Apply fenced playback command |
| POST | /api/karaoke/sessions/:id/play | Play |
| POST | /api/karaoke/sessions/:id/pause | Pause |
| POST | /api/karaoke/sessions/:id/skip | Skip |
| POST | /api/karaoke/sessions/:id/restart | Restart |
| POST | /api/karaoke/sessions/:id/variant | Select original/instrumental |
| PUT | /api/karaoke/sessions/:id/lyrics-settings | Update room lyrics settings |
| POST | /api/karaoke/sessions/:id/close | Close session |

A room guest can search using POST /api/downloader/resolve, then request an on-demand track through the room queue endpoint. The backend creates a placeholder, commits it to the room queue, and only then dispatches the download job. When processing succeeds, the outbox handler resolves the placeholder into a real song queue item. Do not implement this ordering in the frontend.

## Socket.IO contract

The event implementations live in apps/api/src/realtime/karaoke.gateway.ts; request/response schemas live in packages/contracts/src/rooms.ts.

### Client to server

- room:join: join a session using session/controller identity and the issued guest credential or authenticated host identity. The acknowledgement returns the joined state/fence information.
- room:leave: leave a session.
- host:heartbeat: stage/host-remote liveness and fencing.
- playback:command: fenced command such as PLAY, PAUSE, SKIP, RESTART, SEEK, SET_VARIANT, SET_LYRICS_FORMAT, SET_OFFSET or SONG_FINISHED.
- playback:sync: TV Stage playback clock pulse. Only the Stage is the authoritative audio clock.

### Server to client

- room:state: authoritative room/session, playback and queue state.
- room:error: room command/join error.
- room:closed: session closed.
- playback:sync: playback synchronization update.
- pipeline:job-updated: download job status update. Room-associated jobs are emitted only to that room; non-room jobs are emitted only to sockets belonging to the owning user. It is not a global broadcast.

Use SessionStateDtoSchema, QueueItemDtoSchema, PlaybackSyncPulseSchema and PlaybackCommandSchema from packages/contracts/src/rooms.ts as the source for event payloads. Include the current fence token on state-changing playback operations. After reconnect, rejoin and fetch GET /api/karaoke/sessions/:id/state; do not trust stale local state.

## Roles and authority

- Host: owns session administration and queue policy.
- Stage: the TV display and sole primary playback clock; sends playback sync pulses.
- Host Remote: may issue host-authorized playback commands, but must not create a competing audio element.
- Guest: can join, search, request/add songs and observe room state; cannot control playback.
- Display: read-only; cannot add songs or issue playback commands.
- Backend authorization and fencing are authoritative. The frontend may hide unavailable controls, but hiding controls is not authorization.

## Song processing and library storage contract

The default host library directory is data/media/songs, mounted in API, Worker and Audio Engine containers at /library-media/songs. Create the initial library with that container path.

Expected visible artist-folder layout:

~~~text
data/media/songs/<Artist>/
  artist.jpg
  Song Title.mp3
  Song Title - Instrumental.mp3
  Song Title.jpg
  Song Title.lrc
  Song Title.elrc
~~~

All song assets are directly inside the artist folder; do not create per-song folders. Cover art is embedded in MP3 ID3 APIC and also kept as a JPG sidecar. PostgreSQL IDs are authoritative; filenames are not identifiers. Immutable rollback versions are stored separately inside the private yimsta_storage Docker volume under /data/media/songs/{songId}/{variant}/v{version}/.

## Processing lifecycle

1. Resolve track metadata from Spotify/iTunes catalogue search (up to 50 results; no YouTube results are shown in text search).
2. Create a download job or room queue placeholder.
3. One BullMQ download queue serializes normal tracks, original-audio replacements and instrumental replacements with worker concurrency 1.
4. Worker matches a high-confidence YouTube Music/YouTube candidate using title, primary artist, channel/label and duration.
5. yt-dlp verifies the actual source metadata before acquiring audio; the resolved URL is persisted on the track job.
6. FFmpeg normalizes/transcodes and tags the original. Lyrics and artwork are retrieved.
7. If automatic separation is enabled, Demucs runs through the Python Audio Engine; the instrumental is tagged and validated.
8. The original is installed in the artist folder before Demucs. The LibraryWatcher may independently index it while processing continues. The worker validates the instrumental before its explicit catalogue/media activation and before marking the room request ready.
9. The instrumental is installed after validation; song artwork and LRC/eLRC sidecars are written. A failed Demucs job may leave an original-only catalogue entry through the watcher, but the job and room queue item remain failed. The frontend must use job/queue status, not catalogue presence alone, to decide readiness.
10. PostgreSQL catalogue records and immutable media versions/active pointers are committed; outbox events update room placeholders and clients.

Original-audio replacement always regenerates the instrumental. Replacement activation is versioned and rollback-aware; a failed replacement must leave the previous active audio intact.

## External provider configuration

The frontend can read GET /api/health and show optional provider status without exposing credentials:
- Spotify client credentials (public fallback is available).
- Musixmatch token (other lyric providers remain available).
- Fanart.tv key (MusicBrainz lookup and local artist artwork remain available).
- API health reports whether a BullMQ worker is connected. The Worker container health check also verifies the configured yt-dlp executable and FFmpeg; Audio Engine health verifies its processing runtime/GPU requirements.

Never ask the browser to store backend provider secrets. Configure them in the backend .env.

## Frontend implementation rules

1. Generate or type the HTTP client from /api/docs.json; do not hand-maintain guessed endpoints.
2. Keep Socket.IO payload types aligned with packages/contracts and the gateway.
3. Use API-issued stream tickets for playback.
4. Treat room state and database-backed job status as authoritative; Socket.IO is notification/transport, not a second database.
5. Never implement download matching, queue policy, media storage, Demucs, retries, cancellation or rollback in the frontend.
6. Preserve the single Stage playback clock and the no-microphone-scoring product constraint.
