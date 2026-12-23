// The limit policy asks the owner also when the limited run keeps its session (SPEC §6.4, VM-2328): `on_limit: ask`, and
// `wait` past `wait.max_hours` with `then: ask`.
import type { Node, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import type { NodeService } from '../nodes/service.js';
import { memoryDb } from '../../test/db.js';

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

it('the run waiting for its reset is on the usage-limit notice too', () => {
  const notices = () =>
    mdb.repos.inbox.list({ status: 'open' }).filter((i) => /wait for claude usage limits/.test(i.title));
  limitedRun({ on_limit: 'wait' }, 3, true);
  expect(asked()).toEqual([]);
  expect(notices()).toHaveLength(1);
});

it('with ask there is one question and no notice beside it', () => {
  limitedRun({ on_limit: 'ask' }, 3, true);
  const open = mdb.repos.inbox.list({ status: 'open' }).filter((i) => /usage limits|are limited until/.test(i.title));
  expect(open.map((i) => i.type)).toEqual(['limit']);
});
