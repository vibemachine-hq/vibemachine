// `vibem controller request` (task VM-244): a run files an action it cannot do for the project controller; with no
// node to start a controller session the request stays with the owner and the CLI says so.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], env: Record<string, string>) {
  const io = fakeIO({ env: { VIBEM_API: m.url, ...env } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem controller request (VM-244)', () => {
  it('files the request as an inbox item of the run, linked to the task; usage errors', async () => {
    const project = m.db.repos.projects.create({ slug: 'req', name: 'Req' });
    const task = await vibem(['task', 'add', 'Old duplicate', '--project', 'req'], { VIBEM_TOKEN: m.owner });
    expect(task.code, task.err.join('\n')).toBe(0);
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const r = await vibem(
      [
        'controller',
        'request',
        'Cancel REQ-1: covered by REQ-2',
        '-d',
        'Same acceptance.',
        '--action',
        'cancel_task',
        '--task',
        'REQ-1',
      ],
      env,
    );
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out[0]).toMatch(/^request \S{26} left for the owner: no nodes/);
    const [item] = m.db.repos.inbox.list({ project_id: project.id });
    expect(item).toMatchObject({
      title: 'Run request: Cancel REQ-1: covered by REQ-2',
      run_id: run.id,
      type: 'question',
    });
    expect(item!.task_ids).toHaveLength(1);

    const bad = await vibem(['controller', 'request', 'x', '--action', 'delete_everything'], env);
    expect(bad.code).not.toBe(0);
    expect(bad.err.join('\n')).toMatch(/--action must be one of cancel_task, reprioritise, merge, settings, other/);
    const noRun = await vibem(['controller', 'request', 'x'], { VIBEM_TOKEN: env.VIBEM_TOKEN });
    expect(noRun.code).not.toBe(0);
    expect(noRun.err.join('\n')).toMatch(/no run/);
  });

  it('--cause is stored on the item, shown and filtered by inbox ls --cause; missing = other with a hint (VM-888)', async () => {
    const project = m.db.repos.projects.create({ slug: 'cause', name: 'Cause' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const a = await vibem(['controller', 'request', 'Let runs read the run log', '--cause', 'missing_right'], env);
    expect(a.code, a.err.join('\n')).toBe(0);
    expect(a.err.join('\n')).not.toMatch(/--cause/);
    const b = await vibem(['controller', 'request', 'Raise max_tasks', '--cause', 'config'], env);
    expect(b.code, b.err.join('\n')).toBe(0);
    const c = await vibem(['controller', 'request', 'Something else'], env);
    expect(c.code, c.err.join('\n')).toBe(0);
    expect(c.err.join('\n')).toMatch(/no --cause given, counted as other/);
    const causes = Object.fromEntries(m.db.repos.inbox.list({ project_id: project.id }).map((i) => [i.title, i.cause]));
    expect(causes).toEqual({
      'Run request: Let runs read the run log': 'missing_right',
      'Run request: Raise max_tasks': 'config',
      'Run request: Something else': 'other',
    });
    const bad = await vibem(['controller', 'request', 'x', '--cause', 'boredom'], env);
    expect(bad.code).not.toBe(0);
    expect(bad.err.join('\n')).toMatch(/--cause must be one of missing_right, platform, decision, config, other/);

    const owner = { VIBEM_TOKEN: m.owner };
    const ls = await vibem(['inbox', 'ls', '-p', 'cause', '--cause', 'missing_right'], owner);
    expect(ls.code, ls.err.join('\n')).toBe(0);
    expect(ls.out).toHaveLength(1);
    expect(ls.out[0]).toMatch(/cause:missing_right .*Run request: Let runs read the run log/);
    const two = await vibem(['inbox', 'ls', '-p', 'cause', '--cause', 'config,other', '--json'], owner);
    expect(two.code, two.err.join('\n')).toBe(0);
    const { items } = JSON.parse(two.out.join('\n')) as { items: { cause: string }[] };
    expect(items.map((i) => i.cause).sort()).toEqual(['config', 'other']);
    const [first] = m.db.repos.inbox.list({ project_id: project.id, cause: 'config' });
    const show = await vibem(['inbox', 'show', first!.id], owner);
    expect(show.out.join('\n')).toMatch(/cause:\s+config/);
  });
});
