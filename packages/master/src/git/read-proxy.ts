/**
 * Read-only git proxy for runs (tasks VM-146 part 1, VM-236, VM-804). Provider tokens that cannot be scoped (Gitea in
 * regular mode) and the vault credentials of generic remotes must never enter a run container, and runs never push from
 * their container anyway (task 238: their node pushes), so the container only needs fetch: the master serves
 * `GET /git-proxy/[<slug>/]<repo>.git/info/refs?service=git-upload-pack` and `POST …/git-upload-pack`, authorised by a
 * **per-run read token** (random, kept as a SHA-256 hash, revoked at run end), and streams them to the repo's
 * remote with the master's credential for it. Every run type gets one (VM-804): its scope is the run's own project
 * (all repos, all branches, also ones pushed after the session started), or every project for the global controller.
 * Pushes (`git-receive-pack`) need a push grant of the run's own branch (VM-806; SSH remotes too, VM-962); a repo
 * outside the token's scope answers 404 like an unknown one. Secrets are never logged; each fetch and push is audited.
 *
 * Load (task VM-857): fetch requests and answers are piped both ways with backpressure, never buffered, so a clone of
 * any size costs the master a few socket buffers; pushes alone are held in memory (≤ `git.push_max_mb`) to be checked.
 * Pack transfers (`POST`) take a slot of the {@link GitProxyLimiter} (`git.proxy_*`): a full queue or a too long wait
 * gets a busy message git prints ({@link busyReply}), and a slot ends after `git.proxy_op_timeout_min`.
 *
 * Git LFS (task VM-2888): `…/<repo>.git/info/lfs/objects/batch` and the transfers `…/info/lfs/objects/<oid>/<size>` are
 * served with the repo's own LFS server behind them ({@link LfsUpstream}): downloads with the rights of a fetch, uploads
 * with those of a push. Transfers are piped and take no slot: git-lfs gives up on a connection that waits 30 s. A push
 * is refused when it brings a pointer whose contents that server lacks. The lock API is not served.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, statfsSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { RepoHostRef } from './providers.js';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream';
import type { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { salvageBranch } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import {
  boundaryCommits,
  checkPush,
  NON_FAST_FORWARD,
  parseReceivePack,
  answerCapture,
  parseReportStatus,
  pushedLfsPointers,
  readRequestPack,
  refusalResponse,
  reportRefusal,
  withNoThin,
  type ParsedPack,
  type ReceivePackRequest,
} from './receive-pack.js';
import type { PushAncestry } from './push-ancestry.js';
import { repoCredential } from './remote-creds.js';
import { dropRest, readBody, type ReadBody, type ReadBodyOptions } from './request-body.js';
import { GitProxyBusyError, type GitProxyLimiter, type GitProxySlot } from './proxy-limiter.js';
import type { GitProxyOpTrace, GitProxyTracer } from './proxy-trace.js';
import { portsOf, size as sizeText, TransferView, type Ports } from './proxy-view.js';
import { PackSpool, pipeWindowed } from './pack-spool.js';
import { LFS_MEDIA_TYPE, LfsError, LfsUpstream, type LfsOperation, type LfsPointer } from './lfs-upstream.js';
import type { SshBridge, SshUpstream } from './ssh-bridge.js';
import { sshRemote } from './ssh.js';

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
  /**
   * The grant's own project (task VM-971: terminal and script sessions, which are no runs); absent = the project of run
   * `runId`.
   */
  projectId?: string;
  /** Project slug from `/git-proxy/<slug>/<repo>.git`; absent = the run's own project. */
  project?: string;
  /** Repo name in the project, or the proxy name of its remote (last path segment without `.git`). */
  repo: string;
  /**
   * A push (task VM-806): only the run's own project, never a read-only or reference repo, whatever the scope (the
   * global controller reads every project but pushes only its own workspace).
   */
  write?: boolean;
}

/** Where a repo lives upstream and how the master authenticates there. */
export interface ReadProxyUpstream {
  /**
   * The repo's clone URL and the `authorization` header for it — or, for an SSH remote (task VM-960), what the
   * {@link SshBridge} needs — or undefined when the target is unknown, served by neither or outside the grant's scope
   * (a repo of another project for a `project` grant): those all answer 404.
   */
  resolve(target: ReadTarget): Promise<ResolvedUpstream | undefined>;
}

export type ResolvedUpstream =
  | { url: string; authorization?: string; project: string; ssh?: undefined }
  | { ssh: SshUpstream; project: string; url?: undefined; authorization?: undefined };

interface Grant {
  runId: string;
  scope: ReadScope;
  /** The project of a session that is no run (terminal, script; VM-971). */
  projectId?: string;
  /** The one branch the token may push (task VM-806: the session branch); absent = read-only. */
  push?: { branch: string };
  /**
   * The node's own token for the session (task VM-963): post-run push, push on demand, salvage and terminal pushes of
   * SSH repos go through the proxy instead of the node holding the deploy key. Never in the container; the agent's
   * `permissions.<role>` do not apply (the node pushes the session branch for every run type), the push rules do.
   */
  node?: true;
  /** Epoch ms after which the token is dead (node tokens). */
  expiresAt?: number;
}

/** How long a node token lives (re-issued on every `secrets.request` of the session, VM-963). */
export const NODE_PROXY_TTL_MS = 6 * 60 * 60_000;

const hash = (secret: string) => createHash('sha256').update(secret).digest('hex');
/** The user name runs present (any is accepted; the token decides). */
export const READ_PROXY_USER = 'vibem-run';
export const READ_PROXY_PREFIX = '/git-proxy';
/**
 * Session env of the node's own proxy token (task VM-963): node-only, stripped from the container. The node fetches and
 * pushes SSH repos through the proxy with it; `VIBEM_GIT_NODE_PROXY` is the path prefix on the master.
 */
export const NODE_PROXY_TOKEN_ENV = 'VIBEM_GIT_NODE_PROXY_TOKEN';
export const NODE_PROXY_ENV = 'VIBEM_GIT_NODE_PROXY';
/**
 * Session env (node-only, VM-1355): the http(s) repos, comma-separated, the node reaches through the proxy with its
 * token like SSH repos, because the provider's credential expires within a session (a GitHub App installation token):
 * a copy handed to the node at the start would be stale by the post-run push. The proxy reads it per request.
 */
export const NODE_PROXY_REPOS_ENV = 'VIBEM_GIT_NODE_PROXY_REPOS';

/**
 * The repos of {@link NODE_PROXY_REPOS_ENV} for a project on `git`: none unless its credential expires within a
 * session (`gitCredentialExpires`, a GitHub App); then the http(s) repos it serves (provider access, no own credential),
 * by name. Names the proxy path cannot carry are left out (the node keeps its own copy for them).
 */
