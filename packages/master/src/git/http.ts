/**
 * Smart HTTP for the built-in git provider (task 322): `GET /git/<name>.git/info/refs?service=…`,
 * `POST /git/<name>.git/git-upload-pack|git-receive-pack` run `git http-backend` (CGI) over the built-in repos.
 * HTTP Basic auth, password = a credential:
 * - an owner API token (`vbm_…`): every repo, read and write, protected branches included (the master's identity);
 * - a scoped token the provider issued (runs: read for the container, push for the node): only its repos, its scope;
 *   protected branches refused by the repo's pre-receive hook.
 * Anything else gets 401 with a Basic challenge (git then asks its credential helper). Nothing is logged with secrets.
 * Git LFS (VM-2901): `/git/<name>.git/info/lfs/objects/…` with the same credentials ({@link LfsStore}).
 * After a push the ref updates the repo's post-receive hook recorded go to `onPush` (VM-1128: `repo.pushed`,
 * `repo.tagged`).
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { BuiltinAccess, BuiltinGitProvider } from './builtin.js';
import { LFS_REST, LfsStore, serveLfsStore } from './lfs-store.js';
import { parseRefUpdates, type RefUpdate } from './ref-events.js';

/** Resolves an API token secret to its grant kind (TokenService.resolve). */
export type ApiTokenCheck = (secret: string) => { kind: string } | undefined;

/** The ref updates of one push to a built-in repo (provider repo name), after the push finished. */
export type OnBuiltinPush = (repo: string, updates: RefUpdate[]) => void;

const PATH = /^\/git\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\.git(\/(?:info\/refs|git-upload-pack|git-receive-pack|HEAD))$/;

const LFS_PATH = /^\/git\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\.git(\/info\/lfs\/.*)$/;

let backendPath: string | undefined;
function backend(): string {
  backendPath ??= join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');
  return backendPath;
}

export function registerGitHttp(
  app: FastifyInstance,
  provider: BuiltinGitProvider,
  apiToken: ApiTokenCheck,
  onPush?: OnBuiltinPush,
): void {
  void app.register(async (scope) => {
    // Keep pack bodies as raw streams for the CGI.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    scope.route({
      method: ['GET', 'POST', 'PUT'],
      url: '/git/*',
      handler: (request, reply) => serve(request, reply, provider, apiToken, onPush),
    });
  });
}

async function authorize(
  request: FastifyRequest,
  provider: BuiltinGitProvider,
  apiToken: ApiTokenCheck,
): Promise<BuiltinAccess | undefined> {
  const header = request.headers.authorization ?? '';
  if (!header.startsWith('Basic ')) return undefined;
  const decoded = Buffer.from(header.slice(6), 'base64').toString();
  const secret = decoded.slice(decoded.indexOf(':') + 1);
  if (!secret) return undefined;
  if (apiToken(secret)?.kind === 'owner') return { who: 'owner', admin: true, can: () => true };
  return provider.tokenAccess(secret);
}

/** Whether the caller may use the repo; when not, the refusal is sent. */
function allowed(
  reply: FastifyReply,
  provider: BuiltinGitProvider,
  access: BuiltinAccess | undefined,
  name: string,
  need: 'read' | 'write',
): access is BuiltinAccess {
  if (!access) {
    void reply
      .code(401)
      .header('www-authenticate', 'Basic realm="VibeMachine git"')
      .send({ error: { code: 'unauthorized', message: 'git credentials required' } });
    return false;
  }
  // Unknown and forbidden repos look the same (no probing for names).
  if (!existsSync(provider.repoDir(name)) || !access.can(name, need)) {
    void reply.code(404).send({ error: { code: 'not_found', message: 'repository not found' } });
    return false;
  }
  return true;
}

