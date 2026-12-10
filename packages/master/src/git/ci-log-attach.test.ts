// CI-failure tasks carry the failing Actions job's log (task VM-1382): `git.ci_failed` from fileCiFailure (the path of
// the webhook and the provider sync) → the job log is read, its tail attached, its highlights in the handoff.
import type { Repo } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { TaskService } from '../tasks/service.js';
import { fileCiFailure, type CiFailure } from './ci-failures.js';
import { annotationLine, CiLogAttacher, ciLogHeading } from './ci-log-attach.js';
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
        for (const f of files) attached.push({ task: task.key, name: f.name, text: f.bytes.toString('utf8') });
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

  it('annotationLine', () => {
    expect(annotationLine({ level: 'notice', path: '', line: null, title: 't', message: 'a\n  b' })).toBe(
      'notice — t: a b',
    );
  });
});
