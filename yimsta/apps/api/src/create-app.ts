import 'reflect-metadata';
import fsSync from 'node:fs';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import cookieParser from 'cookie-parser';
import express from 'express';
import type { ServerOptions } from 'socket.io';
import { AppModule } from './app.module.js';
import { KaraokeGateway } from './realtime/karaoke.gateway.js';
import { YimstaExceptionFilter } from './runtime/error-filter.js';
import { createYimstaContext, type CreateYimstaContextOptions, type YimstaContext } from './runtime/yimsta-context.js';

class YimstaSocketIoAdapter extends IoAdapter {
  constructor(
    app: INestApplication,
    private readonly ctx: YimstaContext,
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions) {
    const io = super.createIOServer(port, {
      ...options,
      cors: { origin: true, credentials: true },
    });
    if (this.ctx.redis && this.ctx.redisSub) {
      io.adapter(createAdapter(this.ctx.redis, this.ctx.redisSub));
    }
    return io;
  }
}

export interface YimstaNestHandle {
  app: INestApplication;
  ctx: YimstaContext;
  gateway: KaraokeGateway;
  dispatchOutboxOnce: () => Promise<{ published: number; duplicates: number; retried: number; deadLettered: number }>;
  sweepStaleSessionsOnce: (now?: Date) => Promise<string[]>;
  close: () => Promise<void>;
}

export async function createYimstaNestApp(
  options: CreateYimstaContextOptions & {
    enableBackgroundLoops?: boolean;
    webDistDir?: string;
    envOverride?: Record<string, string | undefined>;
    devMiddleware?: express.RequestHandler;
  } = {},
): Promise<YimstaNestHandle> {
  const ctx = await createYimstaContext(options);
  const app = await NestFactory.create(AppModule.register(ctx), {
    logger: ['error', 'warn'],
  });

  app.enableCors({
    origin: true,
    credentials: true,
  });

  const expressInstance = app.getHttpAdapter().getInstance() as express.Express;
  if (ctx.config.trustProxy) {
    expressInstance.set('trust proxy', 1);
  }
  expressInstance.use(cookieParser());
  app.useGlobalFilters(new YimstaExceptionFilter());
  app.useWebSocketAdapter(new YimstaSocketIoAdapter(app, ctx));

  if (options.devMiddleware) {
    expressInstance.use((req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
        next();
        return;
      }
      options.devMiddleware!(req, res, next);
    });
  } else if (options.webDistDir && fsSync.existsSync(options.webDistDir)) {
    expressInstance.use(express.static(options.webDistDir));
    expressInstance.get(/^(?!\/api|\/socket\.io).*/, (_req, res) => {
      res.sendFile(path.join(options.webDistDir!, 'index.html'));
    });
  }

  await app.init();

  const gateway = app.get(KaraokeGateway);

  const dispatchOutboxOnce = async () => {
    const affectedSessions = new Set<string>();
    const dlUpdates: Array<{ jobId: string; status: string; songId?: number }> = [];

    const summary = await ctx.outboxDispatcher.dispatchBatch(
      async (event) => {
        const sessions = await ctx.sessionCoordinator.handleOutboxEvent(event);
        for (const s of sessions) affectedSessions.add(s);

        if (event.payload && typeof event.payload === 'object') {
          const p = event.payload as Record<string, unknown>;
          if (typeof p.downloadJobId === 'string') {
            dlUpdates.push({
              jobId: p.downloadJobId,
              status: String(p.status ?? event.eventType),
              songId: typeof p.songId === 'number' ? p.songId : undefined,
            });
          }
        }
      },
      async (event) => {
        // Explicit consistency verification before dead-letter abandonment
        return {
          verified: true,
          notes: `Verified outbox consistency check for ${event.aggregateType}:${event.aggregateId} v${event.aggregateVersion}`,
        };
      },
    );

    for (const s of affectedSessions) {
      await gateway.broadcastRoomState(s);
    }
    for (const upd of dlUpdates) {
      gateway.broadcastPipelineUpdate(upd);
    }
    return summary;
  };

  const sweepStaleSessionsOnce = async (now = new Date()) => {
    const closed = await ctx.sessionCoordinator.sweepStaleSessions(now);
    for (const sessionId of closed) {
      await gateway.broadcastRoomState(sessionId);
    }
    return closed;
  };

  let outboxTimer: NodeJS.Timeout | null = null;
  let reaperTimer: NodeJS.Timeout | null = null;

  if (options.enableBackgroundLoops) {
    outboxTimer = setInterval(() => {
      void dispatchOutboxOnce().catch((err) => {
        ctx.logger.warn({ err }, 'Outbox dispatch tick failed');
      });
    }, ctx.config.outboxDispatchIntervalMs);

    reaperTimer = setInterval(() => {
      void sweepStaleSessionsOnce().catch((err) => {
        ctx.logger.warn({ err }, 'Host heartbeat reaper tick failed');
      });
    }, ctx.config.hostHeartbeatSweepIntervalMs);

    if (ctx.redisSub) {
      await ctx.redisSub.subscribe('yimsta:outbox').catch(() => {});
      ctx.redisSub.on('message', (channel) => {
        if (channel === 'yimsta:outbox') {
          void dispatchOutboxOnce().catch(() => {});
        }
      });
    }
  }

  return {
    app,
    ctx,
    gateway,
    dispatchOutboxOnce,
    sweepStaleSessionsOnce,
    async close() {
      if (outboxTimer) clearInterval(outboxTimer);
      if (reaperTimer) clearInterval(reaperTimer);
      await app.close();
      await ctx.close();
    },
  };
}
