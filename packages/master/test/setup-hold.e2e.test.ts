// Setup failure hold and run system log on the real platform (test run checks of VM-49 / VM-54): a project whose
// workspace remote is unreachable fails at workspace preparation; the second identical failure holds the loop with one
// blocked inbox item and the scheduler status says so; GET /runs/:id/log shows the failed workspace step with git's
// output and a hint.
import type { Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };

describe('setup failure hold (VM-49) and run system log (VM-54) end to end', () => {
  it('two identical workspace failures hold the loop; the log shows the git error', { timeout: 120_000 }, async () => {
    world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE } } });
    const w = world;
    const ws = w.db.repos.repos.list(w.project.id).find((r) => r.role === 'workspace')!;
    w.db.repos.repos.update(ws.id, { remote: 'http://127.0.0.1:1/missing.git' });
    await w.addTask('Something to do');
    await w.addTask('Something else');

    const first = await w.tick();
    expect(first, JSON.stringify(w.lastPass)).toHaveLength(1);
    expect(first[0]!.status, w.diagnose(first[0])).toBe('failed');
    expect(first[0]!.started_at).toBeNull();

    const log = await w.api<{ items: { step: string; state: string; output: string | null; hint: string | null }[] }>(
      'GET',
      `/runs/${first[0]!.id}/log`,
    );
    const failed = log.body.items.find((i) => i.step === 'workspace' && i.state === 'failed');
    expect(failed, JSON.stringify(log.body)).toBeDefined();
    expect(failed!.output ?? '').toMatch(/127\.0\.0\.1|connect|unable|fatal/i);
    expect(failed!.hint).toBeTruthy();

    const second = await w.tick();
    expect(second).toHaveLength(1);
    expect(second[0]!.status).toBe('failed');

    const third = await w.tick();
    expect(third, JSON.stringify(w.lastPass)).toHaveLength(0);
    const blocked = w.inbox().filter((i) => i.project_id === w.project.id && i.type === 'blocked');
    expect(blocked, JSON.stringify(w.inbox())).toHaveLength(1);
    const runs = w.db.repos.runs.list({ project_id: w.project.id }) as Run[] | { items: Run[] };
    // Work runs only: the failure went to the project controller for a diagnosis too (VM-1022), grouped per cause.
    const n = (Array.isArray(runs) ? runs : runs.items).filter((r) => r.mode !== 'controller').length;
    expect(n).toBe(2);
    const diagnoses = w.db.repos.diagnoses.list(w.project.id).filter((d) => d.facts.mode === 'dev');
    expect(diagnoses.map((d) => [d.kind, d.count, d.run_ids.length])).toEqual([['run_failed', 2, 2]]);

    // The world keeps the global switch off (tick() drives passes); turn it on to read the status the project page shows.
    const cfg = w.db.repos.config.get() as unknown as
      { data: { cluster: Record<string, unknown> } } | Record<string, unknown>;
    const data = ('data' in cfg ? cfg.data : cfg) as { cluster: Record<string, unknown> };
    w.db.repos.config.put({ ...data, cluster: { ...data.cluster, scheduler: 'on' } } as never);
    const sched = await w.api<unknown>('GET', '/scheduler');
    w.db.repos.config.put({ ...data, cluster: { ...data.cluster, scheduler: 'off' } } as never);
    expect(JSON.stringify(sched.body)).toMatch(/waiting after setup failure/);

    // After the fix, pause → resume ends the hold and the next pass starts a run again.
    w.db.repos.repos.update(ws.id, { remote: ws.remote });
    expect((await w.api('POST', `/projects/${w.project.id}/pause`)).status).toBeLessThan(300);
    expect((await w.api('POST', `/projects/${w.project.id}/resume`)).status).toBeLessThan(300);
    const after = await w.tick();
    expect(after, JSON.stringify(w.lastPass)).toHaveLength(1);
    expect(after[0]!.started_at, w.diagnose(after[0])).not.toBeNull();
  });
});
