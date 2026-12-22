// VM-2222: a work run kept on a usage limit (VM-1677) resumes on a node the owner drained: LimitedSessions asks only
// whether the node is connected (runs/limit-resume.ts tick, RunService.resumeLimited/resumeRoom), and the drain does not
// count the idle run, so the node reads `cordoned` (drained) and a minute after the reset a run starts on it again.
// Expected: SPEC §4.7 "Drain (task VM-5)": it "stops new runs and lets the active ones finish: `draining` while any is
// left, then `cordoned` with `cordon_reason: drain` …, so the node stays empty until uncordoned".
import type { Node, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import type { RunDispatcher, RunService } from '../../../../packages/master/src/runs/index.js';
import { LIMIT_RESUME_TICK_MS } from '../../../../packages/master/src/runs/limit-resume.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let project: Project;
let node: Node;
let clock: number;
let resumed: string[];
let owner: string;

beforeEach(async () => {
  // Only the interval timers are faked: the kept-session tick is a setInterval started on onReady.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  clock = Date.parse('2026-12-15T10:00:00.000Z');
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
  resumed = [];
  (app as unknown as { runs: RunService }).runs.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    steer: () => Promise.resolve(),
    resume: (run: Run) => {
      resumed.push(run.id);
      return Promise.resolve();
    },
  } as unknown as RunDispatcher);
  vi.spyOn((app as unknown as { nodes: { connected: (id: string) => boolean } }).nodes, 'connected').mockReturnValue(
    true,
  );
  await app.ready();
});
afterEach(async () => {
  await app.close();
  mdb.close();
  vi.useRealTimers();
});


/** A dev run kept on a limit whose account is usable again. */
function keptRun(): Run {
  const account = mdb.repos.accounts.create({
    provider: 'claude',
    name: 'claude-a',
    kind: 'subscription',
    nodes: [node.id],
  });
  const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Kept work' } as never);
  const kept = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'idle',
    reason: 'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account',
    node_id: node.id,
    task_ids: [t.id],
    account_id: account.id,
  } as never) as Run;
  return mdb.repos.runs.update(kept.id, { session_ref: 'S1' }) as Run;
}
const minute = async () => {
  await vi.advanceTimersByTimeAsync(LIMIT_RESUME_TICK_MS);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const post = async (url: string) => {
  const res = await app.inject({ method: 'POST', url: `/api/v1${url}`, headers: { authorization: `Bearer ${owner}` }, payload: {} });
  expect(res.statusCode, res.body).toBeLessThan(300);
};
const state = () => {
  const n = mdb.repos.nodes.get(node.id)!;
  return `${n.status} (${n.cordon_reason ?? 'no reason'})`;
};

it('a kept session does not resume on a drained node; it resumes after the uncordon', async () => {
  mdb.repos.nodes.update(node.id, { status: 'ready' } as never);
  const kept = keptRun();
  await post(`/nodes/${node.id}/drain`);
  // The drain is complete: nothing active is left on the node.
  expect(state()).toBe('cordoned (drain)');
  await minute();
  expect(resumed, `a run started on the drained node, now ${mdb.repos.runs.get(kept.id)!.status}`).toEqual([]);
  await post(`/nodes/${node.id}/uncordon`);
  await minute();
  expect(resumed).toEqual([kept.id]);
});

it('control: on a ready node the kept session resumes within a minute', async () => {
  mdb.repos.nodes.update(node.id, { status: 'ready' } as never);
  const kept = keptRun();
  await minute();
  expect(resumed).toEqual([kept.id]);
});
