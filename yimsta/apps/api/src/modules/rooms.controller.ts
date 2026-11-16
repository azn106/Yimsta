import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import {
  CreateSessionRequestSchema,
  EnqueueDownloadRequestSchema,
  EnqueueSongRequestSchema,
  JoinSessionRequestSchema,
  PlaybackCommandSchema,
  ReorderQueueRequestSchema,
} from '@yimsta/contracts';
import { DomainAuthError } from '@yimsta/domain';
import { requireUser, requireUserOrBoundGuest } from '../runtime/auth-guards.js';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

@Controller('api/karaoke')
export class RoomsController {
  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {}

  @Get('sessions')
  async listSessions(@Req() req: Request) {
    await requireUser(this.ctx, req);
    const sessions = await this.ctx.sessionCoordinator.listActiveSessions();
    return { sessions };
  }

  @Post('sessions')
  async createSession(@Req() req: Request, @Body() body: unknown) {
    const user = await requireUser(this.ctx, req);
    const input = CreateSessionRequestSchema.parse(body);
    const state = await this.ctx.sessionCoordinator.createSession({
      hostUserId: user.sub,
      name: input.name,
    });
    return {
      session: state.session,
      state,
    };
  }

  @Post('sessions/join')
  @HttpCode(200)
  async joinSession(@Req() req: Request, @Body() body: unknown) {
    const limit = this.ctx.rateLimiter.consume(`join:${req.ip ?? 'local'}`);
    if (!limit.allowed) {
      throw new HttpException(
        { error: 'Too many room join attempts', code: 'RATE_LIMITED' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const input = JoinSessionRequestSchema.parse(body);
    return this.ctx.sessionCoordinator.joinSession(input);
  }

  @Post('sessions/:id/leave')
  @HttpCode(200)
  async leaveSession(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body?: { controllerId?: string },
  ) {
    const actor = await requireUserOrBoundGuest(this.ctx, req, sessionId);
    const controllerId =
      actor.kind === 'guest' ? actor.claims.controllerId : body?.controllerId;
    if (controllerId) {
      await this.ctx.sessionCoordinator.leaveSession(sessionId, controllerId);
    }
    return { ok: true };
  }

  @Get('sessions/:id/state')
  async getSessionState(@Req() req: Request, @Param('id') sessionId: string) {
    await requireUserOrBoundGuest(this.ctx, req, sessionId);
    const state = await this.ctx.sessionCoordinator.getSessionState(
      sessionId,
      !this.ctx.coordination.isRedisHealthy(),
    );
    return { state };
  }

  @Post('sessions/:id/heartbeat')
  @HttpCode(200)
  async heartbeat(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body?: { fenceToken?: number },
  ) {
    await requireUser(this.ctx, req);
    return this.ctx.sessionCoordinator.recordHostHeartbeat(sessionId, body?.fenceToken);
  }

  @Post('sessions/:id/queue')
  async enqueue(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const actor = await requireUserOrBoundGuest(this.ctx, req, sessionId);

    if (typeof body?.songId === 'number' || typeof body?.songId === 'string') {
      const input = EnqueueSongRequestSchema.parse({
        ...body,
        songId: Number(body.songId),
      });
      const state = await this.ctx.sessionCoordinator.enqueueSong({
        sessionId,
        input,
        userId: actor.kind === 'user' ? actor.claims.sub : null,
        controllerId: actor.kind === 'guest' ? actor.claims.controllerId : input.controllerId ?? null,
        singerName:
          input.singerName ??
          (actor.kind === 'guest' ? actor.claims.displayName : actor.claims.username),
      });
      await this.ctx.onSessionStateChanged?.(sessionId);
      return { state };
    }

    // Download & queue on-demand flow
    const dlReq = EnqueueDownloadRequestSchema.parse(body);
    const libs = await this.ctx.catalogRepo.listLibraries();
    const defaultLibraryId = dlReq.libraryId ?? libs[0]?.id ?? 1;
    const singerName =
      dlReq.singerName ??
      (actor.kind === 'guest' ? actor.claims.displayName : actor.claims.username);
    const controllerId = actor.kind === 'guest' ? actor.claims.controllerId : null;

    const { job } = await this.ctx.pipelineService.createDownloadJob({
      userId: actor.kind === 'user' ? actor.claims.sub : null,
      defaultLibraryId,
      request: {
        libraryId: defaultLibraryId,
        tracks: [
          {
            title: dlReq.title,
            artist: dlReq.artist,
            album: dlReq.album,
            duration: dlReq.duration,
            spotifyUrl: dlReq.spotifyUrl,
            youtubeUrl: dlReq.youtubeUrl,
            artworkUrl: dlReq.artworkUrl,
            sessionId,
          },
        ],
      },
    });

    const { state } = await this.ctx.sessionCoordinator.enqueueDownloadPlaceholder({
      sessionId,
      input: dlReq,
      downloadJobId: job.id,
      userId: actor.kind === 'user' ? actor.claims.sub : null,
      controllerId,
      singerName,
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state, downloadJobId: job.id };
  }

  @Delete('sessions/:id/queue/:itemId')
  async removeQueueItem(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Param('itemId', ParseIntPipe) itemId: number,
  ) {
    const actor = await requireUserOrBoundGuest(this.ctx, req, sessionId);
    const state = await this.ctx.sessionCoordinator.removeQueueItem({
      sessionId,
      itemId,
      actorRole: actor.kind === 'guest' ? 'guest' : actor.claims.role === 'admin' ? 'admin' : 'host',
      actorControllerId: actor.kind === 'guest' ? actor.claims.controllerId : null,
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Put('sessions/:id/queue/reorder')
  async reorderQueue(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body: unknown,
  ) {
    await requireUser(this.ctx, req);
    const input = ReorderQueueRequestSchema.parse(body);
    const state = await this.ctx.sessionCoordinator.reorderQueue(sessionId, input.orderedItemIds);
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/command')
  @HttpCode(200)
  async applyCommand(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body: unknown,
  ) {
    const actor = await requireUserOrBoundGuest(this.ctx, req, sessionId);
    if (actor.kind === 'guest') {
      throw new DomainAuthError(
        403,
        'FORBIDDEN_PLAYBACK_COMMAND',
        'Guests are not permitted to control room playback',
      );
    }
    const command = PlaybackCommandSchema.parse(body);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command,
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/play')
  @HttpCode(200)
  async play(@Req() req: Request, @Param('id') sessionId: string) {
    await requireUser(this.ctx, req);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: { command: 'PLAY' },
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/pause')
  @HttpCode(200)
  async pause(@Req() req: Request, @Param('id') sessionId: string) {
    await requireUser(this.ctx, req);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: { command: 'PAUSE' },
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/skip')
  @HttpCode(200)
  async skip(@Req() req: Request, @Param('id') sessionId: string) {
    await requireUser(this.ctx, req);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: { command: 'SKIP' },
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/restart')
  @HttpCode(200)
  async restart(@Req() req: Request, @Param('id') sessionId: string) {
    await requireUser(this.ctx, req);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: { command: 'RESTART' },
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/variant')
  @HttpCode(200)
  async setVariant(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body: unknown,
  ) {
    await requireUser(this.ctx, req);
    const parsed = z
      .object({
        variant: z.enum(['original', 'instrumental']).default('instrumental'),
        positionSeconds: z.number().min(0).optional(),
        playing: z.boolean().optional(),
      })
      .parse(body);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: {
        command: 'SET_VARIANT',
        variant: parsed.variant,
        positionSeconds: parsed.positionSeconds,
        playing: parsed.playing,
      },
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Put('sessions/:id/lyrics-settings')
  async updateRoomLyricsSettings(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body: { settings?: Record<string, unknown> },
  ) {
    await requireUser(this.ctx, req);
    if (!body?.settings || typeof body.settings !== 'object') {
      throw new BadRequestException('settings object required');
    }
    await this.ctx.sessionRepo.updateRoomState(sessionId, { lyricsSettings: body.settings });
    const state = await this.ctx.sessionCoordinator.getSessionState(sessionId);
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/close')
  @HttpCode(200)
  async closeSession(@Req() req: Request, @Param('id') sessionId: string) {
    const user = await requireUser(this.ctx, req);
    const closed = await this.ctx.sessionCoordinator.closeSession(sessionId, user.sub);
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { session: closed };
  }
}
