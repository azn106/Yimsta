# Yimsta — Karaoke & Jukebox Entertainment Platform (Architecture V1.0)

Yimsta is a SingStar-inspired synchronized karaoke and jukebox platform built as a decoupled multi-service workspace.

## Workspaces
- `apps/api`: NestJS API, OpenAPI contracts, Socket.IO `/karaoke` gateway, Outbox Dispatcher.
- `apps/worker`: BullMQ background processor for track acquisition, stem separation orchestration, and library watching.
- `apps/audio-engine`: Python 3 FastAPI service orchestrating FFmpeg transcoding & CUDA Demucs separation.
- `apps/web`: React + TypeScript + Vite SPA with `@vitejs/plugin-legacy` + `fixSafari12LegacyDetector` for older Safari/Smart TV browsers.
- `packages/config`, `packages/shared`, `packages/contracts`, `packages/db`, `packages/domain`.

## Docker Compose Deployment (Root)
Copy `.env.example` to `.env`, configure `POSTGRES_PASSWORD`, `JWT_SECRET`, and `GUEST_JWT_SECRET`, and run from the repository root (`C:\DockerApps\Yimsta`):
```powershell
docker compose config --quiet
docker compose build
docker compose up -d
docker compose ps
```

## Development Quick Start
```bash
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test
python3 apps/audio-engine/tests/test_audio_engine.py -v
```

For full documentation, see [docs/architecture/overview.md](docs/architecture/overview.md), [docs/decisions/adr-v1.md](docs/decisions/adr-v1.md), [docs/api/contracts.md](docs/api/contracts.md), and [docs/operations/deployment.md](docs/operations/deployment.md).
