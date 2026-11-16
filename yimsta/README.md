# Yimsta — Karaoke & Jukebox Entertainment Platform (Architecture V1.0)

Yimsta is a SingStar-inspired synchronized karaoke and jukebox platform built as a decoupled multi-service workspace.

## Workspaces
- `apps/api`: NestJS REST API, OpenAPI contracts, Socket.IO `/karaoke` gateway, Outbox Dispatcher.
- `apps/worker`: BullMQ background processor for track acquisition, stem separation orchestration, and library watching.
- `apps/audio-engine`: Python 3 FastAPI service orchestrating FFmpeg transcoding & CUDA Demucs separation.
- `apps/web`: React + TypeScript + Vite SPA with `@vitejs/plugin-legacy` TV/Safari 12 support.
- `packages/config`, `packages/shared`, `packages/contracts`, `packages/db`, `packages/domain`.

## Quick Start
```bash
corepack pnpm install
corepack pnpm build
corepack pnpm test
```
For full documentation, see [docs/architecture/overview.md](docs/architecture/overview.md), [docs/decisions/adr-v1.md](docs/decisions/adr-v1.md), [docs/api/contracts.md](docs/api/contracts.md), and [docs/operations/deployment.md](docs/operations/deployment.md).
