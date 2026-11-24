import type { FastifyError, FastifyInstance } from 'fastify';

/** Body of every error response (API.md "Error format"). */
export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** An error that maps to an HTTP response with the API error format. */
export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }

  static badRequest(message: string, details?: unknown): HttpError {
    return new HttpError(400, 'bad_request', message, details);
  }
  static notFound(message = 'not found'): HttpError {
    return new HttpError(404, 'not_found', message);
  }
  static conflict(message: string, details?: unknown): HttpError {
    return new HttpError(409, 'conflict', message, details);
  }
}

export function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return details === undefined ? { error: { code, message } } : { error: { code, message, details } };
}

/** Installs the error and not-found handlers so every failure uses the API error format. */
export function installErrorHandlers(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | HttpError | Error, request, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send(errorBody(err.code, err.message, err.details));
    }
    const fe = err as FastifyError;
    if (fe.validation) {
      return reply.status(400).send(errorBody('validation_error', fe.message, fe.validation));
    }
    const status = typeof fe.statusCode === 'number' && fe.statusCode >= 400 ? fe.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err }, 'unhandled error');
      return reply.status(status).send(errorBody('internal_error', 'internal server error'));
    }
    const code = fe.code ? fe.code.replace(/^FST_(ERR_)?/, '').toLowerCase() : 'bad_request';
    return reply.status(status).send(errorBody(code, fe.message));
  });

  app.setNotFoundHandler((request, reply) => {
    // The query is never echoed back: it may carry tokens (e.g. WebSocket or download links).
    const path = request.url.split('?', 1)[0] ?? '';
    reply.status(404).send(errorBody('not_found', `route ${request.method} ${path} not found`));
  });
}
