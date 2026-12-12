// Side modes (VM-112): routing of side tasks, the path guard and the research harness.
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

describe('side-mode task routing (VM-112)', () => {
  it('research tasks go only to research runs; dev and test never take them while research is on', () => {
    const r = task('Compare queues', 'research', { priority: 0 });
    const f = task('Build the page', 'feature', { priority: 1 });
    const svc = new TaskService({ db });
    expect(svc.next(projectId, 'research').task?.id).toBe(r.id);
    expect(svc.next(projectId, 'dev').task?.id).toBe(f.id);
    db.repos.tasks.update(f.id, { status: 'done' });
    expect(svc.next(projectId, 'dev').task).toBeNull();
    expect(svc.next(projectId, 'test').task).toBeNull();
    // A research task in review is still verified by a test run.
    db.repos.tasks.update(r.id, { status: 'review' });
    expect(svc.next(projectId, 'test').task?.id).toBe(r.id);
    expect(svc.next(projectId, 'research').task).toBeNull();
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

  it("a run's own started research task stays its own; a dev run's own research task is not given back", () => {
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
    expect(svc.next(projectId, 'dev', { runId: run('dev').id }).task).toBeNull();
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
