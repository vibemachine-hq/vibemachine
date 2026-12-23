// VM-2222: `limits.on_limit: ask` asks the owner only when a run ENDS limited (LimitPolicy.afterRun hangs on afterEnd).
// Since VM-1677 a run that worked 5 minutes keeps its session on a limit and goes idle instead, so the usual limited run
// never asks: no item, no way to answer `fallback`, every run waits for the reset. Same for `wait` past
// `wait.max_hours` with `then: ask`. Expected (SPEC §6.4 task 50): "`ask` = one open `limit` inbox item per project and
// provider (options `wait`, default, and `fallback`)", whichever way the limited run waits.
import { createRequire } from 'node:module';
import type { Node, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import type { NodeService } from '../../../../packages/master/src/nodes/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

// pino is a dependency of the master package, not of the repo root.
const { pino } = createRequire(new URL('../../../../packages/master/package.json', import.meta.url))('pino');
const HOUR = 3_600_000;
let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
let node: Node;
const clock = Date.parse('2026-12-22T10:00:00.000Z');

beforeEach(async () => {
  mdb = memoryDb();
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    git: new FakeGitProvider(),
    now: () => clock,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

/** A dev run hits its account's limit and the node reports the exit; `kept`: it worked 5 min and keeps its session. */
function limitedRun(limits: object, resetInHours: number, kept: boolean): Run {
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha', config_overrides: { limits } } as never);
  const account = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-a',
    kind: 'subscription',
    nodes: [node.id],
  });
  mdb.repos.accounts.update(account.id, {
    state: 'limited',
    limited_until: new Date(clock + resetInHours * HOUR).toISOString(),
  });
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Long work' } as never);
  const created = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-opus-5-6',
    effort: 'low',
    node_id: node.id,
    account_id: account.id,
    task_ids: [task.id],
  } as never) as Run;
  const run = mdb.repos.runs.update(created.id, {
    status: 'running',
    session_ref: 'S1',
    started_at: new Date(clock - HOUR).toISOString(),
  } as never) as Run;
  const nodes = (app as unknown as { nodes: NodeService }).nodes;
  nodes.runReports!.exit(node.id, {
    type: 'run.exit',
    run_id: run.id,
    at: new Date(clock).toISOString(),
    outcome: 'limited',
    reason: 'usage limit reached (five_hour)',
    exit_code: 0,
    oom: false,
    killed: false,
    ...(kept ? { session_kept: true } : {}),
  } as never);
  return mdb.repos.runs.get(run.id) as Run;
}
const asked = () =>
  mdb.repos.inbox
    .list({ project_id: project.id, status: 'open', type: 'limit' } as never)
    .map((i) => i.options.map((o) => o.key));

it('control: a run that ends limited asks the owner', () => {
  expect(limitedRun({ on_limit: 'ask' }, 3, false).status).toBe('limited');
  expect(asked()).toEqual([['wait', 'fallback']]);
});

it('on_limit ask: a run kept on the limit asks the owner too', () => {
  expect(limitedRun({ on_limit: 'ask' }, 3, true).status).toBe('idle');
  expect(asked()).toEqual([['wait', 'fallback']]);
});

it('wait past max_hours with then: ask: a run kept on the limit asks the owner too', () => {
  expect(limitedRun({ on_limit: 'wait', wait: { max_hours: 6, then: 'ask' } }, 72, true).status).toBe('idle');
  expect(asked()).toEqual([['wait', 'fallback']]);
});
