// One full gate per pass of parallel test sessions (task VM-657): the first session of a pass is the gate session (its
// prompt keeps the full suites and gate), the others get targeted checks; a gate session that ends without succeeding
// hands the role to the oldest other active session; with one session at a time nothing changes.
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { FULL_GATE_STEP } from '../prompts/builder.js';
import { effectiveHarness } from '../prompts/preview.js';
import { SecretVault } from '../secrets/vault.js';
import { RunService, type RunDispatcher } from './service.js';
import { testRoleFor } from './test-gate.js';

const FULL_GATE = FULL_GATE_STEP;

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
let nowMs: number;
let steered: { run: string; text: string }[];

const sessions = (n: number) =>
  mdb.repos.projects.update(project.id, {
    config_overrides: { workflow: { max_merge_test_runs: n } },
  } as never) as Project;

beforeEach(() => {
  nowMs = Date.parse('2026-12-03T18:00:00.000Z');
  mdb = memoryDb(nowMs);
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_A', value: 'sk-ant-oat01-abcdef' });
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => nowMs });
  accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_A' }, 'owner');
  const n: Node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.recordHeartbeat(n.id, { runtimes: ['docker'] });
  mdb.repos.nodes.update(n.id, { status: 'ready', settings: { 'runtime.max_runs': 6 } } as never);
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  project = sessions(2);
  steered = [];
  svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => nowMs });
  svc.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    steer: (r: Run, text: string) => {
      steered.push({ run: r.id, text });
      return Promise.resolve();
    },
  } as unknown as RunDispatcher);
});
afterEach(() => mdb.close());

const startTest = async () => {
  nowMs += 60_000;
  return svc.start(mdb.repos.projects.get(project.id) as Project, { mode: 'test' }, 'system');
};
const running = (r: Run) => mdb.repos.runs.update(r.id, { status: 'running' } as never) as Run;
const prompt = (r: Run) => {
  const run = mdb.repos.runs.get(r.id) as Run;
  const gate = mdb.repos.runs.list({ project_id: project.id, mode: 'test' }).find((x) => x.test_role === 'gate');
  return effectiveHarness(
    mdb.repos,
    mdb.repos.projects.get(project.id) as Project,
    'test',
    undefined,
    run.test_role ? { role: run.test_role, gateRunId: gate?.id ?? null } : undefined,
  ).text;
};

describe('gate session of parallel test sessions (VM-657)', () => {
  it('two sessions: exactly one prompt has the full-gate step; the other names the gate session', async () => {
    const a = running(await startTest());
    const b = running(await startTest());
    expect([a.test_role, mdb.repos.runs.get(b.id)?.test_role]).toEqual(['gate', 'tasks']);
    const [pa, pb] = [prompt(a), prompt(b)];
    expect(pa).toContain(FULL_GATE);
    expect(pa).toContain("## You are this pass's gate session");
    expect(pb).not.toContain(FULL_GATE);
    expect(pb).toContain('Run targeted checks for the tasks you verify');
    expect(pb).toContain(`Run ${a.id} is the gate session`);
  });

  it('the gate session ends without succeeding: the oldest other active session takes over and is told', async () => {
    const a = running(await startTest());
    const b = running(await startTest());
    const c = running(await startTest());
    nowMs += 10 * 60_000;
    svc.end(mdb.repos.runs.get(a.id) as Run, 'failed', 'the agent crashed', 'system');
    // The hand-over steer validates its (empty) attachments asynchronously first (VM-2106).
    await vi.waitFor(() => expect(steered).toHaveLength(1));
    expect(mdb.repos.runs.get(b.id)?.test_role).toBe('gate');
    expect(mdb.repos.runs.get(c.id)?.test_role).toBe('tasks');
    expect(steered).toEqual([{ run: b.id, text: expect.stringContaining('You are the gate session now') }]);
    expect(prompt(b)).toContain(FULL_GATE);
    // A session starting later in the pass: the gate session is active, so it verifies only.
    expect((await startTest()).test_role).toBe('tasks');
  });

  it('a gate session that succeeded ran the gate: a later session of the same pass does not run it again', async () => {
    const a = running(await startTest());
    running(await startTest());
    svc.end(mdb.repos.runs.get(a.id) as Run, 'succeeded', 'agent finished', 'system');
    expect(steered).toEqual([]);
    expect((await startTest()).test_role).toBe('tasks');
  });

  it('a new pass (no test session active) starts with a gate session again', async () => {
    const a = running(await startTest());
    svc.end(mdb.repos.runs.get(a.id) as Run, 'succeeded', 'agent finished', 'system');
    expect((await startTest()).test_role).toBe('gate');
  });

  it('test_sessions = 1: no role, the prompt is unchanged', async () => {
    sessions(1);
    const a = await startTest();
    expect(a.test_role ?? null).toBeNull();
    const text = prompt(a);
    expect(text).toContain(FULL_GATE);
    expect(text).not.toContain('gate session');
    expect(text).toBe(effectiveHarness(mdb.repos, mdb.repos.projects.get(project.id) as Project, 'test').text);
  });
});

describe('testRoleFor (VM-657)', () => {
  const r = (over: Partial<Run>): Run =>
    ({ id: 'X', mode: 'test', status: 'running', created_at: '2026-12-03T18:00:00Z', ended_at: null, ...over }) as Run;
  it('gate when none is active or ran in the pass; tasks otherwise; other modes do not count', () => {
    expect(testRoleFor([])).toBe('gate');
    expect(testRoleFor([r({ mode: 'dev', test_role: null })])).toBe('gate');
    expect(testRoleFor([r({ test_role: 'gate' })])).toBe('tasks');
    expect(testRoleFor([r({ test_role: 'tasks' })])).toBe('gate');
    expect(
      testRoleFor([
        r({ test_role: 'tasks' }),
        r({ test_role: 'gate', status: 'succeeded', ended_at: '2026-12-03T18:30:00Z' }),
      ]),
    ).toBe('tasks');
    // Its gate session succeeded before this pass began: a new pass runs the gate again.
    expect(
      testRoleFor([
        r({ test_role: 'tasks', created_at: '2026-12-03T19:00:00Z' }),
        r({ test_role: 'gate', status: 'succeeded', ended_at: '2026-12-03T18:30:00Z' }),
      ]),
    ).toBe('gate');
  });
});
