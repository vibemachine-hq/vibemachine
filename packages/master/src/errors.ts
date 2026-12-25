import type { IncomingMessage } from 'node:http';
import type { FastifyError, FastifyInstance } from 'fastify';
import { ConfigValidationError, errorBody, type ErrorCode } from '@vibem/shared';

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

/** Optimistic concurrency (SPEC §17.1). */
/** `409 version_conflict` unless `current.version` is one of `expected` (undefined = no precondition). */
export function checkVersion<T extends { version: number }>(current: T, expected: number[] | undefined): T {
  if (expected !== undefined && !expected.includes(current.version)) {
    throw versionConflict(current, expected);
  }
  return current;
}

export function versionConflict(current: { version: number }, expected: number[]): HttpError {
  return new HttpError(
    409,
    'version_conflict',
    `stale version: expected ${expected.join(' or ')}, current is ${current.version}`,
    { current },
  );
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

/**
 * The answer to an address the router refuses before any route, hook or error handler (Fastify `frameworkErrors`,
 * VM-2566): the API error format, without the address (it may carry a token).
 */
export function routerErrorBody(err: FastifyError): { status: number; body: ReturnType<typeof errorBody> } {
  const status = err.statusCode ?? 500;
  if (status >= 500) return { status, body: errorBody('internal', 'internal server error') };
  const message = err.code === 'FST_ERR_BAD_URL' ? 'malformed address' : 'the address is too long';
  return { status, body: errorBody(codeForStatus(status), message) };
}

/**
 * Whether `err` only says that the client went away in the middle of its body (VM-2992: a removed upload, a closed page).
 * It is the body stream's own error, so a fault of the master while the client leaves is still one.
 */
function clientAborted(raw: IncomingMessage, err: Error): boolean {
  if (raw.complete || !raw.destroyed) return false;
  return err === raw.errored || (err as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE';
}

/** Installs the error and not-found handlers so every failure uses the API error format. */
export function installErrorHandlers(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | HttpError | Error, request, reply) => {
    if (err instanceof HttpError) {
      const current = (err.details as { current?: { version?: unknown } } | undefined)?.current;
      if (err.code === 'version_conflict' && Number.isInteger(current?.version)) {
        reply.header('etag', `"${String(current?.version)}"`);
      }
      const retry = (err.details as { retry_after_s?: unknown } | undefined)?.retry_after_s;
      if (err.statusCode === 429 && typeof retry === 'number') reply.header('retry-after', String(retry));
      return reply.status(err.statusCode).send(errorBody(err.code, err.message, err.details));
    }
    // A stored config that no longer validates (e.g. found while starting a session) is the owner's to fix, not a
    // server fault: 409 naming the layer and the issues (task 429).
    if (err instanceof ConfigValidationError) {
      return reply
        .status(409)
        .send(errorBody('conflict', err.message, { reason: 'config_invalid', layer: err.layer, errors: err.errors }));
    }
    const fe = err as FastifyError;
    if (fe.validation) {
      return reply.status(400).send(errorBody('validation_failed', fe.message, fe.validation));
    }
    const status = typeof fe.statusCode === 'number' && fe.statusCode >= 400 ? fe.statusCode : 500;
    if (status >= 500 && clientAborted(request.raw, err)) {
      request.log.info({ reason: err.message }, 'the client closed the request');
      return reply.status(400).send(errorBody('bad_request', 'the client closed the request'));
    }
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
