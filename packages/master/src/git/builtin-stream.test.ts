// The built-in git server hands a pack on at the client's pace, like the read proxy (VM-857, VM-1917), and ends its
// backend when the client leaves (VM-2275).
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { BuiltinGitProvider } from './builtin.js';
import { registerGitHttp } from './http.js';
import { GitReadProxy, projectReadProxyUpstream, registerGitReadProxy } from './read-proxy.js';
import { listenOnTestPort } from '../../test/ports.js';

const OWNER = 'vbm_owner'; // secret-scan: allow (fake)
const auth = `Basic ${Buffer.from(`x:${OWNER}`).toString('base64')}`;
const MiB = 1024 * 1024;
const BLOB = 24 * MiB;
let tmp: string;
let app: FastifyInstance;
let port: number;
let head: string;
let socket: Socket | undefined;
let responses: { url: string; res: ServerResponse }[];
let runAuth: string;

/** Open handles of this process of these kinds: child processes, their pipes. */
const resources = (...kinds: string[]) => process.getActiveResourcesInfo().filter((k) => kinds.includes(k)).length;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-hook-'));
  const provider = new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl: 'http://127.0.0.1' });
  await provider.createRepo({ name: 'media', autoInit: true });
  const dir = join(tmp, 'work');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.compression=0', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      encoding: 'utf8',
    });
  git('init', '-q', dir);
  writeFileSync(join(dir, 'video.bin'), randomBytes(BLOB)); // does not compress
  git('-C', dir, 'add', '.');
  git('-C', dir, 'commit', '-qm', 'media');
  head = git('-C', dir, 'rev-parse', 'HEAD').trim();
  git('-C', provider.repoDir('media'), 'fetch', '-q', dir, `${head}:refs/heads/media`);
  responses = [];
  app = Fastify({ bodyLimit: MiB });
  app.addHook('onRequest', (req, reply, done) => {
    responses.push({ url: req.url, res: reply.raw });
    done();
  });
  registerGitHttp(app, provider, (secret) => (secret === OWNER ? { kind: 'owner' } : undefined));
  // The git proxy of runs on the same server, as in the app: its upstream is the built-in git server itself.
  const proxy = new GitReadProxy();
  registerGitReadProxy(
    app,
    proxy,
    projectReadProxyUpstream(
      {
        runs: { get: () => ({ project_id: 'p' }) },
        projects: { get: () => ({ id: 'p', slug: 'media' }), getBySlug: () => undefined },
        repos: {
          list: () => [
            {
              name: 'media',
              remote: `http://127.0.0.1:${port}/git/media.git`,
              credential: null,
              provider_access: true,
            },
          ],
        },
      },
      () => ({ gitCredential: () => Promise.resolve({ username: 'owner', password: OWNER }) }),
    ),
  );
  const run = proxy.issue('01RUN0000000000000000000001');
  runAuth = `Basic ${Buffer.from(`${run.username}:${run.token}`).toString('base64')}`;
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
}, 60_000);
afterEach(async () => {
  vi.unstubAllEnvs();
  socket?.destroy();
  responses = [];
  await vi.waitFor(() => expect(resources('ProcessWrap')).toBe(0), { timeout: 10_000, interval: 20 });
});
afterAll(async () => {
  app.server.closeAllConnections();
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** Asks for the whole repository like `git clone`; `read`: whether the client takes the answer. */
function clone(read: boolean, base = '/git', authorization = auth): { received: () => number; ended: Promise<void> } {
  const line = (s: string) => `${(s.length + 4).toString(16).padStart(4, '0')}${s}`;
  const body = `${line(`want ${head} side-band-64k ofs-delta no-progress\n`)}0000${line('done\n')}`;
  let received = 0;
  const s = (socket = connect(port, '127.0.0.1'));
  const ended = new Promise<void>((resolve) => s.on('close', () => resolve()));
  s.on('error', () => undefined);
  if (read) s.on('data', (d) => (received += d.length));
  else s.pause();
  s.write(
    `POST ${base}/media.git/git-upload-pack HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: ${authorization}\r\nConnection: close\r\n` +
      `Content-Type: application/x-git-upload-pack-request\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
  );
  return { received: () => received, ended };
}

/** The most the built-in server's answer had queued, in MiB, until it stopped growing. */
async function queued(): Promise<number> {
  let max = 0;
  for (let i = 0, same = 0; i < 200 && same < 20; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const waiting = responses.find((r) => r.url.startsWith('/git/'))?.res.writableLength ?? 0;
    same = waiting > 0 && waiting <= max ? same + 1 : 0;
    max = Math.max(max, waiting);
  }
  expect(max).toBeGreaterThan(0);
  return Math.round(max / MiB);
}

it('a clone waits for a client that does not read', async () => {
  clone(false);
  expect(await queued()).toBeLessThan(8);
}, 60_000);

it('so does a run’s clone through the git proxy, once the pack is over its spool limit', async () => {
  vi.stubEnv('VIBEM_GIT_PROXY_SPOOL_MB', '1'); // instead of the default 96 MiB, so a small pack is enough
  clone(false, '/git-proxy', runAuth);
  expect(await queued()).toBeLessThan(8);
}, 60_000);

it('control: a client that reads gets the whole pack', async () => {
  const c = clone(true);
  await c.ended;
  expect(c.received()).toBeGreaterThan(BLOB);
}, 60_000);

it('the backend of a waiting clone ends when its client leaves', async () => {
  const backend = () => resources('ProcessWrap', 'PipeWrap');
  const before = backend();
  clone(false);
  await queued();
  expect(backend()).toBeGreaterThan(before);
  socket!.destroy();
  // The process and its paused output both go.
  await vi.waitFor(() => expect(backend()).toBe(before), { timeout: 10_000, interval: 20 });
}, 60_000);
