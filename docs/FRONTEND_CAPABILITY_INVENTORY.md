# Yimsta Frontend Capability Inventory (Legacy Reference)

This document records the user-facing capabilities that existed in the legacy `apps/web` application before its removal from the backend platform repository. It is the migration checklist for the separately developed Yimsta frontend. It does not authorize the new frontend to bypass the backend API.

## Product experiences

- **Desktop Host**: setup/login, home, library and catalogue administration, download and replacement jobs, room/session creation, host remote, settings and user administration.
- **TV Stage**: sole owner of karaoke and idle background-music audio playback; lyrics display and synchronized playback state.
- **Mobile Guest**: join by room code, browse/request songs, view queue and receive synchronized room state.
- **Jukebox**: a playback mode within the shared karaoke platform, not a separate database, catalogue, or room infrastructure.

## Legacy screens and components

| Legacy path | Capability to preserve in the new frontend |
|---|---|
| `pages/Home.tsx` | Minimal home and session entry point |
| `pages/Library.tsx` | Library browsing/search, song metadata, playlists, favourites, artwork, lyrics editing, audio replacement and instrumental regeneration |
| `pages/Download.tsx` | External search/resolve, result selection, download jobs, progress, cancellation and retry flows |
| `pages/Rooms.tsx` | Create/list/manage karaoke sessions and launch a TV Stage |
| `pages/Join.tsx` | Guest join using room code |
| `pages/RoomSession.tsx` | Role-aware room session shell and host controls |
| `components/StageView.tsx` | TV Stage playback and full-screen karaoke display |
| `components/HostRemoteView.tsx` | Host controls without a competing audio element |
| `components/GuestRoom.tsx` | Guest room queue and request experience |
| `components/AutoResponsiveLyrics.tsx` | Responsive LRC/eLRC lyrics rendering |
| `components/NowPlayingOverlay.tsx` | Current track / now-playing presentation |
| `components/Layout.tsx` | Legacy navigation/layout only; not a design constraint for the new UI |
| `components/CompactSearchKeyboard.tsx` | TV-friendly search input |
| `engines/stage/StageAudioEngine.ts` | TV Stage-only audio authority behaviour |
| `engines/jukebox/JukeboxAudioEngine.tsx` | Jukebox playback mode within the shared platform |
| `pages/Settings.tsx` | Application, downloader, lyrics, background music and playback settings |
| `pages/Users.tsx` | User and administrator management |
| `pages/Setup.tsx` | Initial administrator and library setup |
| `pages/Login.tsx` | Administrator login |

## Backend API contract already present

Controllers are the source of truth for route names and DTO validation:

- `apps/api/src/modules/auth.controller.ts`: setup status, setup, login/logout, current user, user administration.
- `apps/api/src/modules/catalog.controller.ts`: libraries and scans, songs, stream tickets/audio/artwork, artists, albums, playlists, favourites.
- `apps/api/src/modules/lyrics.controller.ts`: song lyrics, lyric save, timing offset, lyric fetch, provider settings.
- `apps/api/src/modules/pipeline.controller.ts`: downloader resolve/jobs, cancellation, original-audio replacement, instrumental replacement and replacement-job status.
- `apps/api/src/modules/platform.controller.ts`: health, OpenAPI docs, settings, lyrics appearance, background music, karaoke defaults and fonts.
- `apps/api/src/modules/rooms.controller.ts`: sessions, join/leave, state, heartbeat, queue, reorder, playback commands, variant, lyrics settings and close.
- `apps/api/src/realtime/karaoke.gateway.ts`: Socket.IO room join/leave, host heartbeat, playback command, playback sync, room state, room closed and pipeline job updates.

## New frontend integration requirements

