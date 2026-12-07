// Pipeline `agent` steps (task VM-1190) on the real platform — master, in-process node, mock Claude CLI: a pipeline
// with a command step (a fake node target that outputs an image) and an agent step in test mode. The step starts a
// test run whose prompt carries the instruction and the inputs' values instead of the task loop; the run answers
// `vibem verdict pass|fail` (or nothing) and the step succeeds on pass only, with the run id, the run's summary and
// the verdict in its log. No pipeline secret reaches the run.
import type { Pipeline, PipelineRun, Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { PipelineStepContext, PipelineTargetRunner } from '../src/pipelines/targets.js';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };
const INSTRUCTION = 'Open the shop at the staging URL and check that the checkout page loads.';

const YAML = `name: release-check
vars: {STAGE_URL: 'https://staging.example.com'}
secrets: [{env: SHOP_TOKEN, secret: SHOP_TOKEN}]
steps:
  - {name: build, target: {node: {}}, run: 'make image'}
  - name: check
    target:
      agent:
        mode: test
        instruction: '${INSTRUCTION}'
        inputs: [STAGE_URL, build.image]
`;

/** One scripted test session: shows its prompt, then the given vibem commands. */
const session = (...vibem: string[]) =>
  JSON.stringify({ turns: [{ steps: ['PROMPT: {{prompt}}', ...vibem.map((v) => ({ vibem: v }))] }] });

async function texts(w: World, id: string): Promise<string[]> {
  const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>('GET', `/runs/${id}/transcript`);
  return t.body.items.flatMap((i) => i.events ?? []).flatMap((e) => (e.text ? [e.text] : []));
}

async function runPipeline(w: World, id: string): Promise<PipelineRun> {
  const started = await w.api<PipelineRun>('POST', `/pipelines/${id}/run`, {});
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  return until(
    () => {
      const r = w.db.repos.pipelineRuns.get(started.body.id);
      return r && ['succeeded', 'failed', 'cancelled'].includes(r.status) ? r : null;
    },
    60_000,
    'the pipeline run to end',
  );
}

describe('pipeline agent steps (VM-1190)', () => {
  it(
    'a test run with the instruction and inputs gives the verdict: pass passes the step, fail and no verdict fail it',
    { timeout: 180_000 },
    async () => {
      const build: PipelineTargetRunner = {
        run(ctx: PipelineStepContext) {
          ctx.log('built\n');
          return Promise.resolve({ exit_code: 0, output: 'image=shop:1.4.2\n' });
        },
      };
      world = await createWorld({
        providers: ['claude'],
        pipelineTargets: { node: build },
        config: { modes: { dev: CLAUDE, test: CLAUDE } },
      });
      const w = world;
      const secret = await w.api('POST', '/secrets', { name: 'SHOP_TOKEN', value: 'shop-secret-value-123' });
      expect(secret.status, JSON.stringify(secret.body)).toBeLessThan(300);
      const created = await w.api<Pipeline>('POST', '/pipelines', { project: 'demo', yaml: YAML });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const pid = created.body.id;

      // 1. pass: the step succeeds; its log names the run, its summary and the verdict.
      w.queue.push(
        session('next', 'verdict pass -m "checkout loads on shop:1.4.2"', 'summary "Checked the checkout page."'),
      );
      const passed = await runPipeline(w, pid);
      expect(passed.status, JSON.stringify(passed)).toBe('succeeded');
      const check = passed.steps.find((s) => s.name === 'check')!;
      expect(check.status).toBe('succeeded');
      const runId = check.outputs?.run_id;
      expect(runId).toBeTruthy();
      expect(check.outputs).toMatchObject({ verdict: 'pass' });
      const log = w.db.repos.pipelineRuns.logs(passed.id).check ?? '';
      expect(log).toContain(`agent test run ${runId} started`);
      expect(log).toContain('Checked the checkout page.');
      expect(log).toContain('verdict pass: checkout loads on shop:1.4.2');

      // The run: a test run of the step, with the instruction and the inputs in its prompt, not the task loop.
      const run = (await w.api<Run>('GET', `/runs/${runId}`)).body;
      expect(run).toMatchObject({
        mode: 'test',
        task_ids: [],
        verdict: { result: 'pass', message: 'checkout loads on shop:1.4.2' },
        pipeline_step: {
          pipeline_run_id: passed.id,
          pipeline: 'release-check',
          step: 'check',
          inputs: { STAGE_URL: 'https://staging.example.com', 'build.image': 'shop:1.4.2' },
        },
      });
      const prompt = (await texts(w, runId!)).find((t) => t.startsWith('PROMPT: ')) ?? '';
      expect(prompt).toContain(INSTRUCTION);
      expect(prompt).toContain('- STAGE_URL: https://staging.example.com');
      expect(prompt).toContain('- build.image: shop:1.4.2');
      expect(prompt).toContain('vibem verdict pass');
      expect(prompt).not.toContain('shop-secret-value-123');
      expect(JSON.stringify(run)).not.toContain('shop-secret-value-123');
      // `vibem next` gives such a run no task.
      expect(JSON.stringify(await texts(w, runId!))).toContain('take no tasks');

      // 2. fail: the step and the pipeline run fail with the verdict in the log.
      w.queue.push(session('verdict fail -m "checkout answers 500"'));
      const failed = await runPipeline(w, pid);
      expect(failed.status).toBe('failed');
      expect(failed.steps.find((s) => s.name === 'check')).toMatchObject({ status: 'failed' });
      expect(w.db.repos.pipelineRuns.logs(failed.id).check).toContain('verdict fail: checkout answers 500');

      // 3. no verdict: the run ends without one; the step fails.
      w.queue.push(session('summary "Looked around."'));
      const silent = await runPipeline(w, pid);
      expect(silent.status).toBe('failed');
      expect(w.db.repos.pipelineRuns.logs(silent.id).check).toContain('no verdict');
    },
  );

  it('refuses chat mode and global pipelines at save', { timeout: 60_000 }, async () => {
    world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE } } });
    const w = world;
    const chat = await w.api<{ details?: { message: string }[] }>('POST', '/pipelines', {
      project: 'demo',
      yaml: `name: c\nsteps:\n  - {name: a, target: {agent: {mode: chat, instruction: hi}}}\n`,
    });
    expect(chat.status).toBe(400);
    expect(JSON.stringify(chat.body)).toContain('chat is not a step mode');
    const global = await w.api('POST', '/pipelines', {
      yaml: `name: g\nsteps:\n  - {name: a, target: {agent: {mode: research, instruction: hi}}}\n`,
    });
    expect(global.status).toBe(400);
    expect(JSON.stringify(global.body)).toContain('agent steps need a project pipeline');
  });
});
