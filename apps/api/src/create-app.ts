import 'reflect-metadata';
import fsSync from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { OUTBOX_REDIS_CHANNEL } from '@yimsta/contracts';
import type { ConsistencyVerificationResult, StoredOutboxEvent } from '@yimsta/db';
import cookieParser from 'cookie-parser';
import express from 'express';
import type { ServerOptions } from 'socket.io';
import { AppModule } from './app.module.js';
import { KaraokeGateway } from './realtime/karaoke.gateway.js';
import { YimstaExceptionFilter } from './runtime/error-filter.js';
import { createYimstaContext, type CreateYimstaContextOptions, type YimstaContext } from './runtime/yimsta-context.js';

async function verifyOutboxDeadLetterConsistency(
  ctx: YimstaContext,
  event: StoredOutboxEvent,
): Promise<ConsistencyVerificationResult> {
  if (event.aggregateType === 'download_track') {
    const payload =
      event.payload && typeof event.payload === 'object'
        ? (event.payload as Record<string, unknown>)
        : {};
    const downloadJobId =
      typeof payload.downloadJobId === 'string' ? payload.downloadJobId : null;
    let track = null as Awaited<ReturnType<typeof ctx.pipelineRepo.listDownloadJobs>>[number]['tracks'][number] | null;
    if (downloadJobId) {
      const foundJob = await ctx.pipelineRepo.findDownloadJob(downloadJobId);
      track = foundJob?.tracks.find((t) => t.id === event.aggregateId) ?? null;
    } else {
      const jobs = await ctx.pipelineRepo.listDownloadJobs();
      for (const entry of jobs) {
        const found = entry.tracks.find((t) => t.id === event.aggregateId);
        if (found) {
          track = found;
          break;
        }
      }
    }
    if (!track) {
      return {
        verified: true,
        notes: `Verified dead-letter: download_track ${event.aggregateId} no longer exists`,
      };
    }
    if (track.status === 'cancelled' || track.status === 'failed') {
      return {
        verified: true,
        notes: `Verified dead-letter: download_track ${event.aggregateId} is in terminal status ${track.status}`,
      };
    }
    if (track.aggregateVersion > event.aggregateVersion) {
      return {
        verified: true,
        notes: `Verified dead-letter: event v${event.aggregateVersion} superseded by aggregate v${track.aggregateVersion}`,
      };
    }
    return {
      verified: false,
      notes: `download_track ${event.aggregateId} is still live (${track.status}) at v${track.aggregateVersion}`,
    };
  }

  if (event.aggregateType === 'download_job') {
    const found = await ctx.pipelineRepo.findDownloadJob(event.aggregateId);
    if (!found || ['cancelled', 'failed', 'completed'].includes(found.job.status)) {
      return {
        verified: true,
        notes: `Verified dead-letter: download_job ${event.aggregateId} is ${found ? found.job.status : 'absent'}`,
      };
    }
    return {
      verified: false,
      notes: `download_job ${event.aggregateId} is still ${found.job.status}`,
    };
  }

  if (event.aggregateType === 'session') {
    const session = await ctx.sessionRepo.findSessionById(event.aggregateId);
    if (!session || session.status === 'closed') {
      return {
        verified: true,
        notes: `Verified dead-letter: session ${event.aggregateId} is ${session ? 'closed' : 'absent'}`,
      };
    }
    return {
      verified: false,
      notes: `session ${event.aggregateId} is still active`,
    };
  }

  if (event.aggregateType === 'song') {
    const songId = Number(event.aggregateId);
    const song = Number.isFinite(songId) ? await ctx.catalogRepo.findSongById(songId) : null;
    if (!song) {
      return {
        verified: true,
        notes: `Verified dead-letter: song ${event.aggregateId} no longer exists`,
      };
    }
    return {
      verified: false,
      notes: `song ${event.aggregateId} is still present in catalog`,
    };
  }

  if (event.aggregateType === 'replacement_job') {
    const jobs = await ctx.pipelineRepo.listReplacementJobs();
    const job = jobs.find((j) => j.id === event.aggregateId);
    if (
      !job ||
      job.status === 'ready' ||
      job.status === 'completed' ||
      job.status === 'failed' ||
      job.status === 'cancelled'
    ) {
      return {
        verified: true,
        notes: `Verified dead-letter: replacement_job ${event.aggregateId} is ${job ? job.status : 'absent'}`,
      };
    }
    return {
      verified: false,
      notes: `replacement_job ${event.aggregateId} is still ${job.status}`,
    };
  }

  return {
    verified: false,
    notes: `Unverified aggregate state for ${event.aggregateType}:${event.aggregateId}`,
  };
}

