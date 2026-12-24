import cookie from '@fastify/cookie';
import type { ZodType } from 'zod';
import {
  AuthChangePasswordBody,
  AuthPasswordBody,
  AuthSetupBody,
  AuthSetupGitTest,
  type GitProviderInfo,
  type SetupGitChoice,
  type AuthMe,
  type AuthPasswordChanged,
  type AuthSetupInfo,
  type AuthSessionList,
  type AuthSessionsSignedOut,
  type OkResponse,
  type RouteDef,
  routes,
} from '@vibem/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ApiToken } from '@vibem/shared';
import type { SessionRecord } from '../db/index.js';
import { actorOf } from '../api/actor.js';
import { refuseIfMatch } from '../api/register.js';
import { HttpError } from '../errors.js';
import { BrowserGuard } from './browser.js';
import type { AuthService, NewSession } from './service.js';
import type { Grant, TokenService } from './tokens.js';

export const SESSION_COOKIE = 'vibem_session';

const OWNER: Grant = { kind: 'owner' };

/** No sign-in write has a version: `If-Match` is refused like on the registered routes (VM-2948). */
const unversioned = (route: RouteDef) => ({
  preHandler: async (request: FastifyRequest) => refuseIfMatch(route, request),
});

/** The authenticated caller of a request. `grant` is what it may do (see `authorize`). */
export type Principal =
  | { via: 'session'; scope: 'owner'; grant: Grant; session: SessionRecord }
  /** Client in a trusted network (SPEC §12): owner without password or cookie. */
  | { via: 'trusted'; scope: 'owner'; grant: Grant }
  /** `Authorization: Bearer <secret>` API token. */
  | { via: 'token'; scope: string; grant: Grant; token: ApiToken };

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth hook; null for anonymous requests. */
    principal: Principal | null;
    /** A bearer token was sent but is unknown, expired or dead (the request is then anonymous). */
    invalidToken: boolean;
  }
}

/** The secret of an `Authorization: Bearer …` header, if any. */
export function bearerSecret(header: string | undefined): string | undefined {
  const m = header ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null;
  return m?.[1];
}

/**
 * Registers cookie parsing, the principal hook and `/auth/*` routes (SPEC §12) on the API scope. Call it inside the
 * `/api/v1` plugin so the hook covers every API route.
 */
