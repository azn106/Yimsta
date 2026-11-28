# Yimsta Backend Platform — Architecture V1.0

Yimsta is the backend platform for a SingStar-inspired synchronized karaoke and jukebox entertainment system. The user-facing application is developed and deployed separately.

## Backend workspaces
- `apps/api`: NestJS HTTP API, OpenAPI contracts, Socket.IO `/karaoke` gateway and transactional outbox dispatcher.
- `apps/worker`: BullMQ background processor for acquisition, stem separation orchestration and library watching.
- `apps/audio-engine`: Python FastAPI service orchestrating FFmpeg transcoding and Demucs separation.
- `packages/config`, `packages/shared`, `packages/contracts`, `packages/db`, `packages/domain`.

The backend owns business rules, identity, catalogue, library metadata, media lifecycle, processing jobs, sessions, queue authority, playback coordination and durable state. Frontends communicate only through the HTTP API and Socket.IO; they never access PostgreSQL, Redis, worker queues or media storage directly.

## Client experiences

A separately developed frontend will provide Desktop Host, TV Stage and Mobile Guest experiences. The TV Stage remains the sole primary playback owner. Jukebox/background music remains a mode within the same Yimsta platform, sharing the same PostgreSQL database, catalogue, media storage and backend services.

See [the legacy frontend capability inventory](docs/FRONTEND_CAPABILITY_INVENTORY.md) for the migration checklist.

## Docker Compose deployment

Copy `.env.example` to `.env`, configure `POSTGRES_PASSWORD`, `JWT_SECRET`, `GUEST_JWT_SECRET` and `APP_ORIGIN`, then run from the repository root:
```powershell
docker compose config --quiet
docker compose build
docker compose up -d
docker compose ps
```

The backend stack exposes the API and Socket.IO through Caddy. It does not build or host a web frontend. Configure `APP_ORIGIN` with the exact origin(s) of the separately hosted frontend.

## Development
```bash
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test
python3 apps/audio-engine/tests/test_audio_engine.py -v
```

For details see [architecture](docs/architecture/overview.md), [API contracts](docs/api/contracts.md), [deployment](docs/operations/deployment.md) and [the capability inventory](docs/FRONTEND_CAPABILITY_INVENTORY.md).
