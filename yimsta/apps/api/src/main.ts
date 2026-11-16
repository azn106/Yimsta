import path from 'node:path';
import { createYimstaNestApp } from './create-app.js';

async function bootstrap(): Promise<void> {
  const webDistDir = process.env.WEB_DIST_DIR || path.resolve(process.cwd(), '../web/dist');
  const handle = await createYimstaNestApp({
    enableBackgroundLoops: true,
    webDistDir,
  });

  const { port, host } = handle.ctx.config;
  await handle.app.listen(port, host);
  handle.ctx.logger.info({ port, host, mode: handle.ctx.mode }, 'Yimsta NestJS API server listening');

  const shutdown = async () => {
    handle.ctx.logger.info('Shutting down Yimsta API server...');
    await handle.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Failed to start Yimsta API server:', err);
  process.exit(1);
});
