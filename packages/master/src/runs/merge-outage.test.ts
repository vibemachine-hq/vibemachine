// VM-3135: a run merge whose git server does not answer (VM-3123) waits and runs by itself when it is back: no failed
// merge, no merge task, no hint to merge by hand. A server that answers and refuses is a refusal as before.
import type { MergeBranchResult, Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { EventBus } from '../events/index.js';
import { FakeGitProvider } from '../git/index.js';
import { isServiceRecovered, ServiceOutages } from '../outages/service-outages.js';
import { createLogger } from '../logger.js';
import { Redactor } from '../redact.js';
import { TaskService } from '../tasks/service.js';
import { MergeService, type MergeServiceOptions } from './merge.js';

const REFUSED = 'connect ECONNREFUSED 192.0.2.10:443';

let mdb: MasterDatabase;
let clock: number;
let git: FakeGitProvider;
let events: EventBus;
let tasks: TaskService;
let outages: ServiceOutages;
let service: MergeService;
let project: Project;
let task: Task;
let run: Run;
/** The git server answers. */
let up: boolean;
/** What the merges API does instead of merging, one per call. */
let script: (() => Promise<MergeBranchResult>)[];
let calls: number;
let scans: number;
let log: { state: string; detail: string; hint?: string }[];

const fail = (message: string) => () => Promise.reject(new Error(message));
const make = (extra: Partial<MergeServiceOptions> = {}) =>
  new MergeService({
    repos: mdb.repos,
    git,
    tasks,
    events,
    runLog: { record: (_id: string, e: never) => void log.push(e) } as never,
    serviceDown: (repo) => outages.gitDown(repo),
    secretScan: () => {
      scans++;
      return Promise.resolve({ merge: true });
    },
    ...extra,
  });
const seen = () =>
  mdb.repos.events
    .list({ run_id: run.id, order: 'asc' })
    .map((e) => e.type)
    .filter((t) => /^run\.(merge|integrated|pr_)/.test(t));
const marks = () => (mdb.repos.runs.get(run.id) as Run).stamps.merge_pending ?? [];
const mergeTasks = () => mdb.repos.tasks.list(project.id).filter((t) => t.type === 'merge');
/** The server is back: the next probe finds out. */
const recover = async () => {
  up = true;
  clock += 60_000;
  await outages.tick();
  await service.settled();
};
const addRepo = (name: string, remote: string, extra = {}) =>
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name,
    role: 'code',
    remote,
    ...extra,
  } as never);

beforeEach(async () => {
  clock = Date.now();
  mdb = memoryDb();
  up = true;
  script = [];
  calls = 0;
  scans = 0;
  log = [];
  git = new FakeGitProvider();
  const merge = git.mergeBranch.bind(git);
  git.mergeBranch = (input) => {
    calls++;
    const step = script.shift();
    return step ? step() : up ? merge(input) : Promise.reject(new Error(REFUSED));
  };
  await git.createRepo({ name: 'p-workspace' });
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  outages = new ServiceOutages({
    repos: mdb.repos,
    events,
    probe: () => Promise.resolve({ error: up ? null : 'connection refused' }),
    now: () => clock,
  });
  events.subscribe((e) => {
    if (isServiceRecovered(e)) service.serviceRecovered();
  });
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' }) as Project;
  addRepo('workspace', git.repos.get('p-workspace')!.cloneUrl, { role: 'workspace' });
  task = mdb.repos.tasks.create({ project_id: project.id, title: 'work' } as never) as Task;
  mdb.repos.tasks.update(task.id, { status: 'review' } as never);
  const created = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never);
  run = mdb.repos.runs.update(created.id, {
    status: 'succeeded',
    task_ids: [task.id],
    branches: { workspace: `vibem/run-${created.id}` },
    commits: [{ repo: 'workspace', sha: 'c1', message: 'a' }],
  } as never) as Run;
  service = make();
});
afterEach(() => {
  service.close();
  outages.stop();
  mdb.close();
});

