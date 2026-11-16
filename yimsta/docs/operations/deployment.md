# Yimsta Operations & Deployment Guide

## 1. Local / Development Verification
```bash
cd yimsta
corepack pnpm install
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test
python3 apps/audio-engine/tests/test_audio_engine.py -v
```

## 2. Docker Compose Stack (Production / LAN Appliance)
Copy `.env.example` to `.env`, set unique values for `JWT_SECRET` and `GUEST_JWT_SECRET`, and launch:
```bash
docker compose up -d --build
```
Services started:
- `caddy` (HTTP `:80` default for smart TVs, optional TLS `:443`)
- `web` (Static Vite SPA + legacy TV bundle)
- `api` (NestJS + Socket.IO + Outbox Dispatcher)
- `worker` (BullMQ downloader + yt-dlp + Demucs client)
- `audio-engine` (CUDA-accelerated FastAPI + Demucs)
- `postgres` (PostgreSQL 16)
- `redis` (Redis 7 with AOF enabled)

## 3. Importing Legacy SQLite Catalog
```bash
pnpm db:migrate
pnpm db:import-sqlite -- --sqlite /path/to/yimly.db
```

## 4. Backup & Restore
- Linux/macOS: `./infrastructure/database/backup.sh` and `./infrastructure/database/restore.sh <dump> [media.tar.gz]`
- Windows PowerShell: `.\infrastructure\database\backup.ps1` and `.\infrastructure\database\restore.ps1 -DumpFile <dump>`
