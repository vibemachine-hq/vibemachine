import cookie from '@fastify/cookie';
import { AuthPasswordBody, type AuthMe, type OkResponse } from '@vibem/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SessionRecord } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { AuthService, NewSession } from './service.js';

export const SESSION_COOKIE = 'vibem_session';

/** The authenticated caller of a request. Task 12 adds API tokens. */
export type Principal =
  | { via: 'session'; scope: 'owner'; session: SessionRecord }
  /** Client in a trusted network (SPEC §12): owner without password or cookie. */
  | { via: 'trusted'; scope: 'owner' };

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth hook; null for anonymous requests. */
    principal: Principal | null;
  }
}

/**
 * Registers cookie parsing, the principal hook and `/auth/*` routes (SPEC §12) on the API scope. Call it inside the
 * `/api/v1` plugin so the hook covers every API route.
 */
export async function registerAuth(api: FastifyInstance, auth: AuthService): Promise<void> {
  await api.register(cookie);
  api.decorateRequest('principal', null);

  api.addHook('onRequest', async (request) => {
    // An explicit session wins (so logout/expiry are visible), then the trusted-network check on the client IP
    // (`request.ip` honours X-Forwarded-For only from trusted proxies).
    const session = auth.resolveSession(request.cookies[SESSION_COOKIE]);
    if (session) request.principal = { via: 'session', scope: 'owner', session };
    else if (auth.isTrusted(request.ip)) request.principal = { via: 'trusted', scope: 'owner' };
    else request.principal = null;
  });

  const me = (principal: Principal | null): AuthMe => ({
    setup_required: auth.setupRequired(),
    authenticated: principal !== null,
    via: principal?.via ?? null,
    scope: principal?.scope ?? null,
    expires_at: principal?.via === 'session' ? principal.session.expires_at : null,
  });

  const startSession = (request: FastifyRequest, reply: FastifyReply, { secret, session }: NewSession): AuthMe => {
    reply.setCookie(SESSION_COOKIE, secret, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: request.protocol === 'https',
      maxAge: Math.floor(auth.sessionTtlMs / 1000),
    });
    request.principal = { via: 'session', scope: 'owner', session };
    return me(request.principal);
  };

  api.get('/auth/me', async (request): Promise<AuthMe> => me(request.principal));

  api.post('/auth/setup', async (request, reply): Promise<AuthMe> => {
    const { password } = parseBody(request.body);
    const result = startSession(request, reply, await auth.setup(password, client(request)));
    reply.status(201);
    return result;
  });

  api.post('/auth/login', async (request, reply): Promise<AuthMe> => {
    const { password } = parseBody(request.body);
    try {
      return startSession(request, reply, await auth.login(password, client(request)));
    } catch (err) {
      const retry = (err as HttpError).details as { retry_after_s?: number } | undefined;
      if (err instanceof HttpError && err.statusCode === 429 && retry?.retry_after_s) {
        reply.header('retry-after', String(retry.retry_after_s));
      }
      throw err;
    }
  });

  api.post('/auth/logout', async (request, reply): Promise<OkResponse> => {
    auth.logout(request.cookies[SESSION_COOKIE]);
    request.principal = auth.isTrusted(request.ip) ? { via: 'trusted', scope: 'owner' } : null;
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
}

function client(request: FastifyRequest) {
  return { ip: request.ip, userAgent: request.headers['user-agent'] };
}

function parseBody(body: unknown) {
  const res = AuthPasswordBody.safeParse(body ?? {});
  if (!res.success) {
    // Never echo the input: it is a password.
    const issues = res.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));
    throw new HttpError(400, 'validation_failed', 'invalid request body', issues);
  }
  return res.data;
}
