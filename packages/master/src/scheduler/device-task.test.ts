// VM-2024 (found by VM-1993, finding T4): the scheduler's device/GPU question asked `tasks/next` without `lane: null`
// in projects without lanes, so VM-1644's parallel guard was skipped and a device task overlapping another run's work
// got a dev run of its own beside it.
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { TaskService } from '../tasks/service.js';
import { deviceTaskFor } from './device-task.js';

let db: MasterDatabase;
let projectId: string;
beforeEach(() => {
  db = memoryDb();
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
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
});
afterEach(() => db.close());

const task = (fields: Record<string, unknown>) =>
  db.repos.tasks.create({ project_id: projectId, status: 'ready', ...fields } as never) as Task;

describe('deviceTaskFor (VM-2024)', () => {
  it("skips a device task overlapping another run's work in a project without lanes, like the main-stream question", () => {
    // Dev run E builds A (packages/web/src/pages/**).
    const a = task({ title: 'Board page rework', status: 'in_progress', paths: ['packages/web/src/pages/**'] });
    const e = db.repos.runs.create({
      project_id: projectId,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [a.id],
    } as never) as Run;
    db.repos.runs.update(e.id, { status: 'running' } as never);
    // B needs the esp32 and changes the same pages; C is plain work elsewhere.
    const b = task({
      title: 'Flash page for the esp32',
      priority: 1,
      paths: ['packages/web/src/pages/FlashPage.tsx'],
      requirements: { devices: ['esp32'] },
    });
    const c = task({ title: 'CLI help text', priority: 3, paths: ['packages/cli/src/commands/help.ts'] });
    const svc = new TaskService({ db });
    expect(svc.next(projectId, 'dev', { lane: null }).task?.key).toBe(c.key);
    // The device question no longer turns the planned main-stream start into a dedicated run for B beside A.
    expect(deviceTaskFor(svc, projectId, null)).toBeNull();
    // Once A is no longer in progress, B is the device task again.
    db.repos.tasks.update(a.id, { status: 'review' } as never);
    expect(deviceTaskFor(svc, projectId, null)).toBe(b.key);
  });

  it('leaves a profiled device task to its own profile start (VM-1912), answering plain device tasks only', () => {
    task({
      title: 'Flash with max effort',
      priority: 1,
      requirements: { devices: ['esp32'] },
      run_profile: { effort: 'max', allow_fallback: false },
    });
    const plain = task({ title: 'Flash the board', priority: 2, requirements: { devices: ['esp32'] } });
    expect(deviceTaskFor(new TaskService({ db }), projectId, null)).toBe(plain.key);
  });
});