async function serve(
  request: FastifyRequest,
  reply: FastifyReply,
  provider: BuiltinGitProvider,
  apiToken: ApiTokenCheck,
  onPush?: OnBuiltinPush,
): Promise<unknown> {
  const url = new URL(request.url, 'http://x');
  const lfs = LFS_PATH.exec(url.pathname);
  if (lfs && LFS_REST.test(lfs[2]!)) {
    const access = await authorize(request, provider, apiToken);
    return serveLfsStore(request, reply, new LfsStore(provider.repoDir(lfs[1]!)), async (operation) =>
      allowed(reply, provider, access, lfs[1]!, operation === 'upload' ? 'write' : 'read'),
    );
  }
  const m = request.method === 'PUT' ? null : PATH.exec(url.pathname);
  if (!m) return void reply.code(404).send({ error: { code: 'not_found', message: 'not a git repository path' } });
  const [, name, rest] = m as unknown as [string, string, string];
  const service =
    rest === '/info/refs'
      ? url.searchParams.get('service')
      : rest.slice(1) === 'HEAD'
        ? 'git-upload-pack'
        : rest.slice(1);
  if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
    return void reply.code(403).send({ error: { code: 'forbidden', message: 'dumb http is not served' } });
  }
  const access = await authorize(request, provider, apiToken);
  if (!allowed(reply, provider, access, name, service === 'git-receive-pack' ? 'write' : 'read')) return;
  reply.hijack();
  const res = reply.raw;
  // The pack upload of a push (not its ref advertisement): the post-receive hook appends the ref updates here.
  const pushLog =
    onPush && service === 'git-receive-pack' && request.method === 'POST'
      ? join(tmpdir(), `vibem-push-${randomBytes(12).toString('hex')}`)
      : null;
  const child = spawn(backend(), [], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_PROJECT_ROOT: provider.reposDir,
      GIT_HTTP_EXPORT_ALL: '1',
      REMOTE_USER: access.who,
      VIBEM_GIT_ADMIN: access.admin ? '1' : '0',
      ...(pushLog ? { VIBEM_PUSH_LOG: pushLog } : {}),
      PATH_INFO: `/${name}.git${rest}`,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      ...(request.headers['content-encoding']
        ? { HTTP_CONTENT_ENCODING: String(request.headers['content-encoding']) }
        : {}),
      ...(request.headers['git-protocol'] ? { GIT_PROTOCOL: String(request.headers['git-protocol']) } : {}),
    },
  });
  // The backend may exit before it read the whole body: a write error on its stdin belongs to this request alone, its
  // answer and exit code report the failure (as in the SSH bridge, VM-1158; VM-2276).
  child.stdin.on('error', () => undefined);
  if (request.method === 'POST' && request.body && typeof (request.body as NodeJS.ReadableStream).pipe === 'function') {
    const body = request.body as NodeJS.ReadableStream;
    body.pipe(child.stdin);
    // Nobody reads the rest of the body then: drop it, or the client never finishes sending and misses the answer.
    child.stdin.on('close', () => {
      body.unpipe(child.stdin);
      body.resume();
    });
  } else child.stdin.end();
  let head = Buffer.alloc(0);
  let started = false;
  /** Hands output on at the client's pace: the backend waits while the response is full. */
  const send = (chunk: Buffer) => {
    if (res.destroyed || res.write(chunk)) return;
    child.stdout.pause();
    res.once('drain', () => child.stdout.resume());
  };
  child.stdout.on('data', (chunk: Buffer) => {
    if (started) return send(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) return;
    started = true;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of head.subarray(0, end).toString().split('\r\n')) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10) || 200;
      else headers[k] = v;
    }
    res.writeHead(status, headers);
    send(head.subarray(end + 4));
  });
  child.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  child.on('close', () => {
    if (!started && !res.headersSent) res.writeHead(500);
    res.end();
    if (pushLog && onPush) void reportPush(pushLog, name, onPush);
  });
  // The client went away (or the response is done): never leave a backend behind.
  res.on('close', () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    // No drain comes any more: read what is left, or the child never closes and a push is not reported.
    child.stdout.resume();
  });
}

/** Reads and removes a push's ref-update log and hands its updates on (no file: nothing was updated). */
async function reportPush(path: string, repo: string, onPush: OnBuiltinPush): Promise<void> {
  const text = await readFile(path, 'utf8').catch(() => '');
  await rm(path, { force: true }).catch(() => undefined);
  const updates = parseRefUpdates(text);
  if (updates.length === 0) return;
  try {
    onPush(repo, updates);
  } catch {
    // Event publishing must never break git serving.
  }
}
