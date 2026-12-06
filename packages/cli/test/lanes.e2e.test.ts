// vibem lane ls/show against a real test master: a lane paused on a merge task no run works on is shown as stuck
// (VM-632).
import type { LaneView } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  await vibem(['project', 'new', 'Laning']);
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'laning' } });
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
    repos.projects.update(project.id, { config_overrides: { parallel: { max_lanes: 3 } } } as never);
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
    expect(open.out).toMatch(/^opened B {2}Ordered {2}open ordered {2}0\/3 done/m);
    const order = async () =>
      (JSON.parse((await vibem(['lane', 'show', 'B', '--json'])).out) as LaneView).tasks.map((x) => x.key);
    expect(await order()).toEqual([c, a, b]);
    expect((await vibem(['lane', 'set', 'B', '--move', b, '--before', c])).code).toBe(0);
    expect(await order()).toEqual([b, c, a]);
    expect((await vibem(['lane', 'set', 'B', '--add-task', d, '--after', b])).code).toBe(0);
    expect(await order()).toEqual([b, d, c, a]);
    expect((await vibem(['lane', 'set', 'B', '--remove-task', c])).code).toBe(0);
    expect(await order()).toEqual([b, d, a]);
    const show = await vibem(['lane', 'show', 'B']);
    expect(show.out).toContain('strict, policy stop (tasks below in order)');
    expect(show.out).toMatch(new RegExp(`^ {2}1\\. ${b} {2}ready {2}second$`, 'm'));
    const set = await vibem(['lane', 'set', 'B', '--policy', 'skip', '--wait-for-merge', '--json']);
    expect(JSON.parse(set.out)).toMatchObject({ ordered: true, order_policy: 'skip', wait_for_merge: true });
    const off = await vibem(['lane', 'set', 'B', '--unordered', '--no-wait-for-merge', '--json']);
    expect(JSON.parse(off.out)).toMatchObject({ ordered: false, wait_for_merge: false });
    // Usage errors.
    expect((await vibem(['lane', 'set', 'B', '--move', a])).code).toBe(2);
    expect((await vibem(['lane', 'set', 'B', '--before', a])).code).toBe(2);
    expect((await vibem(['lane', 'set', 'B', '--policy', 'later'])).code).toBe(2);
    // A position outside the list: the master refuses it.
    const bad = await vibem(['lane', 'set', 'B', '--move', a, '--before', c]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain(`is not in the list of lane B`);
  });
});
