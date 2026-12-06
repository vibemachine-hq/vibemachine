/**
 * Read-only git proxy for runs of a provider without per-run tokens (task VM-146 part 1, VM-236): Gitea in regular
 * mode (a non-admin token) cannot mint scoped tokens, and its token must never enter a run container. Runs never push
 * from their container anyway (task 238: their node pushes), so the container only needs fetch: the master serves
 * `GET /git-proxy/<repo>.git/info/refs?service=git-upload-pack` and `POST /git-proxy/<repo>.git/git-upload-pack`,
 * authorised by a **per-run read token** (random, kept as a SHA-256 hash in memory, limited to the run's repos,
 * revoked at run end), and streams them to the provider's clone URL with the provider's own credential. Pushes
 * (`git-receive-pack`) are refused; a repo outside the token's list answers 404 like an unknown one. Secrets are never
 * logged.
 */
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** Where a repo lives upstream and how the master authenticates there. */
export interface ReadProxyUpstream {
  /**
   * The repo's clone URL (`https://gitea.example.com/org/shop-code.git`), or undefined when the provider has none;
   * `runId` is the run the token was issued to (its project decides where the repo lives, VM-237).
   */
  cloneUrl(repo: string, runId: string): Promise<string | undefined>;
  /** The `authorization` header value for the provider (e.g. Basic with the regular token) for the run's project. */
  authorization(runId: string): Promise<string | undefined>;
}

interface Grant {
  runId: string;
  repos: ReadonlySet<string>;
}

const hash = (secret: string) => createHash('sha256').update(secret).digest('hex');
/** The user name runs present (any is accepted; the token decides). */
export const READ_PROXY_USER = 'vibem-run';
export const READ_PROXY_PREFIX = '/git-proxy';

const PATH = /^\/git-proxy\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)$/;

/** Per-run read tokens of the proxy. */
export class GitReadProxy {
  private readonly grants = new Map<string, Grant>();

  /** A fresh read token for a run's repos (an earlier one of the run is revoked). */
  issue(runId: string, repos: readonly string[]): { username: string; token: string } {
    this.revoke(runId);
    const token = `vgr_${randomBytes(24).toString('base64url')}`;
    this.grants.set(hash(token), { runId, repos: new Set(repos) });
    return { username: READ_PROXY_USER, token };
  }

  /** Ends every token of a run (run end). */
  revoke(runId: string): void {
    for (const [h, g] of this.grants) if (g.runId === runId) this.grants.delete(h);
  }

  /** The grant of a token, if it is live. */
  access(token: string): Grant | undefined {
    return this.grants.get(hash(token));
  }
}

function tokenOf(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization ?? '';
  if (!header.startsWith('Basic ')) return undefined;
  const decoded = Buffer.from(header.slice(6), 'base64').toString();
  const secret = decoded.slice(decoded.indexOf(':') + 1);
  return secret || undefined;
}

const fail = (reply: FastifyReply, status: number, code: string, message: string) =>
  void reply.code(status).send({ error: { code, message } });

/** Registers the proxy routes (`/git-proxy/*`) with streamed bodies. */
export function registerGitReadProxy(
  app: FastifyInstance,
  proxy: GitReadProxy,
  upstream: ReadProxyUpstream,
  /**
   * `permissions.<role>` (task VM-898): false when a config layer denies the run's role `git.clone` or `git.fetch`
   * (both are an upload-pack); absent = always allowed.
   */
  mayFetch?: (runId: string) => boolean,
): void {
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    scope.route({
      method: ['GET', 'POST'],
      url: `${READ_PROXY_PREFIX}/*`,
      handler: (request, reply) => serve(request, reply, proxy, upstream, mayFetch),
    });
  });
}