export function nodeProxyRepos(
  repos: readonly { name: string; remote: string; credential: string | null; provider_access: boolean }[],
  git: { gitCredentialExpires?(): boolean } | undefined,
): string[] {
  if (!git?.gitCredentialExpires?.()) return [];
  const name = new RegExp(`^${NAME}$`);
  return repos
    .filter((r) => /^https?:\/\//i.test(r.remote) && !r.credential && r.provider_access)
    .map((r) => r.name)
    .filter((n) => name.test(n));
}

const NAME = '[A-Za-z0-9][A-Za-z0-9._-]{0,99}';
const PATH = new RegExp(`^/git-proxy/(?:(${NAME})/)?(${NAME})\\.git(/info/refs|/git-upload-pack|/git-receive-pack)$`);

const LFS_PATH = new RegExp(
  `^/git-proxy/(?:(${NAME})/)?(${NAME})\\.git/info/lfs/objects/(?:batch|([0-9a-f]{64})/(\\d{1,15}))$`,
);
/** A batch request names at most this many files (git-lfs sends 100). */
const LFS_BATCH_MAX = 1000;

/** Per-run read tokens of the proxy. */
export class GitReadProxy {
  private readonly grants = new Map<string, Grant>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly store?: Repositories['gitGrants'],
  ) {}

  private save(token: string, grant: Grant): void {
    // Non-run agent tokens (scripts and terminals) have no durable session lifetime.
    const digest = hash(token);
    if (!this.store || (!grant.node && grant.projectId)) {
      this.grants.set(digest, grant);
      return;
    }
    this.store.save({
      hash: digest,
      session_id: grant.runId,
      node: !!grant.node,
      scope: grant.scope,
      project_id: grant.projectId ?? null,
      branch: grant.push?.branch ?? null,
      expires_at: grant.expiresAt ?? null,
    });
  }

  /**
   * A fresh token for a run (an earlier one of the run is revoked): reads in `scope`, and pushes to `push.branch` of
   * the run's own project when given (task VM-806). `projectId` names the project of a session that is no run (a
   * workspace terminal or a script, task VM-971: read-only, its own project).
   */
  issue(
    runId: string,
    scope: ReadScope = 'project',
    push?: { branch: string },
    projectId?: string,
  ): { username: string; token: string } {
    this.revoke(runId);
    const token = `vgr_${randomBytes(24).toString('base64url')}`;
    this.prune();
    this.save(token, {
      runId,
      scope,
      ...(push ? { push: { branch: push.branch } } : {}),
      ...(projectId ? { projectId } : {}),
    });
    return { username: READ_PROXY_USER, token };
  }

  /**
   * The node's token for a session (task VM-963; an earlier node token of the session is revoked): reads the session's
   * project and pushes `push.branch` there when given, for {@link NODE_PROXY_TTL_MS}. It outlives the run's own tokens
   * ({@link revoke} leaves it): the node pushes after the run ended and salvages lost runs later.
   */
  issueNode(sessionId: string, projectId: string, push?: { branch: string }, ttlMs = NODE_PROXY_TTL_MS) {
    this.revokeNode(sessionId);
    this.prune();
    const token = `vgn_${randomBytes(24).toString('base64url')}`;
    this.save(token, {
      runId: sessionId,
      scope: 'project',
      projectId,
      node: true,
      expiresAt: this.now() + ttlMs,
      ...(push ? { push: { branch: push.branch } } : {}),
    });
    return { username: READ_PROXY_USER, token };
  }

  /** Ends every token of a run (run end) except its node token. */
  revoke(runId: string): void {
    this.store?.revoke(runId, false);
    for (const [h, g] of this.grants) if (g.runId === runId && !g.node) this.grants.delete(h);
  }

  /** Ends the node token of a session (salvaged, terminal pushed). */
  revokeNode(sessionId: string): void {
    this.store?.revoke(sessionId, true);
    for (const [h, g] of this.grants) if (g.runId === sessionId && g.node) this.grants.delete(h);
  }

  /** The grant of a token, if it is live. */
  access(token: string): Grant | undefined {
    const digest = hash(token);
    const row = this.store?.get(digest);
    const grant: Grant | undefined = row
      ? {
          runId: row.session_id,
          scope: row.scope,
          ...(row.node ? { node: true } : {}),
          ...(row.project_id ? { projectId: row.project_id } : {}),
          ...(row.branch ? { push: { branch: row.branch } } : {}),
          ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
        }
      : this.grants.get(digest);
    if (grant?.expiresAt !== undefined && grant.expiresAt <= this.now()) {
      this.revokeNode(grant.runId);
      return undefined;
    }
    return grant;
  }

  private prune(): void {
    const now = this.now();
    this.store?.prune(now);
    for (const [h, g] of this.grants) if (g.expiresAt !== undefined && g.expiresAt <= now) this.grants.delete(h);
  }
}

/**
 * The proxy env of a session that is no run (a workspace terminal or a script, task VM-971): a read-only token for its
 * project's repos, so its repos clone in its container like a run's (VM-952). Revoke it with `proxy.revoke(id)` when the
 * session ends.
 */
export function sessionReadProxyEnv(
  proxy: Pick<GitReadProxy, 'issue'>,
  id: string,
  projectId: string,
): Record<string, string> {
  const { token } = proxy.issue(id, 'project', undefined, projectId);
  return { VIBEM_GIT_READ_TOKEN: token, VIBEM_GIT_READ_PROXY: READ_PROXY_PREFIX, VIBEM_GIT_READ_PROXY_SSH: '1' };
}

/** One proxied fetch, for the audit log (task VM-804): no secrets. */
export interface ReadProxyAccess {
  run_id: string;
  project: string;
  repo: string;
  scope: ReadScope;
}

/** One agent push through the proxy, for the audit log (task VM-806): no secrets, no content. */
export interface ProxyPushAudit {
  run_id: string;
  project: string;
  repo: string;
  /** `<ref> <old>..<new>` per command. */
  updates: { ref: string; old: string; new: string }[];
  bytes: number;
  /**
   * `ok` = the upstream took every ref (HTTP 200 and its report-status says `unpack ok` and `ok` per ref, VM-1996);
   * `refused` = the proxy's checks or the upstream refused it (a `ng` ref: a hook, push protection, a ruleset), `reason`
   * says why; `upstream_error` = the exchange failed.
   */
  result: 'ok' | 'refused' | 'upstream_error';
  reason?: string;
  /** Pushed by the session's node with its node token (post-run push, salvage: VM-963), not by the agent. */
  node?: true;
}

/** Agent pushes of the own run branch (task VM-806). */
export interface ProxyPushOptions {
  /** `permissions.<role>` `git.push_own`: false = denied. */
  mayPush(runId: string): boolean;
  /** The limits that apply to the run's project (`git.push_max_blob_mb`, `git.push_max_mb`). */
  limits(runId: string): { maxBlobBytes: number; maxBytes: number };
  onPush?(audit: ProxyPushAudit): void;
  /**
   * Asks the upstream whether a push the pack alone cannot show as a fast-forward is one (VM-1999: history through
   * `merge_to` commits the upstream has; {@link gitPushAncestry}); absent = such pushes are refused as non-fast-forward.
   */
  ancestry?: PushAncestry;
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
  /** Pushes of the run's own branch (VM-806); absent = the proxy is read-only. */
  push?: ProxyPushOptions,
  /** Concurrency limit of pack transfers (VM-857); absent = unlimited. */
  limiter?: GitProxyLimiter,
  /** SSH remotes over the master's SSH bridge (VM-960); absent = SSH repos answer 404. */
  bridge?: SshBridge,
  /** The per-run trace in the run's system log (VM-1570); absent = none. */
  trace?: GitProxyTracer,
  /** Where fetch packs are spooled beyond a few MiB (VM-1917; default: the OS temp dir). */
  spoolDir?: string,
): void {
  const lfs = new LfsUpstream(bridge && ((up, command) => bridge.run(up, command)));
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    scope.route({
      method: ['GET', 'POST', 'PUT'],
      url: `${READ_PROXY_PREFIX}/*`,
      handler: (request, reply) =>
        LFS_PATH.test(new URL(request.url, 'http://x').pathname)
          ? serveLfs(request, reply, proxy, upstream, lfs, mayFetch, onAccess, push, trace)
          : serve(request, reply, proxy, upstream, lfs, mayFetch, onAccess, push, limiter, bridge, trace, spoolDir),
    });
  });
}

/** The grant a request's token gives, or undefined after a 401 answer. */
function grantOf(request: FastifyRequest, reply: FastifyReply, proxy: GitReadProxy): Grant | undefined {
  const token = tokenOf(request);
  const grant = token ? proxy.access(token) : undefined;
  if (!grant) {
    void reply
      .code(401)
      .header('www-authenticate', 'Basic realm="VibeMachine git proxy"')
      .send({ error: { code: 'unauthorized', message: 'git credentials required' } });
  }
  return grant;
}

/** Why a grant may not push or fetch, or undefined when it may. */
function denied(
  grant: Grant,
  isPush: boolean,
  push: ProxyPushOptions | undefined,
  mayFetch: ((runId: string) => boolean) | undefined,
): string | undefined {
  if (isPush) {
    if (!push || !grant.push) return 'read-only: this session cannot push; its node pushes the run branch';
    // The node's own token (VM-963) pushes the session branch for every run type: the agent's permissions do not apply.
    if (!grant.node && !push.mayPush(grant.runId)) return 'permissions: git.push_own is denied for this run type';
  } else if (!grant.node && mayFetch && !mayFetch(grant.runId)) {
    return 'permissions: git.clone or git.fetch is denied for this run type';
  }
  return undefined;
}

