import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { ZodError } from 'zod';
import { CoordinationUnavailableError } from '@yimsta/db';
import {
  DomainAuthError,
  MediaPathPolicyError,
  PipelineValidationError,
  RoomCoordinationError,
  SessionDomainError,
} from '@yimsta/domain';

@Catch()
export class YimstaExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();

    if (exception instanceof DomainAuthError) {
      res.status(exception.statusCode).json({
        error: exception.message,
        code: exception.code,
      });
      return;
    }

    if (exception instanceof MediaPathPolicyError) {
      res.status(exception.statusCode).json({
        error: exception.message,
        code: exception.code,
      });
      return;
    }

    if (exception instanceof SessionDomainError) {
      res.status(exception.statusCode).json({
        error: exception.message,
        code: exception.code,
      });
      return;
    }

    if (exception instanceof RoomCoordinationError) {
      res.status(exception.statusCode).json({
        error: exception.message,
        code: exception.code,
        state: exception.state,
      });
      return;
    }

    if (exception instanceof PipelineValidationError) {
      res.status(exception.statusCode).json({
        error: exception.message,
        code: exception.code,
      });
      return;
    }

    if (exception instanceof CoordinationUnavailableError) {
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        error: exception.message,
        code: 'COORDINATION_UNAVAILABLE',
      });
      return;
    }

    if (exception instanceof ZodError) {
      res.status(HttpStatus.BAD_REQUEST).json({
        error: 'Request validation failed',
        code: 'VALIDATION_ERROR',
        details: exception.flatten(),
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        res.status(status).json({ error: body, code: 'HTTP_ERROR' });
      } else {
        res.status(status).json(body);
      }
      return;
    }

    const message = exception instanceof Error ? exception.message : 'Internal server error';
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      error: message,
      code: 'INTERNAL_SERVER_ERROR',
    });
  }
}
