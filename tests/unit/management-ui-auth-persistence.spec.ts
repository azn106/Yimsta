import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

interface CookieEntry {
  value: string;
  attributes: string;
}

class BrowserCookieJar {
  private readonly store = new Map<string, CookieEntry>();

  applySetCookies(setCookies: string[], acceptPredicate: (raw: string) => boolean = () => true): void {
    for (const raw of setCookies) {
      if (!acceptPredicate(raw)) continue;
      const parts = raw.split(';').map((p) => p.trim());
      const [nameVal, ...attrs] = parts;
      const eq = nameVal.indexOf('=');
      if (eq < 0) continue;
      const name = nameVal.slice(0, eq);
      const value = nameVal.slice(eq + 1);
      const maxAgeAttr = attrs.find((a) => a.toLowerCase().startsWith('max-age='));
      const expiresAttr = attrs.find((a) => a.toLowerCase().startsWith('expires='));
      if (
        value === '' ||
        (maxAgeAttr && Number(maxAgeAttr.split('=')[1]) <= 0) ||
        (expiresAttr && Date.parse(expiresAttr.slice(8)) <= Date.now())
      ) {
        this.store.delete(name);
      } else {
        this.store.set(name, { value, attributes: raw });
      }
    }
  }

  header(): string {
    return Array.from(this.store.entries())
      .map(([k, v]) => `${k}=${v.value}`)
      .join('; ');
  }

  getRaw(name: string): string | undefined {
    return this.store.get(name)?.attributes;
  }
}

