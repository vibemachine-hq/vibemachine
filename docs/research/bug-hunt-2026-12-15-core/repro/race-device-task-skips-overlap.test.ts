// VM-1993 (race-): the scheduler's question for a device/GPU task (app.ts `deviceTask`, used by `withDeviceTask` to give
// the stream's dev run that task) asks `next(project, 'dev', {})` when the project has no lanes — no `lane: null`, so
// the auto-stream filter of parallel dev runs (VM-1644: depends_on links and footprint overlap with tasks in progress
// in other runs) is skipped, and the dedicated run is started for a task that overlaps another run's work. Expected
// (SPEC §17.35 "Auto stream": "A main-stream dev run's tasks/next (and the scheduler's question for the main stream)
// skips every task linked to a task in progress in another active run … or whose footprint overlaps one of theirs").
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { deviceTaskFor } from '../../../../packages/master/src/scheduler/device-task.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

it("the scheduler's device-task question skips a task overlapping another run's work, like its main-stream question", () => {
  const projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
  // workflow.mode parallel with the default max_dev_runs (8): the auto stream's filter applies.
  db.repos.projects.update(projectId, { config_overrides: { workflow: { mode: 'parallel' } } } as never);
  const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  db.repos.nodes.update(node.id, { status: 'ready' } as never);
  db.repos.devices.create({
    node_id: node.id,
    kind: 'serial',
    match: { vendor: '10c4', product: 'ea60', serial: 'X1' },
    label: 'esp32',
    dev_path: '/dev/ttyUSB0',
    connected: true,
    expose: true,
    all_projects: true,
  } as never);
  // Dev run E builds A (packages/web/src/pages/**).
  const a = db.repos.tasks.create({
    project_id: projectId,
    title: 'Board page rework',
    status: 'in_progress',
    paths: ['packages/web/src/pages/**'],
  } as never) as Task;
  const e = db.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    task_ids: [a.id],
  } as never) as Run;
  db.repos.runs.update(e.id, { status: 'running' } as never);
  // B needs the esp32 and changes the same pages.
  const b = db.repos.tasks.create({
    project_id: projectId,
    title: 'Flash page for the esp32',
    status: 'ready',
    priority: 1,
    paths: ['packages/web/src/pages/FlashPage.tsx'],
    requirements: { devices: ['esp32'] },
  } as never) as Task;
  // C is plain work elsewhere, so the main stream has dev work and the scheduler plans a main-stream dev start.
  const c = db.repos.tasks.create({
    project_id: projectId,
    title: 'CLI help text',
    status: 'ready',
    priority: 3,
    paths: ['packages/cli/src/commands/help.ts'],
  } as never) as Task;
  const svc = new TaskService({ db });
  // The main-stream question (lane null, `hasDevWork`) skips B while A is in progress and offers C…
  expect(svc.next(projectId, 'dev', { lane: null }).task?.key).toBe(c.key);
  // …and so does the device-task question (VM-2024: `deviceTaskFor`, the main stream asked with `lane: null` in a
  // project without lanes too), so `withDeviceTask` does not turn the start into a dedicated run for B beside A.
  expect(deviceTaskFor(svc, projectId, null)).not.toBe(b.key);
});
