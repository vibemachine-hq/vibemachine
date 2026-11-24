import type { FastifyError, FastifyInstance } from 'fastify';
import { errorBody, type ErrorCode } from '@vibem/shared';

export { errorBody };

/** An error that maps to an HTTP response with the API error format. */
export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: ErrorCode,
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

/** Maps an HTTP status of a framework error to a shared error code (shared ERROR_CODES). */
function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 429:
      return 'rate_limited';
    case 503:
      return 'unavailable';
    default:
      return status >= 500 ? 'internal' : 'bad_request';
  }
}

/** Installs the error and not-found handlers so every failure uses the API error format. */
export function installErrorHandlers(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | HttpError | Error, request, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send(errorBody(err.code, err.message, err.details));
    }
    const fe = err as FastifyError;
    if (fe.validation) {
      return reply.status(400).send(errorBody('validation_failed', fe.message, fe.validation));
    }
    const status = typeof fe.statusCode === 'number' && fe.statusCode >= 400 ? fe.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err }, 'unhandled error');
      return reply.status(status).send(errorBody('internal', 'internal server error'));
    }
    // Framework codes (e.g. FST_ERR_CTP_INVALID_JSON_BODY) go to details; `code` stays a shared ERROR_CODES value.
    const details = fe.code ? { reason: fe.code.replace(/^FST_(ERR_)?/, '').toLowerCase() } : undefined;
    return reply.status(status).send(errorBody(codeForStatus(status), fe.message, details));
  });

  app.setNotFoundHandler((request, reply) => {
    // The URL is never echoed back: path segments and (encoded) queries may carry tokens.
    reply.status(404).send(errorBody('not_found', `no route for ${request.method} request`));
  });
}
