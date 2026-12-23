/**
 * VM-2222: a work run that was kept on a usage limit (VM-1677) or taken over reports a run.exit per segment, each with
 * the peak memory of its own container. NodeRunDispatcher.onExit (runs/dispatch.ts) keeps the highest peak and any OOM
 * only for controllers and chats, so the short last segment of a work run overwrites them.
 * Expected: the run keeps its highest peak (SPEC §4.7 "Peak memory per run", VM-974: "report a peak on every segment's
 * run.exit; the master keeps the highest peak and any OOM"). The peaks set the default request and limit of the mode.
 */
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Redactor } from '../../../../packages/shared/src/index.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { measuredMemory } from '../../../../packages/master/src/runs/memory-stats.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let project: Project;
let nodeId: string;
let runs: RunService;
let dispatcher: NodeRunDispatcher;

beforeEach(() => {
  db = memoryDb();
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  nodeId = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  runs = new RunService({ db, repos: db.repos, events });
  dispatcher = new NodeRunDispatcher({
    repos: db.repos,
    nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
    runs,
    tokens: new TokenService({ repos: db.repos }),
    events,
    redactor: new Redactor(),
  });
  runs.setDispatcher(dispatcher);
});
afterEach(() => db.close());

const get = (id: string) => db.repos.runs.get(id) as Run;
const running = (mode: 'dev' | 'controller'): Run => {
  const run = db.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    status: 'running',
    node_id: nodeId,
  } as never);
  return db.repos.runs.update(run.id, { session_ref: 'session-1', started_at: new Date().toISOString() }) as Run;
};
const exit = (id: string, over: { outcome: string; peak_memory_mb: number; session_kept?: boolean }) =>
  dispatcher.onExit(nodeId, {
    type: 'run.exit',
    run_id: id,
    reason: over.outcome === 'limited' ? 'usage limit reached' : 'done',
    exit_code: 0,
    oom: false,
    killed: false,
    at: new Date().toISOString(),
    limit_mb: 8192,
    ...over,
  } as never);

/** Four hours of builds up to the limit, then a last short turn after the reset. */
async function limitedThenResumed(): Promise<Run> {
  const run = running('dev');
  exit(run.id, { outcome: 'limited', session_kept: true, peak_memory_mb: 6000 });
  expect(get(run.id)).toMatchObject({ status: 'idle', resources_used: { peak_memory_mb: 6000 } });
  await runs.resumeLimited(get(run.id), 'The usage limit reset; go on.', 'system');
  db.repos.runs.update(run.id, { status: 'running' } as never);
  exit(run.id, { outcome: 'succeeded', peak_memory_mb: 300 });
  return get(run.id);
}

it('control: a controller keeps the highest peak of its segments', () => {
  const run = running('controller');
  exit(run.id, { outcome: 'idle', peak_memory_mb: 6000 });
  db.repos.runs.update(run.id, { status: 'running' } as never);
  exit(run.id, { outcome: 'idle', peak_memory_mb: 300 });
  expect(get(run.id).resources_used?.peak_memory_mb).toBe(6000);
});

it('a work run resumed after a usage limit keeps the highest peak too', async () => {
  const run = await limitedThenResumed();
  expect(run.status).toBe('succeeded');
  expect(run.resources_used?.peak_memory_mb).toBe(6000);
});

it('the default memory limit of the mode covers what such runs needed', async () => {
  for (let i = 0; i < 5; i++) await limitedThenResumed();
  const measured = measuredMemory(db.repos.runs.list({ project_id: project.id }) as Run[], 'dev');
  expect(measured?.limit_mb).toBeGreaterThanOrEqual(6000);
});
