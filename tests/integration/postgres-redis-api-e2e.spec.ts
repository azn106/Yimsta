import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PlaybackSyncPulse } from '@yimsta/contracts';
import { createPgDbHandle, runMigrations, type DbHandle } from '@yimsta/db';
import { createYimstaNestApp, type YimstaNestHandle } from '../../apps/api/src/create-app.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;

function extractAuthCookieToken(setCookie: string[] | string | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = header?.match(/(?:^|;\s*)yimsta_token=([^;]+)/);
  if (!match) throw new Error('Expected the server to issue an HttpOnly yimsta_token cookie');
  return decodeURIComponent(match[1]);
}

function connectSocket(url: string, auth: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioClient(`${url}/karaoke`, {
      auth,
      transports: ['websocket'],
      reconnection: false,
    });
    const timeout = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Timed out connecting to the Yimsta Socket.IO server'));
    }, 10_000);
    socket.once('connect', () => {
      clearTimeout(timeout);
      resolve(socket);
    });
    socket.once('connect_error', (error) => {
      clearTimeout(timeout);
      socket.disconnect();
      reject(error);
    });
  });
}

function emitAck<T>(socket: Socket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${event} acknowledgement`)), 10_000);
    socket.emit(event, payload, (ack: T) => {
      clearTimeout(timeout);
      resolve(ack);
    });
  });
}

const describeLiveStack = databaseUrl && redisUrl ? describe : describe.skip;

describeLiveStack('Live PostgreSQL + Redis API and Socket.IO end-to-end verification', () => {
  let tmpRoot = '';
  let libraryDir = '';
  let adminDbHandle: DbHandle | null = null;
  let scopedDbHandle: DbHandle | null = null;
  let schemaName = '';
  let first: YimstaNestHandle | null = null;
  let second: YimstaNestHandle | null = null;
  let firstServer: any;
  let firstUrl = '';
  let secondUrl = '';
  let stageSocket: Socket | null = null;
  let remoteSocket: Socket | null = null;
  let adminToken = '';
  let sampleSongId = 0;
  const enqueueDownloadTrack = vi.fn(async () => undefined);
  const enqueueReplacement = vi.fn(async () => undefined);

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yimsta-live-e2e-'));
    libraryDir = path.join(tmpRoot, 'library');
    await fs.mkdir(libraryDir, { recursive: true });
    await fs.writeFile(
      path.join(libraryDir, 'SZA - Kill Bill.mp3'),
      Buffer.from('ID3_DUMMY_ORIGINAL_MP3_PAYLOAD_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
    );
    await fs.writeFile(
      path.join(libraryDir, 'SZA - Kill Bill (Instrumental).mp3'),
      Buffer.from('ID3_DUMMY_INST_MP3_PAYLOAD_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
    );
    await fs.writeFile(
      path.join(libraryDir, 'SZA - Kill Bill.lrc'),
      '[00:01.00] I might kill my ex\n[00:05.00] Not the best idea\n',
    );

    adminDbHandle = createPgDbHandle(databaseUrl!);
    schemaName = `live_e2e_${randomUUID().replace(/-/g, '')}`;
    await adminDbHandle.query(`CREATE SCHEMA "${schemaName}"`);

    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName}`);
    scopedDbHandle = createPgDbHandle(scopedUrl.toString());
    await runMigrations(scopedDbHandle.pool);

    const appOptions = (suffix: string) => ({
      mode: 'postgres' as const,
      mediaLibraryRoot: tmpRoot,
      envOverride: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: scopedUrl.toString(),
        PREVIEW_DATABASE_URL: scopedUrl.toString(),
        REDIS_URL: redisUrl!,
        DATA_DIR: path.join(tmpRoot, `data-${suffix}`),
        PREVIEW_DATA_DIR: path.join(tmpRoot, `preview-data-${suffix}`),
        APP_ORIGIN: 'http://localhost:5173',
        JWT_SECRET: 'live-e2e-user-secret-32-characters-minimum',
        GUEST_JWT_SECRET: 'live-e2e-guest-secret-32-characters-minimum',
        PREVIEW_MODE: 'false',
        AUTO_REGISTER_SAMPLE_LIBRARY: 'false',
      },
      queuePort: {
        enqueueDownloadTrack,
        enqueueReplacement,
      },
    });

    first = await createYimstaNestApp(appOptions('first'));
    expect(first.ctx.mode).toBe('postgres');
    expect(first.ctx.dbHandle).not.toBeNull();
    expect(first.ctx.redis).not.toBeNull();
    expect(await first.ctx.redis!.ping()).toBe('PONG');
    await first.app.listen(0);
    firstServer = first.app.getHttpServer();
    firstUrl = `http://127.0.0.1:${(firstServer.address() as AddressInfo).port}`;

    second = await createYimstaNestApp(appOptions('second'));
    expect(second.ctx.mode).toBe('postgres');
    expect(second.ctx.dbHandle).not.toBeNull();
    expect(second.ctx.redis).not.toBeNull();
    expect(await second.ctx.redis!.ping()).toBe('PONG');
    await second.app.listen(0);
    const secondServer = second.app.getHttpServer();
    secondUrl = `http://127.0.0.1:${(secondServer.address() as AddressInfo).port}`;
  }, 30_000);

  afterAll(async () => {
    stageSocket?.disconnect();
    remoteSocket?.disconnect();
    try {
      if (second) await second.close();
    } finally {
      try {
        if (first) await first.close();
      } finally {
        try {
          if (scopedDbHandle) await scopedDbHandle.close();
        } finally {
          try {
            if (adminDbHandle && schemaName) {
              await adminDbHandle.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
            }
          } finally {
            await adminDbHandle?.close();
            if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
          }
        }
      }
    }
  }, 30_000);

  it('persists API mutations in PostgreSQL and broadcasts TV Stage playback across Redis-connected API instances', async () => {
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const setup = await request(firstServer)
      .post('/api/setup')
      .send({
        username: 'livee2eadmin',
        password: 'supersecretpassword',
        libraryName: 'Live E2E Library',
        libraryPath: libraryDir,
      })
      .expect(201);
    adminToken = extractAuthCookieToken(setup.headers['set-cookie']);

    const songs = await request(firstServer)
      .get('/api/songs')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(songs.body.items.length).toBeGreaterThan(0);
    sampleSongId = songs.body.items[0].id;

    const persistedUser = await first!.ctx.dbHandle!.query<{ username: string }>(
      'SELECT username FROM users WHERE username = $1',
      ['livee2eadmin'],
    );
    expect(persistedUser.rows).toHaveLength(1);

    const created = await request(firstServer)
      .post('/api/karaoke/sessions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Live PostgreSQL Redis Room' })
      .expect(201);
    const sessionId: string = created.body.session.id;

    const queued = await request(firstServer)
      .post(`/api/karaoke/sessions/${sessionId}/queue`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ songId: sampleSongId, singerName: 'Live E2E Singer' })
      .expect(201);
    const queueItemId: number = queued.body.state.queue[0].id;
    expect(queueItemId).toBeTruthy();

    const persistedSession = await scopedDbHandle!.query<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1',
      [sessionId],
    );
    const persistedQueueItem = await scopedDbHandle!.query<{ id: number; song_id: number }>(
      'SELECT id, song_id FROM queue_items WHERE id = $1',
      [queueItemId],
    );
    expect(persistedSession.rows).toHaveLength(1);
    expect(persistedQueueItem.rows).toMatchObject([{ id: queueItemId, song_id: sampleSongId }]);

    stageSocket = await connectSocket(firstUrl, { token: adminToken });
    remoteSocket = await connectSocket(secondUrl, { token: adminToken });

    const stageAck = await emitAck<{
      ok: boolean;
      fenceToken: number;
      state: { playback: { seekEpoch?: number; playbackEpoch?: number } };
    }>(
      stageSocket,
      'room:join',
      { sessionId, role: 'stage' },
    );
    const remoteAck = await emitAck<{ ok: boolean }>(
      remoteSocket,
      'room:join',
      { sessionId, role: 'host_remote' },
    );
    expect(stageAck.ok).toBe(true);
    expect(remoteAck.ok).toBe(true);

    const pulsePromise = new Promise<PlaybackSyncPulse>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Redis Socket.IO adapter did not relay playback:sync')), 10_000);
      remoteSocket!.once('playback:sync', (pulse: PlaybackSyncPulse) => {
        clearTimeout(timeout);
        resolve(pulse);
      });
    });

    const syncAck = await emitAck<{ ok: boolean }>(stageSocket, 'playback:sync', {
      sessionId,
      queueItemId,
      songId: sampleSongId,
      playing: true,
      positionSeconds: 23.75,
      durationSeconds: 180,
      variant: 'instrumental',
      lyricsFormat: 'lrc',
      lrcOffsetMs: 0,
      elrcOffsetMs: 0,
      fenceToken: stageAck.fenceToken,
      seekEpoch: stageAck.state.playback.seekEpoch,
      playbackEpoch: stageAck.state.playback.playbackEpoch,
      sentAtMs: Date.now(),
    });
    expect(syncAck.ok).toBe(true);

    const pulse = await pulsePromise;
    expect(pulse.positionSeconds).toBeCloseTo(23.75, 1);
    expect(pulse.queueItemId).toBe(queueItemId);

    const persistedPlayback = await scopedDbHandle!.query<{
      playing: boolean;
      position_ms: number;
      duration_seconds: number;
    }>(
      'SELECT playing, position_ms, duration_seconds FROM room_states WHERE session_id = $1',
      [sessionId],
    );
    expect(persistedPlayback.rows).toMatchObject([
      { playing: true, position_ms: 23_750, duration_seconds: 180 },
    ]);
  }, 30_000);
});