async function flushUi(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function mountManagementTab(
  baseUrl: string,
  origin: string,
  jar: BrowserCookieJar,
  acceptCookie?: (raw: string) => boolean,
): Promise<JSDOM> {
  const htmlRes = await fetch(`${baseUrl}/`);
  const html = await htmlRes.text();
  const jsRes = await fetch(`${baseUrl}/app.js`);
  const appJs = await jsRes.text();

  const dom = new JSDOM(html, {
    url: `${origin}/`,
    runScripts: 'outside-only',
  });

  const win = dom.window as unknown as Record<string, any>;
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  win.fetch = async (input: string, init: RequestInit = {}) => {
    const targetPath = input.startsWith('http') ? new URL(input).pathname + new URL(input).search : input;
    const headers = new Headers(init.headers ?? {});
    headers.set('Origin', origin);
    const cookieHeader = jar.header();
    if (init.credentials === 'include' && cookieHeader) {
      headers.set('Cookie', cookieHeader);
    }
    const resp = await fetch(`${baseUrl}${targetPath}`, {
      ...init,
      headers,
    });
    if (init.credentials === 'include') {
      jar.applySetCookies(resp.headers.getSetCookie(), acceptCookie);
    }
    return resp;
  };

  dom.window.eval(appJs);
  await flushUi();
  return dom;
}

describe('Management UI authentication persistence in preview iframe mode', () => {
  let tmpRoot: string;
  let libDir: string;
  let handle: YimstaNestHandle;
  let baseUrl: string;
  const previewOrigin = 'https://ais-dev-example.asia-southeast1.run.app';

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-ui-auth-'));
    libDir = path.join(tmpRoot, 'library');
    await fs.mkdir(libDir, { recursive: true });

    handle = await createYimstaNestApp({
      mode: 'memory',
      mediaLibraryRoot: tmpRoot,
      envOverride: {
        ...process.env,
        NODE_ENV: 'development',
        PREVIEW_MODE: 'true',
        YIMSTA_DATA_DIR: path.join(tmpRoot, 'data'),
        JWT_SECRET: 'ui-auth-persist-user-secret-123456',
        GUEST_JWT_SECRET: 'ui-auth-persist-guest-secret-123456',
      },
    });
    await handle.app.listen(0, '127.0.0.1');
    const addr = handle.app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await handle?.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('completes setup, login, refresh, tab persistence, navigation, logout, and invalid-credentials flow using HttpOnly preview cookies', async () => {
    const iframeCookieFilter = (raw: string) =>
      /HttpOnly/i.test(raw) &&
      /Secure/i.test(raw) &&
      /SameSite=None/i.test(raw) &&
      /Partitioned/i.test(raw);

    const jar = new BrowserCookieJar();

    // 1. Open setup page & create administrator
    const tab1 = await mountManagementTab(baseUrl, previewOrigin, jar, iframeCookieFilter);
    const setupDoc = tab1.window.document;
    expect(setupDoc.querySelector('h1')?.textContent).toBe('Create your administrator');

    (setupDoc.querySelector('input[name="username"]') as HTMLInputElement).value = 'admin';
    (setupDoc.querySelector('input[name="password"]') as HTMLInputElement).value = 'AdminPass123!';
    (setupDoc.querySelector('input[name="libraryPath"]') as HTMLInputElement).value = libDir;
    setupDoc.querySelector('#auth-form')?.dispatchEvent(new tab1.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();

    expect(setupDoc.querySelector('.page-title')?.textContent).toBe('Dashboard');
    expect(jar.getRaw('yimsta_token')).toMatch(/HttpOnly/i);
    expect(jar.getRaw('yimsta_token')).toMatch(/Secure/i);
    expect(jar.getRaw('yimsta_token')).toMatch(/SameSite=None/i);
    expect(jar.getRaw('yimsta_token')).toMatch(/Partitioned/i);

    // Log out from setup session so we test step 2 (explicit login page -> Dashboard)
    (setupDoc.querySelector('#logout') as HTMLButtonElement).click();
    await flushUi();
    expect(setupDoc.querySelector('h1')?.textContent).toBe('Welcome back');

    // 2 & 3. Attempt invalid credentials first, then valid administrator login -> Dashboard
    (setupDoc.querySelector('input[name="username"]') as HTMLInputElement).value = 'admin';
    (setupDoc.querySelector('input[name="password"]') as HTMLInputElement).value = 'wrong-password';
    setupDoc.querySelector('#auth-form')?.dispatchEvent(new tab1.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();
    expect(setupDoc.querySelector('.error')?.textContent).toContain('Invalid username or password');

    (setupDoc.querySelector('input[name="username"]') as HTMLInputElement).value = 'admin';
    (setupDoc.querySelector('input[name="password"]') as HTMLInputElement).value = 'AdminPass123!';
    setupDoc.querySelector('#auth-form')?.dispatchEvent(new tab1.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();

    expect(setupDoc.querySelector('.page-title')?.textContent).toBe('Dashboard');
    expect(setupDoc.querySelector('.profile-meta strong')?.textContent).toBe('admin');
    expect(tab1.window.localStorage.length).toBe(0);
    expect(tab1.window.sessionStorage.length).toBe(0);

    // 4. Refresh the browser (fresh JSDOM sharing browser cookie jar) -> Dashboard remains accessible
    const refreshedTab = await mountManagementTab(baseUrl, previewOrigin, jar, iframeCookieFilter);
    const refreshedDoc = refreshedTab.window.document;
    expect(refreshedDoc.querySelector('.page-title')?.textContent).toBe('Dashboard');

    // 5. Navigate between Dashboard, Library, Downloads, Pipelines, and Users
    for (const page of ['Library', 'Downloads', 'Pipelines', 'Users', 'Dashboard']) {
      (refreshedDoc.querySelector(`[data-page="${page}"]`) as HTMLButtonElement).click();
      await flushUi();
      expect(refreshedDoc.querySelector('.page-title')?.textContent).toBe(page);
    }

    // 6. Open a second browser tab sharing the cookie jar -> session persists
    const secondTab = await mountManagementTab(baseUrl, previewOrigin, jar, iframeCookieFilter);
    expect(secondTab.window.document.querySelector('.page-title')?.textContent).toBe('Dashboard');

    // 7 & 8. Log out in secondTab -> protected pages / tab1 return to login
    (secondTab.window.document.querySelector('#logout') as HTMLButtonElement).click();
    await flushUi();
    expect(secondTab.window.document.querySelector('h1')?.textContent).toBe('Welcome back');

    (refreshedDoc.querySelector('[data-page="Users"]') as HTMLButtonElement).click();
    await flushUi();
    expect(refreshedDoc.querySelector('h1')?.textContent).toBe('Welcome back');
    expect(refreshedDoc.querySelector('.error')?.textContent).toContain('session');

    tab1.window.close();
    refreshedTab.window.close();
    secondTab.window.close();
  });

  it('displays a clear diagnostic error instead of silently returning to a blank login form when the browser rejects the cookie', async () => {
    const blockedJar = new BrowserCookieJar();
    const tab = await mountManagementTab(baseUrl, previewOrigin, blockedJar, () => false);
    const doc = tab.window.document;

    expect(doc.querySelector('h1')?.textContent).toBe('Welcome back');
    (doc.querySelector('input[name="username"]') as HTMLInputElement).value = 'admin';
    (doc.querySelector('input[name="password"]') as HTMLInputElement).value = 'AdminPass123!';
    doc.querySelector('#auth-form')?.dispatchEvent(new tab.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();

    expect(doc.querySelector('h1')?.textContent).toBe('Welcome back');
    expect(doc.querySelector('.error')?.textContent).toContain('did not retain the session cookie');
    tab.window.close();
  });
});
