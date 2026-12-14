// Helpers of the parallel lanes scenarios (SPEC §17.35, tasks 474–476): scenarios-lanes.e2e.test.ts and
// scenarios-lanes-conflict.e2e.test.ts (split for the per-file time budget, VM-1932).
import type { LaneView, Run, RuntimeSpec } from '@vibem/shared';
import { expect } from 'vitest';
import type { World } from './world.js';

const NEXT =
  'vibem next --json | node -p \'JSON.parse(require("fs").readFileSync(0, "utf8")).task.key\' > "$HOME/.vibem-task"' +
  ' && vibem task start "$(cat "$HOME/.vibem-task")"';

/** A dev session that takes its next task and writes `files` (`{{task}}` = the task key it got). */
export function devScenario(files: Record<string, string>, summary = 'Implemented the task.'): string {
  const writes = Object.entries(files).map(([path, content]) => ({
    shell: `mkdir -p "$(dirname "${path}")" && printf '%s\\n' "${content} $(cat "$HOME/.vibem-task")" > "${path}"`,
  }));
  return JSON.stringify({
    turns: [
      {
        steps: [
          { shell: NEXT },
          ...writes,
          { commit: 'feat: implement the task' },
          { shell: 'vibem task review "$(cat "$HOME/.vibem-task")" -m "Implemented."' },
          { vibem: `summary "${summary}"` },
          summary,
        ],
        usage: { input: 1000, output: 200, cost_usd: 0.05 },
      },
    ],
  });
}

export function laneOf(w: World, spec: RuntimeSpec): string {
  const run = w.db.repos.runs.get(spec.runId) as Run | undefined;
  if (!run?.lane_id) return 'main';
  return w.db.repos.lanes.get(run.lane_id)!.key;
}

