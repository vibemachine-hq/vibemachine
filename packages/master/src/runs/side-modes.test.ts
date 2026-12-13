// Research and design work (VM-112, VM-1839): routing of their tasks, the path guard and the harnesses.
import { DEFAULT_CONFIG, type Run, type TaskType } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { TaskService } from '../tasks/index.js';
import { outsideWritePaths, SIDE_MODE_HARNESS, sideRoutes } from './side-modes.js';

let db: MasterDatabase;
let projectId: string;

beforeEach(() => {
  db = memoryDb();
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => db.close());

const task = (title: string, type: TaskType = 'feature', extra: Record<string, unknown> = {}) =>
  db.repos.tasks.create({ project_id: projectId, title, type, status: 'ready', ...extra } as never);

const devRun = (taskIds: string[] = []) =>
  db.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    task_ids: taskIds,
  } as never) as Run;

describe('research and design task routing (VM-112, VM-1839)', () => {
  it('dev runs take research and design tasks; a dev run keeps the kind of its first task', () => {
    const r = task('Compare queues', 'research', { priority: 0 });
    const d = task('Draw the page', 'design', { priority: 1 });
    const f = task('Build the page', 'feature', { priority: 2 });
    const svc = new TaskService({ db });
    // The scheduler's view (no run): research and design tasks are dev work.
    expect(svc.next(projectId, 'dev').task?.id).toBe(r.id);
    expect(svc.next(projectId, 'dev', { count: true }).count).toBe(3);
    // A fresh dev run takes the best task of any kind.
    expect(svc.next(projectId, 'dev', { runId: devRun().id }).task?.id).toBe(r.id);
    // A dev run of research work takes only research tasks; one of dev work none of them.
    const researching = devRun([r.id]);
    db.repos.tasks.update(r.id, { status: 'done' });
    const none = svc.next(projectId, 'dev', { runId: researching.id, explain: true });
    expect(none.task).toBeNull();
    expect(none.reason).toContain('this run works on research tasks: 2 ready design/feature task(s) are for another');
    const developing = devRun([f.id]);
    db.repos.tasks.update(f.id, { status: 'done' });
    expect(svc.next(projectId, 'dev', { runId: developing.id }).task).toBeNull();
    // A design run of the old mode still gets its types.
    expect(svc.next(projectId, 'design').task?.id).toBe(d.id);
    expect(svc.next(projectId, 'dev', { runId: devRun().id }).task?.id).toBe(d.id);
    // A research task in review is verified by a test run.
    db.repos.tasks.update(r.id, { status: 'review' });
    expect(svc.next(projectId, 'test').task?.id).toBe(r.id);
  });

  it("a dev run starts only its kind's tasks; a run without tasks any (VM-1839)", () => {
    const r = task('Compare queues', 'research');
    const f = task('Build the page', 'feature');
    const svc = new TaskService({ db });
    const actor = (run: Run) => ({ kind: 'run' as const, actor: `run:${run.id}`, runId: run.id, mode: 'dev' as const });
    const researching = devRun([task('Earlier question', 'research').id]);
    expect(() => svc.act(svc.load(f.id), 'start', actor(researching))).toThrow(
      /a dev run of research work starts only research tasks; P-\d+ is a feature task/,
    );
    const developing = devRun([task('Earlier feature').id]);
    expect(() => svc.act(svc.load(r.id), 'start', actor(developing))).toThrow(
      /a dev run that works on dev tasks starts no research task/,
    );
    expect(svc.act(svc.load(r.id), 'start', actor(devRun())).status).toBe('in_progress');
  });

  it('research tasks of any task mode reach the research run; other types never do', () => {
    const r = task('Read the spec', 'research', { mode: 'test' });
    task('A bug', 'bug');
    expect(new TaskService({ db }).next(projectId, 'research').task?.id).toBe(r.id);
  });

  it('research off: dev runs take research tasks as before, research runs get nothing', () => {
    db.repos.config.put({ modes: { research: { enabled: false } } } as never);
    const r = task('Compare queues', 'research');
    const svc = new TaskService({ db });
    expect(svc.next(projectId, 'dev').task?.id).toBe(r.id);
    expect(svc.sideModesOf(projectId)).toEqual([{ mode: 'design', types: ['design'] }]);
  });

  it("a run's own started research task stays its own, in a research run (recorded) and a dev run", () => {
    const r = task('Compare queues', 'research');
    db.repos.tasks.update(r.id, { status: 'in_progress' });
    const run = (mode: Run['mode']) =>
      db.repos.runs.create({
        project_id: projectId,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
        task_ids: [r.id],
      } as never) as Run;
    const svc = new TaskService({ db });
    expect(svc.next(projectId, 'research', { runId: run('research').id }).task?.id).toBe(r.id);
    expect(svc.next(projectId, 'dev', { runId: run('dev').id }).task?.id).toBe(r.id);
  });
});