/** The repo a request names, within the grant. */
function resolveRepo(
  upstream: ReadProxyUpstream,
  grant: Grant,
  project: string | undefined,
  repo: string,
  isPush: boolean,
): Promise<ResolvedUpstream | undefined> {
  return upstream
    .resolve({
      runId: grant.runId,
      scope: grant.scope,
      ...(grant.projectId ? { projectId: grant.projectId } : {}),
      repo,
      ...(project ? { project } : {}),
      ...(isPush ? { write: true } : {}),
    })
    .catch(() => undefined);
}

/**
 * Git LFS (VM-2888): the batch request is answered with transfer addresses on this proxy, never the server's own ones
 * (their headers can hold the master's credential). Each transfer asks the server again and checks the rights again, so
 * the proxy keeps no state between the two.
 */
async function serveLfs(
  request: FastifyRequest,
  reply: FastifyReply,
  proxy: GitReadProxy,
  upstream: ReadProxyUpstream,
  lfs: LfsUpstream,
  mayFetch?: (runId: string) => boolean,
  onAccess?: (access: ReadProxyAccess) => void,
  push?: ProxyPushOptions,
  trace?: GitProxyTracer,
): Promise<void> {
  const say = (status: number, message: string) =>
    void reply.code(status).type(LFS_MEDIA_TYPE).send(JSON.stringify({ message }));
  const { pathname } = new URL(request.url, 'http://x');
  const [, project, repo, oid, size] = LFS_PATH.exec(pathname) as unknown as [
    string,
    string?,
    string?,
    string?,
    string?,
  ];
  if (oid ? request.method === 'POST' : request.method !== 'POST') return say(405, 'method not allowed');
  const grant = grantOf(request, reply, proxy);
  if (!grant) return;
  let operation: LfsOperation = request.method === 'PUT' ? 'upload' : 'download';
  let objects: LfsPointer[] = [];
  let ref: { name: string } | undefined;
  if (!oid) {
    try {
      const { body, over } = await readRequest(request, reply, 1 << 20);
      const asked = JSON.parse(over ? '' : body.toString('utf8')) as {
        operation?: unknown;
        transfers?: unknown;
        hash_algo?: unknown;
        ref?: { name?: unknown };
        objects?: { oid?: unknown; size?: unknown }[];
      };
      if (asked.operation !== 'download' && asked.operation !== 'upload') throw new Error('operation');
      if (Array.isArray(asked.transfers) && !asked.transfers.includes('basic')) throw new Error('transfers');
      if (asked.hash_algo !== undefined && asked.hash_algo !== 'sha256') throw new Error('hash_algo');
      operation = asked.operation;
      objects = asked.objects!.map((o) => {
        if (
          typeof o.oid !== 'string' ||
          !/^[0-9a-f]{64}$/.test(o.oid) ||
          !Number.isSafeInteger(o.size) ||
          Number(o.size) < 0
        )
          throw new Error('objects');
        return { oid: o.oid, size: Number(o.size) };
      });
      if (objects.length > LFS_BATCH_MAX) throw new Error('objects');
      if (typeof asked.ref?.name === 'string') ref = { name: asked.ref.name };
    } catch {
      return say(422, 'not a valid Git LFS batch request (basic transfers, sha256)');
    }
  }
  const isPush = operation === 'upload';
  const no = denied(grant, isPush, push, mayFetch);
  if (no) return say(403, no);
  const found = await resolveRepo(upstream, grant, project, repo!, isPush);
  if (!found) return say(404, isPush ? 'repository not found, or read-only for this run' : 'repository not found');

  if (!oid) {
    try {
      const answer = await lfs.batch(found, operation, objects, ref);
      if (!isPush) onAccess?.({ run_id: grant.runId, project: found.project, repo: repo!, scope: grant.scope });
      const root = `${request.protocol}://${request.host}${pathname.slice(0, -'batch'.length)}`;
      return void reply.type(LFS_MEDIA_TYPE).send(
        JSON.stringify({
          transfer: 'basic',
          hash_algo: 'sha256',
          objects: answer.map((o) => ({
            oid: o.oid,
            size: o.size,
            ...(o.error ? { error: { code: o.error.code, message: o.error.message } } : {}),
            ...(!o.error && o.actions?.[operation]
              ? {
                  authenticated: true,
                  // The caller's own token, for its next request to this proxy.
                  actions: {
                    [operation]: {
                      href: `${root}${o.oid}/${o.size}`,
                      header: { Authorization: request.headers.authorization },
                    },
                  },
                }
              : {}),
          })),
        }),
      );
    } catch (err) {
      const e = asLfsError(err);
      trace?.line(grant.runId, repo!, 'warn', `lfs ${operation} refused: ${e.message}`);
      return say(e.status, e.message);
    }
  }

  const object = { oid, size: Number(size) };
  const op = trace?.op(grant.runId, repo!, `lfs ${operation}`, grant.node === true);
  if (isPush) {
    const length = request.headers['content-length'];
    if (length !== undefined && Number(length) !== object.size) return say(422, 'the size differs from the one named');
    const body = request.raw;
    try {
      await lfs.upload(found, object, body, (n) => op?.bytes('up', n));
      op?.ended('ok');
      body.resume(); // unread when the server had the file already
      return void reply.code(200).send();
    } catch (err) {
      const e = asLfsError(err);
      op?.ended(body.destroyed && !body.readableEnded ? 'gone' : 'error', e.message);
      body.resume();
      return say(e.status, e.message);
    }
  }
  try {
    const range = request.headers.range;
    const answer = await lfs.download(found, object, range);
    const status = answer.statusCode ?? 502;
    if (status !== 200 && status !== 206) {
      answer.resume();
      throw new LfsError(status >= 400 && status !== 401 ? status : 502, `the file's server answered HTTP ${status}`);
    }
    reply.hijack();
    const res = reply.raw;
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
    for (const h of ['content-length', 'content-range', 'content-encoding', 'accept-ranges']) {
      const v = answer.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    res.writeHead(status, headers);
    answer.on('data', (chunk: Buffer) => op?.bytes('down', chunk.length));
    pipeline(answer, res, (err) => {
      if (!err) op?.ended('ok');
      else op?.ended(answer.errored ? 'error' : 'gone', err.message);
    });
  } catch (err) {
    const e = asLfsError(err);
    op?.ended('error', e.message);
    return say(e.status, e.message);
  }
}

const asLfsError = (err: unknown) =>
  err instanceof LfsError ? err : new LfsError(502, err instanceof Error ? err.message : String(err));

async function serve(
  request: FastifyRequest,
  reply: FastifyReply,
  proxy: GitReadProxy,
  upstream: ReadProxyUpstream,
  lfs: LfsUpstream,
  mayFetch?: (runId: string) => boolean,
  onAccess?: (access: ReadProxyAccess) => void,
  push?: ProxyPushOptions,
  limiter?: GitProxyLimiter,
  bridge?: SshBridge,
  trace?: GitProxyTracer,
  spoolDir?: string,
): Promise<void> {
  const url = new URL(request.url, 'http://x');
  const m = PATH.exec(url.pathname);
  if (!m) return fail(reply, 404, 'not_found', 'not a git repository path');
  const [, project, repo, rest] = m as unknown as [string, string | undefined, string, string];
  const service = rest === '/info/refs' ? url.searchParams.get('service') : rest.slice(1);
  const isPush = service === 'git-receive-pack';
  if ((!isPush && service !== 'git-upload-pack') || (rest === '/info/refs') !== (request.method === 'GET')) {
    return fail(reply, 403, 'forbidden', 'only smart HTTP fetch and push are served');
  }
  const grant = grantOf(request, reply, proxy);
  if (!grant) return;
  const no = denied(grant, isPush, push, mayFetch);
  if (no) return fail(reply, 403, 'forbidden', no);
  // Unknown and foreign repos look the same (no probing for names).
  const found = await resolveRepo(upstream, grant, project, repo, isPush);
  if (found?.ssh && !bridge) return fail(reply, 404, 'not_found', 'repository not found');
  if (!found) {
    return isPush
      ? fail(
          reply,
          404,
          'not_found',
          'repository not found, or read-only for this run (pushes go to its own repos only)',
        )
      : fail(reply, 404, 'not_found', 'repository not found');
  }
  const target = found.ssh ? undefined : new URL(`${found.url.replace(/\/+$/, '')}${rest}${url.search}`);
  const svc = isPush ? 'receive-pack' : 'upload-pack';
  const node = grant.node === true;
  if (rest === '/info/refs') {
    // A full queue answers here already: git prints the plain-text body of a failed ref advertisement.
    const busy = limiter?.saturated();
    if (busy) {
      trace?.refsRefused(grant.runId, repo, svc, node, 'the proxy is busy (queue full)');
      return busyReply(reply, busy.message);
    }
    if (!isPush) onAccess?.({ run_id: grant.runId, project: found.project, repo, scope: grant.scope });
    if (found.ssh) return bridge!.serve(request, reply, found.ssh, true, undefined, { service });
    const t0 = trace?.now();
    const served = trace
      ? (status: number | undefined, error?: string) =>
          trace.refs(grant.runId, repo, svc, node, status, trace.now() - t0!, error)
      : undefined;
    // A push's advertisement says `no-thin`: git then sends full objects the push checks can scan whole (VM-1271).
    return forward(request, reply, target!, found.authorization, undefined, served, undefined, isPush);
  }
  const op = trace?.op(grant.runId, repo, svc, node);
  let slot: GitProxySlot | undefined;
  if (limiter) {
    const gone = new AbortController();
    const onClose = () => gone.abort(new Error('client went away'));
    reply.raw.once('close', onClose);
    try {
      slot = await limiter.acquire(
        { run_id: grant.runId, project: found.project, repo, service: svc },
        gone.signal,
        op ? (position, active) => op.queued(position, active) : undefined,
      );
      op?.admitted();
    } catch (err) {
      if (err instanceof GitProxyBusyError) {
        request.log.warn({ git_proxy: { run_id: grant.runId, repo, reason: err.reason } }, 'git proxy busy');
        op?.refused(
          err.reason === 'queue_full'
            ? 'the proxy is busy (queue full)'
            : 'waited too long for a slot (git.proxy_queue_wait_s)',
        );
        if (isPush) return busyPushReply(request, reply, err.message, push!.limits(grant.runId).maxBytes);
        return busyReply(reply, err.message, 'git-upload-pack');
      }
      op?.gone();
      return; // the client is gone
    } finally {
      reply.raw.off('close', onClose);
    }
    if (op) slot = tracedSlot(slot, op);
    if (reply.raw.destroyed) return slot.release('gone');
    holdSlot(request, reply, slot);
  } else if (op) {
    // No limiter: the trace still follows the transfer to its end.
    slot = tracedSlot(undefined, op);
    const traced = slot;
    reply.raw.once('close', () => traced.release(reply.raw.writableFinished ? 'ok' : 'gone'));
  }
  if (isPush) {
    // The checked push goes upstream over https with the master's credential, or over an SSH receive-pack channel with
    // the project's deploy key (VM-962): the same rules, limits and audit for both.
    const send: PushSender = found.ssh
      ? (body, done) =>
          void bridge!.serve(request, reply, found.ssh, false, slot, {
            service: 'git-receive-pack',
            body,
            done,
            capture: true,
          })
      : (body, done) => {
          let answer: Buffer | null = null;
          forward(
            request,
            reply,
            target!,
            found.authorization,
            body,
            (status, error) =>
              done(status === 200, status === 200 ? undefined : (error ?? `upstream HTTP ${status ?? '?'}`), answer),
            slot,
            false,
            (a) => (answer = a),
          );
        };
    return servePush(request, reply, found, repo, grant.runId, grant.push!.branch, push!, send, lfs, grant.node);
  }
  if (found.ssh) return bridge!.serve(request, reply, found.ssh, false, slot);
  const upstreamDone = op ? (status: number | undefined, error?: string) => op.upstream(status, error) : undefined;
  const spoolMb = uploadPackSpoolMb();
  if (spoolMb > 0 && request.method === 'POST' && /\/git-upload-pack(?:\?|$)/.test(request.url)) {
    // A fetch's pack is read from the upstream at full speed and retried when it is cut short (VM-1716).
    const limits = {
      maxBytes: spoolLimitBytes(spoolMb, spoolDir ?? tmpdir()),
      maxMs: UPLOAD_PACK_SPOOL_MAX_MS,
      attempts: UPLOAD_PACK_ATTEMPTS,
      retryDelayMs: 1000,
      ...(spoolDir ? { spoolDir } : {}),
    };
    return forwardUploadPack(request, reply, target!, found.authorization, upstreamDone, slot, limits).catch((err) => {
      request.log.warn({ err }, 'git proxy upload-pack failed');
      slot?.release('error', err instanceof Error ? err.message : String(err));
      if (!reply.raw.headersSent) reply.raw.writeHead(502);
      reply.raw.end();
    });
  }
  forward(request, reply, target!, found.authorization, undefined, upstreamDone, slot);
}

/** A slot (or none, without a limiter) whose bytes and end also go to the run's trace (VM-1570). */
function tracedSlot(inner: GitProxySlot | undefined, op: GitProxyOpTrace): GitProxySlot {
  return {
    opTimeoutMs: inner?.opTimeoutMs ?? Infinity,
    bytes: (direction, n) => {
      inner?.bytes(direction, n);
      op.bytes(direction, n);
    },
    release: (outcome = 'ok', reason) => {
      inner?.release(outcome, reason);
      op.ended(outcome, reason);
    },
    view: (detail) => {
      inner?.view?.(detail);
      op.view(detail);
    },
  };
}

/**
 * The busy answer. A ref advertisement gets 503 with a plain-text body, which git prints as `remote: …`. A pack
 * request (`service`) gets git's own error packet (`ERR …`, HTTP 200): a fetch prints that as `remote error: …`,
 * while for a failed POST it only says "RPC failed; HTTP 503". A push gets {@link busyPushReply}.
 */
function busyReply(reply: FastifyReply, message: string, service?: string): void {
  if (!service) {
    return void reply.code(503).header('retry-after', '60').type('text/plain; charset=utf-8').send(`${message}\n`);
  }
  const line = `ERR ${message}\n`;
  const pkt = `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, '0')}${line}`;
  void reply
    .code(200)
    .header('retry-after', '60')
    .header('cache-control', 'no-cache')
    .type(`application/x-${service}-result`)
    .send(pkt);
}

/**
 * The busy answer to a push that waited too long (VM-949): git push reads a side-band report, so a bare `ERR` packet
 * shows as "protocol error: bad band #69". The request's ref commands are read (its pack is dropped as it arrives, at
 * most `git.push_max_mb` of it: a refused push has no slot, so nothing bounds how many there are) and every ref is
 * refused with the message in report-status, like a refused push (VM-806): git prints
 * `remote: vibem: VibeMachine git proxy is busy …` and `! [remote rejected] … (…busy…)`. A request it cannot read gets
 * the `ERR` packet.
 */
async function busyPushReply(
  request: FastifyRequest,
  reply: FastifyReply,
  message: string,
  maxBytes: number,
): Promise<void> {
  let req: ReceivePackRequest | undefined;
  try {
    const { body } = await readRequest(request, reply, maxBytes, {
      gzip: isGzip(request),
      keep: PUSH_COMMANDS_MAX_BYTES,
    });
    req = parseReceivePack(body);
  } catch {
    req = undefined;
  }
  if (!req?.commands.length) return busyReply(reply, message, 'git-receive-pack');
  void reply
    .code(200)
    .header('retry-after', '60')
    .header('cache-control', 'no-cache')
    .type('application/x-git-receive-pack-result')
    .send(refusalResponse(req, new Map(req.commands.map((c) => [c.ref, message]))));
}

/**
 * Ties a slot to the response: released when it is closed (finished, refused or aborted), ended by force after
 * `git.proxy_op_timeout_min`.
 */
function holdSlot(request: FastifyRequest, reply: FastifyReply, slot: GitProxySlot): void {
  let outcome: 'ok' | 'error' | 'timeout' | undefined;
  const timer = setTimeout(() => {
    outcome = 'timeout';
    request.log.warn('git proxy operation timed out (git.proxy_op_timeout_min)');
    reply.raw.destroy();
    request.raw.destroy();
  }, slot.opTimeoutMs);
  timer.unref?.();
  reply.raw.once('close', () => {
    clearTimeout(timer);
    slot.release(outcome ?? (reply.raw.writableFinished ? 'ok' : 'gone'));
  });
}

/**
 * Streams a request to the upstream and its answer back (`body`: a buffered body instead of the request's;
 * `noThin`: a successful receive-pack ref advertisement is buffered and gets the `no-thin` capability, VM-1271).
 */
function forward(
  request: FastifyRequest,
  reply: FastifyReply,
  target: URL,
  auth: string | undefined,
  body?: Buffer,
  done?: (status: number | undefined, error?: string) => void,
  slot?: GitProxySlot,
  noThin = false,
  /** A push's answer (VM-1996): its bytes (inflated, up to 4 MiB) before `done`; null = too big. */
  capture?: (answer: Buffer | null) => void,
): void {
  const headers: Record<string, string> = {
    'user-agent': String(request.headers['user-agent'] ?? 'git/vibem-proxy'),
    ...(auth ? { authorization: auth } : {}),
  };
  for (const h of ['content-type', ...(body ? [] : ['content-encoding']), 'accept', 'git-protocol']) {
    const v = request.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  if (body) headers['content-length'] = String(body.length);
  reply.hijack();
  const res = reply.raw;
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  // A fetch's pack answer is watched for an upstream that stops sending mid-answer (VM-1716); every traced transfer
  // records the proxy's view when it is stalled, cut or abandoned by the client.
  const fetchPack = isFetchPack(request);
  let answer: IncomingMessage | undefined;
  let stalled: string | undefined;
  const watch =
    slot || fetchPack
      ? watchTransfer(
          request,
          res,
          slot,
          fetchPack ? upstreamIdleMs() : undefined,
          () => upstreamSide(up, answer),
          (r) => {
            stalled = r;
            // The view first: it shows the upstream connection as the stall found it.
            watch?.tell(r);
            up.destroy(new Error(r));
          },
        )
      : undefined;
  const up = send(target, { method: request.method, headers, timeout: 120_000 }, (ures: IncomingMessage) => {
    answer = ures;
    watch?.upstream(ures);
    const out: Record<string, string> = {};
    for (const h of ['content-type', 'cache-control', 'expires', 'pragma', 'content-encoding']) {
      const v = ures.headers[h];
      if (typeof v === 'string') out[h] = v;
    }
    if (noThin && ures.statusCode === 200) {
      const parts: Buffer[] = [];
      let size = 0;
      ures.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 << 20) return void ures.destroy(new Error('the ref advertisement is over 64 MiB'));
        parts.push(chunk);
      });
      ures.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      ures.on('end', () => {
        let adv = Buffer.concat(parts);
        try {
          if (out['content-encoding'] === 'gzip') adv = gunzipSync(adv);
        } catch {
          res.writeHead(502);
          return void res.end();
        }
        delete out['content-encoding'];
        const answer = withNoThin(adv);
        res.writeHead(200, { ...out, 'content-length': String(answer.length) });
        res.end(answer);
        done?.(200);
      });
      return;
    }
    // The provider's challenge would make git ask for (and log) other credentials: a failure stays a plain status.
    res.writeHead(ures.statusCode === 401 ? 502 : (ures.statusCode ?? 502), out);
    // Streamed with backpressure (VM-857): never more than the socket buffers in memory.
    if (slot) ures.on('data', (chunk: Buffer) => slot.bytes('down', chunk.length));
    if (watch) ures.on('data', (chunk: Buffer) => (watch.view.read(chunk.length), watch.view.wrote(chunk.length)));
    const captured = capture ? answerCapture() : undefined;
    if (captured) ures.on('data', captured.add);
    pipeWindowed(ures, res);
    ures.on('end', () => {
      watch?.stop();
      if (capture) capture(captured!.answer(out['content-encoding']));
      done?.(ures.statusCode);
      // Not `ok` in the run's trace and the proxy's counts (VM-2959): git got the upstream's error.
      if ((ures.statusCode ?? 502) >= 400) slot?.release('error', `upstream HTTP ${ures.statusCode ?? '?'}`);
    });
    // pipe() never ends the client's answer when the upstream connection is cut mid-answer: without this the client
    // waited for bytes that could no longer come until its own stall timeout (VM-1716).
    ures.on('error', (err) => {
      // Our own destroy after the client went away (res 'close' below) is the client's end, not the upstream's.
      if (res.destroyed) return;
      const reason = stalled ?? `upstream connection cut mid-answer: ${err.message}`;
      watch?.stop();
      watch?.tell(stalled ?? 'upstream connection cut');
      done?.(undefined, reason);
      slot?.release('error', stalled ?? err.message);
      res.destroy(err);
    });
  });
  up.on('timeout', () => {
    // A client that takes no bytes pauses the upstream read: that is the client's stall, not the upstream's.
    if (res.writableNeedDrain) return;
    up.destroy(new Error('upstream timed out'));
  });
  up.on('error', (err) => {
    watch?.stop();
    if (stalled) watch?.tell(stalled);
    done?.(undefined, err.message);
    slot?.release('error', err.message);
    if (res.headersSent) return void res.end();
    // git prints a plain text answer (`remote: …`): the cause instead of a bare 502 (VM-3176).
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`the master cannot reach the git server ${target.host}: ${err.message}\n`);
  });
  res.on('close', () => up.destroy());
  if (body) {
    slot?.bytes('up', body.length);
    up.end(body);
    return;
  }
  const stream = request.body as NodeJS.ReadableStream | undefined;
  if (request.method === 'POST' && stream && typeof stream.pipe === 'function') {
    if (slot) stream.on('data', (chunk: Buffer) => slot.bytes('up', chunk.length));
    stream.pipe(up);
  } else up.end();
}

