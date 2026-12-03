// vibem lane ls/show against a real test master: a lane paused on a merge task no run works on is shown as stuck
// (VM-632).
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
