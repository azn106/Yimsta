import {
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
  Patch,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  CreateUserRequestSchema,
  LoginRequestSchema,
  SetupRequestSchema,
  UpdateUserRequestSchema,
} from '@yimsta/contracts';
import { requireAdmin, requireUser } from '../runtime/auth-guards.js';
import { YIMSTA_CONTEXT, type YimstaContext } from '../runtime/yimsta-context.js';

function setAuthCookie(res: Response, req: Request, ctx: YimstaContext, token: string): void {
  const isSecure =
    ctx.config.cookieSecure === 'true' ||
    (ctx.config.cookieSecure === 'auto' &&
      (req.secure || req.headers['x-forwarded-proto'] === 'https'));

  const cookieOptions: {
    httpOnly: boolean;
    sameSite: 'lax' | 'strict' | 'none';
    secure: boolean;
    maxAge: number;
    path: string;
    partitioned?: boolean;
  } = {
    httpOnly: true,
    sameSite: ctx.config.previewMode ? 'none' : 'lax',
    secure: isSecure || ctx.config.previewMode,
    maxAge: ctx.config.jwtTtlSeconds * 1000,
    path: '/',
  };

  if (ctx.config.previewMode) {
    cookieOptions.partitioned = true;
  }

  res.cookie('yimsta_token', token, cookieOptions);
}

@Controller('api')
export class AuthController {
  constructor(@Inject(YIMSTA_CONTEXT) private readonly ctx: YimstaContext) {}

  @Get('setup/status')
  async setupStatus() {
    const completed = await this.ctx.authService.isSetupCompleted();
    return {
      setupCompleted: completed,
      needsSetup: !completed,
    };
  }

  @Post('setup')
  async completeSetup(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ) {
    const limit = this.ctx.rateLimiter.consume(`setup:${req.ip ?? 'local'}`);
    if (!limit.allowed) {
      throw new HttpException(
        { error: 'Too many setup attempts', code: 'RATE_LIMITED' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const input = SetupRequestSchema.parse(body);
    let createdLibraryId = 0;

    const result = await this.ctx.authService.completeSetup(input, async (name, libPath) => {
      const lib = await this.ctx.catalogRepo.createLibrary(name, libPath);
      createdLibraryId = lib.id;
    });

    if (createdLibraryId > 0) {
      await this.ctx.catalogService.scanLibrary(createdLibraryId).catch(() => {});
    }

    setAuthCookie(res, req, this.ctx, result.token);
    return {
      user: result.user,
      libraryId: createdLibraryId,
    };
  }

  @Post('auth/login')
  @HttpCode(200)
  async login(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ) {
    const limit = this.ctx.rateLimiter.consume(`login:${req.ip ?? 'local'}`);
    if (!limit.allowed) {
      throw new HttpException(
        { error: 'Too many login attempts', code: 'RATE_LIMITED' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const input = LoginRequestSchema.parse(body);
    const result = await this.ctx.authService.login(input.username, input.password);
    setAuthCookie(res, req, this.ctx, result.token);
    return { user: result.user };
  }

  @Post('auth/logout')
  @HttpCode(200)
  async logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie('yimsta_token', { path: '/' });
    return { ok: true };
  }

  @Get('auth/me')
  async me(@Req() req: Request) {
    const claims = await requireUser(this.ctx, req);
    const user = await this.ctx.usersRepo.findById(claims.sub);
    if (!user) {
      throw new HttpException({ error: 'User not found', code: 'UNAUTHORIZED' }, 401);
    }
    return { user: this.ctx.authService.toSummary(user) };
  }

  @Get('users')
  async listUsers(@Req() req: Request) {
    await requireAdmin(this.ctx, req);
    return { users: await this.ctx.authService.listUsers() };
  }

  @Post('users')
  async createUser(@Req() req: Request, @Body() body: unknown) {
    await requireAdmin(this.ctx, req);
    const input = CreateUserRequestSchema.parse(body);
    return { user: await this.ctx.authService.createUser(input) };
  }

  @Patch('users/:id')
  async updateUser(
    @Req() req: Request,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
  ) {
    await requireAdmin(this.ctx, req);
    const input = UpdateUserRequestSchema.parse(body);
    return { user: await this.ctx.authService.updateUser(id, input) };
  }

  @Delete('users/:id')
  async deleteUser(@Req() req: Request, @Param('id', ParseIntPipe) id: number) {
    const acting = await requireAdmin(this.ctx, req);
    await this.ctx.authService.deleteUser(id, acting.sub);
    return { ok: true };
  }
}