export async function allowLanes(w: World, n: number): Promise<void> {
  const res = await w.api('PATCH', '/projects/demo/config', { workflow: { mode: 'parallel', max_dev_runs: n } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

export async function openLane(w: World, body: Record<string, unknown>): Promise<LaneView> {
  const res = await w.api<LaneView>('POST', '/projects/demo/lanes', {
    justification: 'the lanes own disjoint directories and share no task dependencies',
    ...body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

/**
 * Two lanes + the main stream: one pass starts a dev run per lane and one for the main stream, all merged. `warm` runs
 * one task first so the node's repo mirror exists; `full` then checks the lane warning, the runs filter, the test
 * sessions verifying one by one and the lanes closing on their own (the fresh-node race test stops after the merges).
 */
export async function twoLanes(w: World, opts: { warm: boolean; full: boolean }): Promise<void> {
  const { warm } = opts;
  await allowLanes(w, 3);
  // Lanes count toward node caps: the node must take three runs at once.
  const cap = await w.api('PATCH', `/nodes/${w.node.node.id}`, { capacity: { max_runs: 3 } });
  expect(cap.status, JSON.stringify(cap.body)).toBe(200);
  const cluster = await w.api('PATCH', '/config', { cluster: { max_parallel_runs: 3 } });
  expect(cluster.status, JSON.stringify(cluster.body)).toBe(200);
  if (warm) {
    // One run first, so the node's mirror of the repo exists before the lanes start (task 477: fetches, not clones).
    const warmup = await w.addTask('Warm-up');
    w.director = (_s, mode) => (mode === 'dev' ? devScenario({ 'src/warm/feature.txt': 'warm' }) : undefined);
    const [first] = await w.tick();
    expect(first, w.diagnose(first)).toMatchObject({ status: 'succeeded' });
    expect((await w.api('POST', `/tasks/${warmup.key}/done`, { note: 'warm-up' })).status).toBe(200);
    await expect.poll(() => w.provider.merges.length, { timeout: 15_000 }).toBe(1);
  }
  const merged = w.provider.merges.length;
  const a = await w.addTask('Lane A work');
  const b = await w.addTask('Lane B work');
  const m = await w.addTask('Main stream work');
  const laneA = await openLane(w, { name: 'Alpha', tasks: [a.key], owned_paths: ['src/a/**'] });
  const laneB = await openLane(w, { name: 'Бета — довга назва', tasks: [b.key], owned_paths: ['src/b/**'] });
  expect([laneA.key, laneB.key]).toEqual(['A', 'B']);

  const started: { lane: string; at: number }[] = [];
  w.onSessionStart = (spec) => started.push({ lane: laneOf(w, spec), at: Date.now() });
  w.director = (spec, mode) => {
    if (mode !== 'dev') return undefined;
    const lane = laneOf(w, spec);
    if (lane === 'A') return devScenario({ 'src/a/feature.txt': 'lane A', 'docs/outside.md': 'stray' });
    if (lane === 'B') return devScenario({ 'src/b/feature.txt': 'lane B' });
    return devScenario({ 'src/main/feature.txt': 'main' });
  };

  w.byMode = { test: 'loop-test' };
  const runs = await w.tick();
  const pass = JSON.stringify(w.lastPass) + '\n' + runs.map((r) => w.diagnose(r)).join('\n');
  // One pass started a dev run per lane and one for the main stream, all at once.
  expect(
    runs.map((r) => r.mode),
    pass,
  ).toEqual(['dev', 'dev', 'dev']);
  expect(runs.map((r) => r.lane_id ?? 'main').sort(), pass).toEqual([laneA.id, laneB.id, 'main'].sort());
  // Task 477: parallel runs share the node's repo mirror; none of them loses a clone/fetch race.
  expect(
    runs.map((r) => r.status),
    pass,
  ).toEqual(['succeeded', 'succeeded', 'succeeded']);
  const ok = runs;
  const byLane = new Map(ok.map((r) => [r.lane_id ?? 'main', r]));
  expect(started.map((s) => s.lane)).toEqual(expect.arrayContaining(['A', 'B', 'main']));

  // Every run took the task of its own set.
  expect([a, b, m].map((t) => w.task(t.key).status)).toEqual(['review', 'review', 'review']);
  await expect.poll(() => w.provider.merges.length, { timeout: 15_000 }).toBe(merged + 3);
  expect(w.show('main', 'src/a/feature.txt')).toBe(`lane A ${a.key}`);
  expect(w.show('main', 'src/b/feature.txt')).toBe(`lane B ${b.key}`);
  expect(w.show('main', 'src/main/feature.txt')).toBe(`main ${m.key}`);
  if (!opts.full) return;

  // Lane A touched docs/outside.md: a warning event and a line in its own summary; lane B none.
  const runA = byLane.get(laneA.id)!;
  const runB = byLane.get(laneB.id)!;
  const warnings = w.db.repos.events.list({ project_id: w.project.id, type: 'run.lane_warning' });
  expect(warnings.map((e) => e.run_id)).toEqual([runA.id]);
  expect(warnings[0]!.summary).toContain('docs/outside.md');
  expect(warnings[0]!.summary).not.toContain('src/a/feature.txt');
  // A dev run's summary lives on the run (VM-1925).
  const summaryOf = (run: Run) => w.db.repos.runs.summary(run.id) ?? '';
  await expect.poll(() => summaryOf(runA)).toContain('**Warning:**');
  expect(summaryOf(runB)).not.toContain('Warning');

  // Runs list by lane (API filter).
  const listed = await w.api<{ items: Run[] }>('GET', `/runs?filter[lane_id]=${laneB.id}`);
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  expect(listed.body.items.map((r) => r.id)).toContain(runB.id);
  expect(listed.body.items.every((r) => r.lane_id === laneB.id)).toBe(true);

  // Three tasks in review → test sessions verify them one by one, never beside another run.
  w.director = undefined;
  w.byMode = { test: 'loop-test' };
  const tests: Run[] = [];
  for (let i = 0; i < 5 && [a, b, m].some((t) => w.task(t.key).status !== 'done'); i++) {
    const pass = await w.tick();
    expect(
      pass.map((r) => r.mode),
      JSON.stringify(w.db.repos.tasks.list(w.project.id).map((t) => [t.key, t.type, t.status, t.title])) +
        pass.map((r) => w.diagnose(r)).join('\n'),
    ).toEqual(['test']);
    tests.push(...pass);
  }
  expect(tests.every((t) => t.status === 'succeeded')).toBe(true);
  expect([a, b, m].map((t) => w.task(t.key).status)).toEqual(['done', 'done', 'done']);

  // Both lanes closed on their own when their task sets were done.
  const lanes = await w.api<{ items: LaneView[] }>('GET', '/projects/demo/lanes?filter[status]=closed');
  expect(lanes.status).toBe(200);
  expect(lanes.body.items.map((l) => [l.key, l.status]).sort()).toEqual([
    ['A', 'closed'],
    ['B', 'closed'],
  ]);
  expect(w.db.repos.events.list({ project_id: w.project.id, type: 'lane.closed' })).toHaveLength(2);
}

/** A lane run conflicts with the owner's change on main; returns once its merge run is done (merge task in review). */
export async function conflictInLane(w: World): Promise<{ laneId: string; mergeKey: string; a2: string }> {
  await allowLanes(w, 2);
  const a1 = await w.addTask('Change the shared text');
  const a2 = await w.addTask('Second lane task');
  const lane = await openLane(w, { name: 'Shared', tasks: [a1.key, a2.key], owned_paths: ['src/**'] });
  w.queue = ['loop-dev-shared'];
  w.onSessionStart = () => {
    w.onSessionStart = undefined;
    w.pushRemote('main', { 'src/shared.txt': 'from the owner\n' }, 'owner: shared text');
  };
  const [dev] = await w.tick();
  expect(dev, w.diagnose(dev)).toMatchObject({ mode: 'dev', status: 'succeeded', lane_id: lane.id });
  const mergeTask = await expect
    .poll(() => w.db.repos.tasks.list(w.project.id).find((t) => t.type === 'merge'), { timeout: 15_000 })
    .toBeDefined()
    .then(() => w.db.repos.tasks.list(w.project.id).find((t) => t.type === 'merge')!);
  const paused = await w.api<LaneView>('GET', '/projects/demo/lanes/A');
  expect(paused.body.paused, JSON.stringify(paused.body)).toMatchObject({ task_id: mergeTask.id });
  expect(w.db.repos.events.list({ project_id: w.project.id, type: 'lane.paused' })).toHaveLength(1);

  // The paused lane gets no run although a2 is ready; the merge run takes the main stream.
  w.queue = ['loop-merge'];
  const pass = await w.tick();
  expect(
    pass.map((r) => [r.mode, r.lane_id]),
    pass.map((r) => w.diagnose(r)).join('\n'),
  ).toEqual([['merge', null]]);
  expect(pass[0]!.status, w.diagnose(pass[0])).toBe('succeeded');
  expect(w.task(a2.key)).toMatchObject({ status: 'ready' });
  expect(w.task(mergeTask.key)).toMatchObject({ status: 'review' });
  // The merge run's branch landed in main: the lane resumes although the merge task waits in review (VM-480).
  expect((await w.api<LaneView>('GET', '/projects/demo/lanes/A')).body.paused).toBeNull();
  const resumed = w.db.repos.events.list({ project_id: w.project.id, type: 'lane.resumed' });
  expect(resumed.map((e) => e.summary)).toEqual([`lane A resumed: ${mergeTask.key} merged into main`]);
  return { laneId: lane.id, mergeKey: mergeTask.key, a2: a2.key };
}
