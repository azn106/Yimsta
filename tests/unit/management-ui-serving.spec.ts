import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected yimsta_token cookie');
  return decodeURIComponent(match[1]);
}

describe('Management UI static serving & SPA fallback', () => {
  let tmpRoot: string;
  let libDir: string;
  let handle: YimstaNestHandle;
  let httpServer: any;
  let baseUrl: string;
  let adminToken: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-web-ui-'));
    libDir = path.join(tmpRoot, 'library');
    await fs.mkdir(libDir, { recursive: true });

    handle = await createYimstaNestApp({
      mode: 'memory',
      mediaLibraryRoot: tmpRoot,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        YIMSTA_DATA_DIR: path.join(tmpRoot, 'data'),
        JWT_SECRET: 'ui-integration-user-secret-123456',
        GUEST_JWT_SECRET: 'ui-integration-guest-secret-123456',
        PREVIEW_MODE: 'true',
      },
    });

    await handle.app.listen(0);
    httpServer = handle.app.getHttpServer();
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const setupRes = await request(httpServer)
      .post('/api/setup')
      .send({
        username: 'admin',
        password: 'password123',
        libraryName: 'Main Library',
        libraryPath: libDir,
      })
      .expect(201);
    adminToken = extractAuthCookieToken(setupRes.headers['set-cookie']);
  });

  afterAll(async () => {
    await handle?.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('serves the Management UI at GET / and GET /index.html with security headers', async () => {
    const rootRes = await request(httpServer).get('/').expect(200);
    expect(rootRes.headers['content-type']).toMatch(/text\/html/);
    expect(rootRes.headers['x-content-type-options']).toBe('nosniff');
    expect(rootRes.text).toContain('<title>Yimsta · Management</title>');
    expect(rootRes.text).toContain('/app.js');

    const indexRes = await request(httpServer).get('/index.html').expect(200);
    expect(indexRes.headers['content-type']).toMatch(/text\/html/);
    expect(indexRes.text).toContain('<title>Yimsta · Management</title>');
  });

  it('serves frontend JavaScript and CSS assets with proper MIME types', async () => {
    const jsRes = await request(httpServer).get('/app.js').expect(200);
    expect(jsRes.headers['content-type']).toMatch(/javascript/);
    expect(jsRes.headers['x-content-type-options']).toBe('nosniff');
    expect(jsRes.text).toContain("'/api'");

    const cssRes = await request(httpServer).get('/styles.css').expect(200);
    expect(cssRes.headers['content-type']).toMatch(/text\/css/);
  });

  it('falls back to index.html for client-side SPA routes without swallowing missing asset extensions', async () => {
    const spaRes = await request(httpServer).get('/library').expect(200);
    expect(spaRes.headers['content-type']).toMatch(/text\/html/);
    expect(spaRes.text).toContain('<title>Yimsta · Management</title>');

    const nestedSpaRes = await request(httpServer).get('/downloads/active').expect(200);
    expect(nestedSpaRes.headers['content-type']).toMatch(/text\/html/);
    expect(nestedSpaRes.text).toContain('<title>Yimsta · Management</title>');

    await request(httpServer).get('/nonexistent-bundle.js').expect(404);
    await request(httpServer).get('/node_modules/react/package.json').expect(404);
  });

  it('keeps /api/* routing, NestJS 404 JSON for unknown API paths, and CSRF origin protection intact', async () => {
    const healthRes = await request(httpServer).get('/api/health').expect(200);
    expect(healthRes.body.service).toBe('yimsta-api');

    const api404 = await request(httpServer).get('/api/does-not-exist').expect(404);
    expect(api404.body).toMatchObject({
      message: 'Cannot GET /api/does-not-exist',
      error: 'Not Found',
      statusCode: 404,
    });

    const csrfRes = await request(httpServer)
      .post('/api/libraries')
      .set('Cookie', `yimsta_token=${encodeURIComponent(adminToken)}`)
      .send({ name: 'Second', path: path.join(tmpRoot, 'lib2') })
      .expect(403);
    expect(csrfRes.body.code).toBe('CSRF_ORIGIN_REJECTED');
  });

  it('keeps /socket.io/* realtime WebSocket connections working', async () => {
    const socket = ioClient(`${baseUrl}/karaoke`, {
      auth: { token: adminToken },
      transports: ['websocket', 'polling'],
      reconnection: false,
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Socket.IO connect timeout')), 5000);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('connect_error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(socket.connected).toBe(true);
    socket.disconnect();
  });
});
