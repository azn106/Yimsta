import {
  Body,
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
  ResolveQuerySchema,
} from '@yimsta/contracts';
import { extractGuestToken, requireAdmin, requireUser, tryOptionalUser } from '../runtime/auth-guards.js';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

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
    return { jobs: await this.ctx.pipelineRepo.listDownloadJobs() };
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

  @Delete('downloader/jobs/:id')
  async cancelJob(@Req() req: Request, @Param('id') id: string) {
    await requireUser(this.ctx, req);
    const ok = await this.ctx.pipelineRepo.cancelDownloadJob(id);
    if (!ok) throw new NotFoundException(`Download job ${id} not found`);
    return { ok: true };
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

  @Get('songs/:id/replacement-jobs')
  async listReplacementJobs(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    await requireAdmin(this.ctx, req);
    return { jobs: await this.ctx.pipelineRepo.listReplacementJobs(id) };
  }
}