async function serve(
  request: FastifyRequest,
  reply: FastifyReply,
  proxy: GitReadProxy,
  upstream: ReadProxyUpstream,
  mayFetch?: (runId: string) => boolean,
): Promise<void> {
  const url = new URL(request.url, 'http://x');
  const m = PATH.exec(url.pathname);
  if (!m) return fail(reply, 404, 'not_found', 'not a git repository path');
  const [, repo, rest] = m as unknown as [string, string, string];
  const service = rest === '/info/refs' ? url.searchParams.get('service') : rest.slice(1);
  if (service === 'git-receive-pack') {
    return fail(reply, 403, 'forbidden', 'read-only: runs push through their node');
  }
  if (service !== 'git-upload-pack' || (rest === '/info/refs') !== (request.method === 'GET')) {
    return fail(reply, 403, 'forbidden', 'only smart HTTP fetch is served');
  }
  const token = tokenOf(request);
  const grant = token ? proxy.access(token) : undefined;
  if (!grant) {
    return void reply
      .code(401)
      .header('www-authenticate', 'Basic realm="VibeMachine git proxy"')
      .send({ error: { code: 'unauthorized', message: 'git credentials required' } });
  }
  if (mayFetch && !mayFetch(grant.runId)) {
    return fail(reply, 403, 'forbidden', 'permissions: git.clone or git.fetch is denied for this run type');
  }
  // Unknown and foreign repos look the same (no probing for names).
  const base = grant.repos.has(repo) ? await upstream.cloneUrl(repo, grant.runId) : undefined;
  if (!base) return fail(reply, 404, 'not_found', 'repository not found');
  const auth = await upstream.authorization(grant.runId);
  const target = new URL(`${base.replace(/\/+$/, '')}${rest}${url.search}`);
  const headers: Record<string, string> = {
    'user-agent': String(request.headers['user-agent'] ?? 'git/vibem-proxy'),
    ...(auth ? { authorization: auth } : {}),
  };
  for (const h of ['content-type', 'content-encoding', 'accept', 'git-protocol']) {
    const v = request.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  reply.hijack();
  const res = reply.raw;
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const up = send(target, { method: request.method, headers, timeout: 120_000 }, (ures: IncomingMessage) => {
    const out: Record<string, string> = {};
    for (const h of ['content-type', 'cache-control', 'expires', 'pragma', 'content-encoding']) {
      const v = ures.headers[h];
      if (typeof v === 'string') out[h] = v;
    }
    // The provider's challenge would make git ask for (and log) other credentials: a failure stays a plain status.
    res.writeHead(ures.statusCode === 401 ? 502 : (ures.statusCode ?? 502), out);
    ures.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('upstream timed out')));
  up.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  res.on('close', () => up.destroy());
  const body = request.body as NodeJS.ReadableStream | undefined;
  if (request.method === 'POST' && body && typeof body.pipe === 'function') body.pipe(up);
  else up.end();
}

/**
 * The master's upstream (task VM-237): the grant's run decides the project; a name resolves to that project's provider
 * repo (no own credential, provider access) of the same proxy name, and the master authenticates with the project's
 * git provider credential.
 */
export function projectReadProxyUpstream(
  repos: {
    runs: { get(id: string): { project_id: string } | undefined };
    repos: {
      list(projectId: string): readonly { remote: string; credential: string | null; provider_access: boolean }[];
    };
  },
  gitFor: (projectId: string) => {
    gitCredential?(): Promise<{ username: string; password: string } | null | undefined>;
  },
): ReadProxyUpstream {
  const projectOfRun = (runId: string) => repos.runs.get(runId)?.project_id;
  return {
    cloneUrl: async (name, runId) => {
      const projectId = projectOfRun(runId);
      if (!projectId) return undefined;
      return repos.repos
        .list(projectId)
        .find((r) => !r.credential && r.provider_access && readProxyName(r.remote) === name)?.remote;
    },
    authorization: async (runId) => {
      const projectId = projectOfRun(runId);
      const cred = projectId ? await gitFor(projectId).gitCredential?.() : undefined;
      return cred ? `Basic ${Buffer.from(`${cred.username}:${cred.password}`).toString('base64')}` : undefined;
    },
  };
}

/** The name a repo has under the proxy (`/git-proxy/<name>.git`): the last path segment of its remote, without `.git`. */
export function readProxyName(remote: string): string | undefined {
  try {
    const name = new URL(remote).pathname
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/\.git$/, '');
    return name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}
