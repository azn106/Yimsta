import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgDbHandle, runMigrations, type DbHandle } from '@yimsta/db';
import { DownloadAdmissionLimitError } from '@yimsta/domain';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const describeLive = databaseUrl && redisUrl ? describe : describe.skip;

function makeTracks(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    title: `RM3 integration track ${index + 1}`,
    artist: 'RM3 Integration Artist',
  }));
}

describeLive('RM3 shared PostgreSQL download admission across API instances', () => {
  let tmpRoot = '';
  let schemaName = '';
  let adminDb: DbHandle | null = null;
  let scopedDb: DbHandle | null = null;
  let first: YimstaNestHandle | null = null;
  let second: YimstaNestHandle | null = null;
  let libraryId = 0;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-rm3-admission-'));
    const libraryPath = path.join(tmpRoot, 'library');
    await fs.mkdir(libraryPath, { recursive: true });

    adminDb = createPgDbHandle(databaseUrl!);
    schemaName = `rm3_admission_${randomUUID().replace(/-/g, '')}`;
    await adminDb.query(`CREATE SCHEMA "${schemaName}"`);

    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
    scopedDb = createPgDbHandle(scopedUrl.toString());
    await runMigrations(scopedDb.pool);

    const options = (suffix: string) => ({
      mode: 'postgres' as const,
      enableBackgroundLoops: false,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: scopedUrl.toString(),
        PREVIEW_DATABASE_URL: scopedUrl.toString(),
        REDIS_URL: redisUrl!,
        DATA_DIR: path.join(tmpRoot, `data-${suffix}`),
        PREVIEW_DATA_DIR: path.join(tmpRoot, `preview-${suffix}`),
        APP_ORIGIN: 'http://localhost:5173',
        JWT_SECRET: 'rm3-integration-user-secret-at-least-32',
        GUEST_JWT_SECRET: 'rm3-integration-guest-secret-at-least-32',
        PREVIEW_MODE: 'false',
        AUTO_REGISTER_SAMPLE_LIBRARY: 'false',
      },
      queuePort: {
        enqueueDownloadTrack: async () => undefined,
        hasDownloadTrackJob: async () => false,
        enqueueReplacement: async () => undefined,
      },
    });

    first = await createYimstaNestApp(options('first'));
    second = await createYimstaNestApp(options('second'));
    const library = await first.ctx.catalogRepo.createLibrary('RM3 Integration Library', libraryPath);
    libraryId = library.id;
  }, 60_000);

  afterAll(async () => {
    try {
      await second?.close();
    } finally {
      try {
        await first?.close();
      } finally {
        try {
          await scopedDb?.close();
        } finally {
          try {
            if (adminDb && schemaName) {
              await adminDb.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
            }
          } finally {
            await adminDb?.close();
            if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
          }
        }
      }
    }
  }, 60_000);

  async function createUser(username: string): Promise<number> {
    const user = await first!.ctx.usersRepo.createUser({
      username,
      passwordHash: 'not-used-by-domain-integration-test',
      role: 'user',
    });
    return user.id;
  }

  function createJob(handle: YimstaNestHandle, userId: number | null, count = 1, admissionKey?: string) {
    return handle.ctx.pipelineService.createDownloadJob({
      userId,
      admissionKey,
      defaultLibraryId: libraryId,
      request: { tracks: makeTracks(count) },
      deferQueueDispatch: true,
    });
  }

  it('serializes simultaneous submissions from two API instances at the three-active-job limit', async () => {
    const userId = await createUser('rm3-active-job-user');
    const attempts = await Promise.allSettled([
      createJob(first!, userId),
      createJob(second!, userId),
      createJob(first!, userId),
      createJob(second!, userId),
    ]);

    const accepted = attempts.filter((item) => item.status === 'fulfilled');
    const rejected = attempts.filter((item) => item.status === 'rejected');
    expect(accepted).toHaveLength(3);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(DownloadAdmissionLimitError);
    expect((rejected[0] as PromiseRejectedResult).reason.code).toBe('DOWNLOAD_ACTIVE_JOB_LIMIT');
  });

  it('enforces the 25-active-track cap across API instances', async () => {
    const userId = await createUser('rm3-active-track-user');
    await createJob(first!, userId, 20);
    await expect(createJob(second!, userId, 6)).rejects.toMatchObject({
      code: 'DOWNLOAD_ACTIVE_TRACK_LIMIT',
    });
  });

  it('shares guest-controller quotas across API instances but isolates different controllers', async () => {
    const sameController = 'guest:rm3-room:controller-a';
    for (let index = 0; index < 3; index++) {
      await createJob(index % 2 === 0 ? first! : second!, null, 1, sameController);
    }

    await expect(createJob(second!, null, 1, sameController)).rejects.toMatchObject({
      code: 'DOWNLOAD_ACTIVE_JOB_LIMIT',
    });

    await expect(createJob(second!, null, 1, 'guest:rm3-room:controller-b'))
      .resolves.toMatchObject({ job: { userId: null } });
  });

  it('enforces guest-controller active-track limits across API instances', async () => {
    const key = 'guest:rm3-track-room:controller-track';
    await createJob(first!, null, 20, key);
    await expect(createJob(second!, null, 6, key)).rejects.toMatchObject({
      code: 'DOWNLOAD_ACTIVE_TRACK_LIMIT',
    });
  });

  it('retains the ten-per-minute admission count after jobs are cancelled', async () => {
    const userId = await createUser('rm3-rate-limit-user');
    for (let index = 0; index < 10; index++) {
      const handle = index % 2 === 0 ? first! : second!;
      const created = await createJob(handle, userId);
      await first!.ctx.pipelineRepo.cancelDownloadJob(created.job.id);
    }

    await expect(createJob(second!, userId)).rejects.toMatchObject({
      statusCode: 429,
      code: 'DOWNLOAD_JOB_RATE_LIMIT',
    });
  });
});
