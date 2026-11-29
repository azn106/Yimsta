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
import { DomainAuthError, type RoomQueueActor } from '@yimsta/domain';
import {
  type AuthenticatedActor,
  extractJoinProofGuestToken,
  requireUser,
  requireUserOrBoundGuest,
} from '../runtime/auth-guards.js';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

function toDomainQueueActor(actor: AuthenticatedActor): RoomQueueActor {
  if (actor.kind === 'guest') {
    return {
      kind: 'guest',
      controllerId: actor.claims.controllerId,
      tokenJti: actor.claims.jti,
      displayName: actor.controller.displayName || actor.claims.displayName,
      clientType: actor.controller.clientType,
    };
  }
  return {
    kind: 'user',
    userId: actor.claims.sub,
    userRole: actor.claims.role,
    username: actor.claims.username,
  };
}

@Controller('api/karaoke')
export class RoomsController {
  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {}

  private async requireHostOrAdmin(req: Request, sessionId: string) {
    const user = await requireUser(this.ctx, req);
    const session = await this.ctx.sessionRepo.findSessionById(sessionId);
    if (!session) {
      throw new DomainAuthError(404, 'SESSION_NOT_FOUND', `Session ${sessionId} not found`);
    }
    if (session.hostUserId !== user.sub && user.role !== 'admin') {
      throw new DomainAuthError(
        403,
        'FORBIDDEN_HOST_OR_ADMIN',
        'Only the room host or an administrator can perform this action',
      );
    }
    return user;
  }

  @Get('sessions')
  async listSessions(@Req() req: Request) {
    const user = await requireUser(this.ctx, req);
    const sessions = await this.ctx.sessionCoordinator.listActiveSessions({
      userId: user.sub,
      role: user.role,
    });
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
    const headerOrCookieGuestJwt = extractJoinProofGuestToken(req);
    return this.ctx.sessionCoordinator.joinSession(input, {
      guestJwt: input.guestJwt ?? headerOrCookieGuestJwt ?? undefined,
    });
  }

