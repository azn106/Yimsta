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
From the repository root (for example `C:\DockerApps\Yimsta`), copy `.env.example` to `.env` and populate high-entropy values for `POSTGRES_PASSWORD`, `JWT_SECRET` (32+ chars), and `GUEST_JWT_SECRET` (32+ chars, distinct from `JWT_SECRET`), then validate, build, and launch:
```powershell
docker compose config --quiet
docker compose build
docker compose up -d
docker compose ps
```

Services started:
- `caddy` (HTTP `:80` default for Smart TVs & mobile phones, optional TLS `:443`)
- `web` (Static Vite SPA + legacy TV bundle)
- `api` (NestJS + Socket.IO + Outbox Dispatcher + automatic PostgreSQL schema bootstrap)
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
- Windows PowerShell: `.\infrastructure\database\backup.ps1` and `.\infrastructure\database\restore.ps1 -DumpFile <dump>`