describe('a run-end merge while the git server does not answer', () => {
  it('waits before anything is judged, and merges by itself on recovery', async () => {
    up = false;
    expect(await service.afterRun(run)).toEqual([]);
    expect({ calls, scans, events: seen() }).toEqual({ calls: 0, scans: 0, events: [] });
    expect(marks()).toMatchObject([{ repos: ['workspace'], approved: false, run_end: true }]);
    expect(service.busy(project.id)).toBe(true);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ state: 'warn', detail: expect.stringMatching(/does not answer; the merge waits/) });
    expect(log[0]!.hint).toBeUndefined();

    // Another service is back, this one is not: it goes on waiting, without a second line.
    service.serviceRecovered();
    await service.settled();
    expect(marks()).toHaveLength(1);
    expect(log).toHaveLength(1);

    await recover();
    expect(seen()).toEqual(['run.merged', 'run.integrated']);
    expect(marks()).toEqual([]);
    expect(service.busy(project.id)).toBe(false);
    expect(mergeTasks()).toEqual([]);
  });

  it('waits when the server goes away during the merge, also for a paused project', async () => {
    mdb.repos.projects.update(project.id, { status: 'paused' } as never);
    script = [
      () => {
        up = false;
        return Promise.reject(new Error(REFUSED));
      },
    ];
    expect(await service.afterRun(run)).toEqual([]);
    expect(seen()).toEqual([]);
    await recover();
    expect(seen()).toEqual(['run.merged', 'run.integrated']);
    expect(mergeTasks()).toEqual([]);
  });

  it('goes on after a master restart', async () => {
    up = false;
    await service.afterRun(run);
    service.close();
    service = make();
    expect(service.recoverPending()).toBe(1);
    await service.settled();
    expect(marks()).toHaveLength(1);
    await recover();
    expect(seen()).toEqual(['run.merged', 'run.integrated']);
  });

  it('is not missed when the server comes back while the merge still runs', async () => {
    await git.createRepo({ name: 'p-lib' });
    addRepo('lib', git.repos.get('p-lib')!.cloneUrl);
    run = mdb.repos.runs.update(run.id, {
      branches: { workspace: 'b', lib: 'b' },
      commits: [
        { repo: 'workspace', sha: 'c1', message: 'a' },
        { repo: 'lib', sha: 'c2', message: 'b' },
      ],
    } as never) as Run;
    script = [
      () => {
        up = false;
        return Promise.reject(new Error(REFUSED));
      },
      async () => {
        up = true;
        clock += 60_000;
        await outages.tick();
        return { status: 'merged', sha: 'm1' };
      },
    ];
    await service.afterRun(run);
    await service.settled();
    expect(seen()).toEqual(['run.merged', 'run.merged', 'run.integrated']);
    expect(marks()).toEqual([]);
  });

  it('is still held for the pre-merge gate after the recovery', async () => {
    service = make({
      preGate: () => ({ commands: ['make gate'], shared_paths: ['src/**'], max_packages: 0, max_tasks: 0 }) as never,
      branchPaths: () => Promise.resolve(up ? ['src/a.ts'] : null),
    });
    up = false;
    await service.afterRun(run);
    await recover();
    expect(seen()).toEqual(['run.merge_held']);
    expect(git.merges).toEqual([]);
  });

  it('a pull request waits the same way', async () => {
    Object.assign(git.capabilities, { pullRequests: true });
    const [repo] = mdb.repos.repos.list(project.id);
    mdb.repos.repos.update(repo!.id, { integration: 'pull_request' } as never);
    const open = git.openPullRequest.bind(git);
    let cut = true;
    git.openPullRequest = (input) => {
      if (!cut) return open(input);
      cut = up = false;
      return Promise.reject(new Error(REFUSED));
    };
    await service.afterRun(run);
    expect(seen()).toEqual([]);
    await recover();
    expect(seen()).toEqual(['run.pr_opened']);
  });
});

describe('a server that answers', () => {
  it('a short cut is tried once more, a second one fails as before', async () => {
    script = [fail(REFUSED)];
    expect((await service.afterRun(run))[0]!.result.status).toBe('merged');
    expect(calls).toBe(2);

    script = [fail(REFUSED), fail(REFUSED)];
    expect((await service.afterRun(run))[0]!.result.status).toBe('error');
    expect(log.at(-1)!.hint).toMatch(/by hand/);
    expect(marks()).toEqual([]);
  });

  it('a refused merge is tried once and files its merge task', async () => {
    script = [fail('remote: Not allowed to push to protected branch main')];
    const [m] = await service.afterRun(run);
    expect(calls).toBe(1);
    expect(m!.result.status).toBe('error');
    expect(mergeTasks().map((t) => t.key)).toEqual([m!.task]);
  });

  it('another error fails at once', async () => {
    script = [fail('unexpected answer')];
    expect((await service.afterRun(run))[0]!.result.status).toBe('error');
    expect(calls).toBe(1);
  });
});

it('a merge on review is left to the run end, which waits', async () => {
  mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
  mdb.repos.runs.update(run.id, { status: 'running' } as never);
  up = false;
  const [r] = await service.integrateTask(run, task, [{ repo: 'workspace', sha: 'c1' }]);
  expect(r).toMatchObject({
    status: 'skipped',
    message: expect.stringMatching(/does not answer; its work merges when the run ends and the server is back/),
  });
  expect({ calls, scans }).toEqual({ calls: 0, scans: 0 });

  const ended = mdb.repos.runs.update(run.id, { status: 'succeeded' } as never) as Run;
  await service.afterRun(ended);
  await recover();
  expect(seen()).toEqual(['run.merged', 'run.integrated']);
});

it('the app wires it: the merge waits for the probed server and runs when a probe finds it back', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  mdb.repos.config.put({ security: { secret_scan: 'off' } } as never);
  up = false;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db: mdb,
    git,
    now: () => clock,
    serviceProbe: () => Promise.resolve({ error: up ? null : 'connection refused' }),
  });
  try {
    await app.ready();
    await app.runMerges!.afterRun(run);
    expect(marks()).toHaveLength(1);
    expect(seen()).toEqual([]);
    up = true;
    clock += 60_000;
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(() => expect(seen()).toEqual(['run.merged', 'run.integrated']));
  } finally {
    await app.close();
    vi.useRealTimers();
  }
});
