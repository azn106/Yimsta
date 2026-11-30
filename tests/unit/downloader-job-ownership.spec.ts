import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

function tokenFrom(response: { headers: Record<string, unknown> }): string {
  const setCookie = response.headers['set-cookie'];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie) as string;
  const token = cookie?.match(/yimsta_token=([^;]+)/)?.[1];
  if (!token) throw new Error('Authentication cookie was not returned');
  return token;
}

describe('downloader job ownership and authorization', () => {
  const handles: YimstaNestHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length) await handles.pop()!.close().catch(() => {});
    while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  });

  it('isolates listing, cancellation and history deletion by owner while preserving administrator access', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-downloader-ownership-'));
    tempDirs.push(root);
    const libraryPath = path.join(root, 'library');
    await fs.mkdir(libraryPath, { recursive: true });

    const handle = await createYimstaNestApp({
      mode: 'memory',
      mediaLibraryRoot: root,
      redisUnavailable: true,
      enableBackgroundLoops: false,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATA_DIR: path.join(root, 'data'),
        PREVIEW_DATA_DIR: path.join(root, 'preview'),
        JWT_SECRET: 'downloader-ownership-user-secret-32',
        GUEST_JWT_SECRET: 'downloader-ownership-guest-secret-32',
        PREVIEW_MODE: 'false',
        AUTO_REGISTER_SAMPLE_LIBRARY: 'false',
      },
      queuePort: {
        enqueueDownloadTrack: async () => {},
        hasDownloadTrackJob: async () => false,
        enqueueReplacement: async () => {},
      },
    });
    handles.push(handle);
    await handle.app.listen(0);
    const server = handle.app.getHttpServer();
    expect((server.address() as AddressInfo).port).toBeGreaterThan(0);

    const setup = await request(server).post('/api/setup').send({
      username: 'owneradmin',
      password: 'password123',
      libraryName: 'Main',
      libraryPath,
    }).expect(201);
    const adminToken = tokenFrom(setup);

    const aliceCreate = await request(server).post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'alice', password: 'password123', role: 'user' })
      .expect(201);
    const bobCreate = await request(server).post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'bob', password: 'password123', role: 'user' })
      .expect(201);
    expect(aliceCreate.body.user.id).toBeTruthy();
    expect(bobCreate.body.user.id).toBeTruthy();

    const aliceLogin = await request(server).post('/api/auth/login')
      .send({ username: 'alice', password: 'password123' }).expect(200);
    const bobLogin = await request(server).post('/api/auth/login')
      .send({ username: 'bob', password: 'password123' }).expect(200);
    const aliceToken = tokenFrom(aliceLogin);
    const bobToken = tokenFrom(bobLogin);

    const createJob = async (token: string, title: string) => {
      const response = await request(server).post('/api/downloader/jobs')
        .set('Authorization', `Bearer ${token}`)
        .send({
          tracks: [{
            title,
            artist: 'Ownership Test',
            youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          }],
        }).expect(201);
      return response.body.job.id as string;
    };

    const aliceJobId = await createJob(aliceToken, 'Alice owned track');
    const bobJobId = await createJob(bobToken, 'Bob owned track');

    const aliceList = await request(server).get('/api/downloader/jobs')
      .set('Authorization', `Bearer ${aliceToken}`).expect(200);
    expect(aliceList.body.jobs.map((job: { id: string }) => job.id)).toEqual([aliceJobId]);

    const bobList = await request(server).get('/api/downloader/jobs')
      .set('Authorization', `Bearer ${bobToken}`).expect(200);
    expect(bobList.body.jobs.map((job: { id: string }) => job.id)).toEqual([bobJobId]);

    await request(server).delete(`/api/downloader/jobs/${bobJobId}`)
      .set('Authorization', `Bearer ${aliceToken}`).expect(404);
    expect((await handle.ctx.pipelineRepo.findDownloadJob(bobJobId))?.job.status).toBe('queued');

    await request(server).delete(`/api/downloader/jobs/${aliceJobId}`)
      .set('Authorization', `Bearer ${aliceToken}`).expect(200);
    await request(server).delete(`/api/downloader/jobs/${bobJobId}`)
      .set('Authorization', `Bearer ${bobToken}`).expect(200);

    const cleared = await request(server).delete('/api/downloader/jobs/history')
      .set('Authorization', `Bearer ${aliceToken}`).expect(200);
    expect(cleared.body).toMatchObject({ ok: true, deletedJobs: 1 });
    expect(await handle.ctx.pipelineRepo.findDownloadJob(aliceJobId)).toBeNull();
    expect((await handle.ctx.pipelineRepo.findDownloadJob(bobJobId))?.job.status).toBe('cancelled');

    const adminList = await request(server).get('/api/downloader/jobs')
      .set('Authorization', `Bearer ${adminToken}`).expect(200);
    expect(adminList.body.jobs.map((job: { id: string }) => job.id)).toContain(bobJobId);
    await request(server).delete('/api/downloader/jobs/history')
      .set('Authorization', `Bearer ${adminToken}`).expect(200);
    expect(await handle.ctx.pipelineRepo.findDownloadJob(bobJobId)).toBeNull();
  });
});
