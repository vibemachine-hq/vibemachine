// The built-in git server when `git http-backend` ends before it read the whole request: only that request fails, and
// its client still gets the answer (VM-2276).
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { BuiltinGitProvider } from './builtin.js';
import { registerGitHttp } from './http.js';
import { GitReadProxy, projectReadProxyUpstream, registerGitReadProxy } from './read-proxy.js';
import { listenOnTestPort } from '../../test/ports.js';

const OWNER = 'vbm_owner'; // secret-scan: allow (fake)
const MiB = 1 << 20;
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const ownerAuth = basic('x', OWNER);

let tmp: string;
let app: FastifyInstance;
let port: number;
let provider: BuiltinGitProvider;
let proxy: GitReadProxy;
let agent: Agent;
let sockets: Set<unknown>;
/** Exceptions nobody caught: each would end the master process. */
let uncaught: string[];
let others: NodeJS.UncaughtExceptionListener[];
const onUncaught = (err: Error) => void uncaught.push(err.message);

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-git-http-'));
  provider = new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl: 'http://127.0.0.1' });
  await provider.createRepo({ name: 'shop', autoInit: true });
  await provider.createRepo({ name: 'small', autoInit: true });
  // Stand-in for a full disk: git gives up on a pack at this size, before it read all of it.
  execFileSync('git', ['-C', provider.repoDir('small'), 'config', 'receive.maxInputSize', '1m']);
  app = Fastify({ bodyLimit: MiB });
  registerGitHttp(app, provider, (secret) => (secret === OWNER ? { kind: 'owner' } : undefined));
  // The git proxy of runs on the same server, as in the app: its upstream is the built-in git server itself.
  proxy = new GitReadProxy();
  registerGitReadProxy(
    app,
    proxy,
    projectReadProxyUpstream(
      {
        runs: { get: () => ({ project_id: 'p' }) },
        projects: { get: () => ({ id: 'p', slug: 'shop' }), getBySlug: () => undefined },
        repos: {
          list: () => [
            { name: 'shop', remote: `http://127.0.0.1:${port}/git/shop.git`, credential: null, provider_access: true },
          ],
        },
      },
      () => ({ gitCredential: () => Promise.resolve({ username: 'owner', password: OWNER }) }),
    ),
  );
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
});
beforeEach(() => {
  agent = new Agent({ keepAlive: true, maxSockets: 1 });
  sockets = new Set();
  uncaught = [];
  // The test runner's own listeners would hide what a plain master process ends on.
  others = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', onUncaught);
});
afterEach(async () => {
  agent.destroy();
  try {
    await backendsGone();
  } finally {
    process.off('uncaughtException', onUncaught);
    for (const l of others) process.on('uncaughtException', l);
  }
});
afterAll(async () => {
  app.server.closeAllConnections();
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

const backendsGone = () =>
  vi.waitFor(() => expect(process.getActiveResourcesInfo().filter((k) => k === 'ProcessWrap')).toEqual([]), {
    timeout: 10_000,
    interval: 20,
  });

/** Sends the whole body on the kept-alive connection, then takes the answer. */
function post(path: string, authorization: string, chunks: Buffer[]): Promise<{ status: number; body: string }> {
  const service = path.slice(path.lastIndexOf('/') + 1);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        agent,
        port,
        host: '127.0.0.1',
        method: 'POST',
        path,
        headers: { authorization, 'content-type': `application/x-${service}-request` },
      },
      (res) => {
        let body = '';
        res.on('data', (d: Buffer) => (body += d.toString('latin1')));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        res.on('error', reject);
      },
    );
    req.on('socket', (s) => sockets.add(s));
    req.on('error', reject);
    const next = (i: number): void => {
      if (i < chunks.length) return void req.write(chunks[i]!, () => next(i + 1));
      req.end();
    };
    next(0);
  });
}
/** git sends its header before it reads the request, so a refused one is an answer without content. */
const refused = { status: 200, body: '' };
const flush = [Buffer.from('0000')];
const oversized = () => Array.from({ length: 24 }, () => randomBytes(MiB));

/** A push of one commit with a file of `size` random bytes: the ref command, then the pack in pieces. */
function push(size: number): { sha: string; chunks: Buffer[] } {
  const dir = mkdtempSync(join(tmp, 'work-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
  git('init', '-q');
  writeFileSync(join(dir, 'video.bin'), randomBytes(size));
  git('add', '.');
  git('commit', '-qm', 'media');
  const sha = git('rev-parse', 'HEAD').toString().trim();
  const pack = execFileSync('git', ['-C', dir, 'pack-objects', '--stdout', '--revs', '-q'], {
    input: 'HEAD\n',
    maxBuffer: 64 * MiB,
  });
  const line = `${'0'.repeat(40)} ${sha} refs/heads/topic\0report-status`;
  const chunks = [Buffer.from(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`)];
  for (let i = 0; i < pack.length; i += MiB) chunks.push(pack.subarray(i, i + MiB));
  return { sha, chunks };
}

it('a fetch request the backend refuses fails alone, and its connection stays usable', async () => {
  const token = await provider.issueScopedToken({
    principal: 'shop',
    tokenName: 'run-1',
    scope: 'read',
    repos: [{ name: 'shop', access: 'read' }],
  });
  const auth = basic(token.username, token.token);
  expect(await post('/git/shop.git/git-upload-pack', auth, oversized())).toEqual(refused);
  expect((await post('/git/shop.git/git-upload-pack', auth, flush)).status).toBe(200);
  await backendsGone();
  expect(sockets.size).toBe(1);
  expect(uncaught).toEqual([]);
}, 30_000);

it('so does one that comes through the git proxy of runs', async () => {
  const run = proxy.issue('01RUN0000000000000000000001');
  const auth = basic(run.username, run.token);
  expect(await post('/git-proxy/shop.git/git-upload-pack', auth, oversized())).toEqual(refused);
  expect((await post('/git-proxy/shop.git/git-upload-pack', auth, flush)).status).toBe(200);
  await backendsGone();
  expect(uncaught).toEqual([]);
}, 30_000);

it('a push git gives up on half-way is refused with git’s report', async () => {
  const answer = await post('/git/small.git/git-receive-pack', ownerAuth, push(16 * MiB).chunks);
  expect(answer.status).toBe(200);
  expect(answer.body).toMatch(/unpack (?!ok)/);
  await backendsGone();
  expect(uncaught).toEqual([]);
}, 30_000);

it('control: a push git takes updates the branch', async () => {
  const { sha, chunks } = push(4 * MiB);
  const answer = await post('/git/shop.git/git-receive-pack', ownerAuth, chunks);
  expect(answer.body).toContain('unpack ok');
  const tip = execFileSync('git', ['-C', provider.repoDir('shop'), 'rev-parse', 'topic'], { encoding: 'utf8' });
  expect(tip.trim()).toBe(sha);
  expect(uncaught).toEqual([]);
}, 30_000);
