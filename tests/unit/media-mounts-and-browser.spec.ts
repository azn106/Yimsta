import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { JSDOM } from 'jsdom';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  browseMediaFolders,
  MediaPathPolicyError,
  validateMediaLibraryPath,
} from '@yimsta/domain';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

function extractCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected yimsta_token cookie');
  return decodeURIComponent(match[1]);
}

async function flushUi(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Default media mounts, additional drives, and strict /media path policy', () => {
  const handles: YimstaNestHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length) {
      await handles.pop()!.close().catch(() => {});
    }
    while (tempDirs.length) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('configures ./Yimsta Data -> /data and ./Yimsta Media -> /media across api, worker, and audio-engine in docker-compose.yml without hardcoded extra drives', async () => {
    const composeRaw = await fs.readFile(path.resolve('docker-compose.yml'), 'utf8');
    const drivesExampleRaw = await fs.readFile(
      path.resolve('docker-compose.drives.yml.example'),
      'utf8',
    );

    expect(composeRaw).toContain('source: ./Yimsta Data');
    expect(composeRaw).toContain('target: /data');
    expect(composeRaw).toContain('source: ./Yimsta Media');
    expect(composeRaw).toContain('target: /media');
    expect(composeRaw).not.toContain('yimsta_storage:');
    expect(composeRaw).not.toContain('./yimsta-media:/media');
    expect(composeRaw).not.toContain('G:/Music');
    expect(composeRaw).not.toContain('H:/');

    // All three media-accessing services must share the /data and /media bind mounts.
    expect(composeRaw.match(/source: \.\/Yimsta Data/g)?.length).toBe(3);
    expect(composeRaw.match(/source: \.\/Yimsta Media/g)?.length).toBe(3);

    expect(drivesExampleRaw).toContain('target: /media/Drive 2');
    expect(drivesExampleRaw).toContain('create_host_path: false');
    expect(drivesExampleRaw).toContain('api:');
    expect(drivesExampleRaw).toContain('worker:');
    expect(drivesExampleRaw).toContain('audio-engine:');
  });

  it('enforces /media confinement, rejects /data, traversal, outside paths, symlink escapes, and unavailable directories in domain helpers', async () => {
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-media-policy-'));
    tempDirs.push(sandbox);

    const mediaRoot = path.join(sandbox, 'media');
    const dataRoot = path.join(sandbox, 'data');
    const outsideDir = path.join(sandbox, 'outside');
    const drive2 = path.join(mediaRoot, 'Drive 2');
    const drive2Rock = path.join(drive2, 'Rock');
    const unreadableDir = path.join(mediaRoot, 'UnreadableDrive');
    const sampleFile = path.join(mediaRoot, 'track.mp3');

    await Promise.all([
      fs.mkdir(drive2Rock, { recursive: true }),
      fs.mkdir(dataRoot, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
      fs.mkdir(unreadableDir, { recursive: true }),
    ]);
    await fs.writeFile(sampleFile, 'audio');
    await fs.chmod(unreadableDir, 0o000);
    await fs.symlink(outsideDir, path.join(mediaRoot, 'escape-outside'));
    await fs.symlink(dataRoot, path.join(mediaRoot, 'escape-data'));
    await fs.symlink(path.join(mediaRoot, 'MissingDrive'), path.join(mediaRoot, 'dangling-drive'));

    try {
      // Valid root and nested mounted drive folder
      const okRoot = await validateMediaLibraryPath(mediaRoot, {
        allowedRoot: mediaRoot,
        dataDir: dataRoot,
      });
      expect(okRoot.validPath).toBe(mediaRoot);

      const okNested = await validateMediaLibraryPath(`${drive2Rock}/`, {
        allowedRoot: mediaRoot,
        dataDir: dataRoot,
      });
      expect(okNested.validPath).toBe(drive2Rock);

      // Reject /data and configured dataDir + descendants
      for (const badData of ['/data', '/data/media', dataRoot, path.join(dataRoot, 'songs')]) {
        await expect(
          validateMediaLibraryPath(badData, { allowedRoot: mediaRoot, dataDir: dataRoot }),
        ).rejects.toMatchObject({ code: 'MEDIA_PATH_FORBIDDEN' });
      }

      // Reject outside root
      for (const outside of [outsideDir, '/etc', '/media2', '/']) {
        await expect(
          validateMediaLibraryPath(outside, { allowedRoot: mediaRoot, dataDir: dataRoot }),
        ).rejects.toMatchObject({ code: 'MEDIA_PATH_OUTSIDE_ROOT' });
      }

      // Reject traversal
      for (const traversal of [`${mediaRoot}/../data`, `${drive2Rock}/../../outside`, '../media']) {
        await expect(
          validateMediaLibraryPath(traversal, { allowedRoot: mediaRoot, dataDir: dataRoot }),
        ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL_REJECTED' });
      }

      // Reject symlink escapes
      await expect(
        validateMediaLibraryPath(path.join(mediaRoot, 'escape-outside'), {
          allowedRoot: mediaRoot,
          dataDir: dataRoot,
        }),
      ).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE_REJECTED' });

      await expect(
        validateMediaLibraryPath(path.join(mediaRoot, 'escape-data'), {
          allowedRoot: mediaRoot,
          dataDir: dataRoot,
        }),
      ).rejects.toBeInstanceOf(MediaPathPolicyError);

      // Reject unavailable / unmounted / unreadable / file paths
      await expect(
        validateMediaLibraryPath(path.join(mediaRoot, 'Drive 99'), {
          allowedRoot: mediaRoot,
          dataDir: dataRoot,
        }),
      ).rejects.toMatchObject({ code: 'MEDIA_PATH_UNAVAILABLE' });

      await expect(
        validateMediaLibraryPath(unreadableDir, {
          allowedRoot: mediaRoot,
          dataDir: dataRoot,
        }),
      ).rejects.toMatchObject({ code: 'MEDIA_PATH_UNAVAILABLE' });

      await expect(
        validateMediaLibraryPath(sampleFile, {
          allowedRoot: mediaRoot,
          dataDir: dataRoot,
        }),
      ).rejects.toMatchObject({ code: 'NOT_A_DIRECTORY' });

      // Folder browser lists valid drives/folders and unavailable intra-root entries, never escaping symlinks or files
      const listed = await browseMediaFolders(undefined, {
        allowedRoot: mediaRoot,
        dataDir: dataRoot,
      });
      expect(listed.currentPath).toBe(mediaRoot);
      expect(listed.canGoUp).toBe(false);
      expect(listed.parentPath).toBeNull();
      const names = listed.directories.map((d) => d.name);
      expect(names).toContain('Drive 2');
      expect(names).toContain('UnreadableDrive');
      expect(names).toContain('dangling-drive');
      expect(names).not.toContain('escape-outside');
      expect(names).not.toContain('escape-data');
      expect(names).not.toContain('track.mp3');
      expect(listed.directories.find((d) => d.name === 'UnreadableDrive')?.accessible).toBe(false);
      expect(listed.directories.find((d) => d.name === 'dangling-drive')?.accessible).toBe(false);

      const childList = await browseMediaFolders(drive2, {
        allowedRoot: mediaRoot,
        dataDir: dataRoot,
      });
      expect(childList.currentPath).toBe(drive2);
      expect(childList.canGoUp).toBe(true);
      expect(childList.parentPath).toBe(mediaRoot);
      expect(childList.directories.map((d) => d.name)).toEqual(['Rock']);
    } finally {
      await fs.chmod(unreadableDir, 0o755).catch(() => {});
    }
  });

  it('enforces strict /media policy by default on setup, folder browser, and library creation APIs', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-api-media-'));
    tempDirs.push(tmpRoot);

    const handle = await createYimstaNestApp({
      mode: 'memory',
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATA_DIR: path.join(tmpRoot, 'data'),
        PREVIEW_DATA_DIR: path.join(tmpRoot, 'preview'),
        JWT_SECRET: 'media-policy-user-secret-123456',
        GUEST_JWT_SECRET: 'media-policy-guest-secret-123456',
        PREVIEW_MODE: 'true',
      },
    });
    handles.push(handle);
    await handle.app.listen(0, '127.0.0.1');
    const httpServer = handle.app.getHttpServer();

    // Default root is strictly /media
    expect(handle.ctx.mediaLibraryRoot).toBe('/media');

    const folderRes = await request(httpServer).get('/api/setup/folders').expect(200);
    expect(folderRes.body.rootPath).toBe('/media');
    expect(folderRes.body.currentPath).toBe('/media');
    expect(folderRes.body.canGoUp).toBe(false);

    // Reject /data, /etc, traversal, and missing mount in folder browser & setup
    await request(httpServer).get('/api/setup/folders?path=/data').expect(403);
    await request(httpServer).get('/api/setup/folders?path=/etc').expect(403);
    await request(httpServer).get('/api/setup/folders?path=/media/../data').expect(400);
    await request(httpServer)
      .get('/api/setup/folders?path=' + encodeURIComponent('/media/Unmounted Drive 99'))
      .expect(400);

    const badSetupData = await request(httpServer)
      .post('/api/setup')
      .send({ username: 'admin', password: 'Password123!', libraryPath: '/data' })
      .expect(403);
    expect(badSetupData.body.code).toBe('MEDIA_PATH_FORBIDDEN');
    expect(await handle.ctx.authService.isSetupCompleted()).toBe(false);

    const badSetupOutside = await request(httpServer)
      .post('/api/setup')
      .send({ username: 'admin', password: 'Password123!', libraryPath: tmpRoot })
      .expect(403);
    expect(badSetupOutside.body.code).toBe('MEDIA_PATH_OUTSIDE_ROOT');
    expect(await handle.ctx.authService.isSetupCompleted()).toBe(false);

    const badSetupTraversal = await request(httpServer)
      .post('/api/setup')
      .send({ username: 'admin', password: 'Password123!', libraryPath: '/media/../data' })
      .expect(400);
    expect(badSetupTraversal.body.code).toBe('PATH_TRAVERSAL_REJECTED');

    // Leaving libraryName and libraryPath blank defaults to 'Main Karaoke Library' and '/media'
    const okSetup = await request(httpServer)
      .post('/api/setup')
      .send({ username: 'admin', password: 'Password123!', libraryName: '', libraryPath: '' })
      .expect(201);
    const adminToken = extractCookieToken(okSetup.headers['set-cookie']);

    const libs = await handle.ctx.catalogRepo.listLibraries();
    expect(libs).toHaveLength(1);
    expect(libs[0]?.name).toBe('Main Karaoke Library');
    expect(libs[0]?.path).toBe('/media');

    // Setup folder browser must be disabled once setup is completed
    const afterSetupBrowse = await request(httpServer).get('/api/setup/folders').expect(403);
    expect(afterSetupBrowse.body.code).toBe('SETUP_ALREADY_COMPLETED');

    // Library creation API enforces the exact same /media restriction
    await request(httpServer)
      .post('/api/libraries')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(adminToken)}`)
      .send({ name: 'Bad Data Lib', path: '/data/media' })
      .expect(403);

    await request(httpServer)
      .post('/api/libraries')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(adminToken)}`)
      .send({ name: 'Bad Outside Lib', path: tmpRoot })
      .expect(403);

    await request(httpServer)
      .post('/api/libraries')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `yimsta_token=${encodeURIComponent(adminToken)}`)
      .send({ name: 'Missing Drive', path: '/media/Drive 2' })
      .expect(400);
  });

  it('renders /media default on Create Administrator page, browses multiple drives beneath /media, never displays /data, and completes setup', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-ui-browse-'));
    tempDirs.push(tmpRoot);
    const mediaRoot = path.join(tmpRoot, 'media');
    const drive2 = path.join(mediaRoot, 'Drive 2');
    const drive3 = path.join(mediaRoot, 'Drive 3');
    const karaokeSub = path.join(drive2, 'Karaoke Hits');
    const dataDir = path.join(tmpRoot, 'data');

    await Promise.all([
      fs.mkdir(karaokeSub, { recursive: true }),
      fs.mkdir(drive3, { recursive: true }),
      fs.mkdir(dataDir, { recursive: true }),
    ]);

    const handle = await createYimstaNestApp({
      mode: 'memory',
      mediaLibraryRoot: mediaRoot,
      envOverride: {
        ...process.env,
        NODE_ENV: 'development',
        PREVIEW_MODE: 'true',
        DATA_DIR: dataDir,
        PREVIEW_DATA_DIR: path.join(tmpRoot, 'preview'),
        JWT_SECRET: 'ui-browse-user-secret-123456',
        GUEST_JWT_SECRET: 'ui-browse-guest-secret-123456',
      },
    });
    handles.push(handle);
    await handle.app.listen(0, '127.0.0.1');
    const addr = handle.app.getHttpServer().address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const origin = 'https://ais-dev-example.asia-southeast1.run.app';

    const cookieStore = new Map<string, string>();
    const [htmlRes, jsRes] = await Promise.all([fetch(`${baseUrl}/`), fetch(`${baseUrl}/app.js`)]);
    const dom = new JSDOM(await htmlRes.text(), { url: `${origin}/`, runScripts: 'outside-only' });
    const win = dom.window as unknown as Record<string, any>;
    win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    win.fetch = async (input: string, init: RequestInit = {}) => {
      const targetPath = input.startsWith('http')
        ? new URL(input).pathname + new URL(input).search
        : input;
      const headers = new Headers(init.headers ?? {});
      headers.set('Origin', origin);
      if (init.credentials === 'include' && cookieStore.size > 0) {
        headers.set(
          'Cookie',
          Array.from(cookieStore.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join('; '),
        );
      }
      const resp = await fetch(`${baseUrl}${targetPath}`, { ...init, headers });
      if (init.credentials === 'include') {
        for (const raw of resp.headers.getSetCookie()) {
          const [nv] = raw.split(';');
          const eq = nv.indexOf('=');
          if (eq > 0) cookieStore.set(nv.slice(0, eq).trim(), nv.slice(eq + 1).trim());
        }
      }
      return resp;
    };

    dom.window.eval(await jsRes.text());
    await flushUi();

    const doc = dom.window.document;
    expect(doc.querySelector('h1')?.textContent).toBe('Create your administrator');

    const libraryNameInput = doc.querySelector('input[name="libraryName"]') as HTMLInputElement;
    const libraryPathInput = doc.querySelector('input[name="libraryPath"]') as HTMLInputElement;
    const browseBtn = doc.querySelector('#browse-folder-btn') as HTMLButtonElement;

    // Default path is /media and editable; libraryName is optional
    expect(libraryPathInput.value).toBe('/media');
    expect(libraryPathInput.readOnly).toBe(false);
    expect(libraryNameInput.required).toBe(false);
    expect(browseBtn).not.toBeNull();

    // Open Browse Folder (pointing to simulated mediaRoot)
    libraryPathInput.value = mediaRoot;
    browseBtn.click();
    await flushUi();

    expect(doc.querySelector('.folder-dialog')).not.toBeNull();
    expect(doc.querySelector('#folder-current-path')?.textContent).toBe(mediaRoot);
    expect((doc.querySelector('#folder-up-btn') as HTMLButtonElement).disabled).toBe(true);

    const listedNames = Array.from(doc.querySelectorAll('.folder-item .folder-name')).map(
      (el) => el.textContent,
    );
    expect(listedNames).toEqual(['Drive 2', 'Drive 3']);
    expect(doc.querySelector('#folder-list')?.textContent).not.toContain('/data');

    // Navigate into Drive 2 -> Karaoke Hits
    const drive2Btn = Array.from(doc.querySelectorAll('[data-folder-path]')).find((el) =>
      el.textContent?.includes('Drive 2'),
    ) as HTMLButtonElement;
    drive2Btn.click();
    await flushUi();
    expect(doc.querySelector('#folder-current-path')?.textContent).toBe(drive2);
    expect((doc.querySelector('#folder-up-btn') as HTMLButtonElement).disabled).toBe(false);

    const karaokeBtn = Array.from(doc.querySelectorAll('[data-folder-path]')).find((el) =>
      el.textContent?.includes('Karaoke Hits'),
    ) as HTMLButtonElement;
    karaokeBtn.click();
    await flushUi();
    expect(doc.querySelector('#folder-current-path')?.textContent).toBe(karaokeSub);

    // Navigate Up -> Drive 2, then Cancel keeps input unchanged
    (doc.querySelector('#folder-up-btn') as HTMLButtonElement).click();
    await flushUi();
    expect(doc.querySelector('#folder-current-path')?.textContent).toBe(drive2);

    (doc.querySelector('.folder-dialog [data-close]') as HTMLButtonElement).click();
    await flushUi();
    expect(doc.querySelector('.folder-dialog')).toBeNull();
    expect(libraryPathInput.value).toBe(mediaRoot);

    // Reopen, navigate into Drive 2, and Select current directory
    browseBtn.click();
    await flushUi();
    (
      Array.from(doc.querySelectorAll('[data-folder-path]')).find((el) =>
        el.textContent?.includes('Drive 2'),
      ) as HTMLButtonElement
    ).click();
    await flushUi();
    (doc.querySelector('#folder-select-btn') as HTMLButtonElement).click();
    await flushUi();
    expect(libraryPathInput.value).toBe(drive2);

    // Submit form with blank libraryName and selected Drive 2
    (doc.querySelector('input[name="username"]') as HTMLInputElement).value = 'admin';
    (doc.querySelector('input[name="password"]') as HTMLInputElement).value = 'AdminPass123!';
    doc
      .querySelector('#auth-form')
      ?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();

    expect(doc.querySelector('.page-title')?.textContent).toBe('Dashboard');
    const createdLibs = await handle.ctx.catalogRepo.listLibraries();
    expect(createdLibs[0]?.name).toBe('Main Karaoke Library');
    expect(createdLibs[0]?.path).toBe(drive2);

    dom.window.close();
  });
});
