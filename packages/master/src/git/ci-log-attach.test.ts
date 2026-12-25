// CI-failure tasks carry the failing Actions job's log (task VM-1382): `git.ci_failed` from fileCiFailure (the path of
// the webhook and the provider sync) → the job log is read, its tail attached, its highlights in the handoff.
import type { Repo } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { TaskService } from '../tasks/service.js';
import { fileCiFailure, type CiFailure } from './ci-failures.js';
import { annotationLine, CiLogAttacher, ciLogHeading, covers, failingTests } from './ci-log-attach.js';
import { FakeGitProvider } from './fake.js';
import { GitProviderError } from './provider.js';

const JOB_URL = 'https://github.com/acme/shop-app/actions/runs/48481306909/job/148929451151';
const LOG = [
  '2026-12-10T06:22:00.0000000Z   1 failed',
  '2026-12-10T06:22:00.0000000Z     [desktop] › e2e/screens-chat.spec.ts:24:1 › chat: controller chat ',
  '2026-12-10T06:22:00.0000000Z   74 passed (28.6m)',
  '2026-12-10T06:22:01.0000000Z token fake-secret-value-123', // secret-scan: allow (fake)
  '2026-12-10T06:22:02.0000000Z ##[error]Process completed with exit code 1.',
  '',
].join('\n');

let mdb: MasterDatabase;
let events: EventBus;
let tasks: TaskService;
let git: FakeGitProvider;
let repo: Repo;
let attached: { task: string; name: string; text: string }[];
let attacher: CiLogAttacher;
let pending: Promise<unknown>[];

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  git = new FakeGitProvider('acme');
  git.ciLogs.set('148929451151', LOG);
  const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  repo = mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'https://github.com/acme/shop-app.git',
    merge_to: 'develop',
  } as never);
  attached = [];
  pending = [];
  attacher = new CiLogAttacher({
    repos: mdb.repos,
    gitFor: { forProject: () => git },
    tasks,
    artifacts: {
      attachToTask: async ({ task, files }) => {
        for (const f of files) {
          const parts: Uint8Array[] = [];
          for await (const part of f.data()) parts.push(part);
          attached.push({ task: task.key, name: f.name, text: Buffer.concat(parts).toString('utf8') });
        }
        return [];
      },
    },
    redact: (s) => s.replaceAll('fake-secret-value-123', '[REDACTED]'),
  });
  // What onEvent starts in the background, captured so the test can await it.
  events.subscribe((e) => {
    if (e.type === 'activity' && (e.data as { type?: string }).type === 'git.ci_failed') {
      const row = e.data as { project_id: string; data: unknown };
      pending.push(attacher.attach({ project_id: row.project_id, data: row.data }));
    }
  });
});
afterEach(() => mdb.close());

const failure = (url: string | null = JOB_URL, sha = 'a'.repeat(40)): CiFailure => ({
  branch: 'develop',
  sha,
  context: 'Nightly gate',
  url,
  description: '',
});

