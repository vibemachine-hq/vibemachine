/**
 * Read-only git proxy for runs (tasks VM-146 part 1, VM-236, VM-804). Provider tokens that cannot be scoped (Gitea in
 * regular mode) and the vault credentials of generic remotes must never enter a run container, and runs never push from
 * their container anyway (task 238: their node pushes), so the container only needs fetch: the master serves
 * `GET /git-proxy/[<slug>/]<repo>.git/info/refs?service=git-upload-pack` and `POST …/git-upload-pack`, authorised by a
 * **per-run read token** (random, kept as a SHA-256 hash in memory, revoked at run end), and streams them to the repo's
 * remote with the master's credential for it. Every run type gets one (VM-804): its scope is the run's own project
 * (all repos, all branches, also ones pushed after the session started), or every project for the global controller.
 * Pushes (`git-receive-pack`) are refused; a repo outside the token's scope answers 404 like an unknown one. Secrets
 * are never logged; each fetch is audited (run, project, repo).
 */
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { parseCredential } from './remote-creds.js';

/**
 * What a token may read (task VM-804): `project` = every repo of the run's own project (all branches, also ones pushed
 * after the token was issued: the repo is resolved per request), `all` = every repo of every project (the global
 * controller).
 */
export type ReadScope = 'project' | 'all';

/** A repo a fetch asks for: by name in the run's project (`/git-proxy/<repo>.git`) or in a named project. */
export interface ReadTarget {
  runId: string;
  scope: ReadScope;
  /** Project slug from `/git-proxy/<slug>/<repo>.git`; absent = the run's own project. */
  project?: string;
  /** Repo name in the project, or the proxy name of its remote (last path segment without `.git`). */
  repo: string;
}

/** Where a repo lives upstream and how the master authenticates there. */
export interface ReadProxyUpstream {
  /**
   * The repo's clone URL and the `authorization` header for it, or undefined when the target is unknown, not http(s)
   * or outside the grant's scope (a repo of another project for a `project` grant): those all answer 404.
   */
  resolve(target: ReadTarget): Promise<{ url: string; authorization?: string; project: string } | undefined>;
}

interface Grant {
  runId: string;
  scope: ReadScope;
}

const hash = (secret: string) => createHash('sha256').update(secret).digest('hex');
/** The user name runs present (any is accepted; the token decides). */
export const READ_PROXY_USER = 'vibem-run';
export const READ_PROXY_PREFIX = '/git-proxy';

const NAME = '[A-Za-z0-9][A-Za-z0-9._-]{0,99}';
const PATH = new RegExp(`^/git-proxy/(?:(${NAME})/)?(${NAME})\\.git(/info/refs|/git-upload-pack|/git-receive-pack)$`);

/** Per-run read tokens of the proxy. */
export class GitReadProxy {
  private readonly grants = new Map<string, Grant>();

  /** A fresh read token for a run (an earlier one of the run is revoked). */
  issue(runId: string, scope: ReadScope = 'project'): { username: string; token: string } {
    this.revoke(runId);
    const token = `vgr_${randomBytes(24).toString('base64url')}`;
    this.grants.set(hash(token), { runId, scope });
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

/** One proxied fetch, for the audit log (task VM-804): no secrets. */
export interface ReadProxyAccess {
  run_id: string;
  project: string;
  repo: string;
  scope: ReadScope;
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
  /** Called once per fetch (the ref advertisement) that reached the upstream: the audit trail (VM-804). */
  onAccess?: (access: ReadProxyAccess) => void,
): void {
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    scope.route({
      method: ['GET', 'POST'],
      url: `${READ_PROXY_PREFIX}/*`,
      handler: (request, reply) => serve(request, reply, proxy, upstream, mayFetch, onAccess),
    });
  });
}

async function serve(
  request: FastifyRequest,
  reply: FastifyReply,
  proxy: GitReadProxy,
  upstream: ReadProxyUpstream,
  mayFetch?: (runId: string) => boolean,
  onAccess?: (access: ReadProxyAccess) => void,
): Promise<void> {
  const url = new URL(request.url, 'http://x');
  const m = PATH.exec(url.pathname);
  if (!m) return fail(reply, 404, 'not_found', 'not a git repository path');
  const [, project, repo, rest] = m as unknown as [string, string | undefined, string, string];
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
  const found = await upstream
    .resolve({ runId: grant.runId, scope: grant.scope, repo, ...(project ? { project } : {}) })
    .catch(() => undefined);
  if (!found) return fail(reply, 404, 'not_found', 'repository not found');
  const auth = found.authorization;
  const target = new URL(`${found.url.replace(/\/+$/, '')}${rest}${url.search}`);
  if (rest === '/info/refs') onAccess?.({ run_id: grant.runId, project: found.project, repo, scope: grant.scope });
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
 * The master's upstream (tasks VM-237, VM-804): the grant's run decides the project unless the path names one (a
 * `project` grant reads only its run's own project, an `all` grant every project). A name resolves to the project's
 * http(s) repo of that name, or of that proxy name (last segment of its remote). The master authenticates with the
 * repo's own vault credential (a generic remote), else with the project's git provider credential where the project
 * has provider access to the repo, else anonymously. The credential never leaves the master.
 */
export function projectReadProxyUpstream(
  repos: {
    runs: { get(id: string): { project_id: string } | undefined };
    projects: {
      get(id: string): { id: string; slug: string } | undefined;
      getBySlug(slug: string): { id: string; slug: string } | undefined;
    };
    repos: {
      list(projectId: string): readonly {
        name: string;
        remote: string;
        credential: string | null;
        provider_access: boolean;
      }[];
    };
  },
  gitFor: (projectId: string) => {
    gitCredential?(): Promise<{ username: string; password: string } | null | undefined>;
  },
  vault?: { reveal(name: string): string },
): ReadProxyUpstream {
  const basic = (c: { username: string; password: string }) =>
    `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`;
  return {
    resolve: async ({ runId, scope, project: slug, repo: name }) => {
      const own = repos.runs.get(runId)?.project_id;
      if (!own) return undefined;
      const project = slug ? repos.projects.getBySlug(slug) : repos.projects.get(own);
      if (!project || (project.id !== own && scope !== 'all')) return undefined;
      const list = repos.repos.list(project.id).filter((r) => /^https?:\/\//i.test(r.remote));
      const repo = list.find((r) => r.name === name) ?? list.find((r) => readProxyName(r.remote) === name);
      if (!repo) return undefined;
      let authorization: string | undefined;
      if (repo.credential) {
        if (!vault) return undefined;
        authorization = basic(parseCredential(vault.reveal(repo.credential)));
      } else if (repo.provider_access) {
        const cred = await gitFor(project.id).gitCredential?.();
        if (cred) authorization = basic(cred);
      }
      return { url: repo.remote, project: project.slug, ...(authorization ? { authorization } : {}) };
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
