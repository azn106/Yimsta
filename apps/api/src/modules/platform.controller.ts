import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import {
  BackgroundMusicSettingsPayloadSchema,
  buildYimstaOpenApiDocument,
  DownloaderSettingsSchema,
  KaraokeDefaultsSettingsPayloadSchema,
  LyricsAppearancePayloadSchema,
} from '@yimsta/contracts';
import { requireAdmin, requireUser } from '../runtime/auth-guards.js';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

function validateFontMagicBytes(buf: Buffer): { valid: boolean; ext: string; mime: string } {
  if (buf.length < 4) return { valid: false, ext: '', mime: '' };
  // TTF: 0x00 0x01 0x00 0x00 or 'true'
  if (
    (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) ||
    buf.subarray(0, 4).toString('ascii') === 'true'
  ) {
    return { valid: true, ext: '.ttf', mime: 'font/ttf' };
  }
  // OTF: 'OTTO'
  if (buf.subarray(0, 4).toString('ascii') === 'OTTO') {
    return { valid: true, ext: '.otf', mime: 'font/otf' };
  }
  // WOFF: 'wOFF'
  if (buf.subarray(0, 4).toString('ascii') === 'wOFF') {
    return { valid: true, ext: '.woff', mime: 'font/woff' };
  }
  // WOFF2: 'wOF2'
  if (buf.subarray(0, 4).toString('ascii') === 'wOF2') {
    return { valid: true, ext: '.woff2', mime: 'font/woff2' };
  }
  return { valid: false, ext: '', mime: '' };
}

@Controller('api')
export class PlatformController {
  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {}

  @Get('health')
  async getHealth() {
    let dbOk = true;
    let dbError: string | null = null;
    if (this.ctx.dbHandle) {
      try {
        await this.ctx.dbHandle.pool.query('SELECT 1');
      } catch (err) {
        dbOk = false;
        dbError = err instanceof Error ? err.message : String(err);
      }
    }

    let redisOk = this.ctx.coordination.isRedisHealthy();
    if (this.ctx.redis) {
      try {
        await this.ctx.redis.ping();
        redisOk = true;
      } catch {
        redisOk = false;
      }
    }

    let storageOk = true;
    try {
      await fs.access(this.ctx.config.storage.dataDir, fsSync.constants.W_OK);
    } catch {
      storageOk = false;
    }

    let audioEngine: {
      ok: boolean;
      status: string;
      cudaRequired?: boolean;
      cudaAvailable?: boolean;
      deviceName?: string | null;
      model?: string;
      warmLoaded?: boolean;
      error?: string;
    } = { ok: false, status: 'unreachable' };
    try {
      const resp = await fetch(this.ctx.config.audioEngineUrl + '/health', {
        signal: AbortSignal.timeout(1200),
      });
      const engineHealth = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      audioEngine = {
        ok: resp.ok && engineHealth.status !== 'degraded',
        status:
          typeof engineHealth.status === 'string'
            ? engineHealth.status
            : resp.ok
              ? 'healthy'
              : 'http_' + resp.status,
        ...(typeof engineHealth.cuda_required === 'boolean'
          ? { cudaRequired: engineHealth.cuda_required }
          : {}),
        ...(typeof engineHealth.cuda_available === 'boolean'
          ? { cudaAvailable: engineHealth.cuda_available }
          : {}),
        ...(typeof engineHealth.device_name === 'string' || engineHealth.device_name === null
          ? { deviceName: engineHealth.device_name as string | null }
          : {}),
        ...(typeof engineHealth.model === 'string' ? { model: engineHealth.model } : {}),
        ...(typeof engineHealth.warm_loaded === 'boolean'
          ? { warmLoaded: engineHealth.warm_loaded }
          : {}),
        ...(typeof engineHealth.error === 'string' ? { error: engineHealth.error } : {}),
      };
    } catch {
      audioEngine = { ok: false, status: 'unreachable' };
    }

    let worker: { ok: boolean; status: string; workerCount: number } = {
      ok: false,
      status: this.ctx.downloadQueue ? 'unreachable' : 'not_configured',
      workerCount: 0,
    };
    if (this.ctx.downloadQueue) {
      try {
        const workers = await this.ctx.downloadQueue.getWorkers();
        worker = {
          ok: workers.length > 0,
          status: workers.length > 0 ? 'connected' : 'no_workers',
          workerCount: workers.length,
        };
      } catch {
        worker = { ok: false, status: 'unreachable', workerCount: 0 };
      }
    }

    const spotifyClientCredentialsConfigured = Boolean(
      process.env.SPOTIFY_CLIENT_ID?.trim() && process.env.SPOTIFY_CLIENT_SECRET?.trim(),
    );
    const musixmatchConfigured = Boolean(
      process.env.MUSIXMATCH_USER_TOKEN?.trim() ||
        process.env.MUSIXMATCH_TOKEN?.trim() ||
        fsSync.existsSync(this.ctx.config.storage.musixmatchTokenPath),
    );
    const fanartConfigured = Boolean(process.env.FANART_TV_API_KEY?.trim());

    const events = await this.ctx.outboxStore.listOutboxEvents();
    const deadLetters = await this.ctx.outboxStore.listDeadLetters();

    return {
      ok: dbOk && storageOk && (this.ctx.mode !== 'postgres' || redisOk),
      service: 'yimsta-api',
      mode: this.ctx.mode,
      previewMode: this.ctx.config.previewMode,
      dependencies: {
        database: { ok: dbOk, error: dbError },
        redis: { ok: redisOk, mode: redisOk ? 'redis' : 'pg_advisory_fallback' },
        storage: { ok: storageOk, dataDir: this.ctx.config.storage.dataDir },
        audioEngine,
        worker,
      },
      providers: {
        spotify: {
          clientCredentialsConfigured: spotifyClientCredentialsConfigured,
          builtInPublicFallbackAvailable: true,
        },
        lyrics: {
          musixmatchConfigured,
          fallbackProvidersAvailable: ['netease', 'qqmusic', 'kugou', 'lrclib'],
        },
        artistArtwork: {
          fanartTvConfigured: fanartConfigured,
          musicBrainzLookupAvailable: true,
        },
      },
      outbox: {
        pendingCount: events.filter((e) => e.status === 'pending').length,
        deadLetterCount: deadLetters.length,
      },
      timestamp: new Date().toISOString(),
    };
  }

