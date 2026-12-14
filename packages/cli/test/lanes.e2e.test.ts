// vibem lane ls/show against a real test master: a lane paused on a merge task no run works on is shown as stuck
// (VM-632).
import type { LaneView } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeEach(async () => {
  m = await startTestMaster();
  await vibem(['project', 'new', 'Laning']);
});
afterEach(async () => {
  await m.close();
});

/** Request bodies and URLs the CLI sent (VM-810 checks what `run start --lane` posts). */
const sent: { url: string; body: unknown }[] = [];

async function vibem(argv: string[], token = m.owner) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: token, VIBEM_PROJECT: 'laning' },
    fetch: (url, init) => {
      sent.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      return globalThis.fetch(url, init as RequestInit);
    },
  });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem lane ls/show (VM-632)', () => {
  it('a lane paused on a merge task whose run was lost shows as stuck', async () => {
    const { repos } = m.db;
    const project = repos.projects.getBySlug('laning')!;
    const work = repos.tasks.create({ project_id: project.id, title: 'Web work', status: 'ready' } as never);
    const merge = repos.tasks.create({
      project_id: project.id,
      title: 'Merge x into main (workspace)',
      type: 'merge',
    } as never);
    repos.tasks.update(merge.id, { status: 'review' } as never);
    const lane = repos.lanes.create({
      project_id: project.id,
      name: 'Web',
      task_ids: [work.id],
      filter: null,
      owned_paths: ['web/**'],
      model: null,
      node: null,
      justification: 'disjoint',
      created_by: 'owner',
    } as never);
    repos.lanes.update(lane.id, {
      paused: { reason: `merge conflict: ${merge.key}`, task_id: merge.id, at: new Date().toISOString() },
    });
    const run = repos.runs.create({
      project_id: project.id,
      mode: 'merge',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [merge.id],
    } as never);
    repos.runs.update(run.id, { status: 'lost' } as never);

    const ls = await vibem(['lane', 'ls']);
    expect(ls.code, ls.err).toBe(0);
    expect(ls.out).toMatch(/^A {2}Web {2}paused \(stuck\) {2}0\/1 done {2}web\/\*\*$/m);
    const show = await vibem(['lane', 'show', 'A']);
    expect(show.out).toContain(
      `paused: merge conflict: ${merge.key} (stuck: its run was lost (${merge.key} in review))`,
    );
    const json = await vibem(['lane', 'show', 'A', '--json']);
    expect(JSON.parse(json.out)).toMatchObject({ stuck: `its run was lost (${merge.key} in review)` });

    // A merge run working on it: not stuck.
    repos.runs.update(run.id, { status: 'running' } as never);
    expect((await vibem(['lane', 'ls'])).out).toMatch(/^A {2}Web {2}paused {2}/m);
  });
});

