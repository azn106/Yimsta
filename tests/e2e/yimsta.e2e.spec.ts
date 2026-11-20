import { expect, test } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

let handle: YimstaNestHandle;
let tmpDir: string;
let originUrl: string;

test.beforeAll(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-e2e-'));
  const libDir = path.join(tmpDir, 'lib');
  await fs.mkdir(libDir, { recursive: true });
  await fs.writeFile(path.join(libDir, 'Artist - Song.mp3'), Buffer.from('FAKE_MP3_CONTENT_FOR_E2E'));
  await fs.writeFile(path.join(libDir, 'Artist - Song (Instrumental).mp3'), Buffer.from('FAKE_INST_CONTENT'));
  await fs.writeFile(path.join(libDir, 'Artist - Song.lrc'), '[00:01.00] First line\n[00:05.00] Second line\n');

  handle = await createYimstaNestApp({
    mode: 'memory',
    webDistDir: path.resolve(process.cwd(), 'apps/web/dist'),
    envOverride: {
      ...process.env,
      NODE_ENV: 'test',
      YIMSTA_DATA_DIR: path.join(tmpDir, 'data'),
      JWT_SECRET: 'e2e-user-secret',
      GUEST_JWT_SECRET: 'e2e-guest-secret',
      PREVIEW_MODE: 'true',
    },
  });
  await handle.app.listen(0);
  const addr = handle.app.getHttpServer().address() as AddressInfo;
  originUrl = `http://127.0.0.1:${addr.port}`;
});

test.afterAll(async () => {
  await handle.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('Setup -> Library -> Room Stage -> Host Remote (0 audio) -> Guest Join E2E', async ({ browser }) => {
  const hostContext = await browser.newContext();
  const page = await hostContext.newPage();

  await page.goto(`${originUrl}/`);
  await expect(page).toHaveURL(/\/setup/);

  await page.locator('input[type="password"]').nth(0).fill('password123');
  await page.locator('input[type="password"]').nth(1).fill('password123');
  await page.locator('input').nth(4).fill(path.join(tmpDir, 'lib'));
  await page.getByRole('button', { name: 'Complete Setup' }).click();

  await expect(page.getByText('Karaoke & Jukebox Studio')).toBeVisible();

  await page.goto(`${originUrl}/settings`);
  await expect(page.getByText('downloader_concurrency')).toHaveCount(0);

  await page.goto(`${originUrl}/rooms`);
  await page.getByRole('button', { name: /Create & Launch TV Stage/i }).click();
  await expect(page).toHaveURL(/\/rooms\/.+\?role=stage/);
  await expect(page.getByText('TV Stage Audio')).toBeVisible();

  const roomCode = (await page.locator('header .font-mono.font-black').innerText()).replace(/\s+/g, '');
  const sessionIdMatch = page.url().match(/\/rooms\/([^?]+)/);
  const sessionId = sessionIdMatch![1];

  // Host Remote must NOT mount competing karaoke audio tags
  const remotePage = await hostContext.newPage();
  await remotePage.goto(`${originUrl}/rooms/${sessionId}?role=host_remote`);
  await expect(remotePage.getByText('Host Remote (No Audio)')).toBeVisible();
  expect(await remotePage.locator('audio').count()).toBe(0);

  // Separate browser context for Guest Join
  const guestContext = await browser.newContext();
  const guestPage = await guestContext.newPage();
  await guestPage.goto(`${originUrl}/join?code=${roomCode}`);
  await guestPage.getByPlaceholder('Alex').fill('Taylor');
  await guestPage.getByRole('button', { name: 'Join Room' }).click();

  await expect(guestPage).toHaveURL(/role=guest/);
  await expect(guestPage.getByText('UP NEXT')).toBeVisible();
  expect(await guestPage.locator('audio').count()).toBe(0);

  await guestContext.close();
  await hostContext.close();
});
