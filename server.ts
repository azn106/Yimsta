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

function resolveWorkspaceRoot(): string {
  const candidates = [__dirname, path.resolve(__dirname, '..'), process.cwd()];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'yimsta/package.json'))) {
      return candidate;
    }
  }
  return process.cwd();
}

let isShuttingDown = false;
let activeHandle: { close: () => Promise<void> } | null = null;
let viteServer: { close: () => Promise<void> } | null = null;

async function startYimstaServer() {
  const workspaceRoot = resolveWorkspaceRoot();
  const isPreview = process.env.PREVIEW_MODE === 'true';

  if (isPreview) {
    const previewDir =
      process.env.PREVIEW_DATA_DIR || path.resolve(workspaceRoot, 'storage-preview');
    process.env.PREVIEW_DATA_DIR = previewDir;
    fs.mkdirSync(previewDir, { recursive: true });
  } else {
    const dataDir =
      process.env.DATA_DIR ||
      process.env.YIMSTA_DATA_DIR ||
      path.resolve(workspaceRoot, 'storage');
    process.env.DATA_DIR = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const webTanstackPath = path.resolve(
    workspaceRoot,
    'yimsta/apps/web/node_modules/@tanstack/react-query/package.json',
  );
  const webSocketClientPath = path.resolve(
    workspaceRoot,
    'yimsta/apps/web/node_modules/socket.io-client/package.json',
  );
  if (!fs.existsSync(webTanstackPath) || !fs.existsSync(webSocketClientPath)) {
    console.log('[Yimsta] Installing workspace dependencies...');
    execSync('corepack pnpm --dir yimsta install', {
      cwd: workspaceRoot,
      stdio: 'inherit',
    });
  }

  const nestAppPath = path.resolve(workspaceRoot, 'yimsta/apps/api/dist/create-app.js');
  const sharedDistPath = path.resolve(workspaceRoot, 'yimsta/packages/shared/dist/index.js');
  if (!fs.existsSync(nestAppPath) || !fs.existsSync(sharedDistPath)) {
    console.log('[Yimsta] Building workspace packages...');
    execSync(
      'corepack pnpm --dir yimsta --filter @yimsta/api... --filter @yimsta/shared --filter @yimsta/contracts build',
      { cwd: workspaceRoot, stdio: 'inherit' },
    );
  }

  let devMiddleware: RequestHandler | undefined;
  if (!isProd) {
    console.log('[Yimsta] Initializing Vite dev middleware for yimsta/apps/web...');
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: path.resolve(workspaceRoot, 'yimsta/apps/web'),
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : undefined,
      },
      appType: 'spa',
    });
    viteServer = vite;
    devMiddleware = vite.middlewares;
  }

  const webDistDir = path.resolve(workspaceRoot, 'yimsta/apps/web/dist');
  const { createYimstaNestApp } = await import(/* @vite-ignore */ pathToFileURL(nestAppPath).href);

  const storageMode =
    process.env.YIMSTA_STORAGE_MODE === 'postgres' ? 'postgres' : 'memory';

  console.log('[Yimsta] Initializing NestJS API & Yimsta Context...');
  const nestHandle = await createYimstaNestApp({
    mode: storageMode,
    enableBackgroundLoops: true,
    devMiddleware,
    webDistDir: isProd && fs.existsSync(webDistDir) ? webDistDir : undefined,
  });

  activeHandle = nestHandle;

  await nestHandle.app.listen(PORT, '0.0.0.0');
  console.log(`[Yimsta] Server is running on http://0.0.0.0:${PORT}`);
}

startYimstaServer().catch(async (err) => {
  console.error('[Yimsta] Server startup failed:', err);
  await viteServer?.close().catch(() => {});
  process.exit(1);
});

async function handleGracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[GracefulShutdown] Received ${signal}. Shutting down...`);
  if (viteServer) {
    await viteServer.close().catch(() => {});
  }
  if (activeHandle) {
    await activeHandle.close().catch(() => {});
  }
  process.exit(0);
}

process.on('SIGINT', () => void handleGracefulShutdown('SIGINT'));
process.on('SIGTERM', () => void handleGracefulShutdown('SIGTERM'));