  @Get('docs.json')
  getOpenApiJson(@Req() req: Request) {
    const base = `${req.protocol}://${req.get('host') ?? 'localhost'}/api`;
    return buildYimstaOpenApiDocument(base);
  }

  @Get('docs')
  getDocsHtml(@Res() res: Response) {
    res.type('text/html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Yimsta API OpenAPI Specification</title>
    <style>
      body { font-family: system-ui, sans-serif; background: #08090e; color: #f4f4f6; padding: 2rem; }
      a { color: #f472b6; }
      pre { background: #12131d; padding: 1rem; border-radius: 8px; overflow: auto; }
    </style>
  </head>
  <body>
    <h1>Yimsta API v1.0.0</h1>
    <p>OpenAPI JSON specification: <a href="/api/docs.json">/api/docs.json</a></p>
  </body>
</html>`);
  }

  @Get('settings')
  async getSettings(@Req() req: Request) {
    await requireUser(this.ctx, req);
    return this.ctx.settingsStore.getAll();
  }

  @Put('settings')
  async updateSettings(@Req() req: Request, @Body() body: Record<string, unknown>) {
    await requireAdmin(this.ctx, req);
    if (
      Object.prototype.hasOwnProperty.call(body, 'downloader_concurrency') ||
      Object.prototype.hasOwnProperty.call(body, 'downloaderConcurrency')
    ) {
      throw new BadRequestException(
        'downloader_concurrency has been retired; BullMQ worker concurrency is managed server-side',
      );
    }
    if (body.downloader && typeof body.downloader === 'object') {
      const dl = body.downloader as Record<string, unknown>;
      if (
        Object.prototype.hasOwnProperty.call(dl, 'downloader_concurrency') ||
        Object.prototype.hasOwnProperty.call(dl, 'downloaderConcurrency')
      ) {
        throw new BadRequestException(
          'downloader_concurrency has been retired; BullMQ worker concurrency is managed server-side',
        );
      }
      DownloaderSettingsSchema.parse(dl);
    }
    return this.ctx.settingsStore.setMany(body);
  }

  @Get('karaoke/settings/lyrics')
  async getLyricsAppearance() {
    const settings = await this.ctx.settingsStore.getLyricsAppearance();
    return { settings };
  }

  @Put('karaoke/settings/lyrics')
  async updateLyricsAppearance(@Req() req: Request, @Body() body: unknown) {
    await requireUser(this.ctx, req);
    const parsed = LyricsAppearancePayloadSchema.parse(body);
    const saved = await this.ctx.settingsStore.setLyricsAppearance(parsed.settings);
    return { settings: saved };
  }

  @Get('karaoke/settings/background-music')
  async getBackgroundMusic() {
    const settings = await this.ctx.settingsStore.getBackgroundMusicSettings();
    return { settings };
  }

  @Put('karaoke/settings/background-music')
  async updateBackgroundMusic(@Req() req: Request, @Body() body: unknown) {
    await requireUser(this.ctx, req);
    const parsed = BackgroundMusicSettingsPayloadSchema.parse(body);
    const saved = await this.ctx.settingsStore.setBackgroundMusicSettings(parsed.settings);
    return { settings: saved };
  }

  @Get('karaoke/settings/karaoke-defaults')
  async getKaraokeDefaults() {
    const settings = await this.ctx.settingsStore.getKaraokeDefaults();
    return { settings };
  }

  @Put('karaoke/settings/karaoke-defaults')
  async updateKaraokeDefaults(@Req() req: Request, @Body() body: unknown) {
    await requireUser(this.ctx, req);
    const parsed = KaraokeDefaultsSettingsPayloadSchema.parse(body);
    const saved = await this.ctx.settingsStore.setKaraokeDefaults(parsed.settings);
    return { settings: saved };
  }

  @Get('fonts')
  async listFonts() {
    const dir = this.ctx.config.storage.fontsDir;
    await fs.mkdir(dir, { recursive: true });
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const fonts = entries
      .filter((e) => e.isFile() && /\.(ttf|otf|woff|woff2)$/i.test(e.name))
      .map((e) => ({
        filename: e.name,
        family: path.basename(e.name, path.extname(e.name)),
        url: `/api/fonts/${encodeURIComponent(e.name)}`,
      }));
    return { fonts };
  }

  @Post('fonts')
  @UseInterceptors(FileInterceptor('font'))
  async uploadFont(
    @Req() req: Request,
    @UploadedFile() file?: { originalname: string; buffer: Buffer },
  ) {
    await requireAdmin(this.ctx, req);
    if (!file || !file.buffer?.length) {
      throw new BadRequestException('No font file uploaded under field "font"');
    }
    const magic = validateFontMagicBytes(file.buffer);
    if (!magic.valid) {
      throw new BadRequestException('Invalid font file magic bytes (.ttf, .otf, .woff, .woff2 only)');
    }
    const base = path
      .basename(file.originalname || 'CustomFont', path.extname(file.originalname || ''))
      .replace(/[^a-zA-Z0-9._-]/g, '_');
    const filename = `${base}${magic.ext}`;
    const target = path.join(this.ctx.config.storage.fontsDir, filename);
    await fs.writeFile(target, file.buffer);
    return {
      ok: true,
      font: {
        filename,
        family: base,
        url: `/api/fonts/${encodeURIComponent(filename)}`,
      },
    };
  }

  @Get('fonts/:filename')
  async serveFont(@Param('filename') filename: string, @Res() res: Response) {
    const safe = path.basename(filename);
    const full = path.resolve(this.ctx.config.storage.fontsDir, safe);
    if (!full.startsWith(path.resolve(this.ctx.config.storage.fontsDir)) || !fsSync.existsSync(full)) {
      res.status(404).json({ error: 'Font not found', code: 'FONT_NOT_FOUND' });
      return;
    }
    res.sendFile(full);
  }

  @Delete('fonts/:filename')
  @HttpCode(200)
  async deleteFont(@Req() req: Request, @Param('filename') filename: string) {
    await requireAdmin(this.ctx, req);
    const safe = path.basename(filename);
    const full = path.resolve(this.ctx.config.storage.fontsDir, safe);
    if (!full.startsWith(path.resolve(this.ctx.config.storage.fontsDir))) {
      throw new BadRequestException('Invalid font filename');
    }
    await fs.rm(full, { force: true });
    return { ok: true };
  }
}