/** `POST …/git-upload-pack`: a fetch's pack answer. */
function isFetchPack(request: FastifyRequest): boolean {
  return request.method === 'POST' && /\/git-upload-pack(?:\?|$)/.test(request.url);
}

/**
 * How long a fetch's upstream may send nothing (before or during its answer) while the client takes every byte:
 * `VIBEM_GIT_PROXY_IDLE_S` (default 30). Well under the node's clone watchdog (no progress for 120 s), so a stalled
 * upstream ends at the proxy with a named reason (VM-1716). Git's upload-pack sends keep-alive packets every 5 s while
 * it prepares a pack, so silence this long is a stall.
 */
export function upstreamIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VIBEM_GIT_PROXY_IDLE_S);
  return (Number.isFinite(n) && n > 0 ? n : 30) * 1000;
}

function upstreamSide(up: { socket?: Socket | null } | undefined, answer?: IncomingMessage) {
  const state = !answer
    ? 'no answer yet'
    : answer.complete
      ? 'answer complete'
      : answer.destroyed
        ? 'connection closed'
        : 'answer open';
  return { ports: portsOf(up?.socket), state, complete: answer?.complete === true };
}

interface TransferWatch {
  view: TransferView;
  /** The upstream answer arrived: its socket's ports are kept for the view. */
  upstream(answer: IncomingMessage): void;
  /** Records the proxy's view once (stalled, cut, client gone, client not reading). */
  tell(why: string): void;
  /** A new upstream try (VM-1716 retries): idle time and upstream bytes count from now, the check runs again. */
  restart(): void;
  stop(): void;
}

