// VM-2222: one CI run with a failed build job and a failed test job whose tests an older open task names is folded into
// that task. When the build job came first, its failure stays on the cancelled task only; in the other order it is
// noted on the older task. Expected: VM-1963 "Keep every distinct failed job on open work … independent of job arrival
// order", with its recorded assumption for jobs without failing tests: "They stay noted on open work either way".
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Repo } from '../../../../packages/shared/src/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { fileCiFailure } from '../../../../packages/master/src/git/ci-failures.js';
import { CiLogAttacher } from '../../../../packages/master/src/git/ci-log-attach.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const RUN = '48481306909';
const BUILD_ERROR = "src/cart.ts(12,3): error TS2304: Cannot find name 'total'.";
const LOGS = {
  Build: `2026-12-10T06:20:00.0000000Z ##[error]${BUILD_ERROR}\n`,
  E2E: [
    '2026-12-10T06:22:00.0000000Z   1 failed',
    '2026-12-10T06:22:00.0000000Z     [desktop] › e2e/chat.spec.ts:24:1 › chat ',
    '2026-12-10T06:22:00.0000000Z   74 passed (28.6m)',
    '',
  ].join('\n'),
};
const JOB = { Build: '3001', E2E: '3002' };
type Name = keyof typeof LOGS;

let db: MasterDatabase;
let events: EventBus;
let tasks: TaskService;
let repo: Repo;
let older: string;
let pending: Promise<unknown>[];

beforeEach(() => {
  db = memoryDb();
  events = new EventBus({ repos: db.repos, transaction: db.transaction });
  tasks = new TaskService({ db, events });
  const git = new FakeGitProvider('acme');
  for (const n of Object.keys(LOGS) as Name[]) git.ciLogs.set(JOB[n], LOGS[n]);
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  repo = db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'app',
    role: 'code',
    remote: 'https://github.com/acme/shop-app.git',
    merge_to: 'develop',
  } as never);
  older = tasks.create(
    project.id,
    { title: 'Chat test red', description: 'e2e/chat.spec.ts:24 times out' },
    { kind: 'owner', actor: 'owner' },
  ).id;
  const attacher = new CiLogAttacher({ repos: db.repos, gitFor: { forProject: () => git }, tasks });
  pending = [];
  events.subscribe((e) => {
    const row = e.data as { type?: string; project_id: string; data: unknown };
    if (e.type === 'activity' && row.type === 'git.ci_failed') pending.push(attacher.attach(row));
  });
});
afterEach(() => db.close());

/** A failed job as the webhook reports it (`once`: as the provider sync does), with its log read. */
async function report(name: Name, once = false) {
  const url = `https://github.com/acme/shop-app/actions/runs/${RUN}/job/${JOB[name]}`;
  const failure = { branch: 'develop', sha: 'a'.repeat(40), context: name, url, description: '' };
  fileCiFailure({ repos: db.repos, tasks, events }, repo, failure, 'external:github', { once });
  await Promise.all(pending.splice(0));
}
/** What the open tasks say about the build job. */
function openWork() {
  const open = db.repos.tasks.list(repo.project_id, { status: ['backlog', 'ready', 'in_progress', 'review'] });
  const text = open.map((t) => `${t.description}\n${t.handoff ?? ''}`).join('\n');
  return {
    e2eFolded: open.length === 1 && open[0]!.id === older,
    buildNamed: text.includes('`Build` failed') || text.includes(`job ${JOB.Build}`),
    buildError: text.includes(BUILD_ERROR),
  };
}

describe('a CI run with a build failure and tests an older task covers', () => {
  it('control: tests first, then the build: the older task carries the build failure', async () => {
    await report('E2E');
    await report('Build');
    expect(openWork()).toEqual({ e2eFolded: true, buildNamed: true, buildError: true });
  });

  it('build first, then the tests: the build failure is still on open work', async () => {
    await report('Build');
    await report('E2E');
    const { buildNamed, buildError } = openWork();
    expect({ buildNamed, buildError }).toEqual({ buildNamed: true, buildError: true });
  });

  it('build first, then the tests, then a pass of the provider sync: open work says why the build failed', async () => {
    await report('Build');
    await report('E2E');
    await report('Build', true);
    await report('E2E', true);
    const { buildNamed, buildError } = openWork();
    expect({ buildNamed, buildError }).toEqual({ buildNamed: true, buildError: true });
  });
});
