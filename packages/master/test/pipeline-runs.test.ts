/**
 * Pipeline executor (SPEC §17.45.5, task VM-988): runs as `pipeline_run` jobs with per-step logs, secrets as env and
 * never in logs, step outputs, timeouts, retries, on_failure stop/continue/rollback, cancel, rerun from a step, the
 * concurrency rule (queue, replace, skip), events and the failure inbox item. Steps run real `sh -c` processes
 * through a fake target (test/pipeline-targets.ts).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineRun, PipelineRunDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { parseOutputs, RunRedactor, StepLog, stepEnvName } from '../src/pipelines/executor.js';
import { Redactor } from '../src/redact.js';
import { webhookSignature } from '../src/pipelines/rules.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { shellTarget, type ShellTarget } from './pipeline-targets.js';

const SECRET = 'pipeline-secret-value-0001'; // secret-scan: allow (fake)
const KEY_LINES = 'first-line-of-a-fake-key\nsecond-line-of-a-fake-key'; // secret-scan: allow (fake)

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let runToken: string;
let dir: string;
let target: ShellTarget;
let shopId: string;

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-test-'));
  target = shellTarget(dir);
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  shopId = shop.id;
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  const r = db.repos.runs.create({
    project_id: shop.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  runToken = tokens.create({ scope: `run:${r.id}` }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'WEB_TOKEN', value: SECRET, project_ids: [shop.id] });
  vault.put({ name: 'WEB_KEY', value: KEY_LINES, project_ids: [shop.id] });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    pipelineTargets: { node: target, ssh: target },
    // A timeout minute is 300 ms; retry waits are 10 ms per second.
    pipelineTiming: {
      minuteMs: 300,
      abortGraceMs: 2000,
      sleep: (ms, signal) =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, ms / 100);
          signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
        }),
    },
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, token: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown>, raw: res.body };
};

const addPipeline = async (yaml: string, token = owner) => {
  const res = await call('POST', '/pipelines', token, { project: 'shop', yaml });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; name: string };
};

const start = async (pipeline: string, body: object = {}, token = owner) => {
  const res = await call('POST', `/pipelines/${pipeline}/run?project=shop`, token, body);
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  return res.body as unknown as PipelineRun;
};

const TERMINAL = ['succeeded', 'failed', 'cancelled', 'skipped', 'rejected'];

async function waitFor(id: string, until: (r: PipelineRunDetail) => boolean = (r) => TERMINAL.includes(r.status)) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const res = await call('GET', `/pipeline-runs/${id}`, owner);
    const run = res.body as unknown as PipelineRunDetail;
    // A terminal run's job ends right after it: wait for both, so nothing finishes after the test.
    const job = run.job_id ? db.repos.jobs.get(run.job_id) : undefined;
    if (
      until(run) &&
      (!TERMINAL.includes(run.status) || !job || ['succeeded', 'failed', 'cancelled'].includes(job.status))
    )
      return run;
    if (Date.now() > deadline) throw new Error(`run ${id} still ${run.status}: ${JSON.stringify(run.steps)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const step = (run: PipelineRun, name: string) => run.steps.find((s) => s.name === name)!;

describe('pipeline executor (VM-988)', () => {
  it('runs a multi-step pipeline as a job: per-step logs, outputs, env, secrets never in logs, events', async () => {
    await addPipeline(`
name: deploy
vars: {APP_URL: https://app.example.com}
secrets: [{env: TOKEN, secret: WEB_TOKEN}, {env: KEY, secret: WEB_KEY}]
steps:
  - name: build
    target: {node: {}}
    run: |
      echo "building for $APP_URL"
      echo "token is $TOKEN"
      printf 'key: %s\\n' "$KEY"
      printf 'partial %s' "$TOKEN"
      echo "version=1.2.3" >> "$VIBEM_OUTPUT"
      echo "leak=$TOKEN" >> "$VIBEM_OUTPUT"
  - name: deploy
    target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: WEB_KEY}}
    env: {MODE: blue}
    run: |
      echo "deploying $VIBEM_STEP_BUILD_VERSION ($MODE) run $VIBEM_PIPELINE_RUN of $VIBEM_PIPELINE via $VIBEM_TRIGGER_TYPE"
      [ "$VIBEM_STEP_BUILD_LEAK" = "$TOKEN" ] && echo "outputs reach later steps as written"
`);
    const queued = await start('deploy', { vars: { EXTRA: 'x' } });
    expect(queued).toMatchObject({ status: expect.stringMatching(/queued|running/), pipeline_version: 1 });
    const run = await waitFor(queued.id);
    expect(run.status, JSON.stringify(run)).toBe('succeeded');
    expect(run.steps.map((s) => [s.name, s.status, s.exit_code, s.attempts])).toEqual([
      ['build', 'succeeded', 0, 1],
      ['deploy', 'succeeded', 0, 1],
    ]);
    expect(step(run, 'build').outputs).toEqual({ version: '1.2.3', leak: '[REDACTED]' });
    expect(step(run, 'build').duration_ms).toBeGreaterThanOrEqual(0);
    expect(run.logs.build).toContain('building for https://app.example.com');
    expect(run.logs.build).toContain('token is [REDACTED]');
    expect(run.logs.build).toContain('partial [REDACTED]');
    expect(run.logs.deploy).toContain(`deploying 1.2.3 (blue) run ${run.id} of deploy via manual`);
    expect(run.logs.deploy).toContain('outputs reach later steps as written');
    // No secret value (nor a line of the multi-line one) anywhere: logs, steps, the job log.
    const job = db.repos.jobs.get(run.job_id!)!;
    expect(job).toMatchObject({ kind: 'pipeline_run', status: 'succeeded', project_id: shopId });
    const everything = JSON.stringify([run, db.repos.jobs.logs(job.id), db.repos.events.list({ limit: 500 })]);
    for (const v of [SECRET, ...KEY_LINES.split('\n')]) expect(everything).not.toContain(v);
    // The step got the values as env.
    expect(target.calls.find((c) => c.step === 'build')!.env).toMatchObject({ TOKEN: SECRET, EXTRA: 'x' });
    expect(target.cleaned).toContain(run.id);
    const types = db.repos.events
      .list({ limit: 500 })
      .map((e) => e.type)
      .filter((t) => t.startsWith('pipeline.') && t !== 'pipeline.created');
    expect(types.sort()).toEqual(['pipeline.started', 'pipeline.succeeded']);
    // Listed on the pipeline.
    const list = await call('GET', '/pipelines/deploy/runs?project=shop', ctl);
    expect((list.body.items as PipelineRun[]).map((r) => r.id)).toEqual([run.id]);
  });

  it("a wait for the step's node does not count into its timeout (VM-2261)", async () => {
    await addPipeline(`
name: late-node
steps:
  - name: check
    target: {node: {}}
    run: 'echo checked'
    timeout_minutes: 1
`);
    const real = target.run.bind(target);
    // Twice the step's timeout (300 ms here).
    target.run = async (ctx) => {
      await ctx.untimed!(() => new Promise<void>((resolve) => setTimeout(resolve, 600)));
      return real(ctx);
    };
    const run = await waitFor((await start('late-node')).id);
    expect(step(run, 'check')).toMatchObject({ status: 'succeeded', error: null });
  });

  it('times a step out, retries failed attempts and reports exit codes', async () => {
    await addPipeline(`
name: flaky
steps:
  - name: third-time
    target: {node: {}}
    run: 'n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; echo "attempt $n"; [ $n -ge 3 ]'
    retries: 2
    retry_delay_seconds: 1
  - name: slow
    target: {node: {}}
    run: 'echo started; sleep 30'
    timeout_minutes: 1
  - name: never
    target: {node: {}}
    run: 'echo should not run'
`);
    const run = await waitFor((await start('flaky')).id);
    expect(run.status).toBe('failed');
    expect(step(run, 'third-time')).toMatchObject({ status: 'succeeded', attempts: 3, exit_code: 0 });
    expect(run.logs['third-time']).toMatch(/attempt 1 failed \(exit code 1\)[\s\S]*retry in 1 s[\s\S]*attempt 3/);
    expect(step(run, 'slow')).toMatchObject({ status: 'failed', error: 'timed out after 1 min', attempts: 1 });
    expect(run.logs.slow).toContain('started');
    expect(step(run, 'never').status).toBe('skipped');
    expect(target.calls.filter((c) => c.step === 'never')).toHaveLength(0);
    expect(run.error).toContain('step slow failed: timed out after 1 min');
    // A failed run keeps one open inbox item per pipeline.
    const items = db.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key?.startsWith('pipeline-failed:'));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ blocking: false, title: 'Pipeline flaky failed', project_id: shopId });
  });

  it('on_failure continue goes on (the run still fails); rollback runs the rollback steps, then fails', async () => {
    await addPipeline(`
name: cont
steps:
  - {name: lint, target: {node: {}}, run: 'exit 3', on_failure: continue}
  - {name: build, target: {node: {}}, run: 'echo built'}
`);
    const cont = await waitFor((await start('cont')).id);
    expect(cont.status).toBe('failed');
    expect(cont.steps.map((s) => [s.name, s.status, s.exit_code])).toEqual([
      ['lint', 'failed', 3],
      ['build', 'succeeded', 0],
    ]);

    await addPipeline(`
name: roll
steps:
  - {name: deploy, target: {node: {}}, run: 'echo deploying; exit 1', on_failure: rollback}
  - {name: check, target: {node: {}}, run: 'echo checked'}
rollback_steps:
  - {name: restore, target: {node: {}}, run: 'echo "restoring after $VIBEM_FAILED_STEP"'}
`);
    const roll = await waitFor((await start('roll')).id);
    expect(roll.status).toBe('failed');
    expect(roll.steps.map((s) => [s.name, s.phase, s.status])).toEqual([
      ['deploy', 'main', 'failed'],
      ['check', 'main', 'skipped'],
      ['restore', 'rollback', 'succeeded'],
    ]);
    expect(roll.logs.restore).toContain('restoring after deploy');

    // stop (default): later steps are skipped and no rollback runs.
    await addPipeline(`
name: stop
steps:
  - {name: a, target: {node: {}}, run: 'exit 2'}
  - {name: b, target: {node: {}}, run: 'true'}
rollback_steps:
  - {name: undo, target: {node: {}}, run: 'true'}
`);
    const stop = await waitFor((await start('stop')).id);
    expect(stop.steps.map((s) => s.status)).toEqual(['failed', 'skipped', 'skipped']);
  });

  it('reruns from the failed step with the same version, trigger and vars and the earlier outputs', async () => {
    const p = await addPipeline(`
name: rerun
steps:
  - {name: build, target: {node: {}}, run: 'echo "image=web:$TAG" >> "$VIBEM_OUTPUT"; echo built'}
  - {name: deploy, target: {node: {}}, run: '[ -f ready ] && echo "deploying $VIBEM_STEP_BUILD_IMAGE"'}
`);
    const first = await waitFor((await start('rerun', { vars: { TAG: 'v7' } })).id);
    expect(first.status).toBe('failed');
    expect(step(first, 'deploy').status).toBe('failed');
    // A new version of the definition does not change what a rerun runs.
    const patched = await call('PATCH', `/pipelines/${p.id}`, owner, {
      steps: [{ name: 'other', target: { node: {} }, run: 'true' }],
    });
    expect(patched.status).toBe(200);
    writeFileSync(join(dir, 'ready'), '');
    const res = await call('POST', `/pipeline-runs/${first.id}/rerun`, ctl, {});
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const second = await waitFor((res.body as unknown as PipelineRun).id);
    expect(second).toMatchObject({
      status: 'succeeded',
      rerun_of: first.id,
      from_step: 'deploy',
      pipeline_version: 1,
      vars: { TAG: 'v7' },
      trigger: first.trigger,
    });
    expect(step(second, 'build')).toMatchObject({ status: 'skipped', outputs: { image: 'web:v7' } });
    expect(second.logs.deploy).toContain('deploying web:v7');
    expect(target.calls.filter((c) => c.step === 'build')).toHaveLength(1);
    // An explicit step by number; a run whose every step succeeded needs one.
    expect((await call('POST', `/pipeline-runs/${second.id}/rerun`, owner, {})).status).toBe(400);
    const third = await call('POST', `/pipeline-runs/${second.id}/rerun`, owner, { from_step: 1 });
    expect(third.status).toBe(202);
    expect((await waitFor((third.body as unknown as PipelineRun).id)).status).toBe('succeeded');
    // The success resolved the failure item.
    expect(
      db.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key === `pipeline-failed:${p.id}`),
    ).toHaveLength(0);
  });

  it('cancel stops the current step and runs nothing else, no rollback', async () => {
    await addPipeline(`
name: long
steps:
  - {name: wait, target: {node: {}}, run: 'echo waiting; sleep 30', on_failure: rollback}
  - {name: after, target: {node: {}}, run: 'true'}
rollback_steps:
  - {name: undo, target: {node: {}}, run: 'true'}
`);
    const run = await start('long');
    await waitFor(run.id, (r) => r.logs.wait?.includes('waiting') ?? false);
    const res = await call('POST', `/pipeline-runs/${run.id}/cancel`, ctl);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ended = await waitFor(run.id);
    expect(ended.status).toBe('cancelled');
    expect(ended.steps.map((s) => s.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(target.calls.map((c) => c.step)).toEqual(['wait']);
    expect(db.repos.jobs.get(ended.job_id!)!.status).toBe('cancelled');
    expect((await call('POST', `/pipeline-runs/${run.id}/cancel`, ctl)).status).toBe(409);
  });

  describe('concurrency (two triggers of one pipeline)', () => {
    const def = (rule: string) => `
name: c-${rule}
rules: {concurrency: ${rule}}
steps:
  - {name: work, target: {node: {}}, run: 'echo "start $VIBEM_PIPELINE_RUN" >> log-${rule}; [ -f go-${rule} ] || sleep 30; echo "end $VIBEM_PIPELINE_RUN" >> log-${rule}'}
`;

    it('queue: the second run waits for the first', async () => {
      await addPipeline(def('queue'));
      writeFileSync(join(dir, 'go-queue'), '');
      const a = await start('c-queue');
      const b = await start('c-queue');
      expect(b.status).toBe('queued');
      const [ra, rb] = [await waitFor(a.id), await waitFor(b.id)];
      expect([ra.status, rb.status]).toEqual(['succeeded', 'succeeded']);
      expect(Date.parse(rb.started_at!)).toBeGreaterThanOrEqual(Date.parse(ra.ended_at!));
      const { readFileSync } = await import('node:fs');
      expect(readFileSync(join(dir, 'log-queue'), 'utf8').trim().split('\n')).toEqual([
        `start ${a.id}`,
        `end ${a.id}`,
        `start ${b.id}`,
        `end ${b.id}`,
      ]);
    });

    it('skip: a trigger while one runs is recorded as skipped', async () => {
      await addPipeline(def('skip'));
      const a = await start('c-skip');
      await waitFor(a.id, (r) => r.status === 'running');
      const b = await start('c-skip');
      expect(b.status).toBe('skipped');
      expect(b.error).toContain('concurrency skip');
      await call('POST', `/pipeline-runs/${a.id}/cancel`, owner);
      expect((await waitFor(a.id)).status).toBe('cancelled');
    });

    it('replace: a new trigger cancels the running run, then starts', async () => {
      await addPipeline(def('replace'));
      const a = await start('c-replace');
      await waitFor(a.id, (r) => r.status === 'running');
      writeFileSync(join(dir, 'go-replace'), '');
      const b = await start('c-replace');
      const [ra, rb] = [await waitFor(a.id), await waitFor(b.id)];
      expect(ra.status).toBe('cancelled');
      expect(ra.error).toBe(`replaced by run ${b.id}`);
      expect(rb.status).toBe('succeeded');
    });
  });

  it('who may run: runs only with runs_may_run, controllers their project, unknown steps refused', async () => {
    await addPipeline(`
name: guarded
steps: [{name: a, target: {node: {}}, run: 'true'}]
`);
    const denied = await call('POST', '/pipelines/guarded/run', runToken, {});
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).toContain('runs_may_run');
    expect((await call('POST', '/pipelines/guarded/run', ctl, { from_step: 'nope' })).status).toBe(400);
    const p = db.repos.pipelines.getByName(shopId, 'guarded')!;
    db.repos.pipelines.update(p.id, { runs_may_run: true });
    const ok = await call('POST', '/pipelines/guarded/run', runToken, {});
    expect(ok.status, JSON.stringify(ok.body)).toBe(202);
    expect((await waitFor((ok.body as unknown as PipelineRun).id)).status).toBe('succeeded');
    db.repos.pipelines.update(p.id, { enabled: false });
    expect((await call('POST', '/pipelines/guarded/run', ctl, {})).status).toBe(409);
  });

  it('a step on a target without a runner fails with a clear message', async () => {
    await addPipeline(`
name: http
steps: [{name: ping, target: {http: {url: "https://app.example.com/health"}}, retries: 2}]
`);
    const run = await waitFor((await start('http')).id);
    expect(step(run, 'ping')).toMatchObject({ status: 'failed', attempts: 1 });
    expect(step(run, 'ping').error).toContain('no http target on this master yet');
  });
});

describe('triggers through the app (VM-989)', () => {
  it('an event through the outbox starts the pipeline; the owner approves the card; the run runs', async () => {
    const p = await addPipeline(`
name: on-done
approval: true
triggers: [{type: task, to: done}]
steps: [{name: a, target: {node: {}}, run: 'echo "after $VIBEM_TRIGGER_TYPE"'}]
`);
    const task = (await call('POST', '/projects/shop/tasks', owner, { title: 'Ship it' })).body as { id: string };
    expect((await call('POST', `/tasks/${task.id}/done`, owner, {})).status).toBe(200);
    const deadline = Date.now() + 10_000;
    while (db.repos.pipelineRuns.list(p.id).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const waiting = db.repos.pipelineRuns.list(p.id)[0]!;
    expect(waiting.status).toBe('waiting_approval');
    const card = db.repos.inbox.list({ status: 'open', type: 'approval' }).find((i) => i.gate === 'pipeline')!;
    expect(card.title).toBe('Run pipeline on-done?');
    // A controller cannot answer it; the owner can.
    expect((await call('POST', `/inbox/${card.id}/answer`, ctl, { option: 'approve' })).status).toBe(403);
    const answered = await call('POST', `/inbox/${card.id}/answer`, owner, { option: 'approve' });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const run = await waitFor(waiting.id);
    expect(run.status).toBe('succeeded');
    expect(run.logs.a).toContain('after task');
  });

  it('POST /pipelines/:id/hooks needs the signature and starts a run with the body as VIBEM_TRIGGER_JSON', async () => {
    const p = await addPipeline(`
name: hook
triggers: [{type: webhook, secret: WEB_TOKEN}]
steps: [{name: a, target: {node: {}}, run: 'echo "got $VIBEM_TRIGGER_JSON"'}]
`);
    const body = JSON.stringify({ tag: 'v9' });
    const post = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/pipelines/${p.id}/hooks`,
        headers: { 'content-type': 'application/json', ...headers },
        payload: body,
      });
    expect((await post({})).statusCode).toBe(401);
    expect((await post({ 'x-vibemachine-signature': webhookSignature(body, 'wrong') })).statusCode).toBe(401);
    const ok = await post({ 'x-vibemachine-signature': webhookSignature(body, SECRET) });
    expect(ok.statusCode, ok.body).toBe(202);
    const run = await waitFor((ok.json() as { run_id: string }).run_id);
    expect(run.status).toBe('succeeded');
    expect(run.logs.a).toContain('got {"tag":"v9"}');
  });
});

describe('step log cut points (VM-1272)', () => {
  // The bug hunt's repro (VM-1223): 62 characters of prefix, then the secret, so the 80-character cut falls inside it.
  it('an ignored $VIBEM_OUTPUT line never shows part of a secret in the step log', async () => {
    await addPipeline(`
name: build
secrets: [{env: KEY, secret: WEB_TOKEN}]
steps:
  - name: build
    target: {node: {}}
    run: |
      printf 'curl -s https://api.example.com/v1/build --header "X-Api-Key: %s"\\n' "$KEY" >> "$VIBEM_OUTPUT"
`);
    const run = await waitFor((await start('build')).id);
    const log = run.logs['build'] ?? '';
    expect(log).toContain('output line ignored');
    expect(log).toContain('[REDACTED]');
    expect(log).not.toContain(SECRET.slice(0, 8));
  });

  it('a line over 64 KiB is split, never through a secret', async () => {
    // The secret sits right at the 64 KiB split, in one long line without whitespace.
    await addPipeline(`
name: long
secrets: [{env: KEY, secret: WEB_TOKEN}]
steps:
  - name: long
    target: {node: {}}
    run: |
      head -c 65530 /dev/zero | tr '\\0' x; printf '%s' "$KEY"; head -c 70000 /dev/zero | tr '\\0' y; echo
`);
    const run = await waitFor((await start('long')).id);
    expect(run.status).toBe('succeeded');
    const log = run.logs['long'] ?? '';
    expect(log).toContain('[REDACTED]');
    expect(log).not.toContain(SECRET.slice(0, 8));
    expect(log).not.toContain(SECRET.slice(-8));
    expect(log.match(/x{1000,}/g)?.join('')).toHaveLength(65530); // nothing lost at the split
  });
});

describe('executor helpers (VM-988)', () => {
  it('parses outputs with limits', () => {
    const many = Array.from({ length: 70 }, (_, i) => `k${i}=v`).join('\n');
    const r = parseOutputs(`a=1\nb = x\n#c\nnot a line\nlong=${'x'.repeat(5000)}\n${many}`);
    expect(r.outputs.a).toBe('1');
    expect(r.outputs.b).toBe(' x');
    expect(Object.keys(r.outputs)).toHaveLength(64);
    expect(r.problems.some((p) => p.includes('long ignored'))).toBe(true);
    expect(r.problems.some((p) => p.includes('not a line'))).toBe(true);
    expect(stepEnvName('build-web')).toBe('BUILD_WEB');
  });

  it('an ignored output line is redacted before its 80-character cut (VM-1272)', () => {
    const r = new RunRedactor();
    r.add(SECRET);
    const line = `curl -s https://api.example.com/v1/build --header "X-Api-Key: ${SECRET}"`;
    expect(parseOutputs(line).problems[0]).toContain(SECRET.slice(0, 12)); // without a redactor: the bug
    const [problem] = parseOutputs(line, (t) => r.redact(t)).problems;
    expect(problem).toBe(`output line ignored (expected key=value): ${line.replace(SECRET, '[REDACTED]')}`);
    expect(problem).not.toContain(SECRET.slice(0, 4));
  });

  it('a cut point never splits a known value; it prefers a whitespace (VM-1272)', () => {
    const r = new RunRedactor();
    r.add(SECRET);
    expect(r.longest).toBe(SECRET.length);
    const text = `${'x'.repeat(100)}${SECRET}${'y'.repeat(100)}`;
    for (const at of [101, 110, 100 + SECRET.length - 1]) expect(r.cutPoint(text, at)).toBe(100);
    expect(r.cutPoint(text, 100)).toBe(100);
    expect(r.cutPoint(text, 100 + SECRET.length)).toBe(100 + SECRET.length);
    // A token only the base patterns know (no whitespace inside) stays whole too.
    expect(r.cutPoint(`words then ghp_${'a'.repeat(40)}`, 30)).toBe('words then '.length);
  });

  it('the 64 KiB split of a long line keeps a secret that is still arriving whole (VM-1272)', () => {
    const r = new RunRedactor();
    r.add(SECRET);
    let stored = '';
    const log = new StepLog(
      r,
      (t) => (stored = t),
      () => 0,
    );
    // The line passes 64 KiB while only the first part of the secret has arrived.
    log.write(`${'x'.repeat(65530)}${SECRET.slice(0, 10)}`);
    log.write(`${SECRET.slice(10)}${'y'.repeat(10)}\n`);
    log.flush();
    expect(stored).not.toContain(SECRET.slice(0, 4));
    expect(stored).toContain('[REDACTED]');
    expect(stored.replace(/\n/g, '')).toBe(`${'x'.repeat(65530)}[REDACTED]${'y'.repeat(10)}`);
  });

  it('redacts multi-line secrets line by line, longest first', () => {
    const r = new RunRedactor((t) => t.replace('known', '[KNOWN]'));
    r.add('abcd');
    r.add('abcdefgh\nsecond-line');
    expect(r.redact('x abcdefgh y abcd z second-line known')).toBe('x [REDACTED] y [REDACTED] z [REDACTED] [KNOWN]');
  });

  it("replaces the run's values in one pass with the vault's, so the longer one goes whole (VM-2452)", () => {
    const vault = new Redactor();
    vault.addSecret('user=orders_app;pw=fake-91'); // secret-scan: allow (fake)
    const r = new RunRedactor((t, own) => vault.redactString(t, own));
    r.add('orders_app');
    expect(r.redact('x user=orders_app;pw=fake-91 y orders_app')).toBe('x [REDACTED] y [REDACTED]');
  });
});
