// Design run finish (task VM-523): a design run that sends its design task to review raises one owner inbox item with
// the screenshots, the proposal folder and its handoff; a design filed `--for` a task makes that task wait for it.
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { TaskService, type TaskActor } from '../src/tasks/service.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let tasks: TaskService;
let projectId: string;
const owner: TaskActor = { kind: 'owner', actor: 'owner' };

beforeEach(() => {
  mdb = memoryDb();
  tasks = new TaskService({ db: mdb, events: new EventBus({ repos: mdb.repos, transaction: mdb.transaction }) });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

function runOf(mode: Run['mode']): TaskActor {
  const run = mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'high',
  } as never) as Run;
  return { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode };
}
const shot = (task: Task, runId: string, name: string) =>
  mdb.repos.artifacts.create({
    project_id: projectId,
    run_id: runId,
    task_ids: [task.id],
    kind: 'screenshot',
    name,
    mime: 'image/png',
    size: 10,
    sha256: 'x',
    store_ref: name,
    created_by: `run:${runId}`,
    expires_at: '2027-01-01T00:00:00.000Z',
  });
const items = () => mdb.repos.inbox.list({ project_id: projectId });

describe('design run finish (VM-523)', () => {
  it('a design run sending its design to review creates one owner item with screenshots, the folder and the summary', () => {
    const asking = tasks.create(projectId, { title: 'Registry usage page' }, owner);
    const design = tasks.create(
      projectId,
      { title: 'Design the registry usage page', type: 'design', for_task_id: asking.key },
      owner,
    );
    const run = runOf('design') as Extract<TaskActor, { kind: 'run' }>;
    tasks.act(design, 'start', run);
    shot(design, run.runId, 'usage-1280.png');
    shot(design, run.runId, 'usage-390.png');
    tasks.handoff(tasks.load(design.id), 'Two artboards: filled and empty; open question: show bytes or GB?', run);
    tasks.act(tasks.load(design.id), 'review', run);

    expect(tasks.load(design.id).status).toBe('review');
    const [item, ...rest] = items();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      type: 'approval',
      gate: 'design',
      status: 'open',
      run_id: run.runId,
      task_ids: [design.id, asking.id],
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'changes', label: 'Request changes' },
      ],
    });
    expect(item!.title).toBe(`Review the design ${design.key}: Design the registry usage page`);
    expect(item!.context).toContain(`docs/design/proposals/${design.key}/`);
    expect(item!.context).toMatch(/\[usage-1280\.png\]\(\/api\/v1\/artifacts\/\w+\/content\)/);
    expect(item!.context).toContain('usage-390.png');
    expect(item!.context).toContain('open question: show bytes or GB?');
  });

  it('no item for other tasks, other runs or the owner sending a design to review', () => {
    const dev = runOf('dev');
    const feature = tasks.create(projectId, { title: 'Feature' }, owner);
    tasks.act(feature, 'start', dev);
    tasks.act(tasks.load(feature.id), 'review', dev);
    // A design task a dev run took (design mode off) and one the owner moves: no design review item.
    const d1 = tasks.create(projectId, { title: 'Design A', type: 'design' }, owner);
    tasks.act(d1, 'start', dev);
    tasks.act(tasks.load(d1.id), 'review', dev);
    const d2 = tasks.create(projectId, { title: 'Design B', type: 'design' }, owner);
    tasks.act(d2, 'start', owner);
    tasks.act(tasks.load(d2.id), 'review', owner);
    expect(items()).toEqual([]);
  });

  it('a design filed --for a task makes that task depend on it; research --for does not', () => {
    const asking = tasks.create(projectId, { title: 'Build the page' }, owner);
    const dev = runOf('dev');
    const design = tasks.create(projectId, { title: 'Design the page', type: 'design', for_task_id: asking.key }, dev);
    expect(tasks.load(asking.id).depends_on).toEqual([design.id]);
    // The implementation waits: next gives the design task's turn to design runs, not the asking task to dev.
    expect(tasks.next(projectId, 'dev').task?.id).not.toBe(asking.id);
    const research = tasks.create(
      projectId,
      { title: 'Which chart lib?', type: 'research', for_task_id: asking.key },
      dev,
    );
    expect(tasks.load(asking.id).depends_on).toEqual([design.id]);
    expect(research.for_task_id).toBe(asking.id);
  });
});
