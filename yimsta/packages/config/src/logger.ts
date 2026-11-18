import pino, { Logger, LoggerOptions } from 'pino';

export interface CreateLoggerOptions {
  service: string;
  level?: string;
  pretty?: boolean;
}

export type YimstaLogger = Logger;

const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|ticket|guestJwt|guestToken|password|secret)=)([^&#\s]+)/gi;

export function redactSensitiveUrl(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value.replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]');
}

export function createLogger(options: CreateLoggerOptions): YimstaLogger {
  const pinoOptions: LoggerOptions = {
    name: options.service,
    level: options.level ?? process.env.LOG_LEVEL ?? 'info',
    base: {
      service: options.service,
    },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-guest-token"]',
        'req.headers.cookie',
        'password',
        'passwordHash',
        'token',
        'ticket',
        'guestJwt',
        'guestToken',
        'jwtSecret',
        'guestJwtSecret',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      req(req: Record<string, unknown>) {
        if (!req || typeof req !== 'object') return req;
        return {
          ...req,
          url: redactSensitiveUrl(req.url),
          originalUrl: redactSensitiveUrl(req.originalUrl),
        };
      },
    },
    formatters: {
      log(obj) {
        const cloned: Record<string, unknown> = { ...obj };
        if (typeof cloned.url === 'string') cloned.url = redactSensitiveUrl(cloned.url);
        if (typeof cloned.originalUrl === 'string') {
          cloned.originalUrl = redactSensitiveUrl(cloned.originalUrl);
        }
        return cloned;
      },
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  return pino(pinoOptions);
}
