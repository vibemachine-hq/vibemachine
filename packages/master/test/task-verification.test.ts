// Task field `verification` (task VM-1746): extra checks on top of the standard verification. Set on create and
// patch (empty or null clears), shown to runs in their task block, and a test run verifies such a task only when the
// handoff (or the verify note) reports each listed check.
import type { Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { assembleContext } from '../src/runs/context.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'ver', name: 'Ver' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

function testRun() {
  const r = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'test',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${r.id}` }).secret;
}

async function call<T>(method: 'POST' | 'PATCH', url: string, payload: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    payload,
  });
  return { status: res.statusCode, body: res.json() as T };
}

const CHECKS = '- run `scripts/cluster-it.sh`\n- check on a 390 px phone';

describe('task verification field (VM-1746)', () => {
  it('is set on create, replaced and cleared on patch; absent by default', async () => {
    const plain = await call<Task>('POST', '/projects/ver/tasks', { title: 'Plain' });
    expect(plain.body.verification ?? null).toBeNull();
    const t = await call<Task>('POST', '/projects/ver/tasks', { title: 'Nodes', verification: `  ${CHECKS}  ` });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.verification).toBe(CHECKS);
    const changed = await call<Task>('PATCH', `/tasks/${t.body.id}`, { verification: 'e2e/screens-settings.spec.ts' });
    expect(changed.body.verification).toBe('e2e/screens-settings.spec.ts');
    const cleared = await call<Task>('PATCH', `/tasks/${t.body.id}`, { verification: null });
    expect(cleared.body.verification).toBeNull();
    const blank = await call<Task>('PATCH', `/tasks/${t.body.id}`, { verification: 'x' });
    expect(
      (await call<Task>('PATCH', `/tasks/${blank.body.id}`, { verification: '   ' })).body.verification,
    ).toBeNull();
  });

  it('a test run cannot verify until the handoff reports every listed check', async () => {
    const t = (await call<Task>('POST', '/projects/ver/tasks', { title: 'Gate', verification: CHECKS })).body;
    mdb.repos.tasks.update(t.id, { status: 'review', handoff: 'Done: the code. scripts/cluster-it.sh: done.' });
    const token = testRun();
    const refused = await call<{ error: { code: string; details: { missing: string[] } } }>(
      'POST',
      `/tasks/${t.id}/verify`,
      {},
      token,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('verification_unreported');
    expect(refused.body.error.details.missing).toEqual(['check on a 390 px phone']);
    expect(mdb.repos.tasks.get(t.id)!.status).toBe('review');
    // The verify note may carry the missing report.
    const ok = await call<Task>(
      'POST',
      `/tasks/${t.id}/verify`,
      { note: 'Check on a 390 px phone: done, screenshot attached' },
      token,
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.status).toBe('done');
  });

  it('tasks without the field, and the owner, verify as before', async () => {
    const plain = (await call<Task>('POST', '/projects/ver/tasks', { title: 'No checks' })).body;
    mdb.repos.tasks.update(plain.id, { status: 'review' });
    expect((await call<Task>('POST', `/tasks/${plain.id}/verify`, {}, testRun())).status).toBe(200);
    const listed = (await call<Task>('POST', '/projects/ver/tasks', { title: 'Owner', verification: CHECKS })).body;
    mdb.repos.tasks.update(listed.id, { status: 'review' });
    expect((await call<Task>('POST', `/tasks/${listed.id}/verify`, {})).status).toBe(200);
  });

  it("runs see the checks in their task block and the test run's queue; no field, no block", () => {
    const base = {
      run: { id: 'R1', mode: 'dev' },
      project: { name: 'Ver', slug: 'ver' },
      harness: 'harness',
      state: null,
      answers: [],
      memory: [],
      lastSummary: null,
      budgetTokens: 10_000,
    };
    const task = (over: Partial<Task>) =>
      ({
        id: 'T1',
        key: 'VER-1',
        title: 'T',
        status: 'in_progress',
        priority: 1,
        description: 'd',
        acceptance: ['works'],
        handoff: null,
        assumptions: [],
        labels: [],
        ...over,
      }) as Task;
    const withChecks = assembleContext({ ...base, task: task({ verification: CHECKS }) } as never).prompt;
    expect(withChecks).toContain(
      'Verification (on top of the standard checks; report each one in the handoff: done, or not possible and why):\n' +
        CHECKS,
    );
    const without = assembleContext({ ...base, task: task({ verification: null }) } as never).prompt;
    expect(without).not.toContain('Verification');
    expect(assembleContext({ ...base, task: task({}) } as never).prompt).toBe(without);
    const queue = assembleContext({
      ...base,
      run: { id: 'R2', mode: 'test' },
      task: task({}),
      queue: [task({ id: 'T2', key: 'VER-2', status: 'review', verification: CHECKS })],
    } as never).prompt;
    expect(queue).toContain('  Verification (also check these; verify refuses checks the handoff does not report):');
    expect(queue).toContain('    - check on a 390 px phone');
  });
});
