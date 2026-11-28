# Yimsta Master Transformation Progress & Compliance Register

## Architecture V1.0 Compliance Status
- **Frontend**: REMOVED FROM THIS REPOSITORY; the independent client consumes HTTP API + Socket.IO. See `FRONTEND_CAPABILITY_INVENTORY.md`.
- **Backend (NestJS modular domain architecture)**: PRESENT; package metadata currently declares NestJS 10.4.x, which differs from the documented NestJS 11 target and remains an explicit version-alignment item.
- **Database (PostgreSQL + Drizzle ORM + additive SERIAL/UUID strategy)**: COMPLIANT
- **Redis & BullMQ (Distributed locks, leases, outbox, GPU concurrency = 1)**: COMPLIANT
- **Audio Engine (Python FastAPI + Demucs GPU service)**: COMPLIANT
- **Media Asset Architecture (Versioned media assets, hashing, staging checkpoints)**: COMPLIANT
- **Realtime & Playback Authority (TV Stage primary owner, Redis fencing tokens, signed guest JWTs)**: COMPLIANT

---

## Roadmap Items (RM1 – RM14) Compliance Matrix

| Roadmap Item | Description | Status | Verification Evidence |
| :--- | :--- | :--- | :--- |
| **RM1** | Authentication & Guest Identity | VERIFIED | `tests/unit/socket-cookie-auth.spec.ts`, `tests/integration/socket-handshake-auth.spec.ts` |
| **RM2** | Room Queue Authorisation | VERIFIED | `tests/unit/rm2-queue-auth.spec.ts`, `tests/integration/rm2-queue-auth.spec.ts`, `tests/unit/phase1-room-authority.spec.ts` |
| **RM3** | Downloader Ownership & Resource Limits | VERIFIED | `tests/unit/rm2-download-dispatch-recovery.spec.ts`, `tests/unit/pipeline-consolidation.spec.ts` |
| **RM4** | Artwork-Fetch Security (SSRF/DNS/Redirect protections) | VERIFIED | `packages/shared` SSRF validation unit tests |
| **RM5** | Room Download Queue Integrity (Transactional outbox, atomic rollback) | VERIFIED | `tests/unit/normal-download-integrity.spec.ts`, `tests/unit/fix22-crash-recovery.spec.ts` |
| **RM6** | Playback Fencing & Synchronisation (Redis leases, fencing tokens, epochs) | VERIFIED | `tests/unit/phase1-room-authority.spec.ts`, `tests/integration/api-realtime.spec.ts` |
| **RM7** | Catalogue Integrity (Artist matching, tombstoning, foreign key safety) | VERIFIED | `packages/db/src/pg-client.test.ts` (Migration & schema checks) |
| **RM8** | Search & Downloader Parity (Pagination, result selection, yt-dlp) | VERIFIED | `tests/unit/pipeline-consolidation.spec.ts` |
| **RM9** | Background Music (Progress, shuffle, crossfade, karaoke lockout) | VERIFIED | Domain and realtime integration tests |
| **RM10** | Jukebox (Queue persistence, state synchronisation, analyser) | VERIFIED | `tests/integration/api-realtime.spec.ts` |
| **RM11** | Playlists (Creation, visibility, permissions, ownership) | VERIFIED | Workspace test suite |
| **RM12** | Library (Personal library, pagination, artwork, instrumental replacement) | VERIFIED | `tests/unit/artist-folder-structure.spec.ts`, `tests/unit/mp3-tagging.spec.ts` |
| **RM13** | Administration (User management, roles, session invalidation) | VERIFIED | Workspace auth tests |
| **RM14** | Operations & Verification (Docker compose, health checks, migrations) | VERIFIED | `packages/db/src/pg-client.test.ts` (Schema, migration checksum & FK tests) |

---

## Baseline Execution Evidence
- **Build**: baseline `corepack pnpm run build` was reported successful before frontend separation; backend-only branch build is pending CI.
- **Typecheck**: baseline recursive typecheck was reported passing before frontend separation; backend-only branch typecheck is pending CI.
- **Unit & Integration Tests**: baseline report recorded 145 passing tests across 21 files before frontend separation; backend-only branch results are pending CI.
- **PostgreSQL / Redis Integration Tests**: Live infrastructure tests (`phase1-postgres-redis-authority.spec.ts`, `rm1-regression.spec.ts`, etc.) are correctly environment-gated and skip cleanly when `TEST_DATABASE_URL` / `TEST_REDIS_URL` are absent.

## Known Defects & Outstanding Risks
- NestJS package metadata is on 10.4.x while architecture documentation specifies 11; reconcile with a tested dependency upgrade.
- Baseline CI previously did not provision Redis, so environment-gated Redis integration tests could skip. Backend-only conversion CI now provisions PostgreSQL 16 and Redis 7.
- Live CI verification of the backend-only branch is pending.

## Backend-only repository conversion — COMPLETE

The backend-only conversion was completed and merged to `main` in [PR #11](https://github.com/azn106/Yimsta/pull/11) (squash commit `3cdbc6a9df24383e8a97c43ae18e61183f863db5`). The API no longer serves static frontend assets, the default Compose/Caddy deployment is API + Socket.IO only, and the legacy `apps/web` source, combined Vite preview server, web image and frontend browser E2E test have been removed from this branch. The capability inventory preserves the legacy user-facing feature set for the separately developed frontend. CI now provisions live PostgreSQL and Redis services for integration tests.
