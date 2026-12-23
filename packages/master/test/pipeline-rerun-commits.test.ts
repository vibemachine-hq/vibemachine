/**
 * VM-2476 (SPEC §17.45.2, §17.45.5): the commits the first node step of a pipeline run checked out stay on the run. A
 * rerun and a run resumed after a master restart deploy what was built, not the head the branch has by then.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PipelineRun } from '@vibem/shared';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { NodeTarget } from '../src/pipelines/targets/node.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
let db: MasterDatabase;
let app: FastifyInstance | undefined;
let tokens: TokenService;
let vault: SecretVault;
let owner: string;
/** The head of the repo's merge branch: what a step without a checkout gets. */
let head: string;
/** `<step command> <commit it ran on>`, in order. */
let ran: string[];
/** Commands that fail on their node. */
let failing: Set<string>;
/** What the check step (an http request) does: passes, or waits until it is aborted. */
let check: (signal: AbortSignal) => Promise<void>;
let checks: number;

type Dispatch = ConstructorParameters<typeof NodeTarget>[0]['scripts']['dispatch'];
/** Checkouts the nodes keep for a run (protocol 42): a later script with the same key uses what is there. */
let kept: Map<string, string>;
/** Nodes that run nothing: they check out what they are told to, else the head of the merge branch. */
const dispatch = (async (
  _ctx: unknown,
  script: { display: string; node?: string; workspace_key?: string; checkout?: { commits?: Record<string, string> } },
) => {
  const node = script.node ?? 'builder';
  const place = `${node} ${script.workspace_key}`;
  const commit = kept.get(place) ?? script.checkout?.commits?.app ?? head;
  kept.set(place, commit);
  ran.push(`${script.display} ${commit.slice(0, 4)}`);
  const res = { exit_code: failing.has(script.display) ? 1 : 0, output: '', commits: { app: commit } };
  return { res, node: { id: node, name: node }, shared: true };
}) as unknown as Dispatch;

/** A master on the same database, as after a restart. */
async function boot(): Promise<FastifyInstance> {
  const a = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_GIT_PROVIDER: 'none' }),
    logger: createLogger({ level: 'silent' } as never),
    db,
    tokens,
    vault,
    pipelineTargets: {
      node: new NodeTarget({ scripts: { dispatch } }),
      http: {
        run: async (ctx) => {
          checks++;
          await check(ctx.signal);
          return { exit_code: 0 };
        },
      },
    },
  });
  await a.ready();
  return a;
}

beforeEach(async () => {
  db = memoryDb();
  [head, ran, failing, kept, checks] = [A, [], new Set(), new Map(), 0];
  check = () => Promise.resolve();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({ project_id: shop.id, name: 'app', role: 'workspace', remote: 'http://git:3000/x/app.git' });
  db.repos.nodes.create({ name: 'web', arch: 'amd64' });
  app = await boot();
  const made = await call('POST', '/pipelines', {
    project: 'shop',
    yaml: `
name: release
steps:
  - {name: build, target: {node: {}}, run: build}
  - {name: check, target: {http: {url: 'https://ci.example.com/ok'}}, resume_after_restart: true}
  - {name: deploy, target: {node: {node: web}}, run: deploy}`,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
});
afterEach(async () => {
  await app?.close();
  db.close();
});

async function call(method: string, url: string, payload?: object) {
  const res = await app!.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}
const start = async (url: string): Promise<string> => {
  const r = await call('POST', url, {});
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return (r.body as unknown as PipelineRun).id;
};
const status = (id: string, want: string) =>
  expect.poll(() => db.repos.pipelineRuns.get(id)!.status, { timeout: 15_000 }).toBe(want);

it('control: the branch moves during a run: the step on the other node stays on the commit the first one got', async () => {
  check = async () => void (head = B);
  await status(await start('/pipelines/release/run?project=shop'), 'succeeded');
  expect(ran).toEqual(['build aaaa', 'deploy aaaa']);
});

it('a rerun from the failed deploy step deploys the commit that was built', async () => {
  failing.add('deploy');
  const id = await start('/pipelines/release/run?project=shop');
  await status(id, 'failed');
  head = B;
  failing.clear();
  await status(await start(`/pipeline-runs/${id}/rerun`), 'succeeded');
  expect(ran).toEqual(['build aaaa', 'deploy aaaa', 'deploy aaaa']);
});

it('a run resumed after a master restart deploys the commit it built', async () => {
  check = (signal) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const id = await start('/pipelines/release/run?project=shop');
  await expect.poll(() => checks).toBe(1);
  await app!.close();
  head = B;
  check = () => Promise.resolve();
  app = await boot();
  await status(id, 'succeeded');
  expect([checks, ...ran]).toEqual([2, 'build aaaa', 'deploy aaaa']);
});

it('a rerun from the first step uses the commits of the old run too', async () => {
  const id = await start('/pipelines/release/run?project=shop');
  await status(id, 'succeeded');
  head = B;
  const again = await call('POST', `/pipeline-runs/${id}/rerun`, { from_step: 'build' });
  expect(again.body).toMatchObject({ rerun_of: id, commits: { app: A } });
  await status(again.body.id as string, 'succeeded');
  expect(ran.slice(2)).toEqual(['build aaaa', 'deploy aaaa']);
  // A new run is what takes the new head.
  await status(await start('/pipelines/release/run?project=shop'), 'succeeded');
  expect(ran.slice(4)).toEqual(['build bbbb', 'deploy bbbb']);
});

it('a rerun leaves out the commit of a repo the project no longer has: a node refuses it', async () => {
  failing.add('deploy');
  const id = await start('/pipelines/release/run?project=shop');
  await status(id, 'failed');
  db.repos.pipelineRuns.update(id, { commits: { app: A, gone: B } });
  const again = await call('POST', `/pipeline-runs/${id}/rerun`, {});
  expect(again.body.commits).toEqual({ app: A });
  await status(again.body.id as string, 'failed');
});

it('the rerun of a run from before the commits were recorded says that it takes the branch as it is now', async () => {
  failing.add('deploy');
  const id = await start('/pipelines/release/run?project=shop');
  await status(id, 'failed');
  db.repos.pipelineRuns.update(id, { commits: null });
  head = B;
  failing.clear();
  const rerun = await start(`/pipeline-runs/${id}/rerun`);
  await status(rerun, 'succeeded');
  expect(ran.at(-1)).toBe('deploy bbbb');
  expect(db.repos.pipelineRuns.logs(rerun).deploy).toContain('the commits of the earlier steps are not known');
  expect(db.repos.pipelineRuns.get(rerun)!.commits).toEqual({ app: B });
});
