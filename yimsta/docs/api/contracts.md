# Yimsta API & Socket.IO Contracts

Interactive OpenAPI 3.0.3 spec is served at:
- `GET /api/docs` (HTML index)
- `GET /api/docs.json` (OpenAPI JSON)

## REST Endpoints

- `GET /api/health` — Database, Redis coordination mode, writable storage, audio-engine probe, outbox/DLQ counters.
- `GET /api/setup/status`, `POST /api/setup` — First-run setup flow.
- `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
- `GET/POST/PATCH/DELETE /api/users` — Admin RBAC with last-administrator deletion/demotion protection (`409`).
- `GET/POST/DELETE /api/libraries`, `POST /api/libraries/:id/scan`
- `GET /api/songs`, `GET /api/songs/:id`, `HEAD/GET /api/songs/:id/audio` (RFC-7233 `Range` / `206` / `416`), `GET /api/songs/:id/artwork`
- `GET/PUT /api/songs/:id/lyrics`, `PUT /api/songs/:id/lyrics/offset`, `POST /api/songs/:id/lyrics/fetch`, `GET/PUT /api/lyrics/providers`
- `GET/POST/PATCH/DELETE /api/playlists`, `POST/DELETE /api/playlists/:id/songs`, `POST /api/playlists/:id/share`, `GET/POST/DELETE /api/favorites`
- `POST /api/downloader/resolve`, `GET/POST/DELETE /api/downloader/jobs`, `POST /api/songs/:id/replace-audio`, `GET /api/songs/:id/replacement-jobs`
- `GET/POST /api/karaoke/sessions`, `POST /api/karaoke/sessions/join`, `POST /api/karaoke/sessions/:id/leave`
- `GET /api/karaoke/sessions/:id/state`, `POST /api/karaoke/sessions/:id/heartbeat`, `POST /api/karaoke/sessions/:id/close`
- `POST /api/karaoke/sessions/:id/queue`, `DELETE /api/karaoke/sessions/:id/queue/:itemId`, `PUT /api/karaoke/sessions/:id/queue/reorder`
- `POST /api/karaoke/sessions/:id/command`, `/play`, `/pause`, `/skip`, `/restart`, `/variant`, `PUT /api/karaoke/sessions/:id/lyrics-settings`
- `GET/PUT /api/settings` (rejects `downloader_concurrency` with `400`), `GET/PUT /api/karaoke/settings/*`, `GET/POST/DELETE /api/fonts`

## Socket.IO `/karaoke` Namespace

- Auth handshake accepts user `token` or bound `guestJwt`.
- Client -> Server events: `room:join`, `room:leave`, `host:heartbeat`, `playback:command`, `playback:sync` (TV Stage only).
- Server -> Client events: `room:state`, `playback:sync`, `room:closed`, `room:error`, `pipeline:job-updated`.
