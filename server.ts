import 'dotenv/config';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { RequestHandler } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

let isShuttingDown = false;
let activeHandle: { close: () => Promise<void> } | null = null;

async function startYimstaServer() {
  const dataDir = process.env.YIMSTA_DATA_DIR || path.resolve(process.cwd(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const nestAppPath = path.resolve(__dirname, 'yimsta/apps/api/dist/create-app.js');
  const sharedDistPath = path.resolve(__dirname, 'yimsta/packages/shared/dist/index.js');
  if (!fs.existsSync(nestAppPath) || !fs.existsSync(sharedDistPath)) {
    console.log('[Yimsta] Building workspace packages...');
    execSync(
      'corepack pnpm --dir yimsta --filter @yimsta/api... --filter @yimsta/shared --filter @yimsta/contracts build',
      { stdio: 'inherit' },
    );
  }

  let devMiddleware: RequestHandler | undefined;
  if (!isProd) {
    console.log('[Yimsta] Initializing Vite dev middleware for yimsta/apps/web...');
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: path.resolve(__dirname, 'yimsta/apps/web'),
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : undefined,
      },
      appType: 'spa',
    });
    devMiddleware = vite.middlewares;
  }

  const webDistDir = path.resolve(__dirname, 'yimsta/apps/web/dist');
  const { createYimstaNestApp } = await import(/* @vite-ignore */ pathToFileURL(nestAppPath).href);

  console.log('[Yimsta] Initializing NestJS API & Yimsta Context...');
  const nestHandle = await createYimstaNestApp({
    mode: 'memory',
    enableBackgroundLoops: true,
    devMiddleware,
    webDistDir: isProd && fs.existsSync(webDistDir) ? webDistDir : undefined,
  });

  activeHandle = nestHandle;

  await nestHandle.app.listen(PORT, '0.0.0.0');
  console.log(`[Yimsta] Server is running on http://0.0.0.0:${PORT}`);
}

startYimstaServer().catch((err) => {
  console.error('[Yimsta] Server startup failed:', err);
  process.exit(1);
});

async function handleGracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[GracefulShutdown] Received ${signal}. Shutting down...`);
  if (activeHandle) {
    await activeHandle.close().catch(() => {});
  }
  process.exit(0);
}

process.on('SIGINT', () => void handleGracefulShutdown('SIGINT'));
process.on('SIGTERM', () => void handleGracefulShutdown('SIGTERM'));
