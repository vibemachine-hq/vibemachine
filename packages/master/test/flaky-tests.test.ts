// The flaky-test registry (task VM-1669): one record per test, the second occurrence files exactly one task (label
// flaky), later ones note it, a closed task is filed anew, a hand-filed task naming the test is linked, the owner's
// quarantine (owner only) and the start-up linking of open flaky tasks. Over a real app on the memoryDb template.
import type { FlakyTest, FlakyTestReportResult, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import {
  errorSignature,
  FlakyTestService,
  normalizeFile,
  testFileOf,
  UMBRELLA_LABEL,
  WHOLE_FILE,
} from '../src/tasks/flaky-tests.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let controller: string;
let project: Project;
let n = 0;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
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
beforeEach(async () => {
  n += 1;
  project = (await call<Project>('POST', '/projects', { name: `Flaky ${n}`, slug: `flaky-${n}` })).body;
  controller = tokens.create({ scope: `controller:${project.id}` }).secret;
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

function runToken(): { id: string; token: string } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'test',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return { id: run.id, token: tokens.create({ scope: `run:${run.id}` }).secret };
}

const FILE = 'e2e/screens-chat.spec.ts';
const NAME = 'chat: controller chat status bar and composer';
const report = async (body: object = {}, bearer = owner) =>
  call<FlakyTestReportResult>(
    'POST',
    `/projects/${project.slug}/flaky-tests`,
    { file: FILE, name: NAME, ...body },
    bearer,
  );
const flakyTasks = () => mdb.repos.tasks.list(project.id).filter((t) => t.labels.includes('flaky'));
const notesOf = (t: Pick<Task, 'id'>) => mdb.repos.taskNotes.list(t.id).map((x) => x.text);
const list = async (query = '') =>
  (await call<{ items: FlakyTest[] }>('GET', `/projects/${project.slug}/flaky-tests${query}`)).body.items;

describe('flaky-test registry (VM-1669)', () => {
  it('records the first occurrence, files one task at the second and notes it after that', async () => {
    const run1 = runToken();
    const first = await report({ error: 'Error: bar right below the header' }, run1.token);
    expect(first.status).toBe(200);
    expect(first.body.action).toBe('recorded');
    expect(first.body.test).toMatchObject({ file: FILE, name: NAME, occurrences: 1, runs: [run1.id], task_id: null });
    expect(flakyTasks()).toHaveLength(0);

    const run2 = runToken();
    const second = await report({}, run2.token);
    expect(second.body.action).toBe('task_created');
    expect(second.body.test.occurrences).toBe(2);
    expect(second.body.test.runs).toEqual([run1.id, run2.id]);
    const [task] = flakyTasks();
    expect(task).toBeDefined();
    expect(second.body.test).toMatchObject({ task_id: task!.id, task_key: task!.key });
    expect(task!.title).toBe(`Flaky test: ${NAME} (screens-chat.spec.ts)`);
    expect(task!.type).toBe('bug');
    expect(task!.description).toContain('bar right below the header');

    const third = await report({ file: `./${FILE}`, error: 'Error: again' });
    expect(third.body.action).toBe('task_noted');
    expect(third.body.test.occurrences).toBe(3);
    // Every report's time (VM-1671: the card's trend per day), oldest first.
    expect(third.body.test.seen).toHaveLength(3);
    expect(third.body.test.seen[0]).toBe(first.body.test.first_seen_at);
    expect(third.body.test.seen[2]).toBe(third.body.test.last_seen_at);
    expect([...third.body.test.seen].sort()).toEqual(third.body.test.seen);
    expect(flakyTasks()).toHaveLength(1);
    expect(notesOf(task!).join('\n')).toContain('occurrence 3');
    expect(await list()).toHaveLength(1);
  });

  it('files a fresh task when the linked one was closed and the test flakes again', async () => {
    await report();
    const created = (await report()).body;
    mdb.repos.tasks.update(created.test.task_id!, { status: 'done' } as never);
    const again = (await report()).body;
    expect(again.action).toBe('task_reopened');
    expect(again.test.task_id).not.toBe(created.test.task_id);
    const open = flakyTasks().filter((t) => t.status !== 'done');
    expect(open).toHaveLength(1);
    expect(open[0]!.description).toContain('came back after');
  });

  it('links an open flaky task filed by hand that names the test instead of filing another', async () => {
    const byHand = (
      await call<Task>('POST', `/projects/${project.slug}/tasks`, {
        title: `Flaky e2e: screens-chat '${NAME}'`,
        labels: ['flaky'],
        description: `${FILE} failed once`,
      })
    ).body;
    await report();
    const second = (await report()).body;
    expect(second.action).toBe('task_noted');
    expect(second.test.task_id).toBe(byHand.id);
    expect(flakyTasks()).toHaveLength(1);
  });

  it('links a hand-filed task that names the test also when an older task of the test is closed (VM-2307)', async () => {
    await report();
    const old = (await report()).body.test.task_key!;
    expect((await call('POST', `/tasks/${old}/done`, { note: 'fixed' })).status).toBe(200);
    const byHand = await call<Task>('POST', `/projects/${project.slug}/tasks`, {
      title: `Flaky again: ${NAME}`,
      description: `\`${FILE}\` › ${NAME} failed and passed on the rerun.`,
      type: 'bug',
      labels: ['flaky'],
    });
    expect(byHand.status, JSON.stringify(byHand.body)).toBe(201);
    expect((await report()).body).toMatchObject({ action: 'task_noted', test: { task_key: byHand.body.key } });
    expect(flakyTasks()).toHaveLength(2);
  });

  it('files nothing for a quarantined test whose task was closed, until the quarantine is lifted (VM-2307)', async () => {
    await report();
    const { test } = (await report()).body;
    const quarantine = (quarantined: boolean) =>
      call('PATCH', `/projects/${project.slug}/flaky-tests/${test.id}`, { quarantined });
    expect((await quarantine(true)).status).toBe(200);
    const done = await call('POST', `/tasks/${test.task_key}/done`, { note: 'the owner quarantined the test' });
    expect(done.status).toBe(200);
    for (const occurrences of [3, 4]) {
      expect((await report()).body).toMatchObject({ action: 'recorded', test: { occurrences } });
    }
    expect(flakyTasks()).toHaveLength(1);
    expect((await quarantine(false)).status).toBe(200);
    expect((await report()).body.action).toBe('task_reopened');
    expect(flakyTasks()).toHaveLength(2);
  });

  it('keeps one record per test: other names and files are their own records', async () => {
    await report();
    await report({ name: 'chat: another test' });
    await report({ file: 'packages/web/src/x.test.ts' });
    const items = await list();
    expect(items).toHaveLength(3);
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
    expect((await list(`?filter[file]=${encodeURIComponent(FILE)}`)).map((i) => i.name).sort()).toEqual([
      'chat: another test',
      NAME,
    ]);
  });

  it('quarantine: the owner sets and lifts it, the list filters it, the task gets notes; others are refused', async () => {
    await report();
    const t = (await report()).body.test;
    const run = runToken();
    for (const bearer of [controller, run.token]) {
      const refused = await call(
        'PATCH',
        `/projects/${project.slug}/flaky-tests/${t.id}`,
        { quarantined: true },
        bearer,
      );
      expect(refused.status).toBe(403);
    }
    const on = await call<FlakyTest>('PATCH', `/projects/${project.slug}/flaky-tests/${t.id}`, {
      quarantined: true,
      reason: 'timing on the phone chrome',
    });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({
      quarantined: true,
      quarantined_by: 'owner',
      quarantine_reason: 'timing on the phone chrome',
    });
    expect((await list('?filter[quarantined]=true')).map((i) => i.id)).toEqual([t.id]);
    expect(await list('?filter[quarantined]=false')).toEqual([]);
    // A quarantined test still reports and counts.
    expect((await report()).body.test).toMatchObject({ occurrences: 3, quarantined: true });
    const off = await call<FlakyTest>('PATCH', `/projects/${project.slug}/flaky-tests/${t.id}`, { quarantined: false });
    expect(off.body).toMatchObject({ quarantined: false, quarantined_by: null, quarantine_reason: null });
    const notes = notesOf({ id: t.task_id! }).join('\n');
    expect(notes).toContain('Quarantined by owner: timing on the phone chrome');
    expect(notes).toContain('Quarantine lifted by owner');
    // Another project's test id is not found.
    const other = (await call<Project>('POST', '/projects', { name: `Other ${n}`, slug: `other-${n}` })).body;
    expect((await call('PATCH', `/projects/${other.slug}/flaky-tests/${t.id}`, { quarantined: true })).status).toBe(
      404,
    );
  });

  it('runs and controllers report and read their own project only', async () => {
    const run = runToken();
    expect((await report({}, run.token)).status).toBe(200);
    expect((await report({}, controller)).status).toBe(200);
    const other = (await call<Project>('POST', '/projects', { name: `Else ${n}`, slug: `else-${n}` })).body;
    const res = await call('POST', `/projects/${other.slug}/flaky-tests`, { file: FILE, name: NAME }, run.token);
    expect(res.status).toBe(403);
    expect((await call('GET', `/projects/${other.slug}/flaky-tests`, undefined, controller)).status).toBe(403);
  });

  it('refuses the reserved name and an empty file', async () => {
    expect((await report({ name: WHOLE_FILE })).status).toBe(400);
    expect((await report({ file: '   ' })).status).toBe(400);
  });

  it('links open flaky-labelled tasks naming a test file once; a report of that file joins the task', async () => {
    const post = async (title: string) =>
      (await call<Task>('POST', `/projects/${project.slug}/tasks`, { title, labels: ['flaky'] })).body;
    const legacy = await post('Flaky e2e: bar position (e2e/screens-chat.spec.ts)');
    await post('Flaky somewhere, no file');
    const service = new FlakyTestService({
      repos: mdb.repos,
      tasks: {
        create: () => ({}) as never,
        update: () => ({}) as never,
        addNote: (t, text) =>
          mdb.repos.taskNotes.append({
            task_id: t.id,
            project_id: t.project_id,
            actor: 'system',
            run_id: null,
            run_mode: null,
            text,
          }),
      },
    });
    expect(service.linkExisting()).toBeGreaterThanOrEqual(1);
    expect(service.linkExisting()).toBe(0);
    const whole = mdb.repos.flakyTests.find(project.id, FILE, WHOLE_FILE);
    expect(whole?.task_id).toBe(legacy.id);
    const first = (await report()).body;
    expect(first.action).toBe('task_noted');
    expect(first.test.task_id).toBe(legacy.id);
    expect(flakyTasks()).toHaveLength(2);
  });
});

describe('group failures and the daily cap (VM-2152)', () => {
  const MEMORY = (free: number) =>
    `AssertionError: {"error":{"code":"conflict","message":"no node can take the run: pi: not enough free memory now (free ${free} MB − 2048 MB < capacity.min_free_ram_mb 1024 MB)"}}`;
  const FILE2 = 'packages/master/test/run-lifecycle.e2e.test.ts';
  /** Every test reports once in each run, as the gate does after a group failure. */
  async function groupFailure(tests: { name: string; error: string }[], runs = [runToken(), runToken()]) {
    const results: FlakyTestReportResult[] = [];
    for (const run of runs) {
      for (const t of tests) {
        results.push((await report({ file: FILE2, name: t.name, error: t.error }, run.token)).body);
      }
    }
    return results;
  }

  it('tests with the same runs and error signature get one task listing all of them, in backlog', async () => {
    const tests = ['start → running', 'stop', 'host runtime', 'root setup'].map((name, i) => ({
      name,
      error: MEMORY(1437 + i * 50),
    }));
    await groupFailure(tests);
    const tasks = flakyTasks();
    expect(tasks).toHaveLength(1);
    const [task] = tasks;
    expect(task!.title).toBe('Flaky tests: 4 tests failing together (run-lifecycle.e2e.test.ts)');
    expect(task!.status).toBe('backlog');
    const records = await list();
    expect(records.map((r) => r.task_key)).toEqual([task!.key, task!.key, task!.key, task!.key]);
    const notes = notesOf(task!).join('\n');
    expect(notes).toContain('Same failure (same runs and error)');
    for (const t of tests.slice(1)) expect(notes).toContain(t.name);
  });

  it('another error or other runs are their own task', async () => {
    const [r1, r2, r3] = [runToken(), runToken(), runToken()];
    await groupFailure([{ name: 'alpha test', error: MEMORY(1500) }], [r1, r2]);
    await groupFailure([{ name: 'beta test', error: 'TypeError: Cannot read properties of null' }], [r1, r2]);
    await groupFailure([{ name: 'gamma test', error: MEMORY(1600) }], [r1, r3]);
    expect(flakyTasks()).toHaveLength(3);
    // Two tests flaky in one run are no group failure: their tasks start ready; the third in r1 makes it one.
    expect(flakyTasks().map((t) => t.status)).toEqual(['ready', 'ready', 'backlog']);
  });

  it('at most 3 new flaky tasks a day per project; the rest join one open umbrella task', async () => {
    const tests = ['one', 'two', 'three', 'four', 'five'].map((name, i) => ({
      name,
      error: `Error: cause ${'x'.repeat(i)}`,
    }));
    await groupFailure(tests);
    const filed = flakyTasks().filter((t) => !t.labels.includes(UMBRELLA_LABEL));
    expect(filed).toHaveLength(3);
    // Five tests flaked in the same runs: a group failure, so nothing takes dev workers.
    expect(filed.every((t) => t.status === 'backlog')).toBe(true);
    const umbrellas = flakyTasks().filter((t) => t.labels.includes(UMBRELLA_LABEL));
    expect(umbrellas).toHaveLength(1);
    expect(umbrellas[0]!.status).toBe('backlog');
    const notes = notesOf(umbrellas[0]!).join('\n');
    expect(notes).toContain('four');
    expect(notes).toContain('five');
    // Their next report notes the umbrella again.
    expect((await report({ file: FILE2, name: 'five', error: 'Error: cause xxxx' })).body.test.task_id).toBe(
      umbrellas[0]!.id,
    );
    // A day later the cap is free again.
    for (const t of filed)
      mdb.sqlite.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', t.id);
    await groupFailure([{ name: 'six', error: 'Error: something else' }]);
    expect(flakyTasks().filter((t) => !t.labels.includes(UMBRELLA_LABEL))).toHaveLength(4);
  });
});

describe('flaky-test helpers', () => {
  it('error signatures ignore numbers and ids, keep the message', () => {
    expect(errorSignature('Error: free 1437 MB − 2048 MB\n  at x.ts:12')).toBe(
      errorSignature('Error: free 2058 MB − 2048 MB'),
    );
    expect(errorSignature('run 01MA2GYB9WAR6PEAEEG31MRJTB lost')).toBe(
      errorSignature('run 01MA34XQ8WP8NYJYAWTC745S73 lost'),
    );
    expect(errorSignature('expected 409 to be 201')).not.toBe(errorSignature('Cannot read properties of null'));
    expect(errorSignature('\n\n')).toBe('');
    expect(errorSignature(null)).toBe('');
  });

  it('normalizes files and finds a test file in a title', () => {
    expect(normalizeFile('./e2e/a.spec.ts')).toBe('e2e/a.spec.ts');
    expect(normalizeFile('packages\\web\\x.test.tsx')).toBe('packages/web/x.test.tsx');
    expect(testFileOf('Flaky: packages/cli/test/tasks.e2e.test.ts times out')).toBe(
      'packages/cli/test/tasks.e2e.test.ts',
    );
    expect(testFileOf("Flaky e2e: screens.spec.ts 'x'")).toBe('screens.spec.ts');
    expect(testFileOf('Flaky test without a file')).toBeNull();
  });
});
