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

RUN pnpm install --filter @yimsta/api... --frozen-lockfile

COPY packages/config packages/config
COPY packages/shared packages/shared
COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY packages/domain packages/domain
COPY apps/api apps/api
COPY apps/web/index.html apps/web/app.js apps/web/styles.css apps/web/

RUN pnpm --filter @yimsta/config build \
 && pnpm --filter @yimsta/shared build \
 && pnpm --filter @yimsta/contracts build \
 && pnpm --filter @yimsta/db build \
 && pnpm --filter @yimsta/domain build \
 && pnpm --filter @yimsta/api build

FROM node:22-bookworm-slim AS runner
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app /app

EXPOSE 3001
CMD ["node", "apps/api/dist/main.js"]