describe('CI log attachment (VM-1382)', () => {
  it('a filed CI task gets the redacted log tail attached and the highlights in its handoff, once per job', async () => {
    const { task } = fileCiFailure({ repos: mdb.repos, tasks, events }, repo, failure(), 'external:github');
    expect(await Promise.all(pending)).toEqual(['attached']);
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({ task: task.key, name: 'ci-log-148929451151.txt' });
    expect(attached[0]!.text).toContain('# CI check Nightly gate on develop at aaaaaaaaaaaa');
    expect(attached[0]!.text).toContain('  1 failed\n    [desktop] › e2e/screens-chat.spec.ts:24:1');
    expect(attached[0]!.text).toContain('token [REDACTED]');
    expect(attached[0]!.text).not.toContain('fake-secret-value-123');
    expect(attached[0]!.text).not.toMatch(/2026-12-10T06:22/);
    const handoff = mdb.repos.tasks.get(task.id)!.handoff!;
    expect(handoff).toContain(ciLogHeading('148929451151'));
    expect(handoff).toContain('    [desktop] › e2e/screens-chat.spec.ts:24:1 › chat: controller chat ');
    expect(handoff).toContain('##[error]Process completed with exit code 1.');
    expect(handoff).toContain('attached as `ci-log-148929451151.txt`');

    // The same job reported again (a poll after the webhook): nothing read twice.
    pending = [];
    expect(
      await attacher.attach({
        project_id: repo.project_id,
        data: { repo: 'workspace', url: JOB_URL, task_ids: [task.id] },
      }),
    ).toBe('seen');
    expect(git.calls.filter((c) => c.startsWith('ciJobLog:'))).toEqual(['ciJobLog:shop-app:148929451151']);
  });

  it('skips checks that are no Actions job, providers without logs and missing logs', async () => {
    fileCiFailure({ repos: mdb.repos, tasks, events }, repo, failure('https://ci.example.com/build/1'), 'x');
    expect(await Promise.all(pending)).toEqual(['not_actions']);
    pending = [];
    const { task } = fileCiFailure(
      { repos: mdb.repos, tasks, events },
      repo,
      { ...failure(), context: 'Images', url: 'https://github.com/acme/shop-app/actions/runs/1/job/2' },
      'x',
    );
    expect(await Promise.all(pending)).toEqual(['no_log']);
    expect(mdb.repos.tasks.get(task.id)!.handoff ?? '').not.toContain('CI log of job');
    git.failWith = new GitProviderError('unauthorized', 'GitHub refused to read the job log: the GitHub App needs ...');
    expect(
      await attacher.attach({
        project_id: repo.project_id,
        data: { repo: 'workspace', url: JOB_URL, task_ids: [task.id] },
      }),
    ).toBe('failed');
    git.failWith = undefined;
    // After a failed read the job may be read again.
    expect(
      await attacher.attach({
        project_id: repo.project_id,
        data: { repo: 'workspace', url: JOB_URL, task_ids: [task.id] },
      }),
    ).toBe('attached');
  });

  it('onEvent reads only git.ci_failed activity rows', async () => {
    const { task } = fileCiFailure({ repos: mdb.repos, tasks, events }, repo, failure(), 'x');
    await Promise.all(pending);
    attacher.onEvent({ type: 'task.updated', data: {} });
    attacher.onEvent({ type: 'activity', data: { type: 'repo.pushed', project_id: repo.project_id } });
    expect(attached.filter((a) => a.task === task.key)).toHaveLength(1);
  });

  it("the check run's annotations go into the section too; alone when the log cannot be read (VM-1469)", async () => {
    git.annotations.set('148929451151', [
      {
        level: 'failure',
        path: 'e2e/screens-chat.spec.ts',
        line: 24,
        title: 'e2e failed: [desktop] screens-chat.spec.ts:24 › chat: controller chat',
        message: 'Test timeout of 810000ms exceeded.',
      },
      { level: 'failure', path: '.github', line: 3120, title: '', message: 'Process completed with exit code 1.' },
    ]);
    const { task } = fileCiFailure({ repos: mdb.repos, tasks, events }, repo, failure(), 'x');
    expect(await Promise.all(pending)).toEqual(['attached']);
    const handoff = mdb.repos.tasks.get(task.id)!.handoff!;
    expect(handoff).toContain(
      'Annotations (2):\n- failure e2e/screens-chat.spec.ts:24 — e2e failed: [desktop] screens-chat.spec.ts:24 › chat: ' +
        'controller chat: Test timeout of 810000ms exceeded.\n- failure — Process completed with exit code 1.\nHighlights:',
    );

    // Without Actions: Read the log fails, the annotations still arrive (Checks: Read).
    pending = [];
    git.annotations.set('2', [
      { level: 'warning', path: 'e2e/a.spec.ts', line: 1, title: 'e2e flaky: a', message: 'x' },
    ]);
    const real = git.ciJobLog.bind(git);
    git.ciJobLog = async () => {
      throw new Error(
        "GitHub refused to read the job log: the GitHub App needs the repository permission 'Actions: Read'",
      );
    };
    const other = fileCiFailure(
      { repos: mdb.repos, tasks, events },
      repo,
      { ...failure(), context: 'Images', url: 'https://github.com/acme/shop-app/actions/runs/1/job/2' },
      'x',
    ).task;
    expect(await Promise.all(pending)).toEqual(['attached']);
    git.ciJobLog = real;
    const h2 = mdb.repos.tasks.get(other.id)!.handoff!;
    expect(h2).toContain('- warning e2e/a.spec.ts:1 — e2e flaky: a: x');
    expect(h2).toContain(
      "Log not readable: GitHub refused to read the job log: the GitHub App needs the repository permission 'Actions: Read'",
    );
    expect(attached.map((a) => a.task)).toEqual([task.key]);
  });

  it('a bug about a test only the CI log names is a red-test duplicate; not_duplicate still files it (VM-1968)', async () => {
    const ci = fileCiFailure({ repos: mdb.repos, tasks, events }, repo, failure(), 'x');
    expect(await Promise.all(pending)).toEqual(['attached']);
    const draft = { title: 'Chat composer race', description: 'screens-chat.spec.ts:24', type: 'bug' as const };
    const who = { kind: 'controller', actor: 'controller:shop' } as const;
    expect(() => tasks.create(repo.project_id, draft, who, undefined, { checkDuplicates: true })).toThrow(
      expect.objectContaining({ code: 'similar_tasks', message: expect.stringContaining(ci.task.key) }),
    );
    const bug = tasks.create(repo.project_id, { ...draft, not_duplicate: true }, who, undefined, {
      checkDuplicates: true,
    });
    expect(bug.id).not.toBe(ci.task.id);
  });

  it('annotationLine', () => {
    expect(annotationLine({ level: 'notice', path: '', line: null, title: 't', message: 'a\n  b' })).toBe(
      'notice — t: a b',
    );
  });
});

