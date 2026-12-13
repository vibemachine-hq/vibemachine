// Bug hunt 2026-12-13 (inbox area): a chat follow-up `merged:<KEY>` (task_merged) ignores the per-task merge on
// review (VM-1603, workflow v2). That merge records `task.merged` on the task and publishes a `task.merged` event,
// never a `run.merged`, so the follow-up keeps waiting while the task's work is on the merge branch — until the run
// ends (run-end merge) or the task is verified. `task.merged` is not even a trigger type.
import type { Project, Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ChatFollowUps, FOLLOW_UP_TRIGGER_TYPES } from '../../../../packages/master/src/runs/chat-follow-ups.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let project: Project;
let clock: number;

beforeEach(() => {
  mdb = memoryDb(Date.parse('2026-12-13T10:00:00.000Z'));
  project = mdb.repos.projects.create({ name: 'Follow', slug: 'follow' } as never) as Project;
  clock = Date.parse('2026-12-13T10:00:00.000Z');
});
afterEach(() => mdb.close());

const tick = () => new Promise((r) => setTimeout(r, 0));

function run(mode: string): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
}

it('merged:<KEY> fires when the task is merged on review (task.merged), not only at run end', async () => {
  const now = () => clock;
  const svc = new ChatRequests({
    repos: mdb.repos,
    followUps: new ChatFollowUps({ repos: mdb.repos, now }),
    now,
    deliver: async (r) => r,
  });
  const ctl = run('controller');
  const dev = run('dev');
  const t: Task = mdb.repos.tasks.create({ project_id: project.id, title: 'Per-task merge' } as never);
  mdb.repos.runs.update(dev.id, { task_ids: [t.id] } as never);
  mdb.repos.tasks.update(t.id, { status: 'in_progress' } as never);
  const req = svc.create(
    ctl.id,
    { kind: 'follow_up', spec: { when: { on: 'task_merged', task: t.key }, instruction: 'Check main.' } },
    { kind: 'run', run: ctl.id, project: project.id },
    `run:${ctl.id}`,
  );
  await tick();
  clock += 5_000;
  // What MergeService.integrate does on `vibem task review` (merge.ts ~1114): the task goes to review, its merged
  // record is written and `task.merged` is published; the dev run goes on with its next task.
  mdb.repos.tasks.update(t.id, {
    status: 'review',
    merged: {
      workspace: { sha: 'a'.repeat(40), at: new Date(clock).toISOString(), run_id: dev.id, base: 'main', paths: [] },
    },
  } as never);
  mdb.repos.events.append({
    type: 'task.merged',
    actor: `run:${dev.id}`,
    project_id: project.id,
    run_id: dev.id,
    task_id: t.id,
    summary: `${t.key} merged: workspace → main`,
  } as never);
  svc.onEvent({ type: 'activity', data: { type: 'task.merged' } });
  await svc.sweepFollowUps();
  await tick();
  expect(svc.get(req.id, undefined).state).toBe('answered');
  expect(FOLLOW_UP_TRIGGER_TYPES.has('task.merged')).toBe(true);
});
