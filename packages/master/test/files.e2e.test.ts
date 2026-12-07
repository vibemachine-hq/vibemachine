// File browser API (task 167): a real master and a joined node agent whose `files` handler is the real FileBrowser
// over a fixture repo — tree/read/search/diff at a ref and in a live run worktree, scopes, errors.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FilesDiff, FilesRead, FilesSearch, FilesTree, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileBrowser } from '../../node/src/files.js';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let root: string;
let app: FastifyInstance;
let db: MasterDatabase;
let url: string;
let owner: string;
let ctlOther: string;
let agent: NodeAgent;
let project: Project;
let runId: string;
let mainSha: string;

// Variables that point git at another repository (git exports them to hooks; worktrees): removed from this test
// worker's environment, so the fixture commands work in their temp dirs, never in the checkout the test runs from, and
// the node's file browser reads the fixture copy (VM-1069).
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
])
  delete process.env[k];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' })
    .toString()
    .trim();

async function get<T>(path: string, bearer = owner): Promise<{ status: number; body: T }> {
  const res = await fetch(`${url}/api/v1${path}`, { headers: { authorization: `Bearer ${bearer}` } });
  return { status: res.status, body: (await res.json()) as T };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'vibem-files-api-'));
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: join(root, 'master') }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  // Retries EADDRINUSE: another worker may take the port between the check and the bind (VM-730).
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  url = `http://127.0.0.1:${port}`;

  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
  ctlOther = tokens.create({ scope: `controller:${other.id}` }).secret;
  db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'app',
    role: 'workspace',
    remote: 'http://git/app.git',
  } as never);

  // Fixture repo → browse copy and a live session worktree, laid out like the node's workspace manager does.
  const src = join(root, 'src');
  mkdirSync(join(src, 'src'), { recursive: true });
  writeFileSync(join(src, 'README.md'), '# Shop\n');
  writeFileSync(join(src, 'src', 'cart.ts'), 'export const tax = 1;\n');
  mkdirSync(join(src, 'assets'));
  writeFileSync(join(src, 'assets', 'inter.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 255]));
  git(src, 'init', '-q', '-b', 'main');
  git(src, 'add', '-A');
  git(src, 'commit', '-q', '-m', 'init');
  mainSha = git(src, 'rev-parse', 'HEAD');
  const ws = join(root, 'node', 'shop');
  mkdirSync(join(ws, 'browse'), { recursive: true });
  // The node's browse copy of WorkspaceManager.syncBrowseCopy (VM-955; the run path has no mirrors any more): remote
  // branches only as refs/remotes/origin/*.
  const copy = join(ws, 'browse', 'app.git');
  git(root, 'clone', '-q', '--bare', src, copy);
  git(copy, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(copy, 'fetch', '-q', '--prune', 'origin');
  git(copy, 'update-ref', '-d', 'refs/heads/main');

  const join_ = app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: url, joinToken: join_.secret, name: 'pi', hello: nodeHello() });
  const browser = new FileBrowser(join(root, 'node'));
  agent = new NodeAgent({
    master: url,
    token: joined.token,
    hello: () => nodeHello({ arch: 'arm64' }),
    heartbeat: () => ({ cpu: 1 }),
    files: (req) => browser.handle(req),
  });
  agent.start();
  const end = Date.now() + 8000;
  while (agent.state !== 'connected' && Date.now() < end) await new Promise((r) => setTimeout(r, 20));

  const node = db.repos.nodes.list()[0]!;
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never);
  db.repos.runs.update(run.id, { status: 'running', node_id: node.id } as never);
  runId = run.id;
  const session = join(ws, 'sessions', run.id);
  mkdirSync(session, { recursive: true });
  git(root, 'clone', '-q', src, join(session, 'ws'));
  writeFileSync(join(session, 'state.json'), JSON.stringify({ branch: 'b', repos: [{ name: 'app', base: mainSha }] }));
  writeFileSync(join(session, 'ws', 'src', 'cart.ts'), 'export const tax = 2; // live edit\n');
});
afterAll(async () => {
  agent?.stop();
  await app?.close();
  db?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('file browser API (task 167)', () => {
  it('tree, read, search at the default branch through the node browse copy', async () => {
    const tree = await get<FilesTree>('/projects/shop/files/tree');
    expect(tree.status).toBe(200);
    expect(tree.body.commit).toBe(mainSha);
    expect(tree.body.entries.map((e) => e.path)).toEqual([
      'README.md',
      'assets',
      'assets/inter.woff2',
      'src',
      'src/cart.ts',
    ]);
    const read = await get<FilesRead>('/projects/shop/files/read?path=src/cart.ts');
    expect(read.body).toMatchObject({ mime: 'text/typescript', encoding: 'utf8', content: 'export const tax = 1;\n' });
    const search = await get<FilesSearch>('/projects/shop/files/search?q=tax');
    expect(search.body.matches).toEqual([{ path: 'src/cart.ts', line: 1, text: 'export const tax = 1;' }]);
  });

  it('raw downloads a binary the viewer cannot show, as an attachment (VM-692)', async () => {
    const read = await get<FilesRead>('/projects/shop/files/read?path=assets/inter.woff2');
    expect(read.body).toMatchObject({ content: null, hint: 'Binary file (8 B): use Download to open it.' });
    const res = await fetch(`${url}/api/v1/projects/shop/files/raw?path=assets/inter.woff2`, {
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="inter.woff2"; filename*=UTF-8''inter.woff2`,
    );
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 255]));
    const live = await fetch(`${url}/api/v1/projects/shop/files/raw?run=${runId}&path=src/cart.ts`, {
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(await live.text()).toContain('live edit');
    expect((await get('/projects/shop/files/raw?path=missing.bin')).status).toBe(404);
    expect((await get('/projects/shop/files/raw?path=assets/inter.woff2', ctlOther)).status).toBe(403);
  });

  it('a live run worktree shows uncommitted changes; diff against the session base', async () => {
    const tree = await get<FilesTree>(`/projects/shop/files/tree?run=${runId}`);
    expect(tree.body.entries.find((e) => e.path === 'src/cart.ts')?.status).toBe('M');
    const read = await get<FilesRead>(`/projects/shop/files/read?run=${runId}&path=src/cart.ts`);
    expect(read.body.content).toContain('live edit');
    const diff = await get<FilesDiff>(`/projects/shop/files/diff?run=${runId}`);
    expect(diff.body).toMatchObject({ base: mainSha, head: 'worktree' });
    expect(diff.body.files).toEqual([{ path: 'src/cart.ts', status: 'M', additions: 1, deletions: 1 }]);
  });

  it('errors: missing path/q, unknown ref or file, ended runs, other projects, traversal', async () => {
    expect((await get('/projects/shop/files/read')).status).toBe(400);
    expect((await get('/projects/shop/files/search')).status).toBe(400);
    expect((await get('/projects/shop/files/tree?ref=nope')).status).toBe(404);
    expect((await get('/projects/shop/files/read?path=missing.txt')).status).toBe(404);
    expect((await get('/projects/shop/files/read?path=../etc/passwd')).status).toBe(400);
    expect((await get('/projects/shop/files/tree?ref=--upload-pack=x')).status).toBe(400);
    expect((await get('/projects/shop/files/tree?repo=nope')).status).toBe(404);
    // A repo no node has a copy of yet: an empty tree, not a 404 (task 451); reading a file of it is still a 404.
    const project = db.repos.projects.resolve('shop')!;
    if (!db.repos.repos.list(project.id).some((r) => r.name === 'lib')) {
      db.repos.repos.create({
        provider_access: true,
        project_id: project.id,
        name: 'lib',
        role: 'code',
        path: 'lib',
        remote: 'http://git/lib.git',
      } as never);
    }
    const empty = await get('/projects/shop/files/tree?repo=lib');
    expect([empty.status, empty.body]).toEqual([200, { commit: '', entries: [], truncated: false, no_copy: true }]);
    expect((await get('/projects/shop/files/read?repo=lib&path=README.md')).status).toBe(404);
    expect((await get('/projects/shop/files/tree', ctlOther)).status).toBe(403);
    const ended = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    db.repos.runs.update(ended.id, { status: 'succeeded' } as never);
    const gone = await get<{ error: { message: string } }>(`/projects/shop/files/tree?run=${ended.id}`);
    expect(gone.status).toBe(409);
    expect(gone.body.error.message).toContain(`ref=vibem/run-${ended.id}`);
  });
});
