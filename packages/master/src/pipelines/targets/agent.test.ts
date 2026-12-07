import type { PipelineStep, Run, RunPipelineStep } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { stepContext } from '../../../test/pipeline-step-context.js';
import { AgentTarget, agentInputs } from './agent.js';

const step = (agent: Record<string, unknown>): PipelineStep =>
  ({ name: 'check', target: { agent: { mode: 'test', instruction: 'Check it.', ...agent } } }) as PipelineStep;

/** A fake run store: `start` creates a running run, the test moves it on. */
function fakeRuns() {
  const runs = new Map<string, Run>();
  const started: RunPipelineStep[] = [];
  const stopped: string[] = [];
  const target = new AgentTarget({
    start: (_project, mode, s) => {
      started.push(s);
      const run = {
        id: `run${started.length}`,
        mode,
        status: 'running',
        reason: null,
        verdict: null,
      } as unknown as Run;
      runs.set(run.id, run);
      return Promise.resolve(run);
    },
    get: (id) => runs.get(id),
    stop: (id) => {
      stopped.push(id);
      runs.set(id, { ...runs.get(id)!, status: 'stopped' });
      return Promise.resolve();
    },
    summary: () => null,
    pollMs: 5,
  });
  return { runs, started, stopped, target };
}

describe('agent target (VM-1190)', () => {
  it('hands the inputs by value: step outputs and vars, the run vars over the pipeline vars', () => {
    const ctx = stepContext(step({}), { outputs: { build: { image: 'shop:2' } }, run: { vars: { URL: 'https://b' } } });
    expect(agentInputs(['build.image', 'URL'], ctx)).toEqual({ 'build.image': 'shop:2', URL: 'https://b' });
    expect(() => agentInputs(['build.tag'], ctx)).toThrow('input build.tag has no value');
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
});