function resolveManagementUiDir(): string | null {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '../../web'),
    path.resolve(currentDir, '../../web/dist'),
    path.resolve(process.cwd(), 'apps/web'),
    path.resolve(process.cwd(), 'apps/web/dist'),
  ];

  // Prefer the active static Management UI directory (index.html + app.js) over any stale build folder.
  for (const candidate of candidates) {
    if (
      fsSync.existsSync(path.join(candidate, 'index.html')) &&
      fsSync.existsSync(path.join(candidate, 'app.js'))
    ) {
      return candidate;
    }
  }

  for (const candidate of candidates) {
    if (fsSync.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }

  return null;
}

function isReservedBackendPath(reqPath: string): boolean {
  return (
    reqPath === '/api' ||
    reqPath.startsWith('/api/') ||
    reqPath === '/socket.io' ||
    reqPath.startsWith('/socket.io/')
  );
}

function isInternalWebArtifactPath(reqPath: string): boolean {
  return (
    reqPath === '/node_modules' ||
    reqPath.startsWith('/node_modules/') ||
    reqPath === '/src' ||
    reqPath.startsWith('/src/') ||
    reqPath === '/dist' ||
    reqPath.startsWith('/dist/')
  );
}

function getAllowedOrigins(configuredOrigins: string): Set<string> {
  return new Set(
    configuredOrigins
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

function createOriginPolicy(configuredOrigins: string, previewMode?: boolean) {
  const allowedOrigins = getAllowedOrigins(configuredOrigins);

  return (origin: string | undefined, callback: (error: Error | null, allowed?: boolean) => void) => {
    // Requests without an Origin header are non-browser clients (health checks, workers, etc.).
    if (!origin || allowedOrigins.has(origin)) {
      callback(null, true);
      return;
    }
    if (previewMode) {
      try {
        const parsed = new URL(origin);
        if (
          parsed.hostname === 'localhost' ||
          parsed.hostname === '127.0.0.1' ||
          parsed.hostname.endsWith('.run.app') ||
          parsed.hostname.endsWith('.aistudio.google.com')
        ) {
          callback(null, true);
          return;
        }
      } catch {}
    }
    callback(null, false);
  };
}

class YimstaSocketIoAdapter extends IoAdapter {
  constructor(
    app: INestApplication,
    private readonly ctx: YimstaContext,
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions) {
    const allowedOrigins = getAllowedOrigins(this.ctx.config.appOrigin);
    const previewMode = this.ctx.config.previewMode;
    const io = super.createIOServer(port, {
      ...options,
      cors: { origin: createOriginPolicy(this.ctx.config.appOrigin, previewMode), credentials: true },
      allowRequest: (
        request: IncomingMessage,
        callback: (error: string | null | undefined, success: boolean) => void,
      ) => {
        const origin = request.headers.origin;
        if (!origin || allowedOrigins.has(origin)) {
          callback(null, true);
          return;
        }
        if (previewMode && origin) {
          try {
            const parsed = new URL(origin);
            if (
              parsed.hostname === 'localhost' ||
              parsed.hostname === '127.0.0.1' ||
              parsed.hostname.endsWith('.run.app') ||
              parsed.hostname.endsWith('.aistudio.google.com')
            ) {
              callback(null, true);
              return;
            }
          } catch {}
        }
        callback('Origin not allowed by Yimsta Socket.IO policy', false);
      },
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
    envOverride?: Record<string, string | undefined>;
  } = {},
): Promise<YimstaNestHandle> {
  const ctx = await createYimstaContext(options);
  const app = await NestFactory.create(AppModule.register(ctx), {
    logger: ['error', 'warn'],
  });

  app.enableCors({
    origin: createOriginPolicy(ctx.config.appOrigin, ctx.config.previewMode),
    credentials: true,
  });

  const expressInstance = app.getHttpAdapter().getInstance() as express.Express;
  expressInstance.disable('x-powered-by');
  expressInstance.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  if (ctx.config.trustProxy) {
    expressInstance.set('trust proxy', 1);
  }
  expressInstance.use(cookieParser());
  const allowedOrigins = getAllowedOrigins(ctx.config.appOrigin);
  expressInstance.use((req, res, next) => {
    if (req.path.startsWith('/api/setup') || req.path.startsWith('/api/auth/login')) {
      next();
      return;
    }
    const isUnsafeMethod = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    const cookies = (req as express.Request & { cookies?: Record<string, string> }).cookies;
    if (isUnsafeMethod && cookies?.yimsta_token) {
      const origin = req.get('origin');
      const host = req.get('host');
      const forwardedHost = req.get('x-forwarded-host');
      const isPreviewSameOrigin =
        Boolean(ctx.config.previewMode) &&
        (
          (host && (origin === `https://${host}` || origin === `http://${host}`)) ||
          (forwardedHost && (origin === `https://${forwardedHost}` || origin === `http://${forwardedHost}`)) ||
          (() => {
            if (!origin) return false;
            try {
              const parsed = new URL(origin);
              return (
                parsed.hostname === 'localhost' ||
                parsed.hostname === '127.0.0.1' ||
                parsed.hostname.endsWith('.run.app') ||
                parsed.hostname.endsWith('.aistudio.google.com')
              );
            } catch {
              return false;
            }
          })()
        );

      if (!origin || (!allowedOrigins.has(origin) && !isPreviewSameOrigin)) {
        res.status(403).json({
          error: 'Cross-origin request rejected for cookie-authenticated session',
          code: 'CSRF_ORIGIN_REJECTED',
        });
        return;
      }
    }
    next();
  });
  const managementUiDir = resolveManagementUiDir();
  if (managementUiDir) {
    const indexHtmlPath = path.join(managementUiDir, 'index.html');
    const staticMiddleware = express.static(managementUiDir, {
      index: 'index.html',
      dotfiles: 'ignore',
    });

    expressInstance.use((req, res, next) => {
      if (isReservedBackendPath(req.path)) {
        next();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      if (isInternalWebArtifactPath(req.path)) {
        next();
        return;
      }

      staticMiddleware(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        // Serve the Management UI shell for client-side SPA routes without a file extension.
        // Missing static assets with extensions (e.g., /missing.js) fall through to NestJS 404.
        if (!path.posix.extname(req.path)) {
          res.sendFile(indexHtmlPath);
          return;
        }
        next();
      });
    });
  } else {
    ctx.logger.warn('Management UI directory not found; "/" will not serve static frontend assets');
  }

  app.useGlobalFilters(new YimstaExceptionFilter());
  app.useWebSocketAdapter(new YimstaSocketIoAdapter(app, ctx));

  await app.init();

  const gateway = app.get(KaraokeGateway);

  let dispatchQueue: Promise<unknown> = Promise.resolve();

  const dispatchOutboxOnce = async () => {
    const run = dispatchQueue.catch(() => {}).then(async () => {
      const affectedSessions = new Set<string>();
      const dlUpdates: Array<{ jobId: string; status: string; songId?: number }> = [];

      const summary = await ctx.outboxDispatcher.dispatchBatch(
        async (event) => {
          if (event.eventType === 'download.track.queued') {
            const payload =
              event.payload && typeof event.payload === 'object'
                ? (event.payload as Record<string, unknown>)
                : {};
            const downloadJobId =
              typeof payload.downloadJobId === 'string' ? payload.downloadJobId : null;
            const trackJobId =
              typeof payload.trackJobId === 'string' ? payload.trackJobId : event.aggregateId;

            if (downloadJobId && trackJobId) {
              const found = await ctx.pipelineRepo.findDownloadJob(downloadJobId);
              const track = found?.tracks.find((t) => t.id === trackJobId);
              if (
                found &&
                track &&
                found.job.status !== 'cancelled' &&
                found.job.status !== 'ready' &&
                found.job.status !== 'failed' &&
                track.status === 'queued'
              ) {
                const effectiveSessionId =
                  track.sessionId ??
                  (typeof payload.sessionId === 'string' ? payload.sessionId : null);

                let allowDispatch = true;
                if (effectiveSessionId) {
                  const session = await ctx.sessionRepo.findSessionById(effectiveSessionId);
                  if (!session || session.status !== 'active') {
                    allowDispatch = false;
                  } else {
                    const roomQueue = await ctx.sessionRepo.listQueue(effectiveSessionId);
                    const hasPlaceholder = roomQueue.some((q) => q.downloadJobId === downloadJobId);
                    if (!hasPlaceholder) {
                      if (Date.now() - track.createdAt.getTime() < 5_000) {
                        throw new Error(
                          `Deferring outbox download dispatch for ${track.id} until room placeholder commits`,
                        );
                      }
                      allowDispatch = false;
                    }
                  }
                }

                if (allowDispatch) {
                  await ctx.pipelineService.ensureDownloadTrackDispatched({
                    downloadJobId,
                    trackJobId,
                  });
                }
              }
            }
          }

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
        async (event) => verifyOutboxDeadLetterConsistency(ctx, event),
      );

      for (const s of affectedSessions) {
        await gateway.broadcastRoomState(s);
      }
      for (const upd of dlUpdates) {
        gateway.broadcastPipelineUpdate(upd);
      }
      return summary;
    });
    dispatchQueue = run;
    return run as Promise<{
      published: number;
      duplicates: number;
      retried: number;
      deadLettered: number;
    }>;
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
      await ctx.redisSub.subscribe(OUTBOX_REDIS_CHANNEL).catch(() => {});
      ctx.redisSub.on('message', (channel) => {
        if (channel === OUTBOX_REDIS_CHANNEL) {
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
