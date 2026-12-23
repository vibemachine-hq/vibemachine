/**
 * VM-2429: what the master logs in with at a repo's remote (SPEC §4.2) in the file browser, the dependency scan and the
 * merge scan's cache, with real git against a server that asks for a login. The rule itself: `remote-creds.test.ts`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Repo } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { MergeSecretScan } from '../src/git/merge-scan.js';
import { vulnScanRunner } from '../src/security/vuln-scan.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

/** Asks every request for a login and keeps what it was sent. */
let foreign: Server;
let url: string;
let requests: number;
let received: string[];
let tmp: string;
let db: MasterDatabase;
let app: FastifyInstance | undefined;

beforeEach(async () => {
  requests = 0;
  received = [];
  tmp = await mkdtemp(join(tmpdir(), 'vibem-foreign-'));
  foreign = createServer((req, res) => {
    requests++;
    const auth = req.headers.authorization;
    if (auth?.startsWith('Basic ')) received.push(Buffer.from(auth.slice(6), 'base64').toString());
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end();
  });
  const port = await listenOnTestPort(
    (p) =>
      new Promise<void>((ok, fail) => {
        foreign.once('error', fail);
        foreign.listen(p, '127.0.0.1', () => ok());
      }),
  );
  url = `http://127.0.0.1:${port}/o/x.git`;
  db = memoryDb();
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  db.close();
  foreign.closeAllConnections();
  await new Promise((r) => foreign.close(r));
  await rm(tmp, { recursive: true, force: true });
});

const PROVIDER_LOGIN = 'vibem:fake-admin-token'; // secret-scan: allow (fake)
const provider = new FakeGitProvider();

describe('the login at a repo remote (VM-2429)', () => {
  it('file browser and access test: a repo a project controller added on its own host', async () => {
    const tokens = new TokenService({ repos: db.repos });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: tmp }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      git: new FakeGitProvider(),
    } as never);
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const controller = tokens.create({ scope: `controller:${project.id}` }).secret;
    const owner = tokens.create({ scope: 'owner' }).secret;
    const call = (method: string, path: string, payload?: object, token = controller) =>
      app!.inject({
        method: method as never,
        url: `/api/v1${path}`,
        headers: { authorization: `Bearer ${token}` },
        ...(payload ? { payload } : {}),
      });
    // One connected node (its copy of the repo does not matter here).
    db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    vi.spyOn(app.nodes!, 'protocolOf').mockReturnValue(99);
    vi.spyOn(app.nodes!, 'files').mockResolvedValue({ commit: 'a'.repeat(40), entries: [], truncated: false } as never);

    const added = await call('POST', '/projects/shop/repos', { name: 'x', role: 'code', path: 'x', remote: url });
    expect(added.statusCode, added.body).toBe(201);
    expect((added.json() as Repo).provider_access).toBe(false);
    expect(received).toEqual([]); // adding it asks the host anonymously
    const before = requests;

    const tree = await call('GET', '/projects/shop/files/tree?repo=x');
    expect(tree.statusCode, tree.body).toBe(200);
    expect(requests).toBeGreaterThan(before); // the host was asked
    expect(received).not.toContain(PROVIDER_LOGIN);

    // "Test access" of the same repo.
    const asked = requests;
    const access = await call('POST', '/projects/shop/repos/x/test-access', {}, owner);
    expect(access.statusCode, access.body).toBe(200);
    expect(requests).toBeGreaterThan(asked);
    expect(received).not.toContain(PROVIDER_LOGIN);
  });

  const repoRow = (provider_access = false) => {
    const p = db.repos.projects.create({ slug: 'p', name: 'P' });
    return db.repos.repos.create({
      project_id: p.id,
      name: 'x',
      role: 'code',
      path: 'x',
      remote: url,
      provider_access,
    } as never) as Repo;
  };

  it.each([false, true])('dependency scan: provider access %s', async (access) => {
    const repo = repoRow(access);
    const run = vulnScanRunner({
      repos: db.repos,
      git: provider,
      cacheDir: join(tmp, 'vuln'),
      trivyCache: join(tmp, 'trivy'),
      trivy: { version: async () => 'trivy 0.77.0', scan: async () => '' },
      notice: () => null,
      fileTask: () => null,
    });
    const ctx = {
      params: { repo_id: repo.id },
      log: () => {},
      progress: () => {},
      signal: AbortSignal.timeout(60_000),
    };
    await expect(run(ctx as never)).rejects.toThrow(/git fetch failed/);
    expect(requests).toBeGreaterThan(0);
    expect(received.includes(PROVIDER_LOGIN)).toBe(access);
  });

  it.each([false, true])('merge scan cache (branch paths, build probe): provider access %s', async (access) => {
    const repo = repoRow(access);
    const scan = new MergeSecretScan({ repos: db.repos, git: provider, cacheDir: join(tmp, 'scan') } as never);
    expect(await scan.branchPaths(repo, 'vibem/run-1')).toBeNull();
    expect(await scan.probeBuild(repo, 'a'.repeat(40), null)).toBeNull();
    expect(requests).toBeGreaterThan(0);
    expect(received.includes(PROVIDER_LOGIN)).toBe(access);
  });
});
