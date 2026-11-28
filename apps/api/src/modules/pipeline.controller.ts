import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  CreateDownloadJobSchema,
  ReplaceAudioRequestSchema,
  ReplaceInstrumentalRequestSchema,
  ResolveQuerySchema,
} from '@yimsta/contracts';
import { extractGuestToken, requireAdmin, requireUser, tryOptionalUser } from '../runtime/auth-guards.js';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';
import { removeQueuedPipelineJobs } from './pipeline-queue-cleanup.js';

@Controller('api')
export class PipelineController {
  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {}

  @Post('downloader/resolve')
  async resolve(@Req() req: Request, @Body() body: unknown) {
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

    const limit = this.ctx.rateLimiter.consume(`resolve:${req.ip ?? 'local'}`);
    if (!limit.allowed) {
      throw new HttpException(
        { error: 'Resolve rate limit exceeded', code: 'RATE_LIMITED' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const input = ResolveQuerySchema.parse(body);
    const tracks = await this.ctx.pipelineService.resolve(input.query, input.limit, input.offset);
    return { tracks };
  }

  @Get('downloader/jobs')
  async listJobs(@Req() req: Request) {
    await requireUser(this.ctx, req);
    const entries = await this.ctx.pipelineRepo.listDownloadJobs();
    const jobs = entries.map((entry) => {
      const done = entry.job.completedTracks + entry.job.failedTracks;
      const total = entry.job.totalTracks;
      const mappedStatus =
        entry.job.status === 'ready' ? 'completed' : entry.job.status;
      const progress =
        total > 0
          ? Math.min(100, Math.round((done / total) * 100))
          : mappedStatus === 'completed'
            ? 100
            : 0;
      return {
        id: entry.job.id,
        query: entry.job.sourceUrlOrQuery,
        status: mappedStatus,
        progress,
        errorMessage: entry.job.error,
        createdAt:
          entry.job.createdAt instanceof Date
            ? entry.job.createdAt.toISOString()
            : String(entry.job.createdAt),
        job: entry.job,
        tracks: entry.tracks,
      };
    });
    return { jobs };
  }

  @Post('downloader/jobs')
  async createJob(@Req() req: Request, @Body() body: unknown) {
    const user = await requireUser(this.ctx, req);
    const input = CreateDownloadJobSchema.parse(body);
    const libs = await this.ctx.catalogRepo.listLibraries();
    const defaultLibraryId = libs[0]?.id ?? 1;
    const result = await this.ctx.pipelineService.createDownloadJob({
      userId: user.sub,
      defaultLibraryId,
      request: input,
    });
    return result;
  }

  @Delete('downloader/jobs/history')
  async clearDownloadHistory(@Req() req: Request) {
    await requireUser(this.ctx, req);
    const deletedJobs = await this.ctx.pipelineRepo.clearTerminalDownloadHistory();
    return { ok: true, deletedJobs };
  }

  @Delete('downloader/jobs/:id')
  async cancelJob(@Req() req: Request, @Param('id') id: string) {
    await requireUser(this.ctx, req);
    const ok = await this.ctx.pipelineRepo.cancelDownloadJob(id);
    if (!ok) {
      const existing = await this.ctx.pipelineRepo.findDownloadJob(id);
      if (existing) {
        throw new ConflictException(`Download job ${id} is already ${existing.job.status}`);
      }
      throw new NotFoundException(`Download job ${id} not found`);
    }
    const updated = await this.ctx.pipelineRepo.findDownloadJob(id);
    await removeQueuedPipelineJobs(this.ctx, updated?.tracks.map((track) => track.id) ?? []);
    const status = updated?.job.status ?? 'cancelling';
    return {
      ok: true,
      status,
      cancellationRequested: true,
      cancelled: status === 'cancelled',
    };
  }

  @Post('songs/:id/replace-audio')
  async replaceAudio(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
  ) {
    await requireAdmin(this.ctx, req);
    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song) throw new NotFoundException(`Song ${id} not found`);
    const input = ReplaceAudioRequestSchema.parse(body);
    const job = await this.ctx.pipelineService.scheduleReplacement(id, input);
    return { job };
  }

  @Post('songs/:id/replace-instrumental')
  async replaceInstrumental(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
  ) {
    await requireAdmin(this.ctx, req);
    const song = await this.ctx.catalogRepo.findSongById(id);
    if (!song) throw new NotFoundException(`Song ${id} not found`);
    const input = ReplaceInstrumentalRequestSchema.parse(body ?? {});
    const job = await this.ctx.pipelineService.scheduleInstrumentalReplacement(id, input);
    return { job };
  }

  @Get('songs/:id/replacement-jobs')
  async listReplacementJobs(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    await requireAdmin(this.ctx, req);
    return { jobs: await this.ctx.pipelineRepo.listReplacementJobs(id) };
  }

  @Get('replacement-jobs/:jobId')
  async getReplacementJob(@Req() req: Request, @Param('jobId') jobId: string) {
    await requireAdmin(this.ctx, req);
    const job = await this.ctx.pipelineRepo.findReplacementJob(jobId);
    if (!job) throw new NotFoundException(`Replacement job ${jobId} not found`);
    return { job };
  }

  @Delete('songs/:id/replacement-jobs/:jobId')
  async cancelSongReplacementJob(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Param('jobId') jobId: string,
  ) {
    await requireAdmin(this.ctx, req);
    const ok = await this.ctx.pipelineService.cancelReplacement(jobId, id);
    if (!ok) {
      const existing = await this.ctx.pipelineRepo.findReplacementJob(jobId);
      if (existing && existing.songId === id) {
        throw new ConflictException(`Replacement job ${jobId} is already ${existing.status}`);
      }
      throw new NotFoundException(`Active replacement job ${jobId} for song ${id} not found`);
    }
    const updated = await this.ctx.pipelineRepo.findReplacementJob(jobId);
    await removeQueuedPipelineJobs(this.ctx, [jobId]);
    const status = updated?.status ?? 'cancelling';
    return {
      ok: true,
      status,
      cancellationRequested: true,
      cancelled: status === 'cancelled',
    };
  }

  @Delete('replacement-jobs/:jobId')
  async cancelReplacementJob(@Req() req: Request, @Param('jobId') jobId: string) {
    await requireAdmin(this.ctx, req);
    const ok = await this.ctx.pipelineService.cancelReplacement(jobId);
    if (!ok) {
      const existing = await this.ctx.pipelineRepo.findReplacementJob(jobId);
      if (existing) {
        throw new ConflictException(`Replacement job ${jobId} is already ${existing.status}`);
      }
      throw new NotFoundException(`Active replacement job ${jobId} not found`);
    }
    const updated = await this.ctx.pipelineRepo.findReplacementJob(jobId);
    await removeQueuedPipelineJobs(this.ctx, [jobId]);
    const status = updated?.status ?? 'cancelling';
    return {
      ok: true,
      status,
      cancellationRequested: true,
      cancelled: status === 'cancelled',
    };
  }
}