/**
 * Watches one traced pack transfer (VM-1716). Every `idleMs / 4` (≤ 5 s) it checks: an upstream that sent nothing for
 * `idleMs` while the client took every byte is stalled (`onStall`: the caller ends or retries it and records the view
 * with {@link TransferWatch.tell}); a client that took no
 * bytes for twice that (the answer waits for `drain`) gets the view recorded while its connection is still open, so
 * the kernel's send queue shows whether the bytes sit at the master. A client that goes away before the answer is
 * complete records the view too. `idleMs` undefined: no stall check, only the views.
 */
function watchTransfer(
  request: FastifyRequest,
  res: ServerResponse,
  slot: GitProxySlot | undefined,
  idleMs: number | undefined,
  upstream: () => { ports?: Ports; state: string },
  onStall: (reason: string) => void,
): TransferWatch {
  const view = new TransferView();
  const clientPorts = portsOf(res.socket);
  let upstreamPorts: Ports | undefined;
  // Idle time counts from the request, and again from each drain (a paused read is the client's wait, not upstream's).
  let since = Date.now();
  let drainWait: number | undefined;
  const watchMs = idleMs ?? upstreamIdleMs();
  const tell = (why: string) => {
    const up = upstream();
    const line = view.describe(
      why,
      { ports: clientPorts, buffered: res.writableLength, needDrain: res.writableNeedDrain },
      { ports: up.ports ?? upstreamPorts, state: up.state },
    );
    if (!line) return;
    request.log.warn({ git_proxy: { view: line } }, 'git proxy transfer view');
    slot?.view?.(line);
  };
  const onDrain = () => {
    since = Date.now();
    drainWait = undefined;
  };
  const check = () => {
    const now = Date.now();
    if (res.writableNeedDrain) {
      drainWait ??= now;
      if (now - drainWait >= 2 * watchMs) tell(`the client has taken no bytes for ${secs(now - drainWait)}`);
      return;
    }
    if (idleMs === undefined) return;
    const idle = now - Math.max(view.lastReadAt ?? 0, since);
    if (idle < idleMs) return;
    stop();
    onStall(
      `upstream stalled: no bytes for ${secs(idle)}${view.bytesRead ? ` after ${sizeText(view.bytesRead)}` : ''}`,
    );
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    timer = setInterval(check, Math.max(20, Math.min(5000, Math.floor(watchMs / 4))));
    timer.unref?.();
  };
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  start();
  res.on('drain', onDrain);
  res.on('close', () => {
    stop();
    res.off('drain', onDrain);
    if (!res.writableFinished) tell('client gone');
  });
  return {
    view,
    upstream: (answer) => {
      upstreamPorts = portsOf(answer.socket);
    },
    tell,
    restart: () => {
      stop();
      view.restartUpstream();
      upstreamPorts = undefined;
      since = Date.now();
      if (!res.destroyed) start();
    },
    stop,
  };
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * At most this much of a fetch's pack is spooled before it goes to the client (VM-1716): a few MiB in memory, the rest
 * on disk (VM-1917), so four clones at once (`git.proxy_max_active`) take at most 2 GiB of disk. A full clone of this
 * project's own repo was 120 MiB in December 2026 (VM-2236).
 */
export const UPLOAD_PACK_SPOOL_MAX_BYTES = 512 << 20;
/** One pack may take this share of the free disk: four at once leave half of it (VM-2236). */
const SPOOL_FREE_SHARE = 8;

/**
 * The spool limit in MiB: `VIBEM_GIT_PROXY_SPOOL_MB` (default 512); 0 streams every fetch pack as before VM-1716 (no
 * retry), the switch for an installation where spooling packs on disk does not fit.
 */
export function uploadPackSpoolMb(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.VIBEM_GIT_PROXY_SPOOL_MB;
  const n = raw === undefined || raw.trim() === '' ? UPLOAD_PACK_SPOOL_MAX_BYTES >> 20 : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1024) : 0;
}

