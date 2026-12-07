// CLI usage insights (SPEC §17.8.1, task VM-1007): vibem usage --group-by, usage top and usage efficiency against a
// test master with per-run usage seeded directly.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  const r = m.db.repos;
  const p = r.projects.create({ slug: 'shop', name: 'Shop' });
  const task = r.tasks.create({ project_id: p.id, title: 'cart', type: 'feature' } as never);
  const at = new Date(Date.now() - 60_000).toISOString();
  const run = (
    mode: 'dev' | 'controller',
    status: 'failed' | 'idle',
    model: string,
    cost: number,
    task_ids: string[],
  ) => {
    const x = r.runs.create({ project_id: p.id, mode, provider: 'claude', model, effort: 'low', status, task_ids });
    r.usage.add({
      at,
      run_id: x.id,
      project_id: p.id,
      provider: 'claude',
      model,
      input: 1000,
      output: 100,
      cache_read: 1_000_000,
      cache_write: 0,
      reasoning: 0,
      requests: 2,
      cost_usd: cost,
      unpriced: 0,
    });
  };
  run('dev', 'failed', 'sonnet', 3, [task.id]);
  run('controller', 'idle', 'opus', 5, []);
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem usage --group-by | top | efficiency (VM-1007)', () => {
  it('groups by mode with work and sessions apart', async () => {
    const r = await vibem(['usage', '--group-by', 'mode']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/controller\s+runs 1 .*\$5\.00\s+62\.5%/);
    expect(r.out).toMatch(/dev\s+runs 1 .*\$3\.00/);
    expect(r.out).toMatch(/work\s+req 2\s+\$3\.00/);
    expect(r.out).toMatch(/sessions \(controller, chat\)\s+req 2\s+\$5\.00/);
    expect((await vibem(['usage', '--group-by', 'colour'])).code).toBe(2);
  });

  it('top lists the most expensive tasks; --kind sessions narrows', async () => {
    const top = await vibem(['usage', 'top', '--kind', 'work']);
    expect(top.code, top.err).toBe(0);
    expect(top.out).toMatch(/SHO-1\s+runs 1/);
    const json = await vibem(['usage', 'top', '--group-by', 'model', '--kind', 'sessions', '--json']);
    expect(JSON.parse(json.out).groups.map((g: { key: string }) => g.key)).toEqual(['opus']);
  });

  it('efficiency shows wasted spend and cache savings', async () => {
    const r = await vibem(['usage', 'efficiency', '-p', 'shop']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/wasted\s+\$3\.00 \(100\.0% of work\)/);
    // sonnet: 1M cache reads × ($2 − $0.10) + opus: 1M × ($4 − $0.20).
    expect(r.out).toMatch(/cache savings\s+\$5\.70/);
    expect(r.out).toMatch(/throughput/);
  });
});
