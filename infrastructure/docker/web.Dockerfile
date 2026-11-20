FROM node:22-bookworm-slim AS builder
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
WORKDIR /app

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/config/package.json packages/config/
COPY packages/shared/package.json packages/shared/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/

RUN pnpm install --filter @yimsta/web... --frozen-lockfile

COPY packages/shared packages/shared
COPY packages/contracts packages/contracts
COPY apps/web apps/web

RUN pnpm --filter @yimsta/shared build \
 && pnpm --filter @yimsta/contracts build \
 && pnpm --filter @yimsta/web build

FROM caddy:2-alpine AS runner
COPY --from=builder /app/apps/web/dist /srv/web
EXPOSE 8080
CMD ["caddy", "file-server", "--listen", ":8080", "--root", "/srv/web"]