describe('sideRoutes / path guard / harness', () => {
  it('lists enabled side modes with their types', () => {
    expect(sideRoutes(DEFAULT_CONFIG)).toEqual([
      { mode: 'research', types: ['research'] },
      { mode: 'design', types: ['design'] },
    ]);
    const off = {
      ...DEFAULT_CONFIG,
      modes: {
        ...DEFAULT_CONFIG.modes,
        research: { ...DEFAULT_CONFIG.modes.research, enabled: false },
        design: { ...DEFAULT_CONFIG.modes.design, enabled: false },
      },
    };
    expect(sideRoutes(off)).toEqual([]);
  });

  it('flags paths outside write_paths per repo', () => {
    const paths = DEFAULT_CONFIG.modes.research.write_paths;
    expect(outsideWritePaths({ ws: ['docs/proposals/VM-1-queues.md', 'docs/research/notes/a.md'] }, paths)).toEqual([]);
    expect(
      outsideWritePaths({ ws: ['docs/proposals/x.md', 'packages/master/src/app.ts'], other: ['README.md'] }, paths),
    ).toEqual(['ws:packages/master/src/app.ts', 'other:README.md']);
  });

  it('research harness (snapshot)', () => {
    expect(
      SIDE_MODE_HARNESS.research({ writePaths: DEFAULT_CONFIG.modes.research.write_paths, maxTasks: 3 }),
    ).toMatchSnapshot();
  });

  it('both harnesses carry the rule for code a task asks for: analyse, file dev tasks, hand over (VM-1596)', () => {
    for (const mode of ['research', 'design'] as const) {
      const text = SIDE_MODE_HARNESS[mode]({ writePaths: DEFAULT_CONFIG.modes[mode].write_paths, maxTasks: 3 });
      expect(text, mode).toContain('(VM-1596)');
      expect(text, mode).toMatch(/file the implementation as dev tasks/);
      expect(text, mode).toContain('implementation filed as');
      expect(text, mode).toContain('is handed back (you get a steer)');
    }
  });

  it('design harness (snapshot, VM-521): docs/design/ only, every state at 1280/390, review not done', () => {
    const text = SIDE_MODE_HARNESS.design({ writePaths: DEFAULT_CONFIG.modes.design.write_paths, maxTasks: 3 });
    expect(text).toContain('`docs/design/**`');
    expect(text).toContain('docs/design/proposals/<KEY>/');
    expect(text).toMatch(/1280 px[\s\S]*390 px/);
    expect(text).toContain('vibem task review <KEY>');
    // VM-524/VM-536: headless runs have no claude.ai artifact tools; the repo export is the reference.
    expect(text).toContain('No Artifact or DesignSync tools in runs');
    expect(text).toContain('`docs/design/mockups/`');
    expect(text).toMatchSnapshot();
  });

  it('flags a design run that changed product code (VM-521)', () => {
    const paths = DEFAULT_CONFIG.modes.design.write_paths;
    expect(outsideWritePaths({ ws: ['docs/design/proposals/VM-9/index.html'] }, paths)).toEqual([]);
    expect(outsideWritePaths({ ws: ['docs/design/x.md', 'packages/web/src/App.tsx'] }, paths)).toEqual([
      'ws:packages/web/src/App.tsx',
    ]);
  });
});
