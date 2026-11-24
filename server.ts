import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);

async function startDevServer() {
  const workspaceRoot = __dirname;
  process.env.PREVIEW_MODE = 'true';

  if (!process.env.JWT_SECRET) {
    process.env.JWT_SECRET = 'yimsta-preview-jwt-secret-at-least-32-chars-long-secure';
  }
  if (!process.env.GUEST_JWT_SECRET) {
    process.env.GUEST_JWT_SECRET = 'yimsta-preview-guest-jwt-secret-at-least-32-chars-long-secure';
  }

  const previewDir = process.env.PREVIEW_DATA_DIR || path.resolve(workspaceRoot, 'storage-preview');
  process.env.PREVIEW_DATA_DIR = previewDir;
  fs.mkdirSync(previewDir, { recursive: true });

  const requiredDistPaths = [
    path.resolve(workspaceRoot, 'packages/config/dist/index.js'),
    path.resolve(workspaceRoot, 'packages/contracts/dist/index.js'),
    path.resolve(workspaceRoot, 'packages/shared/dist/index.js'),
    path.resolve(workspaceRoot, 'packages/db/dist/index.js'),
    path.resolve(workspaceRoot, 'packages/domain/dist/index.js'),
    path.resolve(workspaceRoot, 'apps/api/dist/create-app.js'),
  ];
  const nestAppPath = requiredDistPaths[requiredDistPaths.length - 1];

  if (requiredDistPaths.some((distPath) => !fs.existsSync(distPath))) {
    console.log('[Yimsta] Building workspace packages for preview server...');
    const { execSync } = await import('node:child_process');
    execSync('corepack pnpm --filter @yimsta/api... build', { cwd: workspaceRoot, stdio: 'inherit' });
  }

  console.log('[Yimsta] Initializing Vite preview middleware for apps/web...');
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    root: path.resolve(workspaceRoot, 'apps/web'),
    server: {
      middlewareMode: true,
      hmr: false,
      ws: false,
    },
    appType: 'spa',
  });

  const { createYimstaNestApp } = await import(/* @vite-ignore */ pathToFileURL(nestAppPath).href);

  console.log('[Yimsta] Initializing NestJS API & Yimsta Context in memory/preview mode...');
  const nestHandle = await createYimstaNestApp({
    mode: 'memory',
    enableBackgroundLoops: true,
    devMiddleware: vite.middlewares,
  });

  await nestHandle.app.listen(PORT, '0.0.0.0');
  console.log(`[Yimsta] Preview dev server is running on http://0.0.0.0:${PORT}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[Yimsta] Shutting down preview server...');
    await vite.close().catch(() => {});
    await nestHandle.close().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

startDevServer().catch((err) => {
  console.error('[Yimsta] Preview server startup failed:', err);
  process.exit(1);
});
