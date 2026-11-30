# Yimsta Management UI

This static management client is part of the Yimsta monorepo. It uses the existing Yimsta HTTP API on the same origin under `/api`; browser requests include credentials so the API's HttpOnly session cookie is used. It does not connect directly to PostgreSQL, Redis, BullMQ or the media filesystem.

## Deployment

The root Compose stack builds this directory with `infrastructure/docker/web.Dockerfile`. Caddy serves the web app at `/` and continues to proxy `/api/*` and `/socket.io/*` to the API service.

For a separate development server, serve this directory as static files and set `window.YIMSTA_API_BASE` before `app.js` to the API origin. Configure the backend `APP_ORIGIN` allowlist for that exact origin.

## Current first slice

- First-run setup and login through the existing API.
- Authenticated management shell with Dashboard, Library, Downloads, Pipelines and Users navigation.
- Dashboard health data from `GET /api/health`.
- Read-only catalogue and user lists; download cancellation through the existing endpoint.
- Pipelines is intentionally a Coming Soon placeholder.

This is an initial implementation slice, not a claim that all management workflows are complete. The current API does not expose song deletion. Do not simulate unsupported actions in the client.
