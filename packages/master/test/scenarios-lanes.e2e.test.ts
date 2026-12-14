// Parallel lanes on the real platform (SPEC §17.35, tasks 474–476 — testing session 49): master, in-process node and
// the mock Codex CLI as local processes (no Docker, no subscription). The owner allows lanes, opens two lanes with
// disjoint owned paths, and one scheduler pass starts a dev run per lane plus one for the main stream; every run's
// `vibem next` offers only its own task set, the pushed branches are merged into main, a lane run that touches a path
// outside its lane gets a run.lane_warning and a warning in its summary, the test session waits for the lanes, and the
// lanes close on their own once their task sets are done. A merge conflict pauses the lane until its merge task ends.
import type { LaneView, Run, RuntimeSpec } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const NEXT =
  'vibem next --json | node -p \'JSON.parse(require("fs").readFileSync(0, "utf8")).task.key\' > "$HOME/.vibem-task"' +
  ' && vibem task start "$(cat "$HOME/.vibem-task")"';

/** A dev session that takes its next task and writes `files` (`{{task}}` = the task key it got). */
function devScenario(files: Record<string, string>, summary = 'Implemented the task.'): string {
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

function laneOf(w: World, spec: RuntimeSpec): string {
  const run = w.db.repos.runs.get(spec.runId) as Run | undefined;
  if (!run?.lane_id) return 'main';
  return w.db.repos.lanes.get(run.lane_id)!.key;
}

async function allowLanes(w: World, n: number): Promise<void> {
  const res = await w.api('PATCH', '/projects/demo/config', { workflow: { mode: 'parallel', max_dev_runs: n } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function openLane(w: World, body: Record<string, unknown>): Promise<LaneView> {
  const res = await w.api<LaneView>('POST', '/projects/demo/lanes', {
    justification: 'the lanes own disjoint directories and share no task dependencies',
    ...body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function twoLanes(warm: boolean): Promise<void> {
  world = await createWorld({ files: { 'README.md': '# Demo\n', 'test.sh': 'exit 0\n' } });
  const w = world;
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

  // Lane A touched docs/outside.md: a warning event and a line in its own summary; lane B none.
  const runA = byLane.get(laneA.id)!;
  const runB = byLane.get(laneB.id)!;
  const warnings = w.db.repos.events.list({ project_id: w.project.id, type: 'run.lane_warning' });
  expect(warnings.map((e) => e.run_id)).toEqual([runA.id]);
  expect(warnings[0]!.summary).toContain('docs/outside.md');
  expect(warnings[0]!.summary).not.toContain('src/a/feature.txt');
  const summaryOf = (run: Run) =>
    w.db.repos.memory
      .list(w.project.id, { kind: 'run_summary', current_only: true })
      .find((s) => s.tags.includes(`run:${run.id.toLowerCase()}`))?.body ?? '';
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
async function conflictInLane(): Promise<{ w: World; laneId: string; mergeKey: string; a2: string }> {
  world = await createWorld({
    files: { 'README.md': '# Demo\n', 'src/shared.txt': 'original\n', 'test.sh': 'exit 0\n' },
  });
  const w = world;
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
  return { w, laneId: lane.id, mergeKey: mergeTask.key, a2: a2.key };
}

describe('parallel lanes on the platform (tasks 474–476)', () => {
  // Task 477: the first runs of a project on a node all need the repo mirror at once.
  it(
    'two lanes + main stream on a fresh node (no mirror yet): all three parallel runs succeed (task 477)',
    { timeout: 180_000 },
    async () => {
      // The race was timing-dependent: two fresh nodes.
      for (let i = 0; i < 2; i++) {
        await twoLanes(false);
        await world?.close();
        world = undefined;
      }
    },
  );

  it(
    'two lanes + main stream: one pass starts three dev runs, each works its own set, all merged; warning, test exclusivity, auto-close',
    { timeout: 180_000 },
    () => twoLanes(true),
  );

  it(
    'a due test session waits until every lane run ended; nothing starts beside it',
    { timeout: 120_000 },
    async () => {
      world = await createWorld();
      const w = world;
      await allowLanes(w, 2);
      const a = await w.addTask('Lane A work');
      const r = await w.addTask('Already implemented');
      await openLane(w, { name: 'Alpha', tasks: [a.key], owned_paths: ['src/a/**'] });
      // r is in review (a test session is due), a is ready in lane A.
      expect((await w.api('POST', `/tasks/${r.key}/start`, {})).status).toBeLessThan(300);
      expect((await w.api('POST', `/tasks/${r.key}/review`, { note: 'done' })).status).toBeLessThan(300);
      w.byMode = { test: 'loop-test' };
      w.director = (spec, mode) =>
        mode === 'dev' ? devScenario({ 'src/a/feature.txt': `lane ${laneOf(w, spec)}` }) : undefined;
      // Whatever the first pass picks, a test run never shares a pass with a dev run.
      const seen: string[][] = [];
      for (let i = 0; i < 4 && w.task(a.key).status !== 'done'; i++) {
        const pass = await w.tick();
        seen.push(pass.map((x) => x.mode));
        if (pass.some((x) => x.mode === 'test')) expect(pass).toHaveLength(1);
      }
      expect(seen.flat()).toContain('dev');
      expect(seen.flat()).toContain('test');
    },
  );

  it(
    'merge conflict of a lane run: the lane pauses (no new lane run), the merge run takes the main stream, the lane resumes when its branch lands (VM-480)',
    { timeout: 180_000 },
    async () => {
      const { w, laneId, a2 } = await conflictInLane();
      // Resumed with the merge task still in review: the lane's next dev run starts.
      w.director = (_spec, mode) => (mode === 'dev' ? devScenario({ 'src/second.txt': 'second' }) : undefined);
      // workflow.mode parallel (VM-1786): the tasks in review (the merge task, the lane's first task) get test sessions
      // at once; the node takes one run, so the lane's dev run (not paused any more) is refused only for the node's run
      // limit until they are verified.
      w.byMode = { test: 'loop-test' };
      let after = await w.tick();
      for (let i = 0; i < 3 && after.every((r) => r.mode === 'test'); i++) {
        expect(JSON.stringify(w.lastPass)).toContain('capacity.max_runs 1');
        after = await w.tick();
      }
      expect(
        after.map((r) => [r.mode, r.lane_id]),
        JSON.stringify(w.lastPass),
      ).toEqual([['dev', laneId]]);
      expect(w.task(a2).status).toBe('review');
    },
  );

  // Task 478: with the lane paused, the mode choice sees a2 as ready dev work and picks dev, but no stream can start
  // it; the scheduler runs the test session that verifies the merge task (and resumes the lane) instead.
  it(
    'a paused lane does not stall the loop: the merge task in review gets its test session (task 478)',
    { timeout: 180_000 },
    async () => {
      const { w, mergeKey, laneId } = await conflictInLane();
      // A lane still paused on the merge task in review (e.g. its branch was not merged by the merge run).
      const merge = w.task(mergeKey);
      w.db.repos.lanes.update(laneId, {
        paused: { reason: `merge conflict: ${mergeKey}`, task_id: merge.id, at: new Date().toISOString() },
      });
      w.byMode = { test: 'loop-test' };
      for (let i = 0; i < 3 && w.task(mergeKey).status !== 'done'; i++) await w.tick();
      expect(w.task(mergeKey), JSON.stringify(w.lastPass)).toMatchObject({ status: 'done' });
    },
  );
});
