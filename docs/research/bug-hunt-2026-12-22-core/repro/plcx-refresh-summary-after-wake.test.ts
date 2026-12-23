// VM-2222 (core bug hunt, plcx): the refresh summary of a controller session lists only what it changed since it last
// woke up. sessionChanges reads the activity from `run.started_at`, and a session that slept (after 30 idle minutes by
// default) gets a new `started_at` each time it wakes (dispatch.onStatus; the first one stays in `first_started_at`).
// The block for a fresh session after a lost one (resume-block.ts, VM-1771) forgets its follow-ups the same way.
// Expected: "What the controller session changed … since it started" (summary.ts, task 524), sleep or not.
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { MemoryService } from '../../../../packages/master/src/memory/service.js';
import { resumeBlock } from '../../../../packages/master/src/runs/resume-block.js';
import { RunSummaries } from '../../../../packages/master/src/runs/summary.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let tasks: TaskService;
let summaries: RunSummaries;
let projectId: string;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  summaries = new RunSummaries({
    repos: mdb.repos,
    memory: new MemoryService({ db: mdb, events }),
    tasks,
    transcriptTail: () => [],
  });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

/** A controller session that files a task and a follow-up on it, then sleeps and wakes (or not). */
function session(sleeps: boolean) {
  const run = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;
  mdb.repos.runs.update(run.id, {
    status: 'running',
    started_at: run.created_at,
    stamps: { first_started_at: run.created_at },
  } as never);
  const actor = { kind: 'controller', actor: `controller:${projectId}` } as const;
  const task = tasks.create(projectId, { title: 'Export invoices as PDF' } as never, actor as never);
  mdb.repos.followups.create({
    project_id: projectId,
    task_id: task.id,
    kind: 'merged',
    ref_id: task.id,
    env: null,
    for: 'controller',
    when: `merged:${task.key}`,
    created_by: actor.actor,
  } as never);
  if (sleeps) {
    mdb.repos.runs.update(run.id, { status: 'idle' } as never);
    // The next message wakes it: onStatus writes the time of the wake-up.
    mdb.repos.runs.update(run.id, { status: 'running', started_at: new Date().toISOString() } as never);
  }
  return { run: mdb.repos.runs.get(run.id) as Run, task };
}

/** The refresh summary's lines on what the session changed. */
function changes(sleeps: boolean) {
  const { run, task } = session(sleeps);
  const { body } = summaries.refresh(run, 'by owner');
  const section = body.split('### Changed in this session\n')[1]?.split('\n\n')[0] ?? '(no such section)';
  return { section, namesTask: section.includes(task.key) };
}

it('control: a session that never slept', () => {
  expect(changes(false)).toMatchObject({ namesTask: true });
});

it('a session that slept and woke still lists what it changed before', () => {
  expect(changes(true)).toMatchObject({ namesTask: true });
});

it('control: the block for a fresh session names the follow-ups of one that never slept', () => {
  const { run, task } = session(false);
  expect(resumeBlock({ repos: mdb.repos }, run, 'the provider lost its conversation')).toContain(`merged:${task.key}`);
});

it('the block for a fresh session names the follow-ups set before the last wake-up', () => {
  const { run, task } = session(true);
  expect(resumeBlock({ repos: mdb.repos }, run, 'the provider lost its conversation')).toContain(`merged:${task.key}`);
});
