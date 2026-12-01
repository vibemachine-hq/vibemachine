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
});