/** The spool limit in bytes, lowered on a disk that is nearly full: a bigger pack then streams instead of filling it. */
export function spoolLimitBytes(
  mb: number,
  dir: string,
  free: (dir: string) => number = (d) => {
    // The spool directory is made with its first file: its nearest existing parent is on the same disk.
    let at = d;
    while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
    const s = statfsSync(at);
    return s.bavail * s.bsize;
  },
): number {
  try {
    return Math.min(mb * (1 << 20), Math.floor(free(dir) / SPOOL_FREE_SHARE));
  } catch {
    return mb * (1 << 20); // unknown (no such call on this file system): the spool reports a full disk itself
  }
}

/** Spooling ends after this long: the rest streams, so a client never waits near its own stall timeout (120 s). */
export const UPLOAD_PACK_SPOOL_MAX_MS = 60_000;
/** Upstream tries of a fetch's pack while nothing has gone to the client yet. */
export const UPLOAD_PACK_ATTEMPTS = 3;

/**
 * A fetch's pack (`POST …/git-upload-pack`, VM-1716). The request body (wants/haves, small) is held, the upstream's
 * answer is read at full speed into a spool (a few MiB in memory, the rest in a temp file: VM-1917, concurrent clones of a
 * big repo held whole packs in memory) and only then sent to the client; when the upstream cuts the answer short
 * (seen with GitHub: clones stopped at ~44 of 51 MiB and the client waited forever), the request is sent again, up to
 * {@link UPLOAD_PACK_ATTEMPTS} times. A pack over {@link UPLOAD_PACK_SPOOL_MAX_BYTES} or slower than
 * {@link UPLOAD_PACK_SPOOL_MAX_MS} switches to streaming (with backpressure, as before) and is not retried after that;
 * a cut then ends the client's answer at once instead of leaving it hanging.
 */