  @Post('sessions/:id/leave')
  @HttpCode(200)
  async leaveSession(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body?: { controllerId?: string },
  ) {
    const actor = await requireUserOrBoundGuest(this.ctx, req, sessionId);
    if (actor.kind === 'guest') {
      if (body?.controllerId && body.controllerId !== actor.claims.controllerId) {
        throw new DomainAuthError(
          403,
          'FORBIDDEN_CONTROLLER_REVOKE',
          'Guests cannot kick or revoke another controller',
        );
      }
      await this.ctx.sessionCoordinator.leaveSession(sessionId, actor.claims.controllerId);
    } else if (body?.controllerId) {
      const session = await this.ctx.sessionRepo.findSessionById(sessionId);
      if (!session || (session.hostUserId !== actor.claims.sub && actor.claims.role !== 'admin')) {
        throw new DomainAuthError(
          403,
          'FORBIDDEN_HOST_OR_ADMIN',
          'Only the room host or an administrator can revoke room controllers',
        );
      }
      await this.ctx.sessionCoordinator.leaveSession(sessionId, body.controllerId);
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
    await this.requireHostOrAdmin(req, sessionId);
    return this.ctx.sessionCoordinator.recordHostHeartbeat(sessionId, body?.fenceToken);
  }

  @Post('sessions/:id/queue')
  async enqueue(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const actor = await requireUserOrBoundGuest(this.ctx, req, sessionId);
    if (actor.kind === 'guest' && actor.controller.clientType === 'display') {
      throw new DomainAuthError(
        403,
        'FORBIDDEN_DISPLAY_READONLY',
        'Display controllers are read-only and cannot add songs to the queue',
      );
    }
    const domainActor = toDomainQueueActor(actor);

    if (typeof body?.songId === 'number' || typeof body?.songId === 'string') {
      const input = EnqueueSongRequestSchema.parse({
        ...body,
        songId: Number(body.songId),
      });
      const state = await this.ctx.sessionCoordinator.enqueueSong({
        sessionId,
        input,
        actor: domainActor,
        singerName: actor.kind === 'user' ? (input.singerName ?? actor.claims.username) : null,
      });
      await this.ctx.onSessionStateChanged?.(sessionId);
      return { state };
    }

    // Download & queue on-demand flow: authorize active room + actor before creating jobs
    const dlReq = EnqueueDownloadRequestSchema.parse(body);
    await this.ctx.sessionCoordinator.assertCanMutateQueue(sessionId, domainActor);

    const libs = await this.ctx.catalogRepo.listLibraries();
    const defaultLibraryId = dlReq.libraryId ?? libs[0]?.id ?? 1;

    const { job, tracks } = await this.ctx.pipelineService.createDownloadJob({
      userId: actor.kind === 'user' ? actor.claims.sub : null,
      admissionKey: actor.kind === 'user'
        ? `user:${actor.claims.sub}`
        : `guest:${sessionId}:${actor.claims.controllerId}`,
      defaultLibraryId,
      deferQueueDispatch: true,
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

    let state;
    try {
      const res = await this.ctx.sessionCoordinator.enqueueDownloadPlaceholder({
        sessionId,
        input: dlReq,
        downloadJobId: job.id,
        actor: domainActor,
        singerName: actor.kind === 'user' ? (dlReq.singerName ?? actor.claims.username) : null,
      });
      state = res.state;
    } catch (err) {
      await this.ctx.pipelineService.abortUnqueuedDownloadJob(job.id).catch(() => {});
      throw err;
    }

    const dispatchResult = await this.ctx.pipelineService.dispatchDownloadTracks(tracks);
    if (dispatchResult.failedTracks.length > 0) {
      this.ctx.logger.warn(
        { sessionId, downloadJobId: job.id, failedTracks: dispatchResult.failedTracks },
        'Initial BullMQ dispatch failed after DB commit; outbox/worker recovery will dispatch pending tracks',
      );
    }
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state, downloadJobId: job.id };
  }

  @Delete('sessions/:id/queue/:itemId')
  async removeQueueItem(
    @Req() req: Request,
    @Param('id') sessionId: string,
    @Param('itemId', ParseIntPipe) itemId: number,
    @Body() body?: unknown,
  ) {
    const actor = await requireUserOrBoundGuest(this.ctx, req, sessionId);
    if (actor.kind === 'guest' && actor.controller.clientType === 'display') {
      throw new DomainAuthError(
        403,
        'FORBIDDEN_DISPLAY_READONLY',
        'Display controllers are read-only and cannot remove items from the queue',
      );
    }
    const parsedBody = z
      .object({ fenceToken: z.number().int().nonnegative().optional() })
      .optional()
      .parse(body ?? undefined);
    const state = await this.ctx.sessionCoordinator.removeQueueItem({
      sessionId,
      itemId,
      actor: toDomainQueueActor(actor),
      expectedFenceToken: parsedBody?.fenceToken,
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
    const actor = await requireUserOrBoundGuest(this.ctx, req, sessionId);
    if (actor.kind === 'guest') {
      throw new DomainAuthError(
        403,
        actor.controller.clientType === 'display'
          ? 'FORBIDDEN_DISPLAY_READONLY'
          : 'FORBIDDEN_HOST_OR_ADMIN',
        'Only the room host or an administrator can reorder the queue',
      );
    }
    const input = ReorderQueueRequestSchema.parse(body);
    const state = await this.ctx.sessionCoordinator.reorderQueue(
      sessionId,
      input.orderedItemIds,
      toDomainQueueActor(actor),
      input.fenceToken,
    );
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
    const session = await this.ctx.sessionRepo.findSessionById(sessionId);
    if (!session) {
      throw new DomainAuthError(404, 'SESSION_NOT_FOUND', `Session ${sessionId} not found`);
    }
    if (session.hostUserId !== actor.claims.sub && actor.claims.role !== 'admin') {
      throw new DomainAuthError(
        403,
        'FORBIDDEN_HOST_OR_ADMIN',
        'Only the room host or an administrator can control room playback',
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
  async play(@Req() req: Request, @Param('id') sessionId: string, @Body() body?: unknown) {
    await this.requireHostOrAdmin(req, sessionId);
    const parsed = z
      .object({ fenceToken: z.number().int().nonnegative().optional() })
      .optional()
      .parse(body ?? undefined);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: { command: 'PLAY', fenceToken: parsed?.fenceToken },
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/pause')
  @HttpCode(200)
  async pause(@Req() req: Request, @Param('id') sessionId: string, @Body() body?: unknown) {
    await this.requireHostOrAdmin(req, sessionId);
    const parsed = z
      .object({ fenceToken: z.number().int().nonnegative().optional() })
      .optional()
      .parse(body ?? undefined);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: { command: 'PAUSE', fenceToken: parsed?.fenceToken },
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/skip')
  @HttpCode(200)
  async skip(@Req() req: Request, @Param('id') sessionId: string, @Body() body?: unknown) {
    await this.requireHostOrAdmin(req, sessionId);
    const parsed = z
      .object({ fenceToken: z.number().int().nonnegative().optional() })
      .optional()
      .parse(body ?? undefined);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: { command: 'SKIP', fenceToken: parsed?.fenceToken },
      actorRole: 'host_remote',
    });
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/restart')
  @HttpCode(200)
  async restart(@Req() req: Request, @Param('id') sessionId: string, @Body() body?: unknown) {
    await this.requireHostOrAdmin(req, sessionId);
    const parsed = z
      .object({ fenceToken: z.number().int().nonnegative().optional() })
      .optional()
      .parse(body ?? undefined);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: { command: 'RESTART', fenceToken: parsed?.fenceToken },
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
    await this.requireHostOrAdmin(req, sessionId);
    const parsed = z
      .object({
        variant: z.enum(['original', 'instrumental']).default('instrumental'),
        positionSeconds: z.number().min(0).optional(),
        playing: z.boolean().optional(),
        fenceToken: z.number().int().nonnegative().optional(),
      })
      .parse(body);
    const state = await this.ctx.sessionCoordinator.applyPlaybackCommand({
      sessionId,
      command: {
        command: 'SET_VARIANT',
        variant: parsed.variant,
        positionSeconds: parsed.positionSeconds,
        playing: parsed.playing,
        fenceToken: parsed.fenceToken,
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
    @Body() body: { settings?: Record<string, unknown>; fenceToken?: number },
  ) {
    await this.requireHostOrAdmin(req, sessionId);
    if (!body?.settings || typeof body.settings !== 'object') {
      throw new BadRequestException('settings object required');
    }
    const fenceToken =
      body.fenceToken !== undefined
        ? z.number().int().nonnegative().parse(body.fenceToken)
        : undefined;
    const state = await this.ctx.sessionCoordinator.updateLyricsSettings(
      sessionId,
      body.settings,
      fenceToken,
    );
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { state };
  }

  @Post('sessions/:id/close')
  @HttpCode(200)
  async closeSession(@Req() req: Request, @Param('id') sessionId: string, @Body() body?: unknown) {
    const user = await this.requireHostOrAdmin(req, sessionId);
    const parsed = z
      .object({ fenceToken: z.number().int().nonnegative().optional() })
      .optional()
      .parse(body ?? undefined);
    const closed = await this.ctx.sessionCoordinator.closeSession(
      sessionId,
      user.sub,
      user.role,
      parsed?.fenceToken,
    );
    await this.ctx.onSessionStateChanged?.(sessionId);
    return { session: closed };
  }
}