1. Use HTTP APIs under `/api` for durable operations and Socket.IO for realtime room/pipeline updates.
2. Never connect directly to PostgreSQL, Redis, BullMQ or filesystem paths.
3. Keep the TV Stage as the only primary playback clock. Host Remote and guests must not create competing playback elements.
4. Treat PostgreSQL-backed session and queue state as authoritative; use realtime events as updates, not a second source of truth.
5. Preserve role authorization: host, stage, display and guest capabilities must follow backend authorization responses.
6. Preserve background music/Jukebox as a mode using the shared catalogue, database, session and backend services.
7. Preserve all library, lyrics, replacement and processing workflows; do not silently omit a legacy capability just because the new UI is redesigned.
8. New frontend is deployed independently and calls the backend using configured HTTP and Socket.IO base URLs. Configure the backend `APP_ORIGIN` allowlist for the exact frontend origin. The current auth cookie is `SameSite=Lax`; host the frontend and API on the same site (for example, sibling subdomains) unless a separately reviewed cross-site cookie and CSRF design is implemented.

## Known gaps to verify during frontend implementation

This inventory is a route/screen capability map, not proof that every legacy interaction is complete or that every API contract is already sufficient. Verify each flow against the OpenAPI document and live backend integration tests. Add or change backend contracts when required rather than implementing business rules in the frontend.

## Product UX and playback invariants for the new frontend

- Build a fresh frontend; this inventory preserves behaviours and capabilities, not the old visual layout or component implementation.
- Desktop Home remains deliberately minimal: a clear **Start Session** action. The collapsible left navigation is Home, Library and Settings. Do not add dashboard widgets, recently played lists or recommendations without a later product decision.
- Desktop Host owns setup, library management and session control. TV Stage owns the single primary audio playback clock and lyrics presentation. Mobile Guest joins by QR/room code and requests songs.
- No microphone capture, microphone scoring or voice analysis. Microphones are handled independently by the connected speaker; Yimsta provides the music output.
- Full-screen karaoke lyrics must support LRC line timing and eLRC word timing, continuous highlighting and stable geometry: highlighted/unhighlighted text must not change font size, line-height or spacing.
- Jukebox/background music remains a mode within the current karaoke platform. It shares the same catalogue, database, media store and backend services.

## Legacy visual assets (reference only)

The removed frontend included these font assets. They may be recovered from the pre-conversion Git history if the new frontend needs them; do not reintroduce them into this backend repository:

- LTKaraoke: Bold, Light, Medium, Regular, SemiBold.
- CormorantGaramond, Dongle (Bold/Light/Regular), Huggable, InstrumentSerif, Lobster, Manrope, PlusJakartaSans, Sora, Super Sale and Urbanist.

The former karaoke palette included rose-pink accents `#F472B6` and `#FF4FA3`; treat this as a design reference rather than a backend concern.

## Frontend-specific regression tests to recreate in the new client

The backend repository no longer runs browser/UI tests. Recreate these checks in the separate frontend project's test suite:

- Stage audio engine: asynchronous song switching resets the reported clock immediately; seek/restart epochs ignore stale responses and do not micro-rewind after local seeking.
- Lyrics UI: React hook-order safety when a room closes, LRC/eLRC rendering, stable highlighted/unhighlighted geometry, responsive lyric display, custom FontFace registration/cleanup/fallback.
- Smart TV CSS compatibility and device-specific search keyboard behaviour, if still required by the new client.


## Backend integration references

The backend-only repository now has two implementation references for the separate frontend:

- [Frontend Integration Specification](FRONTEND_INTEGRATION_SPEC.md) — HTTP routes, authentication, Socket.IO events, roles, stream tickets, room guest requests and media boundaries.
- [Yimly-to-Yimsta Pipeline Parity Audit](PIPELINE_PARITY_AUDIT.md) — complete song-processing lifecycle, Yimly behaviour mapping, Yimsta architecture, fixes, tests and remaining live verification.

The preferred visible library root is host-side data/media/songs, mounted in API, Worker and Audio Engine containers at /library-media/songs. Files are stored directly under data/media/songs/<Artist>/; immutable versioned rollback assets remain private inside the Docker storage volume.

The frontend remains a separate repository. It consumes the backend through HTTP and Socket.IO only and must never connect directly to PostgreSQL, Redis, BullMQ or media files.