describe('vibem lane open/set for ordered lanes (VM-863)', () => {
  it('opens ordered, edits the order with --move/--add-task/--remove-task and switches policies', async () => {
    const { repos } = m.db;
    const project = repos.projects.getBySlug('laning')!;
    repos.projects.update(project.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } },
    } as never);
    const t = (title: string) => repos.tasks.create({ project_id: project.id, title, status: 'ready' } as never).key;
    const [a, b, c, d] = [t('first'), t('second'), t('third'), t('fourth')];
    const open = await vibem([
      'lane',
      'open',
      'Ordered',
      ...['--task', c, '--task', a, '--task', b],
      '--ordered',
      ...['--path', 'ordered/**', '--why', 'ordered work in its own directory'],
    ]);
    expect(open.code, open.err).toBe(0);
    expect(open.out).toMatch(/^opened A {2}Ordered {2}open ordered {2}0\/3 done/m);
    const order = async () =>
      (JSON.parse((await vibem(['lane', 'show', 'A', '--json'])).out) as LaneView).tasks.map((x) => x.key);
    expect(await order()).toEqual([c, a, b]);
    expect((await vibem(['lane', 'set', 'A', '--move', b, '--before', c])).code).toBe(0);
    expect(await order()).toEqual([b, c, a]);
    expect((await vibem(['lane', 'set', 'A', '--add-task', d, '--after', b])).code).toBe(0);
    expect(await order()).toEqual([b, d, c, a]);
    expect((await vibem(['lane', 'set', 'A', '--remove-task', c])).code).toBe(0);
    expect(await order()).toEqual([b, d, a]);
    const show = await vibem(['lane', 'show', 'A']);
    expect(show.out).toContain('strict, policy stop (tasks below in order)');
    expect(show.out).toMatch(new RegExp(`^ {2}1\\. ${b} {2}ready {2}second$`, 'm'));
    const set = await vibem(['lane', 'set', 'A', '--policy', 'skip', '--wait-for-merge', '--json']);
    expect(JSON.parse(set.out)).toMatchObject({ ordered: true, order_policy: 'skip', wait_for_merge: true });
    const off = await vibem(['lane', 'set', 'A', '--unordered', '--no-wait-for-merge', '--json']);
    expect(JSON.parse(off.out)).toMatchObject({ ordered: false, wait_for_merge: false });
    // Usage errors.
    expect((await vibem(['lane', 'set', 'A', '--move', a])).code).toBe(2);
    expect((await vibem(['lane', 'set', 'A', '--before', a])).code).toBe(2);
    expect((await vibem(['lane', 'set', 'A', '--policy', 'later'])).code).toBe(2);
    // A position outside the list: the master refuses it.
    const bad = await vibem(['lane', 'set', 'A', '--move', a, '--before', c]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain(`is not in the list of lane A`);
  });
});

describe('lane work from the CLI (VM-810)', () => {
  it('run start --lane posts the lane; next --lane previews the lane; lane set skips finished tasks', async () => {
    const { repos } = m.db;
    const project = repos.projects.getBySlug('laning')!;
    repos.projects.update(project.id, {
      config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 5 } },
    } as never);
    const t = (title: string, status = 'ready') =>
      repos.tasks.create({ project_id: project.id, title, status } as never).key;
    // The main stream's task first: without --lane, next must pass over the lane's task to it.
    const [outside, own, finished, cancelled] = [
      t('main stream'),
      t('lane work'),
      t('shipped', 'done'),
      t('dropped', 'cancelled'),
    ];
    const open = await vibem(
      ['lane', 'open', 'Lane work', '--task', own, '--task', finished].concat([
        '--path',
        'lanework/**',
        '--why',
        'lane work in its own directory',
      ]),
    );
    expect(open.code, open.err).toBe(0);
    expect(open.out).toContain(`skipped ${finished}: already done (finished tasks do not join a lane)`);
    const key = (JSON.parse((await vibem(['lane', 'ls', '--json'])).out) as { items: LaneView[] }).items.find(
      (l) => l.name === 'Lane work',
    )!.key;

    // next --lane (a controller's preview): the lane's task, not the main stream's; an unknown lane is refused.
    const ctl = m.tokens.create({ scope: `controller:${project.id}` }).secret;
    const next = await vibem(['next', '--lane', key, '--json'], ctl);
    expect(next.code, next.err).toBe(0);
    expect((JSON.parse(next.out) as { task: { key: string } }).task.key).toBe(own);
    expect((JSON.parse((await vibem(['next', '--json'], ctl)).out) as { task: { key: string } }).task.key).toBe(
      outside,
    );
    const missing = await vibem(['next', '--lane', 'ZZ'], ctl);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/lane not found/);
    expect((await vibem(['next', '--lane', key, '--mode', 'test'], ctl)).err).toMatch(/lane work is dev work/);

    // run start --lane: the same body as the UI; the master takes the lane (here placement then finds no node).
    sent.length = 0;
    const start = await vibem(['run', 'start', '--lane', key.toLowerCase()]);
    expect(sent.find((r) => r.url.endsWith('/projects/laning/runs'))?.body).toEqual({ lane: key.toLowerCase() });
    expect(start.err).toMatch(/no node can take the run|no nodes/);
    expect((await vibem(['run', 'start', '--lane', 'ZZ'])).err).toMatch(/lane not found/);

    // lane set: --add-task/--remove-task edit the list without restating it; finished tasks are skipped with a note.
    const add = await vibem([
      'lane',
      'set',
      key,
      '--add-task',
      outside,
      '--add-task',
      cancelled,
      '--add-task',
      finished,
    ]);
    expect(add.code, add.err).toBe(0);
    expect(add.out.split('\n').slice(1)).toEqual([
      `skipped ${cancelled}: already cancelled (finished tasks do not join a lane)`,
      `skipped ${finished}: already done (finished tasks do not join a lane)`,
    ]);
    const keys = async () =>
      (JSON.parse((await vibem(['lane', 'show', key, '--json'])).out) as LaneView).tasks.map((x) => x.key);
    // An unordered lane lists its tasks by key.
    expect(await keys()).toEqual([own, outside].sort());
    const rm = await vibem(['lane', 'set', key, '--remove-task', outside]);
    expect(rm.code, rm.err).toBe(0);
    expect(rm.out).not.toContain('skipped');
    expect(await keys()).toEqual([own]);
  });
});