export async function registerAuth(
  api: FastifyInstance,
  auth: AuthService,
  tokens?: TokenService,
  browser: BrowserGuard = new BrowserGuard(),
  /**
   * The tool preinstall choice of the setup (task 266): `resolve` validates it before the password is set (400 on an
   * unknown tool), `apply` stores it after a successful setup.
   */
  setupTools?: {
    resolve(choice: string | readonly string[] | undefined): string[];
    apply(list: string[]): void;
    /** Stores the first-run defaults after a successful setup (VM-1658): time zone, UI address, scheduler. */
    defaults?(d: { timezone?: string; ui_url?: string; scheduler?: 'on' | 'off' }): void;
    /** `GET /auth/setup` data for the wizard (task 379). */
    info?(): AuthSetupInfo;
    /**
     * The wizard's git provider choice (task VM-44): `validate` refuses one this master cannot apply (before the
     * password is set), `test` checks a Gitea instance before setup, `apply` makes the choice the default afterwards.
     */
    git?: {
      validate(choice: SetupGitChoice): void;
      test(choice: SetupGitChoice): Promise<GitProviderInfo>;
      apply(choice: SetupGitChoice): void;
    };
  },
): Promise<void> {
  await api.register(cookie);
  api.decorateRequest('principal', null);
  api.decorateRequest('invalidToken', false);

  // Max-Age follows the session's server-side expiry (48 h sliding, capped at 30 days after login).
  const setSessionCookie = (request: FastifyRequest, reply: FastifyReply, secret: string, expiresAt: string) =>
    reply.setCookie(SESSION_COOKIE, secret, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: request.protocol === 'https',
      maxAge: auth.secondsUntil(expiresAt),
    });

  // Trusted-network owner access only for requests addressed to the master itself (DNS rebinding, task 122).
  const trustedOwner = (request: FastifyRequest): boolean =>
    auth.isTrusted(request.ip) && browser.isKnownHost(request.host);

  api.addHook('onRequest', async (request, reply) => {
    // Answer links (ntfy buttons, task 464) authenticate by their signed one-time token, never by a cookie, bearer
    // token or the trusted network: they stay anonymous, so a foreign Origin (the ntfy web app) is harmless there.
    if (isAnswerLink(request)) {
      request.principal = null;
      reply.header('access-control-allow-origin', '*');
      return;
    }
    // The master's own replay of a call the owner approved (task VM-1035): a one-time nonce only the master issued, in
    // memory; it acts as the original caller. Anything else carrying the header is anonymous.
    const replay = request.headers['x-vibem-replay'];
    if (replay !== undefined) {
      const principal = request.server.confirmations?.takeReplay(replay);
      request.principal = principal ?? null;
      request.invalidToken = !principal;
      return;
    }
    // A bearer token wins and is never widened: a run/controller token from a trusted network stays scoped, and an
    // invalid token leaves the request anonymous. Then an explicit session (so logout/expiry are visible), then the
    // trusted-network check on the client IP (`request.ip` honours X-Forwarded-For only from trusted proxies).
    const bearer = bearerSecret(request.headers.authorization);
    if (bearer !== undefined) {
      const found = tokens?.resolve(bearer);
      request.principal = found
        ? { via: 'token', scope: found.token.scope, grant: found.grant, token: found.token }
        : null;
      request.invalidToken = !found;
      return;
    }
    // Without a bearer token the request may come from a browser: a foreign Origin must not ride on the owner's
    // cookie or trusted network (CSRF, cross-site WebSocket hijacking — WebSockets are not covered by CORS; task 121).
    if (!browser.isAllowedOrigin(request.headers.origin, request.host, request.protocol)) {
      throw new HttpError(403, 'forbidden', 'cross-origin request rejected');
    }
    const secret = request.cookies[SESSION_COOKIE];
    const checked = auth.checkSession(secret);
    if (checked) {
      request.principal = { via: 'session', scope: 'owner', grant: OWNER, session: checked.session };
      if (checked.slid && secret) setSessionCookie(request, reply, secret, checked.session.expires_at);
    } else if (trustedOwner(request)) request.principal = { via: 'trusted', scope: 'owner', grant: OWNER };
    else request.principal = null;
  });

  const me = (principal: Principal | null, ip: string | null = null): AuthMe => ({
    setup_required: auth.setupRequired(),
    authenticated: principal !== null,
    via: principal?.via ?? null,
    scope: principal?.scope ?? null,
    expires_at:
      principal?.via === 'session'
        ? principal.session.expires_at
        : principal?.via === 'token'
          ? principal.token.expires_at
          : null,
    client_ip: ip,
  });

  const startSession = (request: FastifyRequest, reply: FastifyReply, { secret, session }: NewSession): AuthMe => {
    setSessionCookie(request, reply, secret, session.expires_at);
    request.principal = { via: 'session', scope: 'owner', grant: OWNER, session };
    return me(request.principal, request.ip);
  };

  api.get('/auth/me', async (request): Promise<AuthMe> => {
    const grant = request.principal?.grant;
    const allowAll = request.server.allowAll;
    // What the danger switches open for a controller token (VM-812: the stdio vibem-mcp lists those tools too).
    const opens =
      grant?.kind === 'controller' && allowAll
        ? { allow_all: allowAll.active(grant), danger_mode: allowAll.dangerMode(grant) }
        : undefined;
    // The owner's first-run timing (VM-1657, Settings › About).
    const firstRun = grant?.kind === 'owner' ? auth.firstRun() : undefined;
    return {
      ...me(request.principal, request.ip),
      ...(opens ? { opens } : {}),
      ...(firstRun ? { first_run: firstRun } : {}),
    };
  });

  // Public, but only before setup: afterwards the wizard data is nobody's business (Settings › Tools/Git show it).
  api.get('/auth/setup', async (): Promise<AuthSetupInfo> => {
    if (!auth.setupRequired()) throw HttpError.conflict('owner password is already set');
    return (
      setupTools?.info?.() ?? {
        tools: [],
        default_tools: [],
        install_kind: 'compose',
        git: { provider: 'builtin', choices: [] },
      }
    );
  });

  api.post('/auth/setup', unversioned(routes.authSetup), async (request, reply): Promise<AuthMe> => {
    const { password, setup_code, tools, git, timezone, ui_url, scheduler } = parseBody(request.body, AuthSetupBody);
    if (git) {
      if (!setupTools?.git) {
        throw new HttpError(400, 'validation_failed', 'this master cannot choose a git provider at setup', [
          { path: 'body.git', message: 'not supported here' },
        ]);
      }
      setupTools.git.validate(git);
    }
    let preinstall: string[] | undefined;
    try {
      preinstall = setupTools?.resolve(tools);
    } catch (err) {
      throw new HttpError(400, 'validation_failed', (err as Error).message, [
        { path: 'body.tools', message: (err as Error).message },
      ]);
    }
    try {
      const result = startSession(request, reply, await auth.setup(password, setup_code, client(request)));
      if (preinstall && setupTools) setupTools.apply(preinstall);
      if ((timezone || ui_url || scheduler) && setupTools?.defaults) {
        // Validated by the body schema; a failure here leaves the defaults to Settings (the owner is set up).
        try {
          setupTools.defaults({
            ...(timezone ? { timezone } : {}),
            ...(ui_url ? { ui_url } : {}),
            ...(scheduler ? { scheduler } : {}),
          });
        } catch (err) {
          request.log.warn({ err }, 'setup: the first-run defaults could not be stored');
        }
      }
      if (git && setupTools?.git) {
        // The owner is set up and signed in whatever happens here; a failure is logged and Settings › Git fixes it.
        try {
          setupTools.git.apply(git);
        } catch (err) {
          request.log.warn({ err, kind: git.kind }, 'setup: the chosen git provider could not be applied');
        }
      }
      reply.status(201);
      return result;
    } catch (err) {
      retryAfter(reply, err);
      throw err;
    }
  });

  // Pre-setup check of a Gitea instance (task VM-44): public like setup, so it needs the setup code.
  api.post(
    '/auth/setup/git-test',
    unversioned(routes.authSetupGitTest),
    async (request, reply): Promise<GitProviderInfo> => {
      const body = parseBody(request.body, AuthSetupGitTest);
      try {
        auth.checkSetupCode(body.setup_code, client(request));
      } catch (err) {
        retryAfter(reply, err);
        throw err;
      }
      if (!setupTools?.git) throw new HttpError(409, 'conflict', 'this master cannot choose a git provider at setup');
      setupTools.git.validate(body.git);
      return setupTools.git.test(body.git);
    },
  );

  api.post('/auth/login', unversioned(routes.authLogin), async (request, reply): Promise<AuthMe> => {
    const { password } = parseBody(request.body, AuthPasswordBody);
    try {
      return startSession(request, reply, await auth.login(password, client(request)));
    } catch (err) {
      retryAfter(reply, err);
      throw err;
    }
  });

  // ── Owner password and sessions (task 370) ───────────────────────────────────────────────────────────────────────
  const owner = (request: FastifyRequest): Principal => {
    const p = request.principal;
    if (!p) throw new HttpError(401, 'unauthorized', 'authentication required');
    if (p.scope !== 'owner') throw new HttpError(403, 'forbidden', 'owner only');
    return p;
  };
  const sessionId = (p: Principal) => (p.via === 'session' ? p.session.id : null);

  api.post(
    '/auth/password',
    unversioned(routes.authChangePassword),
    async (request, reply): Promise<AuthPasswordChanged> => {
      const p = owner(request);
      const body = parseBody(request.body, AuthChangePasswordBody);
      try {
        const n = await auth.changePassword(
          body.current_password,
          body.new_password,
          sessionId(p),
          client(request),
          actorOf(p),
        );
        return { ok: true, sessions_signed_out: n };
      } catch (err) {
        retryAfter(reply, err);
        throw err;
      }
    },
  );

  api.get('/auth/sessions', async (request): Promise<AuthSessionList> => {
    const current = sessionId(owner(request));
    return { items: auth.listSessions().map((s) => ({ ...s, current: s.id === current })) };
  });

  api.post(
    '/auth/sessions/sign-out-others',
    unversioned(routes.signOutOtherSessions),
    async (request): Promise<AuthSessionsSignedOut> => {
      const p = owner(request);
      return { ok: true, signed_out: auth.revokeOtherSessions(sessionId(p), actorOf(p)) };
    },
  );

  api.delete(
    '/auth/sessions/:id',
    unversioned(routes.deleteAuthSession),
    async (request, reply): Promise<OkResponse> => {
      const p = owner(request);
      const { id } = request.params as { id: string };
      auth.revokeSession(id, actorOf(p));
      // Signing out the own session also clears its cookie.
      if (id === sessionId(p)) reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { ok: true };
    },
  );

  api.post('/auth/logout', unversioned(routes.authLogout), async (request, reply): Promise<OkResponse> => {
    auth.logout(request.cookies[SESSION_COOKIE]);
    if (request.principal?.via === 'session') {
      request.principal = trustedOwner(request) ? { via: 'trusted', scope: 'owner', grant: OWNER } : null;
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
}

function client(request: FastifyRequest) {
  return { ip: request.ip, userAgent: request.headers['user-agent'] };
}

/** `Retry-After` for a rate-limited setup/login. */
function retryAfter(reply: FastifyReply, err: unknown): void {
  const retry = (err as HttpError).details as { retry_after_s?: number } | undefined;
  if (err instanceof HttpError && err.statusCode === 429 && retry?.retry_after_s) {
    reply.header('retry-after', String(retry.retry_after_s));
  }
}

function parseBody<T>(body: unknown, schema: ZodType<T>): T {
  const res = schema.safeParse(body ?? {});
  if (!res.success) {
    // Never echo the input: it is a password.
    const issues = res.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));
    throw new HttpError(400, 'validation_failed', 'invalid request body', issues);
  }
  return res.data;
}

/** `POST|OPTIONS /api/v1/notifications/answer/:token` — the public, token-signed answer link (task 464). */
function isAnswerLink(request: FastifyRequest): boolean {
  return request.routeOptions.url?.endsWith('/notifications/answer/:token') === true;
}