export async function forwardUploadPack(
  request: FastifyRequest,
  reply: FastifyReply,
  target: URL,
  auth: string | undefined,
  done?: (status: number | undefined, error?: string) => void,
  slot?: GitProxySlot,
  limits: {
    maxBytes: number;
    maxMs: number;
    attempts: number;
    retryDelayMs: number;
    idleMs?: number;
    /** Where packs beyond `memoryBytes` are spooled (default: the OS temp dir). */
    spoolDir?: string;
    /** Bytes of a pack held in memory (default {@link PACK_SPOOL_MEMORY_BYTES}). */
    memoryBytes?: number;
  } = {
    maxBytes: UPLOAD_PACK_SPOOL_MAX_BYTES,
    maxMs: UPLOAD_PACK_SPOOL_MAX_MS,
    attempts: UPLOAD_PACK_ATTEMPTS,
    retryDelayMs: 1000,
  },
): Promise<void> {
  const raw = await readRequest(request, reply, 64 << 20);
  reply.hijack();
  const res = reply.raw;
  if (raw.over) {
    done?.(undefined, 'the fetch request is over 64 MiB');
    slot?.release('error', 'the fetch request is over 64 MiB');
    res.writeHead(413);
    return void res.end();
  }
  const headers: Record<string, string> = {
    'user-agent': String(request.headers['user-agent'] ?? 'git/vibem-proxy'),
    ...(auth ? { authorization: auth } : {}),
    'content-length': String(raw.body.length),
  };
  for (const h of ['content-type', 'content-encoding', 'accept', 'git-protocol']) {
    const v = request.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  slot?.bytes('up', raw.body.length);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  let current: ReturnType<typeof httpRequest> | undefined;
  let answer: IncomingMessage | undefined;
  let stalled: string | undefined;
  let clientGone = false;
  let streaming = false;
  const watch = watchTransfer(
    request,
    res,
    slot,
    limits.idleMs ?? upstreamIdleMs(),
    () => upstreamSide(current, answer),
    (reason) => {
      stalled = reason;
      // While spooling the try is repeated (its own trace line); once streaming the view shows the connection as is.
      if (streaming) watch.tell(reason);
      current?.destroy(new Error(reason));
    },
  );
  res.on('close', () => {
    clientGone = !res.writableFinished;
    current?.destroy();
  });
  // The client sees nothing while the pack is spooled: tries and spooling together end `maxMs` after the first try,
  // then the answer streams, so the client's own stall watchdog (120 s) never fires first (VM-1716).
  const deadline = Date.now() + limits.maxMs;
  type Outcome = { kind: 'done' } | { kind: 'retry'; reason: string };
  for (let attempt = 1; ; attempt++) {
    stalled = undefined;
    answer = undefined;
    watch.restart();
    const outcome = await new Promise<Outcome>((resolve) => {
      let settled = false;
      const settle = (o: Outcome) => {
        if (settled) return;
        settled = true;
        resolve(o);
      };
      streaming = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The answer cut short: retried while nothing went to the client, else the client's answer ends with it.
      let attemptSpool: PackSpool | undefined;
      const cut = (cause: string) => {
        if (settled) return;
        if (timer) clearTimeout(timer);
        attemptSpool?.discard();
        const reason = stalled ?? cause;
        if (clientGone || res.destroyed) return settle({ kind: 'done' });
        if (!streaming) return settle({ kind: 'retry', reason });
        watch.stop();
        watch.tell(stalled ?? 'upstream connection cut');
        done?.(undefined, stalled ?? `upstream connection cut mid-answer: ${reason}`);
        slot?.release('error', reason);
        res.destroy(new Error(reason));
        settle({ kind: 'done' });
      };
      const up = send(target, { method: 'POST', headers, timeout: 120_000 }, (ures: IncomingMessage) => {
        answer = ures;
        watch.upstream(ures);
        const out: Record<string, string> = {};
        for (const h of ['content-type', 'cache-control', 'expires', 'pragma', 'content-encoding']) {
          const v = ures.headers[h];
          if (typeof v === 'string') out[h] = v;
        }
        // The provider's challenge would make git ask for (and log) other credentials: a failure stays a plain status.
        const status = ures.statusCode === 401 ? 502 : (ures.statusCode ?? 502);
        // Held in a few MiB of memory and a temp file beyond (VM-1917), never as the whole pack in memory.
        const spool = new PackSpool(limits.spoolDir, limits.memoryBytes);
        attemptSpool = spool;
        // A spool file that cannot be written (a full disk, VM-1971) loses bytes: this try is cut (retried while
        // nothing went to the client), never sent short.
        spool.onError((err) => cut(`the pack spool failed: ${err.message}`));
        // Down counts what goes to the client (VM-1797): a cut try's spooled bytes are dropped, never sent.
        const sent = (n: number) => {
          watch.view.wrote(n);
          slot?.bytes('down', n);
        };
        const onData = (chunk: Buffer) => {
          if (!spool.write(chunk)) {
            ures.pause();
            spool.onDrain(() => {
              if (!streaming && !settled) ures.resume();
            });
          }
          if (spool.size > limits.maxBytes) startStreaming();
        };
        const startStreaming = () => {
          if (streaming || settled) return;
          streaming = true;
          if (timer) clearTimeout(timer);
          ures.off('data', onData);
          ures.pause();
          res.writeHead(status, out);
          // What was spooled goes first, then the rest of the answer as it comes (with backpressure).
          void spool.drainTo(res, sent).then((ok) => {
            const failed = spool.error;
            spool.discard();
            if (!ok) {
              if (failed) cut(`the pack spool failed: ${failed.message}`);
              else if (!res.destroyed) res.destroy();
              return;
            }
            if (settled) return;
            ures.on('data', (chunk: Buffer) => sent(chunk.length));
            pipeWindowed(ures, res);
          });
        };
        ures.on('data', (chunk: Buffer) => watch.view.read(chunk.length));
        ures.on('data', onData);
        timer = setTimeout(startStreaming, Math.max(0, deadline - Date.now()));
        timer.unref?.();
        ures.on('aborted', () => cut('the upstream closed the connection'));
        ures.on('error', (err) => cut(err.message));
        ures.on('end', () => {
          if (timer) clearTimeout(timer);
          if (ures.readableAborted) return cut('the upstream closed the connection');
          watch.stop();
          if (streaming) {
            done?.(ures.statusCode);
            return settle({ kind: 'done' });
          }
          // Everything spooled must be on disk before the length is promised (VM-1971): a failed file is a retry.
          void spool.finish().then((err) => {
            if (settled) return;
            if (err) return cut(`the pack spool failed: ${err.message}`);
            res.writeHead(status, { ...out, 'content-length': String(spool.size) });
            void spool.drainTo(res, sent).then((ok) => {
              spool.discard();
              if (ok) res.end();
              else if (!res.destroyed) res.destroy();
            });
            done?.(ures.statusCode);
            settle({ kind: 'done' });
          });
        });
      });
      current = up;
      up.on('timeout', () => {
        if (res.writableNeedDrain) return; // the client's wait, not the upstream's
        up.destroy(new Error('upstream timed out'));
      });
      up.on('error', (err) => cut(err.message));
      up.end(raw.body);
    });
    if (outcome.kind === 'done') return;
    if (clientGone) return;
    if (attempt >= limits.attempts || Date.now() >= deadline) {
      const reason = `${outcome.reason} (${attempt} attempt${attempt === 1 ? '' : 's'})`;
      watch.stop();
      watch.tell(reason);
      done?.(undefined, reason);
      slot?.release('error', reason);
      if (!res.headersSent) res.writeHead(502);
      return void res.end();
    }
    done?.(undefined, `${outcome.reason}; trying again (attempt ${attempt + 1} of ${limits.attempts})`);
    request.log.warn({ attempt, reason: outcome.reason }, 'git proxy upload-pack cut short by the upstream, retrying');
    await new Promise((r) => setTimeout(r, limits.retryDelayMs * attempt));
    if (clientGone) return;
  }
}

/** How much more than its limit a request may send before the proxy hangs up on it instead of reading it out. */
const DROP_REST_FACTOR = 4;

/** What a refused push's ref commands may take: far more than any run's push has. */
const PUSH_COMMANDS_MAX_BYTES = 1 << 20;

const isGzip = (request: FastifyRequest) => String(request.headers['content-encoding'] ?? '') === 'gzip';

/**
 * Reads a request body up to `max` bytes. When it is longer (`over`) the rest is read and dropped, up to
 * {@link DROP_REST_FACTOR} times `max`, so that the client gets its answer (VM-2958); beyond that (`cut`) the connection
 * closes with the answer.
 */
async function readRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  max: number,
  options: Omit<ReadBodyOptions, 'length'> = {},
): Promise<ReadBody & { cut: boolean }> {
  const read = await readBody(request.body, max, { ...options, length: request.headers['content-length'] });
  const cut = read.over && !(await dropRest(request.body as Readable, max * DROP_REST_FACTOR));
  if (cut) reply.raw.setHeader('connection', 'close');
  return { ...read, cut };
}

/**
 * Sends a checked push (the inflated receive-pack request) upstream and streams the upstream's report back; `done`
 * tells whether the upstream took it (`ok`; per-ref results are in git's own report) or why not.
 */
/** Sends a checked push upstream; `done` gets whether the exchange worked and the upstream's answer (VM-1996). */
type PushSender = (body: Buffer, done: (ok: boolean, reason?: string, answer?: Buffer | null) => void) => void;

/**
 * How a sent push ended (VM-1996): HTTP 200 alone is no success — receive-pack reports refused refs (`ng`: a declining
 * hook, push protection, a ruleset, a stale old value) and a failed unpack in its report-status, which is read here.
 */
export function pushOutcome(
  req: Pick<ReceivePackRequest, 'capabilities'>,
  ok: boolean,
  reason: string | undefined,
  answer: Buffer | null | undefined,
): { result: ProxyPushAudit['result']; reason?: string } {
  if (!ok) return { result: 'upstream_error', ...(reason ? { reason } : {}) };
  if (!answer) return { result: 'ok' };
  const sideband = req.capabilities.includes('side-band-64k') || req.capabilities.includes('side-band');
  const report = parseReportStatus(answer, sideband);
  const refused = report ? reportRefusal(report) : null;
  return refused ? { result: 'refused', reason: refused.slice(0, 2000) } : { result: 'ok' };
}

/**
 * An agent's push (task VM-806): the request is held in memory once (at most `git.push_max_mb`, VM-2867), its ref
 * commands and pack checked ({@link checkPush}: own branch only, no deletion or force, blob size, secret shapes) and only then sent
 * upstream with the master's credential (`send`: https, or the SSH bridge's receive-pack for SSH remotes, VM-962). A
 * refusal answers in git's report-status format; every push is audited.
 */