describe('one task per CI run (VM-1897)', () => {
  const RUN = '48481306909';
  const job = (run: string, id: string) => `https://github.com/acme/shop-app/actions/runs/${run}/job/${id}`;
  const fail = (context: string, url: string, sha = 'a'.repeat(40)): CiFailure => ({
    branch: 'develop',
    sha,
    context,
    url,
    description: '',
  });
  const open = () =>
    mdb.repos.tasks.list(repo.project_id, { status: ['backlog', 'ready', 'in_progress', 'review', 'blocked'] });
  const deps = () => ({ repos: mdb.repos, tasks, events });
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };

  it('a Nightly with 3 failed jobs creates exactly one task listing all three; repeats are seen', async () => {
    const jobs = [
      ['Nightly gate', '1001'],
      ['Nightly unit tests', '1002'],
      ['Nightly build and e2e', '1003'],
    ] as const;
    const results = jobs.map(([name, id]) => fileCiFailure(deps(), repo, fail(name, job(RUN, id)), 'external:github'));
    expect(results.map((r) => r.action)).toEqual(['task_created', 'task_noted', 'task_noted']);
    expect(open()).toHaveLength(1);
    const task = mdb.repos.tasks.get(results[0]!.task.id)!;
    const text = `${task.description}\n${task.handoff}`;
    for (const [name] of jobs) expect(text).toContain(`CI check \`${name}\` failed on \`develop\``);
    expect(task.handoff).toContain('## Another job of the same CI run failed');
    // The same job again (the poller, a webhook retry) and the run's own event (its id from the payload).
    expect(fileCiFailure(deps(), repo, fail('Nightly unit tests', job(RUN, '1002')), 'external:github').action).toBe(
      'seen',
    );
    const runEvent = { ...fail('Nightly', `https://github.com/acme/shop-app/actions/runs/${RUN}`), run: RUN };
    expect(fileCiFailure(deps(), repo, runEvent, 'external:github')).toMatchObject({
      action: 'task_noted',
      task: { id: task.id },
    });
    expect(open()).toHaveLength(1);
  });

  it('an open task that names the run gets the failure instead of a new task', () => {
    const bug = tasks.create(
      repo.project_id,
      { title: 'Nightly red', type: 'bug', description: `Run ${job(RUN, '9')} failed in the e2e job.` },
      { kind: 'controller', actor: 'controller:shop' },
    );
    const r = fileCiFailure(deps(), repo, fail('Nightly gate', job(RUN, '1001')), 'external:github');
    expect(r).toMatchObject({ action: 'task_noted', task: { id: bug.id } });
    expect(mdb.repos.tasks.get(bug.id)!.handoff).toContain(
      `## CI run ${RUN} failed (no task filed: this task names the run)`,
    );
    expect(open()).toHaveLength(1);
    // Another run id does not match by digits inside a longer number.
    expect(fileCiFailure(deps(), repo, fail('Nightly gate', job('4848130690', '7')), 'external:github').action).toBe(
      'task_created',
    );
  });

  it('a new run with the same failing tests is folded into the open task once its log is read', async () => {
    git.ciLogs.set('1001', LOG);
    git.ciLogs.set('2002', LOG);
    const first = fileCiFailure(deps(), repo, fail('Nightly build and e2e', job(RUN, '1001')), 'external:github');
    await settle();
    expect(mdb.repos.tasks.get(first.task.id)!.handoff).toContain(ciLogHeading('1001'));
    // The next night: another job name first (no title match), the same failing test.
    const next = fileCiFailure(
      deps(),
      repo,
      fail('Nightly e2e (phone)', job('48500000001', '2002'), 'b'.repeat(40)),
      'external:github',
    );
    expect(next.action).toBe('task_created');
    await settle();
    expect(mdb.repos.tasks.get(next.task.id)!.status).toBe('cancelled');
    const kept = mdb.repos.tasks.get(first.task.id)!;
    expect(kept.status).toBe('ready');
    expect(kept.handoff).toContain(
      `## The same tests failed again in run 48500000001 (${next.task.key} closed as a duplicate of this task)`,
    );
    expect(kept.handoff).toContain('`e2e/screens-chat.spec.ts:24`');
    expect(open()).toHaveLength(1);
  });

  describe('a run folds only when the older task covers all its failures (VM-1963)', () => {
    const NEW_LOG = LOG.replaceAll('screens-chat', 'screens-new');
    const SUMMARY_LOG = '2026-12-10T06:23:00.0000000Z ##[error]Process completed with exit code 1.\n';
    let older: { id: string; key: string };
    beforeEach(() => {
      older = tasks.create(
        repo.project_id,
        { title: 'Chat red', description: 'e2e/screens-chat.spec.ts:24 times out' },
        { kind: 'owner', actor: 'owner' },
      );
      git.ciLogs.set('3001', LOG);
      git.ciLogs.set('3002', NEW_LOG);
      git.ciLogs.set('3003', SUMMARY_LOG);
    });
    const report = (name: string, id: string) =>
      fileCiFailure(deps(), repo, fail(name, job(RUN, id)), 'external:github');
    const get = (id: string) => mdb.repos.tasks.get(id)!;

    it('a new failure first, then a sibling job the older task covers: the run keeps its task', async () => {
      const first = report('Nightly e2e (phone)', '3002');
      expect(await Promise.all(pending.splice(0))).toEqual(['attached']);
      expect(report('Nightly e2e (desktop)', '3001').action).toBe('task_noted');
      expect(await Promise.all(pending.splice(0))).toEqual(['attached']);
      const run = get(first.task.id);
      expect(run.status).toBe('ready');
      expect(run.handoff).toContain('Failing tests: `e2e/screens-new.spec.ts:24`');
      expect(run.handoff).toContain('Failing tests: `e2e/screens-chat.spec.ts:24`');
      expect(get(older.id).handoff ?? '').not.toContain(RUN);
    });

    it('the covered job first, then a new failure: the folded run task is reopened for it', async () => {
      const first = report('Nightly e2e (desktop)', '3001');
      expect(await Promise.all(pending.splice(0))).toEqual(['folded']);
      expect(get(first.task.id).status).toBe('cancelled');
      // The next job of the run finds the older task (it names the run now).
      expect(report('Nightly e2e (phone)', '3002')).toMatchObject({ action: 'task_noted', task: { id: older.id } });
      expect(await Promise.all(pending.splice(0))).toEqual(['attached']);
      const run = get(first.task.id);
      expect(run.status).toBe('ready');
      expect(run.handoff).toContain(`## Reopened: job 3002 of run ${RUN} has failures ${older.key} does not name`);
      expect(run.handoff).toContain('`e2e/screens-new.spec.ts:24`');
      expect(get(older.id).handoff).toContain(`${first.task.key} was reopened for them`);
      expect(get(older.id).handoff).not.toContain('screens-new');
      // Later jobs of the run go to its own task again.
      git.ciLogs.set('3004', LOG);
      expect(report('Nightly e2e (tablet)', '3004').task.id).toBe(first.task.id);
      expect(await Promise.all(pending.splice(0))).toEqual(['attached']);
      expect(get(first.task.id).status).toBe('ready');
    });

    it('both jobs noted before either log is read: the order the reads finish in does not matter', async () => {
      // The new failure's log read hangs until the covered job's read has folded the task.
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const real = git.ciJobLog.bind(git);
      git.ciJobLog = async (remote, id) => {
        if (id === '3002') await held;
        return real(remote, id);
      };
      const first = report('Nightly e2e (phone)', '3002');
      expect(report('Nightly e2e (desktop)', '3001').action).toBe('task_noted');
      const [newRead, chatRead] = pending.splice(0);
      expect(await chatRead).toBe('folded');
      expect(get(first.task.id).status).toBe('cancelled');
      release();
      expect(await newRead).toBe('attached');
      const run = get(first.task.id);
      expect(run.status).toBe('ready');
      expect(run.handoff).toContain('`e2e/screens-new.spec.ts:24`');
    });

    it('a job without failing tests (the summary job) neither keeps nor reopens a folded run', async () => {
      const first = report('Nightly e2e (desktop)', '3001');
      await settle();
      expect(report('Nightly gate', '3003').task.id).toBe(older.id);
      expect(await Promise.all(pending.splice(0))).toEqual(['attached']);
      expect(get(first.task.id).status).toBe('cancelled');
      expect(get(older.id).handoff).toContain(ciLogHeading('3003'));
      // Summary first, then the covered job: still folded.
      git.ciLogs.set('4001', SUMMARY_LOG);
      git.ciLogs.set('4002', LOG);
      const other = fileCiFailure(deps(), repo, fail('Nightly gate', job('48500000002', '4001')), 'x');
      await settle();
      fileCiFailure(deps(), repo, fail('Nightly e2e (desktop)', job('48500000002', '4002')), 'x');
      expect(await Promise.all(pending.splice(0))).toEqual(['folded']);
      expect(get(other.task.id).status).toBe('cancelled');
      expect(open().map((t) => t.id)).toEqual([older.id]);
    });
  });

  it('a build failure stays on open work when its run is folded, in either order (VM-2405)', async () => {
    const BUILD_ERROR = "src/cart.ts(12,3): error TS2304: Cannot find name 'total'.";
    const older = tasks.create(
      repo.project_id,
      { title: 'Chat red', description: 'e2e/screens-chat.spec.ts:24 times out' },
      { kind: 'owner', actor: 'owner' },
    );
    const report = async (run: string, name: 'Build' | 'E2E', once = false) => {
      const id = `${run}${name === 'Build' ? 1 : 2}`;
      git.ciLogs.set(id, name === 'E2E' ? LOG : `2026-12-10T06:20:00.0000000Z ##[error]${BUILD_ERROR}\n`);
      const { action } = fileCiFailure(deps(), repo, fail(name, job(run, id)), 'external:github', { once });
      await settle();
      return action;
    };
    for (const [run, order] of [
      ['48500000001', ['E2E', 'Build']],
      ['48500000002', ['Build', 'E2E']],
    ] as const) {
      for (const name of order) await report(run, name);
      expect(open().map((t) => t.id)).toEqual([older.id]);
      const handoff = mdb.repos.tasks.get(older.id)!.handoff!;
      const ofRun = handoff.slice(handoff.indexOf(run));
      expect(ofRun).toContain(`CI check \`Build\` failed on \`develop\` at aaaaaaaaaaaa in run ${run}`);
      expect(ofRun).toContain(ciLogHeading(`${run}1`));
      expect(ofRun).toContain(BUILD_ERROR);
      // The provider sync's next pass has nothing to add.
      expect([await report(run, 'Build', true), await report(run, 'E2E', true)]).toEqual(['seen', 'seen']);
      expect(mdb.repos.tasks.get(older.id)!.handoff).toBe(handoff);
    }
  });

  it('covers compares whole file and line identities, by file name (VM-1967)', () => {
    const t = (description: string) => ({ title: '', description, handoff: null });
    const id = 'e2e/screens-chat.spec.ts:24';
    expect(covers(t('e2e/screens-chat.spec.ts:240 times out'), [id])).toBe(false);
    expect(covers(t('my-screens-chat.spec.ts:24'), [id])).toBe(false);
    expect(covers(t('screens-chat.spec.ts:24.'), [id])).toBe(true);
    expect(covers(t('[desktop] › e2e/screens-chat.spec.ts:24:1 › chat'), [id])).toBe(true);
    expect(covers(t('`screens-chat.spec.ts:24`'), [id])).toBe(true);
    // A file without a line: any mention of that file, not of a longer name.
    expect(covers(t('packages/a/x.test.ts:12 fails'), ['packages/a/x.test.ts'])).toBe(true);
    expect(covers(t('x.test.tsx'), ['packages/a/x.test.ts'])).toBe(false);
    expect(covers(t('ax.test.ts'), ['packages/a/x.test.ts'])).toBe(false);
  });

  it('an older task about another line of the same file is no duplicate (VM-1967)', async () => {
    tasks.create(
      repo.project_id,
      { title: 'First', description: 'e2e/screens-chat.spec.ts:240' },
      { kind: 'owner', actor: 'owner' },
    );
    const next = fileCiFailure(deps(), repo, fail('Nightly gate', JOB_URL), 'external:github');
    expect(await Promise.all(pending.splice(0))).toEqual(['attached']);
    expect(mdb.repos.tasks.get(next.task.id)!.status).toBe('ready');
  });

  it('failingTests reads failure annotations, Playwright failed lists and vitest FAIL lines', () => {
    expect(
      failingTests(
        [
          { level: 'failure', path: 'e2e/screens-chat.spec.ts', line: 24, title: 'e2e failed', message: 'timeout' },
          { level: 'warning', path: 'e2e/other.spec.ts', line: 3, title: '', message: '' },
          { level: 'failure', path: '.github', line: null, title: 'packages/a/x.test.ts failed', message: '' },
        ],
        [
          '  2 failed',
          '    [desktop] › e2e/screens-inbox.spec.ts:40:3 › inbox',
          '  1 flaky',
          '    [phone] › e2e/flaky.spec.ts:9:1 › flaky one',
          '  70 passed (20m)',
          ' FAIL  packages/master/src/runs/service.test.ts > runs > starts',
        ],
      ),
    ).toEqual([
      'e2e/screens-chat.spec.ts:24',
      'e2e/screens-inbox.spec.ts:40',
      'packages/a/x.test.ts',
      'packages/master/src/runs/service.test.ts',
    ]);
  });
});
