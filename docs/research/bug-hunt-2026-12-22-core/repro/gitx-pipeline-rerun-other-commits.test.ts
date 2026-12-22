// VM-2222: the commits the first `node` step of a pipeline run checked out are kept in the memory of NodeTarget only,
// under the run's id. A rerun from a later step (a new id) and a run resumed after a master restart (an empty map) do
// not have them: their later steps check out the head of the branch as it is now, not what the earlier steps built (after
// a restart: on every node that does not have the run's checkout yet).
// Expected: SPEC §17.45 "Rerun from a step starts a new run of the same pipeline version with the same trigger, commits
// and vars", and "The first node step of a run records the commits it checked out and later node steps check out the
// same ones".
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PipelineRun } from '../../../../packages/shared/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { NodeTarget } from '../../../../packages/master/src/pipelines/targets/node.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
