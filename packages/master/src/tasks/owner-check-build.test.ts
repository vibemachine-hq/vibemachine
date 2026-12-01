// Owner checks from a running run (task VM-276): the run branch is pushed and the item says how to get the build;
// a failed push or no commits says so and the run is told to commit; a merge later says "now in main".
import type { InboxItem, Run, RunPushResult, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { BUILD_HEADING, OwnerCheckBuilds, withBuildBlock } from './owner-check-build.js';

let mdb: MasterDatabase;
let run: Run;
let task: Task;
let item: InboxItem;
const AT = '2026-12-01T18:20:00.000Z';
const CONTEXT =
  '## Steps for the owner\n1. Run scripts/host-it.sh\n\nAnswer **Done** when it works, or **Failed** with what you saw.';

beforeEach(() => {
  mdb = memoryDb();
  const project = mdb.repos.projects.create({ slug: 'vm', name: 'VM' });
  mdb.repos.repos.create({
    project_id: project.id,
    name: 'workspace',
    role: 'code',
    remote: 'https://gitea.example.com/o/vm.git',
    merge_to: 'main',
  } as never);
  run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  task = mdb.repos.tasks.create({ project_id: project.id, title: 'Host runtime', key: 'VM-35' } as never) as Task;
  item = mdb.repos.inbox.create({
    project_id: project.id,
    type: 'owner_task',
    title: 'Owner check needed: VM-35 Host runtime',
    context: CONTEXT,
    options: [],
    task_ids: [task.id],
    run_id: run.id,
    created_by: `run:${run.id}`,
  } as never);
});
afterEach(() => mdb.close());

const pushed = (over: Partial<RunPushResult['repos'][number]> = {}): RunPushResult => ({
  run_id: run.id,
  at: AT,
  repos: [
    {
      repo: 'workspace',
      branch: `vibem/run-${run.id}`,
      status: 'pushed',
      sha: '0123456789abcdef0123',
      commits: 3,
      error: null,
      ...over,
    },
  ],
});

function builds(push: () => Promise<RunPushResult>) {
  const steered: string[] = [];
  let pushes = 0;
  const b = new OwnerCheckBuilds({
    repos: mdb.repos,
    push: () => {
      pushes++;
      return push();
    },
    steer: (_r, text) => {
      steered.push(text);
      return Promise.resolve();
    },
    sleep: () => Promise.resolve(),
  });
  return { b, steered, pushes: () => pushes };
}
const context = () => mdb.repos.inbox.get(item.id)!.context;

describe('owner-check builds (VM-276)', () => {
  it('pushes once and writes the branch, commit and worktree commands before the answer hint', async () => {
    const { b, steered, pushes } = builds(() => Promise.resolve(pushed()));
    await b.afterWaitOwner(task, item.id, run.id);
    expect(pushes()).toBe(1);
    const c = context();
    expect(c.startsWith('## Steps for the owner')).toBe(true);
    expect(c).toContain(
      `${BUILD_HEADING}\nNot merged yet: the work is on the run branch, pushed 2026-12-01 18:20 UTC.`,
    );
    expect(c).toContain(`- \`workspace\`: branch \`vibem/run-${run.id}\` at \`0123456789ab\` (3 commits)`);
    expect(c).toContain(
      `git fetch origin vibem/run-${run.id} && git worktree add --detach /tmp/${task.key.toLowerCase()}-workspace FETCH_HEAD`,
    );
    expect(c).toContain(`git worktree remove /tmp/${task.key.toLowerCase()}-workspace`);
    expect(c.trimEnd().endsWith('with what you saw.')).toBe(true);
    expect(steered).toEqual([]);
  });

  it('retries once after the rate limit', async () => {
    let first = true;
    const { b, pushes } = builds(() => {
      if (first) {
        first = false;
        return Promise.reject(new HttpError(429, 'rate_limited', 'too soon', { retry_after_s: 12 }));
      }
      return Promise.resolve(pushed());
    });
    await b.afterWaitOwner(task, item.id, run.id);
    expect(pushes()).toBe(2);
    expect(context()).toContain('at `0123456789ab`');
  });

  it('a failed push and a branch without commits say so plainly; the run is told to commit; the item stays', async () => {
    const failing = builds(() => Promise.reject(new HttpError(503, 'unavailable', 'the node is offline')));
    await failing.b.afterWaitOwner(task, item.id, run.id);
    expect(context()).toContain("The run's work could not be pushed: the node is offline.");
    expect(failing.steered[0]).toMatch(/commit your work and run `vibem run push`/);
    expect(mdb.repos.inbox.get(item.id)!.status).toBe('open');

    const empty = builds(() => Promise.resolve(pushed({ status: 'nothing', commits: 0, sha: null })));
    await empty.b.afterWaitOwner(task, item.id, run.id);
    const c = context();
    expect(c.match(new RegExp(BUILD_HEADING, 'g'))).toHaveLength(1);
    expect(c).toContain('No new commits on the run branch: test `main` as it is');
    expect(empty.steered).toHaveLength(1);
  });

  it('a merge of the run later says "now in main at <sha>"; other items are left alone', async () => {
    const { b } = builds(() => Promise.resolve(pushed()));
    await b.afterWaitOwner(task, item.id, run.id);
    b.onMerged({
      run_id: run.id,
      data: {
        repo: 'workspace',
        branch: `vibem/run-${run.id}`,
        base: 'main',
        result: { status: 'merged', sha: 'fedcba9876543210' },
      },
    });
    const c = context();
    expect(c).toContain("Now in `main` at `fedcba987654` (`workspace`, the run's branch was merged)");
    expect(c).not.toContain('Not merged yet');
    b.onMerged({ run_id: 'OTHER', data: { repo: 'workspace', base: 'main', result: { status: 'merged', sha: 'x' } } });
    expect(context()).toBe(c);
  });

  it('withBuildBlock replaces the section and keeps the hint last; no section for a run that is not running', async () => {
    const once = withBuildBlock(CONTEXT, `${BUILD_HEADING}\nA`);
    const twice = withBuildBlock(once, `${BUILD_HEADING}\nB`);
    expect(twice).toBe(
      `## Steps for the owner\n1. Run scripts/host-it.sh\n\n${BUILD_HEADING}\nB\n\nAnswer **Done** when it works, or **Failed** with what you saw.`,
    );
    mdb.repos.runs.update(run.id, { status: 'succeeded' } as never);
    const { b, pushes } = builds(() => Promise.resolve(pushed()));
    expect(await b.afterWaitOwner(task, item.id, run.id)).toBeNull();
    expect(pushes()).toBe(0);
  });
});
