import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import {
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  LyricsProviderSettingsSchema,
  SaveSongLyricsSchema,
  UpdateLyricsOffsetSchema,
} from '@yimsta/contracts';
import { extractGuestToken, requireAdmin, requireUser, tryOptionalUser } from '../runtime/auth-guards.js';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

@Controller('api')
export class LyricsController {
  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {}

  @Get('songs/:id/lyrics')
  async getSongLyrics(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    const user = await tryOptionalUser(this.ctx, req);
    if (!user) {
      const guestJwt = extractGuestToken(req);
      if (!guestJwt) {
        await requireUser(this.ctx, req);
      } else {
        const claims = this.ctx.authService.verifyGuestToken(guestJwt);
        await this.ctx.sessionCoordinator.assertValidGuestController(
          claims.sessionId,
          claims.controllerId,
          claims.jti,
        );
      }
    }

    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song) throw new NotFoundException(`Song ${id} not found`);
    const rec = await this.ctx.catalogRepo.getLyricsBySongId(id);

    let lrc: string | null = null;
    let elrc: string | null = null;

    if (rec?.lrcPath && fsSync.existsSync(rec.lrcPath)) {
      lrc = await fs.readFile(rec.lrcPath, 'utf8');
    }
    if (rec?.elrcPath && fsSync.existsSync(rec.elrcPath)) {
      elrc = await fs.readFile(rec.elrcPath, 'utf8');
    }

    return {
      songId: id,
      lrc,
      elrc,
      lrcOffsetMs: song.lrcOffsetMs,
      elrcOffsetMs: song.elrcOffsetMs,
      source: rec?.source ?? null,
    };
  }

  @Put('songs/:id/lyrics')
  async saveSongLyrics(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
  ) {
    await requireUser(this.ctx, req);
    const input = SaveSongLyricsSchema.parse(body);
    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song) throw new NotFoundException(`Song ${id} not found`);

    const audioBase = song.mainAudioPath || song.instrumentalAudioPath;
    if (!audioBase) throw new NotFoundException(`Song ${id} has no backing audio path`);

    const writtenPath = await this.ctx.lyricsService.writeSidecarLyric({
      audioFilePath: audioBase,
      format: input.format,
      content: input.content,
    });

    await this.ctx.catalogRepo.upsertLyricsPaths({
      songId: id,
      lrcPath: input.format === 'lrc' ? writtenPath : undefined,
      elrcPath: input.format === 'elrc' ? writtenPath : undefined,
      source: 'manual',
    });

    return { ok: true, format: input.format, path: writtenPath };
  }

  @Put('songs/:id/lyrics/offset')
  async updateLyricsOffset(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
  ) {
    await requireUser(this.ctx, req);
    const input = UpdateLyricsOffsetSchema.parse(body);
    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song) throw new NotFoundException(`Song ${id} not found`);

    const updated = await this.ctx.catalogRepo.updateSongPathsAndVersion(id, {
      lrcOffsetMs: input.format === 'lrc' ? input.offsetMs : song.lrcOffsetMs,
      elrcOffsetMs: input.format === 'elrc' ? input.offsetMs : song.elrcOffsetMs,
    });

    return {
      songId: id,
      lrcOffsetMs: updated?.lrcOffsetMs ?? song.lrcOffsetMs,
      elrcOffsetMs: updated?.elrcOffsetMs ?? song.elrcOffsetMs,
    };
  }

  @Post('songs/:id/lyrics/fetch')
  async fetchSongLyrics(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    await requireUser(this.ctx, req);
    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song) throw new NotFoundException(`Song ${id} not found`);
    const dto = await this.ctx.catalogService.toSongDto(song);
    const settings = await this.ctx.settingsStore.getLyricProviderSettings();
    const cascade = await this.ctx.lyricsService.runProviderCascade(
      {
        title: song.title,
        artist: dto.artist,
        album: dto.album ?? undefined,
        durationSec: song.duration,
      },
      settings.providers,
      { leadInMs: settings.leadInMs },
    );

    const audioBase = song.mainAudioPath || song.instrumentalAudioPath;
    if (cascade.success && audioBase) {
      let lrcPath: string | undefined;
      let elrcPath: string | null | undefined;
      if (cascade.elrcContent) {
        elrcPath = await this.ctx.lyricsService.writeSidecarLyric({
          audioFilePath: audioBase,
          format: 'elrc',
          content: cascade.elrcContent,
        });
      }
      if (cascade.lrcContent) {
        lrcPath = await this.ctx.lyricsService.writeSidecarLyric({
          audioFilePath: audioBase,
          format: 'lrc',
          content: cascade.lrcContent,
        });
      }
      await this.ctx.catalogRepo.upsertLyricsPaths({
        songId: song.id,
        lrcPath,
        elrcPath,
        source: cascade.elrcProvider ?? cascade.lrcProvider ?? cascade.provider,
      });
    }

    return cascade;
  }

  @Get('lyrics/providers')
  async getProviderSettings(@Req() req: Request) {
    await requireUser(this.ctx, req);
    return this.ctx.settingsStore.getLyricProviderSettings();
  }

  @Put('lyrics/providers')
  async updateProviderSettings(@Req() req: Request, @Body() body: unknown) {
    await requireAdmin(this.ctx, req);
    const input = LyricsProviderSettingsSchema.parse(body);
    return this.ctx.settingsStore.setLyricProviderSettings(input);
  }
}
