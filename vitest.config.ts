import path from 'node:path';
import { defineConfig } from 'vitest/config';

const root = __dirname;

export default defineConfig({
  resolve: {
    alias: {
      '@yimsta/config': path.resolve(root, 'packages/config/dist/index.js'),
      '@yimsta/shared': path.resolve(root, 'packages/shared/dist/index.js'),
      '@yimsta/contracts': path.resolve(root, 'packages/contracts/dist/index.js'),
      '@yimsta/db': path.resolve(root, 'packages/db/dist/index.js'),
      '@yimsta/domain': path.resolve(root, 'packages/domain/dist/index.js'),
      'socket.io-client': path.resolve(root, 'apps/web/node_modules/socket.io-client/dist/socket.io.esm.min.js'),
      ioredis: path.resolve(root, 'apps/api/node_modules/ioredis'),
    },
  },
  test: {
    environment: 'node',
    include: [
      'tests/unit/**/*.spec.ts',
      'tests/integration/**/*.spec.ts',
      'packages/db/src/**/*.test.ts',
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
