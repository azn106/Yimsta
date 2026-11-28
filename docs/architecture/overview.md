# Yimsta Architecture V1.0 Overview

Yimsta is the standalone backend platform for a SingStar-inspired karaoke and jukebox entertainment system. The user-facing frontend is a separate application that communicates through HTTP APIs and Socket.IO only.

## Topology & Packages

- `packages/config`: Environment parsing, secret enforcement (`JWT_SECRET`, `GUEST_JWT_SECRET`, `PREVIEW_MODE` fail-closed guards), structured JSON logger.
- `packages/shared`: Client/server pure helpers — LRC & word-timed eLRC parsers, karaoke word progress engine, queue status display helpers, SSRF-safe URL validation.
- `packages/contracts`: Zod validation schemas and dynamic OpenAPI 3.0.3 builder (`/api/docs.json`).
- `packages/db`: Drizzle PostgreSQL schema, transaction helpers, transactional outbox store, and SQLite legacy migration CLI (`import-sqlite`).
- `packages/domain`: Pure domain services (`AuthService`, `CatalogService`, `SessionCoordinatorService`, `LyricsService`, `PipelineService`, `MediaAssetStorage`, `ResilientRoomCoordinator`).
- `apps/api`: NestJS API server & Socket.IO `/karaoke` realtime gateway + ordered PostgreSQL Outbox Dispatcher + Host Heartbeat reaper. The API does not serve frontend assets.
- `apps/worker`: BullMQ background processor for YouTube/library indexing, Demucs stem calls, lyrics cascade, and SHA-256 atomic media staging. Workers **never** import Socket.IO and **never** mutate `queue_items` directly; they commit PostgreSQL domain changes atomically alongside `outbox_events`.
- `apps/audio-engine`: Python 3 FastAPI + FFmpeg/Demucs GPU service (fail-closed HTTP 503 when `REQUIRE_CUDA=true` and CUDA is unavailable).

## Authority & Ownership Model

1. **TV Stage (`role === 'stage'`)**: Sole owner of primary karaoke `<audio>` and idle background music `<audio>`. Emits `playback:sync` pulses at 500ms intervals.
2. **Host Remote (`role === 'host_remote'`)**: Controls stage playback & reorders queues without mounting a competing karaoke `<audio>` clock.
3. **Display (`role === 'display'`) & Guest (`role === 'guest'`)**: Guests receive a short-lived signed `guestJwt` bound to `{ sessionId, controllerId }` and can only queue tracks or delete their own pending items. Playback commands from guests/displays are rejected (`403`).
4. **Coordination State**: PostgreSQL owns durable room/queue state; Redis coordinates active room locks with monotonic `fenceToken`s. On Redis outage, coordination falls back to PostgreSQL advisory locks (`pg_advisory_xact_lock`) and fails closed if neither coordinator can lock safely.

## Frontend boundary

The separate Yimsta frontend consumes the backend through the documented HTTP API and Socket.IO gateway. The backend does not contain a web build, Vite middleware, static SPA fallback, or frontend container. Configure exact allowed browser origins with `APP_ORIGIN`. Frontend capability migration is tracked in [FRONTEND_CAPABILITY_INVENTORY.md](../FRONTEND_CAPABILITY_INVENTORY.md).
