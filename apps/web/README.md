# Yimsta Management UI

This static management client is part of the Yimsta monorepo. It uses the existing Yimsta HTTP API on the same origin under `/api`; browser requests include credentials so the API's HttpOnly session cookie is used. It does not connect directly to PostgreSQL, Redis, BullMQ or the media filesystem.

## Deployment

The root Compose stack builds this directory with `infrastructure/docker/web.Dockerfile`. Caddy serves the web app at `/` and continues to proxy `/api/*` and `/socket.io/*` to the API service.

For a separate development server, serve this directory as static files and set `window.YIMSTA_API_BASE` before `app.js` to the API origin. Configure the backend `APP_ORIGIN` allowlist for that exact origin.

## Current implementation

- First-run setup and login through the existing API and secure session cookie.
- Yimly-inspired dark/pink responsive management shell with collapsible desktop sidebar and mobile drawer.
- Dashboard service health and outbox counters from `GET /api/health`.
- Library catalogue, library filter and scan, compact song cards, LRC/eLRC editing, favorites, playlist creation/add, short original-audio preview, audio replacement and instrumental regeneration.
- Downloads search/resolve, selected-track download queue, job progress and supported cancellation.
- Users listing, create regular user, password reset and remove other users.
- Pipelines remains the agreed Coming Soon placeholder.

## Known API limitations

- The API does not expose a song-delete route; no fake delete action is shown.
- The current user API does not support changing usernames. User edit currently provides password reset only.
- Library lyric save requires non-empty content; the API has no clear-lyrics action.
- Audio replacement and instrumental regeneration are admin-only as enforced by the API.
- The app does not add backend endpoints or connect directly to database, Redis, worker or audio-engine services.