describe("a task's lane in task show/ls/add (VM-1046)", () => {
  it('task show prints lane, order flag and position; task ls has a lane column and --lane filters; add names the lane', async () => {
    const { repos } = m.db;
    const project = repos.projects.getBySlug('laning')!;
    const first = repos.tasks.create({ project_id: project.id, title: 'Placement', status: 'ready' } as never);
    const second = repos.tasks.create({ project_id: project.id, title: 'Requests', status: 'ready' } as never);
    const loose = repos.tasks.create({ project_id: project.id, title: 'Loose', status: 'ready' } as never);
    const lane = repos.lanes.create({
      project_id: project.id,
      name: 'Scheduler and accounts',
      task_ids: [first.id, second.id],
      filter: null,
      owned_paths: ['sched/**'],
      model: null,
      node: null,
      justification: 'disjoint',
      created_by: 'owner',
    } as never);
    repos.lanes.update(lane.id, { ordered: true } as never);
    const key = lane.key;

    const show = await vibem(['task', 'show', second.key]);
    expect(show.code, show.err).toBe(0);
    expect(show.out).toMatch(new RegExp(`^lane: ${key} Scheduler and accounts \\(ordered, position 2 of 2\\)$`, 'm'));
    expect((await vibem(['task', 'show', loose.key])).out).not.toMatch(/^lane: /m);
    const json = JSON.parse((await vibem(['task', 'show', second.key, '--json'])).out) as { lane: unknown };
    expect(json.lane).toMatchObject({ key, ordered: true, position: 2, total: 2 });

    const ls = await vibem(['task', 'ls']);
    expect(ls.out).toMatch(new RegExp(`^${first.key} .*Placement {2}lane ${key}$`, 'm'));
    expect(ls.out).toMatch(new RegExp(`^${loose.key} .*Loose$`, 'm'));
    const only = await vibem(['task', 'ls', '--lane', key.toLowerCase()]);
    expect(only.code, only.err).toBe(0);
    expect(only.out.split('\n').map((l) => l.split(' ')[0])).toEqual([first.key, second.key]);

    // A subtask joins its parent's lane, right after it; the create output says so.
    const add = await vibem(['task', 'add', 'Placement part', '--parent', first.key]);
    expect(add.code, add.err).toBe(0);
    expect(add.out).toMatch(
      new RegExp(
        `^lane: ${key} Scheduler and accounts \\(ordered, position 2 of 3\\) — joined its parent's lane$`,
        'm',
      ),
    );
  });
});