async function servePush(
  request: FastifyRequest,
  reply: FastifyReply,
  found: ResolvedUpstream,
  repo: string,
  runId: string,
  branch: string,
  push: ProxyPushOptions,
  send: PushSender,
  lfs: LfsUpstream,
  node?: true,
): Promise<void> {
  const limits = push.limits(runId);
  const audit = (a: Omit<ProxyPushAudit, 'run_id' | 'project' | 'repo'>) =>
    push.onPush?.({ run_id: runId, project: found.project, repo, ...a, ...(node ? { node } : {}) });
  let raw: ReadBody & { cut: boolean };
  try {
    raw = await readRequest(request, reply, limits.maxBytes, { gzip: isGzip(request) });
  } catch {
    return fail(reply, 400, 'invalid', 'the push could not be read');
  }
  const { body } = raw;
  let req: ReceivePackRequest;
  try {
    req = parseReceivePack(body);
  } catch (err) {
    return fail(reply, 400, 'invalid', `malformed push: ${err instanceof Error ? err.message : String(err)}`);
  }
  const updates = req.commands.map((c) => ({ ref: c.ref, old: c.old, new: c.new }));
  let refused: Map<string, string>;
  if (raw.over) {
    const reason = `the push is over the limit of ${limits.maxBytes >> 20} MiB (git.push_max_mb); push smaller steps`;
    refused = new Map(req.commands.map((c) => [c.ref, reason]));
    if (refused.size === 0) return fail(reply, 413, 'too_large', reason);
  } else {
    try {
      const rules = {
        branch,
        ...(node ? { salvage: salvageBranch(branch) } : {}),
        maxBlobBytes: limits.maxBlobBytes,
        maxBytes: limits.maxBytes,
      };
      let parsed: Promise<ParsedPack> | undefined;
      const read = () => (parsed ??= readRequestPack(req, rules)); // unpacked once for all checks
      refused = await checkPush(req, rules, read);
      const fastForward = await upstreamFastForwards(req, refused, read, found, push.ancestry);
      if (fastForward.size) refused = await checkPush(req, { ...rules, fastForward }, read);
      if (!refused.size) {
        const reason = await missingLfsContents((await read()).objects, found, lfs);
        if (reason) refused = new Map(req.commands.map((c) => [c.ref, reason]));
      }
    } catch (err) {
      const reason = `the pack could not be checked (${err instanceof Error ? err.message : String(err)})`;
      refused = new Map(req.commands.map((c) => [c.ref, reason]));
    }
  }
  if (refused.size) {
    audit({ updates, bytes: raw.size, result: 'refused', reason: [...new Set(refused.values())].join('; ') });
    // git is still sending: it stops on an error status only, and never reads a report.
    if (raw.cut) return fail(reply, 413, 'too_large', [...refused.values()][0]!);
    return void reply
      .code(200)
      .header('content-type', 'application/x-git-receive-pack-result')
      .header('cache-control', 'no-cache')
      .send(refusalResponse(req, refused));
  }
  send(body, (ok, reason, answer) => audit({ updates, bytes: body.length, ...pushOutcome(req, ok, reason, answer) }));
}

/** Why a push may not bring its Git LFS pointers (VM-2888), or undefined: their contents would be nowhere. */
async function missingLfsContents(
  objects: ParsedPack['objects'],
  found: ResolvedUpstream,
  lfs: LfsUpstream,
): Promise<string | undefined> {
  const pointers = pushedLfsPointers(objects);
  if (!pointers.length) return undefined;
  const names = (list: typeof pointers) =>
    `${list
      .slice(0, 5)
      .map((p) => p.path)
      .join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`;
  try {
    const missing = await lfs.missing(found, pointers);
    const lacking = pointers.filter((p) => missing.has(p.oid));
    if (!lacking.length) return undefined;
    return (
      `${names(lacking)} (Git LFS): only the pointer was pushed, the repo's LFS server lacks the contents; upload them ` +
      `first (git lfs push origin HEAD; "git lfs install" makes every push do it), or commit the file without Git LFS`
    );
  } catch (err) {
    const e = asLfsError(err);
    return e.unsupported
      ? `${names(pointers)} (Git LFS): ${e.message}, so the contents would be lost; commit the file without Git LFS`
      : `${names(pointers)} (Git LFS): could not check that the contents are on the repo's LFS server (${e.message}); try again`;
  }
}

/**
 * The refs refused only as non-fast-forward whose old commit the upstream shows under the pack's boundary commits
 * (VM-1999); empty when any other refusal stands (the push is refused anyway) or nothing is confirmed.
 */
async function upstreamFastForwards(
  req: ReceivePackRequest,
  refused: ReadonlyMap<string, string>,
  read: () => Promise<ParsedPack>,
  found: ResolvedUpstream,
  ancestry: PushAncestry | undefined,
): Promise<Set<string>> {
  const confirmed = new Set<string>();
  if (!ancestry || !refused.size || [...refused.values()].some((r) => r !== NON_FAST_FORWARD)) return confirmed;
  const { objects } = await read();
  for (const c of req.commands) {
    if (!refused.has(c.ref)) continue;
    if (!(await ancestry(found, c.old, boundaryCommits(objects, c.new)))) return new Set();
    confirmed.add(c.ref);
  }
  return confirmed;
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
        host?: string | null | undefined;
        readonly?: boolean;
        role?: string;
      }[];
    };
  },
  gitFor: (repo: RepoHostRef) => {
    gitCredential?(): Promise<{ username: string; password: string } | null | undefined>;
  },
  vault?: { reveal(name: string): string },
  /**
   * SSH remotes (VM-960): the project's deploy key and the pinned host keys; absent = SSH repos are not served. A repo
   * with its own `credential` uses that vault key instead (VM-833).
   */
  ssh?: { key(projectId: string): string | null; knownHosts(remote: string): string },
): ReadProxyUpstream {
  const basic = (c: { username: string; password: string }) =>
    `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`;
  return {
    resolve: async ({ runId, scope, projectId, project: slug, repo: name, write }) => {
      const own = projectId ?? repos.runs.get(runId)?.project_id;
      if (!own) return undefined;
      const project = slug ? repos.projects.getBySlug(slug) : repos.projects.get(own);
      if (!project || (project.id !== own && (scope !== 'all' || write))) return undefined;
      const list = repos.repos
        .list(project.id)
        .filter((r) => /^https?:\/\//i.test(r.remote) || (ssh && sshRemote(r.remote)));
      const repo = list.find((r) => r.name === name) ?? list.find((r) => readProxyName(r.remote) === name);
      if (!repo || (write && (repo.readonly || repo.role === 'reference'))) return undefined;
      if (ssh && sshRemote(repo.remote)) {
        // The repo's own key from the vault (VM-833), else the project's deploy key.
        const key = repo.credential ? (vault ? revealOrNull(vault, repo.credential) : null) : ssh.key(project.id);
        if (!key) return undefined;
        return { ssh: { remote: repo.remote, key, knownHosts: ssh.knownHosts(repo.remote) }, project: project.slug };
      }
      if (repo.credential && !vault) return undefined;
      const cred = await repoCredential(repo, {
        reveal: (name) => vault!.reveal(name),
        provider: () => gitFor({ project_id: project.id, host: repo.host ?? null }).gitCredential?.(),
      });
      return { url: repo.remote, project: project.slug, ...(cred ? { authorization: basic(cred) } : {}) };
    },
  };
}

function revealOrNull(vault: { reveal(name: string): string }, name: string): string | null {
  try {
    return vault.reveal(name);
  } catch {
    return null;
  }
}

/** The name a repo has under the proxy (`/git-proxy/<name>.git`): the last path segment of its remote, without `.git`. */
export function readProxyName(remote: string): string | undefined {
  // scp-like SSH remotes (`git@host:owner/repo.git`, VM-960) are no URLs: their path follows the colon.
  const scp = sshRemote(remote) && !/^[a-z+]+:\/\//i.test(remote.trim()) ? remote.trim() : undefined;
  try {
    const name = (scp ? scp.slice(scp.indexOf(':') + 1) : new URL(remote).pathname)
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/\.git$/, '');
    return name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}
