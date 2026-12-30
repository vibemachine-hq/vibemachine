import type { PipelineStep, Run, RunPipelineStep } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { stepContext } from '../../../test/pipeline-step-context.js';
import type { AccountHeadroom } from '../../accounts/strategy.js';
import { HttpError } from '../../errors.js';
import { AgentTarget, agentInputs } from './agent.js';

const step = (agent: Record<string, unknown>): PipelineStep =>
  ({
    name: 'check',
    target: { agent: { mode: 'test', instruction: 'Check it.', token_cap: 100_000, ...agent } },
  }) as PipelineStep;
const USAGE = { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0 };

/** A fake run store: `start` creates a running run, the test moves it on. */
function fakeRuns(headroom: AccountHeadroom | null = null) {
  const runs = new Map<string, Run>();
  const started: RunPipelineStep[] = [];
  const modes: string[] = [];
  const stopped: string[] = [];
  const target = new AgentTarget({
    start: (_project, mode, s) => {
      started.push(s);
      modes.push(mode);
      const run = {
        id: `run${started.length}`,
        mode,
        status: 'running',
        reason: null,
        verdict: null,
        usage: USAGE,
      } as unknown as Run;
      runs.set(run.id, run);
      return Promise.resolve(run);
    },
    get: (id) => runs.get(id),
    active: () => [...runs.values()].filter((r) => r.status === 'running'),
    stop: (id) => {
      stopped.push(id);
      runs.set(id, { ...runs.get(id)!, status: 'stopped' });
      return Promise.resolve();
    },
    summary: () => null,
    maxTokenCap: () => 500_000,
    // claude-sonnet-5-5: $2 per million input tokens, so the default cap of 100k costs $0.20.
    preview: (_project, mode) => {
      modes.push(`preview:${mode}`);
      return Promise.resolve({ model: 'claude-sonnet-5-5', account: 'work', headroom });
    },
    pollMs: 5,
  });
  return { runs, started, modes, stopped, target };
}

