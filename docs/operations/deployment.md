# Yimsta Operations & Deployment Guide

## 1. Local / Development Verification
```bash
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test
python3 apps/audio-engine/tests/test_audio_engine.py -v
```

## 2. Docker Compose Stack (Windows Docker Desktop / LAN Appliance)
From the repository root (for example `C:\DockerApps\Yimsta`), copy `.env.example` to `.env` and populate high-entropy values for `POSTGRES_PASSWORD`, `JWT_SECRET` (32+ chars), and `GUEST_JWT_SECRET` (32+ chars, distinct from `JWT_SECRET`), Set `APP_ORIGIN` to a comma-separated list of exact browser origins (include the LAN hostname/IP and scheme used by TVs/remotes), then validate, build, and launch:
```powershell
docker compose config --quiet
docker compose build
docker compose up -d
docker compose ps
```

Services started:
- `caddy` (HTTP `:80` backend ingress; HTTPS is not published by the default Compose file and requires an explicit TLS configuration).
- `api` (NestJS HTTP API + Socket.IO + Outbox Dispatcher + automatic PostgreSQL schema bootstrap)
- `worker` (BullMQ downloader + `yt-dlp` + CUDA audio-engine client)
- `audio-engine` (CUDA 12.4.1 FastAPI + FFmpeg + Demucs GPU service)
- `postgres` (PostgreSQL 16)
- `redis` (Redis 7 with AOF enabled)

### Optional Cloudflare Tunnel Network Attachment
To attach **only Caddy** to an existing external `cloudflared_bridge` network (with alias `yimsta-caddy`) while keeping `api`, `worker`, `postgres`, `redis`, and `audio-engine` isolated on Yimsta's internal network:
```powershell
docker compose -f docker-compose.yml -f docker-compose.cloudflare.yml up -d --build
```

## 3. Importing Legacy SQLite Catalog
```bash
corepack pnpm db:migrate
corepack pnpm db:import-sqlite -- --sqlite /path/to/legacy.db
```

## 4. Backup & Restore
- Linux/macOS: `./infrastructure/database/backup.sh` and `./infrastructure/database/restore.sh <dump> [media.tar.gz]`
- Windows PowerShell: `.\infrastructure\database\backup.ps1` and `.\infrastructure\database\restore.ps1 -DumpFile <dump> [-MediaArchive <media.tar.gz>]`
- Backup briefly stops the API and worker so the PostgreSQL dump and media archive represent a consistent snapshot, then restores only the services that were running before the backup.
- Restore is destructive: it replaces the target PostgreSQL database contents. Verify the dump, media archive, Compose project, and database target before running it. API and worker remain stopped if restoration fails, so an operator can inspect the failure before restarting.

## Separate frontend deployment

This repository deploys backend services only. Deploy the Desktop Host / TV Stage / Mobile Guest frontend independently. Set `APP_ORIGIN` to its exact browser origin(s); the API and Socket.IO gateway enforce this allowlist. Caddy forwards `/api/*` and `/socket.io/*` to the API and returns 404 for other paths. The API does not serve static frontend files.
