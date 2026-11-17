import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'url';
import { execSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);

const PORT = process.env.PORT || 3000;
const isProd = process.env.NODE_ENV === 'production';

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json());
app.use(cookieParser());

let isStarting = true;
let isShuttingDown = false;

async function startYimstaServer() {
  const dataDir = process.env.YIMSTA_DATA_DIR || path.resolve(process.cwd(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const nestAppPath = path.resolve(__dirname, 'yimsta/apps/api/dist/create-app.js');
  if (!fs.existsSync(nestAppPath)) {
    console.log('[Yimsta] API dist not found. Building @yimsta/api workspace packages...');
    try {
      execSync('pnpm --dir yimsta --filter @yimsta/api... build', { stdio: 'inherit' });
    } catch (e) {
      console.error('[Yimsta] Failed to build yimsta api package:', e);
    }
  }

  const targetModulePath = './yimsta/apps/api/dist/create-app.js';
  const { createYimstaNestApp } = await import(/* @vite-ignore */ targetModulePath);

  const webDistDir = path.resolve(__dirname, 'yimsta/apps/web/dist');

  console.log('[Yimsta] Initializing NestJS API & Yimsta Context...');
  const nestHandle = await createYimstaNestApp({
    mode: 'memory',
    enableBackgroundLoops: true,
    webDistDir: isProd && fs.existsSync(webDistDir) ? webDistDir : undefined,
  });

  const nestExpress = nestHandle.app.getHttpAdapter().getInstance();

  if (!isProd) {
    console.log('[Yimsta] Attaching Vite dev server middleware for apps/web...');
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: path.resolve(__dirname, 'yimsta/apps/web'),
      server: { middlewareMode: true },
      appType: 'spa',
    });

    // Let Vite serve the SPA and its assets first, but keep API and Socket.IO
    // requests for NestJS. Nest's Express adapter otherwise terminates unknown
    // GET / requests with its JSON 404 before Vite can serve index.html.
    app.use((req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
        next();
        return;
      }
      vite.middlewares(req, res, next);
    });
  }

  app.use(nestExpress);

  isStarting = false;

  httpServer.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`[Yimsta] Server is running on http://0.0.0.0:${PORT}`);
  });
}

startYimstaServer().catch((err) => {
  console.error('🚨 [Yimsta] Server startup failed:', err);
  process.exit(1);
});

async function handleGracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[GracefulShutdown] Received ${signal}. Shutting down...`);
  httpServer.close();
  process.exit(0);
}

process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));
process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