describe('agent target (VM-1190)', () => {
  it('hands the inputs by value: step outputs and vars, the run vars over the pipeline vars', () => {
    const ctx = stepContext(step({}), { outputs: { build: { image: 'shop:2' } }, run: { vars: { URL: 'https://b' } } });
    expect(agentInputs(['build.image', 'URL'], ctx)).toEqual({ 'build.image': 'shop:2', URL: 'https://b' });
    expect(() => agentInputs(['build.tag'], ctx)).toThrow('input build.tag has no value');
  });

  it('waits while an outside service does not answer (VM-3123); a cancel ends the wait', async () => {
    const f = fakeRuns();
    const opts = (f.target as unknown as { opts: { preview: () => Promise<unknown> } }).opts;
    const preview = opts.preview;
    let refusals = 0;
    const refuse = () => {
      refusals++;
      return Promise.reject(new HttpError(409, 'service_unavailable', 'Gitea home does not answer'));
    };
    opts.preview = () => (refusals < 3 ? refuse() : preview());
    const ctx = stepContext(step({}));
    const result = f.target.run(ctx);
    await expect.poll(() => f.started.length).toBe(1);
    expect(ctx.logged().match(/waiting: Gitea home does not answer/g)).toHaveLength(1);
    ctx.abort('cancel');
    await expect(result).rejects.toThrow('run run1 stopped');

    opts.preview = refuse;
    const ctx2 = stepContext(step({}));
    const second = f.target.run(ctx2);
    await expect.poll(() => refusals).toBeGreaterThan(4);
    ctx2.abort('timeout');
    await expect(second).rejects.toThrow('Gitea home does not answer (timeout)');
    expect(f.started).toHaveLength(1);
  });

  it('a cancel stops the run and fails the step', async () => {
    const f = fakeRuns();
    const ctx = stepContext(step({}));
    const result = f.target.run(ctx);
    await new Promise((r) => setTimeout(r, 20));
    ctx.abort('cancel');
    await expect(result).rejects.toThrow('run run1 stopped (cancel)');
    expect(f.stopped).toEqual(['run1']);
    expect(f.started[0]).toMatchObject({ step: 'check', instruction: 'Check it.', inputs: {} });
  });

  it('a research step starts a dev run that follows the research rules; a test step a test run (VM-1905)', async () => {
    const f = fakeRuns();
    const ctx = stepContext(step({ mode: 'research' }));
    const result = f.target.run(ctx);
    await new Promise((r) => setTimeout(r, 20));
    ctx.abort('cancel');
    await expect(result).rejects.toThrow('stopped');
    expect(f.modes).toEqual(['preview:dev', 'dev']);
    expect(f.started[0]).toMatchObject({ kind: 'research' });
    expect(ctx.logged()).toContain('agent research step: dev run run1 started');

    const ctx2 = stepContext(step({}));
    const second = f.target.run(ctx2);
    await new Promise((r) => setTimeout(r, 20));
    ctx2.abort('cancel');
    await expect(second).rejects.toThrow('stopped');
    expect(f.modes.slice(2)).toEqual(['preview:test', 'test']);
    expect(f.started[1]).not.toHaveProperty('kind');
  });

  it('passes on a pass verdict once the run ended, fails a stopped run without one', async () => {
    const f = fakeRuns();
    const ctx = stepContext(step({}));
    const result = f.target.run(ctx);
    await new Promise((r) => setTimeout(r, 20));
    f.runs.set('run1', {
      ...f.runs.get('run1')!,
      status: 'succeeded',
      verdict: { result: 'pass', message: 'ok', at: '2026-12-07T00:00:00.000Z' },
    });
    await expect(result).resolves.toEqual({ exit_code: 0, output: 'run_id=run1\nverdict=pass\n' });
    expect(ctx.logged()).toContain('verdict pass: ok');

    const ctx2 = stepContext(step({}));
    const second = f.target.run(ctx2);
    await new Promise((r) => setTimeout(r, 20));
    f.runs.set('run2', { ...f.runs.get('run2')!, status: 'stopped', reason: 'by owner' });
    await expect(second).resolves.toMatchObject({ exit_code: 1 });
    expect(ctx2.logged()).toContain('run run2 stopped (by owner)');
    expect(ctx2.logged()).toContain('no verdict');
  });

  it('validates the mode, the project and the account', () => {
    const f = fakeRuns();
    const p = { id: null, project_id: 'p1', name: 'x' };
    expect(f.target.validate(step({}), p)).toEqual([]);
    expect(f.target.validate(step({ mode: 'chat', account: 'a' }), { ...p, project_id: null })).toEqual([
      'mode: chat is not a step mode (use research or test)',
      'agent steps need a project pipeline (the run belongs to a project)',
      'account: not supported yet (the model policy picks the account)',
    ]);
  });

  it('skips a step without a cap, above the limit or above the headroom, with a note', async () => {
    const f = fakeRuns({ usd: 0.15, window: '5-hour', utilization: 0.97, capacity_usd: 5, capacity_from: 'measured' });
    const none = await f.target.run(stepContext(step({ token_cap: undefined })));
    expect(none.skipped).toMatch(/^no token_cap: an agent step needs one \(at most 500000/);
    const high = await f.target.run(stepContext(step({ token_cap: 600_000 })));
    expect(high.skipped).toBe('token_cap 600000 is above config pipelines.agent.max_token_cap (500000)');
    const ctx = stepContext(step({}));
    const poor = await f.target.run(ctx);
    expect(poor.skipped).toBe(
      'account work has about $0.15 left in its 5-hour window (97 % used, measured capacity $5.0); the cap of ' +
        '100000 tokens costs about $0.20 on claude-sonnet-5-5',
    );
    expect(f.started).toEqual([]);
    expect(ctx.logged()).toContain('token cap: 100000 tokens (at most 500000)');
  });

  it('stops a run that passes its cap and fails the step; a run that ended past it fails too', async () => {
    const f = fakeRuns({ usd: 50, window: 'weekly', utilization: 0.5, capacity_usd: 100, capacity_from: 'plan' });
    const ctx = stepContext(step({ token_cap: 1000 }));
    const result = f.target.run(ctx);
    await new Promise((r) => setTimeout(r, 20));
    f.runs.set('run1', { ...f.runs.get('run1')!, usage: { ...USAGE, input: 600, output: 300, cache_write: 200 } });
    await expect(result).rejects.toThrow('token cap reached: run run1 used 1100 of 1000 tokens');
    expect(f.stopped).toEqual(['run1']);

    const ctx2 = stepContext(step({ token_cap: 1000 }));
    const second = f.target.run(ctx2);
    await new Promise((r) => setTimeout(r, 20));
    f.runs.set('run2', {
      ...f.runs.get('run2')!,
      status: 'succeeded',
      // Cache reads do not count; the 1500 written tokens do.
      usage: { ...USAGE, cache_read: 1_000_000, output: 1500 },
      verdict: { result: 'pass', message: 'ok', at: '2026-12-07T00:00:00.000Z' },
    });
    await expect(second).resolves.toMatchObject({ exit_code: 1 });
    expect(ctx2.logged()).toContain('token cap reached: 1500 of 1000 tokens');
  });

  it('dry-runs the cap and the headroom', async () => {
    const p = { id: 'p', project_id: 'p1', name: 'x' };
    const ok = fakeRuns({ usd: 50, window: 'weekly', utilization: 0.5, capacity_usd: 100, capacity_from: 'plan' });
    expect(await ok.target.dryRun(step({}), p)).toEqual([
      { check: 'token cap', status: 'ok', detail: '100000 tokens (at most 500000)' },
      {
        check: 'headroom',
        status: 'ok',
        detail:
          "account work has about $50.0 left in its weekly window (50 % used, the plan's nominal capacity $100.0); " +
          'the cap costs about $0.20 on claude-sonnet-5-5',
      },
    ]);
    const poor = fakeRuns({ usd: 0.1, window: '5-hour', utilization: 0.99, capacity_usd: 10, capacity_from: 'plan' });
    expect((await poor.target.dryRun(step({}), p)).map((c) => [c.check, c.status])).toEqual([
      ['token cap', 'ok'],
      ['headroom', 'warn'],
    ]);
    expect(ok.started).toEqual([]);
  });
});
