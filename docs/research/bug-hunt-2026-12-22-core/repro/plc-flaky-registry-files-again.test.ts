// VM-2222: the flaky-test registry (tasks/flaky-tests.ts report()) files a needless task at the next flake (a) when the
// owner quarantined the test and its task was closed for that reason, which the task's own acceptance allows; the
// registry never looks at `quarantined`; (b) when the test's old task is closed and an open task that names the test
// exists: the check for such a task is skipped as soon as the record has any linked task (`linked ? undefined : ...`).
// Expected: (a) acceptance written by the registry "fixed (or the owner quarantined the test)"; (b) SPEC, flaky-test
// registry: "Before filing, an open flaky-labelled task whose title or description names the file and the test is linked instead".
import type { FlakyTestReportResult, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb(Date.now());
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' } as never) as Project;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as T;
}
const FILE = 'e2e/screens-chat.spec.ts';
const NAME = 'chat: controller chat status bar and composer';
/** The gate of a new test run reports the flake. */
const flake = async (error: string) => {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'test',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  return call<FlakyTestReportResult>(
    'POST',
    '/projects/demo/flaky-tests',
    { file: FILE, name: NAME, error },
    tokens.create({ scope: `run:${run.id}` }).secret,
  );
};
const openFlaky = () =>
  mdb.repos.tasks
    .list(project.id)
    .filter((t) => t.labels.includes('flaky') && !['done', 'cancelled', 'verified'].includes(t.status))
    .map((t) => t.title);

/** The second flake filed the task; returns it with the test's record. */
async function filed() {
  await flake('Error: bar not visible');
  const second = await flake('Error: bar not visible');
  expect(second.action).toBe('task_created');
  return { task: mdb.repos.tasks.get(second.test.task_id!) as Task, test: second.test };
}

it('a quarantined test whose task was closed for that files no new task at the next flake', async () => {
  const { task, test } = await filed();
  expect(task.acceptance[0]).toContain('or the owner quarantined the test');
  await call('PATCH', `/projects/demo/flaky-tests/${test.id}`, { quarantined: true, reason: 'needs a rewrite' });
  await call('POST', `/tasks/${task.key}/done`, { note: 'the owner quarantined the test' });
  const actions: string[] = [];
  for (let i = 0; i < 3; i++) actions.push((await flake('Error: bar not visible')).action);
  expect({ actions, open: openFlaky() }).toEqual({ actions: ['recorded', 'recorded', 'recorded'], open: [] });
});

it('an open task that names the test is joined also when an older task of the test is closed', async () => {
  const { task } = await filed();
  await call('POST', `/tasks/${task.key}/done`, { note: 'fixed' });
  // It came back: a test run filed it by hand before the gate reported it.
  const byHand = await call<Task>('POST', '/projects/demo/tasks', {
    title: `Flaky again: ${NAME}`,
    description: `\`${FILE}\` › ${NAME} failed and passed on the rerun.`,
    type: 'bug',
    labels: ['flaky'],
  });
  const got = await flake('Error: bar not visible');
  expect({ key: got.test.task_key, open: openFlaky().length }).toEqual({ key: byHand.key, open: 1 });
});

it('control: with no older task the open task that names the test is joined', async () => {
  await flake('Error: bar not visible');
  const byHand = await call<Task>('POST', '/projects/demo/tasks', {
    title: `Flaky: ${NAME}`,
    description: `\`${FILE}\` › ${NAME} failed and passed on the rerun.`,
    type: 'bug',
    labels: ['flaky'],
  });
  const got = await flake('Error: bar not visible');
  expect({ action: got.action, key: got.test.task_key, open: openFlaky().length }).toEqual({
    action: 'task_noted',
    key: byHand.key,
    open: 1,
  });
});
