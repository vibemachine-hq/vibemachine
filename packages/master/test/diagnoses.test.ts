// Automatic failure diagnosis (task VM-1022): a failed run or merge problem becomes a diagnosis request for the
// controller with the facts; the controller's outcome reaches the owner as one notice; repeats of a cause are grouped;
// failures.auto_diagnose off|notify|act and DIAGNOSES_PER_HOUR (fixed since VM-1601) control it.
import type { Diagnosis, InboxItem, Project, Run, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/bus.js';
import { FakeGitProvider } from '../src/git/index.js';
import { causeOf, type DiagnosisService } from '../src/runs/diagnoses.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let bus: EventBus;
let tokens: TokenService;
let owner: string;
let project: Project;
let clock: number;
let sent: { to: 'project' | 'global'; text: string }[];

beforeEach(async () => {
  clock = Date.parse('2026-12-07T08:00:00Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now: () => clock });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    events: bus,
    git: new FakeGitProvider(),
    now: () => clock,
  });
  await app.ready();
  sent = [];
  // The controllers are fakes here: what they would receive is recorded.
  const opts = (app.diagnoses as unknown as { opts: Record<string, unknown> }).opts;
  opts.sendProject = async (_p: Project, text: string) => void sent.push({ to: 'project', text });
  opts.sendGlobal = async (text: string) => void sent.push({ to: 'global', text });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

async function task(title: string): Promise<Task> {
  return (await call<Task>('POST', '/projects/shop/tasks', { title, allow_duplicate: true })).body;
}

/** A run that ended `status` with `reason`, its system log and its `run.ended` event. */
function endRun(
  reason: string,
  opts: { status?: Run['status']; mode?: Run['mode']; tasks?: Task[]; failedStep?: string; oomRetry?: boolean } = {},
): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: opts.mode ?? 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    task_ids: (opts.tasks ?? []).map((t) => t.id),
  });
  const at = new Date(clock).toISOString();
  mdb.repos.runLog.append({
    run_id: run.id,
    step: 'queued',
    state: 'ok',
    at,
    duration_ms: null,
    source: 'master',
    detail: null,
    output: null,
    hint: null,
  } as never);
  mdb.repos.runLog.append({
    run_id: run.id,
    step: (opts.failedStep ?? 'session') as never,
    state: 'failed',
    at,
    duration_ms: null,
    source: 'node',
    detail: `exit code 1 in ${run.id}`,
    output: null,
    hint: null,
  } as never);
  const ended = mdb.repos.runs.update(run.id, { status: opts.status ?? 'failed', reason }) as unknown as Run;
  bus.publish({
    type: 'run.ended',
    actor: 'system',
    project_id: project.id,
    run_id: run.id,
    summary: `run ${ended.status}: ${reason}`,
    data: { run: ended, reason, ...(opts.oomRetry ? { oom_retry: { retry: true } } : {}) } as never,
  });
  return ended;
}

const list = async (q = '') => (await call<{ items: Diagnosis[] }>('GET', `/projects/shop/diagnoses${q}`)).body.items;
/** Reports an outcome as the project's controller (the owner's own outcome makes no notice, VM-2828). */
const report = (id: string, body: object) =>
  call<Diagnosis>(
    'POST',
    `/diagnoses/${id}/outcome`,
    body,
    tokens.create({ scope: `controller:${project.id}` }).secret,
  );
const notices = () => mdb.repos.inbox.list({ type: 'notice' } as never) as InboxItem[];
const setConfig = async (failures: object) =>
  expect((await call('PATCH', '/projects/shop/config', { failures })).status).toBe(200);

describe('a failure becomes a diagnosis request (VM-1022)', () => {
  it('a failed dev run goes to the project controller with the facts', async () => {
    const t = await task('checkout page');
    const run = endRun('agent exited with code 1', { tasks: [t] });
    const [d] = await list();
    expect(d).toMatchObject({
      kind: 'run_failed',
      status: 'sent',
      target: 'project',
      count: 1,
      run_ids: [run.id],
      outcome: null,
      facts: { run_id: run.id, mode: 'dev', status: 'failed', reason: 'agent exited with code 1', task_keys: [t.key] },
    });
    expect(d!.facts.log.at(-1)).toContain('session failed: exit code 1');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('project');
    expect(sent[0]!.text).toContain(`Failure diagnosis ${d!.id}`);
    expect(sent[0]!.text).toContain(`- run: ${run.id} (dev)`);
    expect(sent[0]!.text).toContain(`- tasks: ${t.key}`);
    expect(sent[0]!.text).toContain(`vibem diagnosis done ${d!.id} --outcome retry|reopen|fix|report|none`);
    // VM-1733: no instruction to file VibeMachine bugs; a platform-level cause is reported to the owner.
    expect(sent[0]!.text).not.toMatch(/file it|--type bug|platform or code bug/);
    expect(sent[0]!.text).toContain('a platform-level cause (VibeMachine itself, the node, the runtime) → report it');
    // Nothing for the owner yet: the controller reports first.
    expect(notices()).toHaveLength(0);
  });

  it('platform failures (a lost run, a failed placement or image step) go to the global controller', async () => {
    endRun('node steamdeck lost', { status: 'lost' });
    endRun('image build failed', { failedStep: 'image' });
    expect(sent.map((s) => s.to)).toEqual(['global', 'global']);
    expect((await list()).every((d) => d.target === 'global')).toBe(true);
  });

  it("the global controller's own failure goes to the owner, never back to it", async () => {
    mdb.repos.projects.update(project.id, { internal: true } as never);
    project = mdb.repos.projects.get(project.id) as Project;
    endRun('controller session crashed', { mode: 'controller' });
    const [d] = await list();
    expect(d).toMatchObject({ target: 'global', status: 'held' });
    expect(sent).toEqual([]);
    expect(notices()[0]!.context).toContain('the Controller itself failed');
  });

  it('stopped, limited, chat and OOM-retried runs are not failures to diagnose', async () => {
    endRun('stopped by owner', { status: 'stopped' });
    endRun('usage limit', { status: 'limited' });
    endRun('session crashed', { mode: 'chat' });
    endRun('killed for memory', { oomRetry: true });
    expect(await list()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("a failed merge and a merge run's own conflict are diagnosed; a first conflict is routine", async () => {
    const conflict = (run: Run, task: string | null) =>
      bus.publish({
        type: 'run.merge_conflict',
        actor: 'system',
        project_id: project.id,
        run_id: run.id,
        summary: 'conflict',
        data: { branch: `vibem/run-${run.id}`, repo: 'app', base: 'main', task, result: { status: 'conflict' } },
      } as never);
    // A dev run's conflict becomes a merge task (the platform's own path): nothing to diagnose.
    const dev = endRun('done', { status: 'succeeded' });
    conflict(dev, 'SHOP-9');
    expect(await list()).toEqual([]);
    // The merge run of that task conflicts again: the merge task did not resolve it.
    const merge = endRun('done', { status: 'succeeded', mode: 'merge' });
    conflict(merge, 'SHOP-10');
    bus.publish({
      type: 'run.merge_failed',
      actor: 'system',
      project_id: project.id,
      run_id: dev.id,
      summary: 'failed',
      data: {
        branch: `vibem/run-${dev.id}`,
        repo: 'app',
        base: 'main',
        result: { status: 'error', message: 'push refused' },
      },
    } as never);
    const items = await list();
    expect(items.map((d) => d.kind).sort()).toEqual(['merge_conflict', 'merge_failed']);
    const failed = items.find((d) => d.kind === 'merge_failed')!;
    expect(failed.facts.merge).toEqual({ branch: `vibem/run-${dev.id}`, repo: 'app', base: 'main', task: null });
    expect(failed.facts.reason).toContain('push refused');
    expect(items.find((d) => d.kind === 'merge_conflict')!.facts.mode).toBe('merge');
    expect(sent).toHaveLength(2);
    expect(sent[0]!.text).toContain('merge task SHOP-10');
  });
});

describe('outcome and grouping', () => {
  it('a platform-level cause reported ends as an owner notice with the facts (VM-1733)', async () => {
    const run = endRun('node steamdeck lost', { status: 'lost' });
    const [d] = await list();
    const res = await report(d!.id, {
      outcome: 'report',
      note: 'the node lost its network for 4 min; nothing to retry',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'done', outcome: 'report', ref: null });
    const [n] = notices();
    expect(n!.title).toBe(`Failure diagnosed, reported to the owner: ${d!.title}`);
    expect(n!.context).toContain('the node lost its network for 4 min');
    expect(n!.context).toContain(`- run: ${run.id}`);
  });

  it('the outcome is recorded and reaches the owner as one notice line (bug --ref kept, VM-1733)', async () => {
    const t = await task('flaky checkout test');
    endRun('vitest: 1 failed', { tasks: [t] });
    const [d] = await list();
    const bug = await task('checkout.spec is flaky');
    // An unknown key is refused and records nothing (VM-2930); a known one is stored as the task spells it.
    const wrong = await report(d!.id, { outcome: 'bug', note: 'filed', ref: 'NOPE-999' });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toMatchObject({
      error: { message: expect.stringContaining('NOPE-999'), details: { field: 'ref' } },
    });
    expect((await list())[0]).toMatchObject({ status: d!.status, outcome: null, ref: null });
    const res = await report(d!.id, {
      outcome: 'bug',
      note: 'checkout.spec times out under load; filed',
      ref: bug.key.toLowerCase(),
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'done',
      outcome: 'bug',
      ref: bug.key,
      note: 'checkout.spec times out under load; filed',
    });
    const [n] = notices();
    expect(n!.title).toBe(`Failure diagnosed, bug filed (${bug.key}): ${d!.title}`);
    expect(n!.context).toContain('checkout.spec times out under load; filed');
    expect(res.body.notice_id).toBe(n!.id);
    // Linked to the failed run's task and the filed bug.
    expect(n!.task_ids.sort()).toEqual([t.id, bug.id].sort());
    expect((await list('?filter[status]=done')).map((x) => x.id)).toEqual([d!.id]);
  });

  it('repeats of the same cause within a day are grouped: counted, never sent again', async () => {
    const a = endRun('vitest: 3 failed in 01M979WWWRNAZH1HMVQTEZXSWT');
    clock += 3_600_000;
    const b = endRun('vitest: 5 failed in 01M979WWWRNAZH1HMVQTEZXSA0');
    const [d] = await list();
    expect(await list()).toHaveLength(1);
    expect(d).toMatchObject({ count: 2, run_ids: [a.id, b.id], last_seen_at: new Date(clock).toISOString() });
    expect(sent).toHaveLength(1);
    // After the outcome the owner's notice shows the count of later repeats.
    await report(d!.id, { outcome: 'retry', note: 'flaky under load, retried once' });
    expect(notices()[0]!.title).toMatch(/ \(×2\)$/);
    endRun('vitest: 9 failed in 01M979WWWRNAZH1HMVQTEZXSA1');
    expect(notices()[0]!.title).toMatch(/: dev run \w+ failed: vitest: 3 failed in \w+ \(×3\)$/);
    // A day later the same cause is a new diagnosis.
    clock += 25 * 3_600_000;
    endRun('vitest: 1 failed in 01M979WWWRNAZH1HMVQTEZXSA2');
    expect(await list()).toHaveLength(2);
    expect(sent).toHaveLength(2);
  });

  it('the cause strips ids, hashes, keys and numbers but keeps the kind and mode', () => {
    const facts = (reason: string, mode = 'dev') => ({ kind: 'run_failed' as const, facts: { reason, mode } as never });
    expect(causeOf(facts('VM-12 failed at abc1234f after 31 s'))).toBe(
      causeOf(facts('VM-99 failed at 9f8e7d6c after 2 s')),
    );
    expect(causeOf(facts('agent exited'))).not.toBe(causeOf(facts('agent exited', 'test')));
    expect(causeOf(facts('agent exited'))).not.toBe(causeOf(facts('image build failed')));
  });
});

describe('the owner sends and closes failures (VM-2828)', () => {
  const held = async () => {
    await setConfig({ auto_diagnose: 'notify' });
    const run = endRun('agent exited with code 1');
    const [d] = await list();
    return { run, d: d! };
  };
  const send = (id: string, bearer = owner) => call<Diagnosis>('POST', `/diagnoses/${id}/send`, undefined, bearer);

  it("the owner's outcome closes the open notice and makes no new one", async () => {
    const { d } = await held();
    const res = await call<Diagnosis>('POST', `/diagnoses/${d.id}/outcome`, { outcome: 'none', note: 'known, fixed' });
    expect(res.body).toMatchObject({ status: 'done', outcome: 'none', note: 'known, fixed', notice_id: d.notice_id });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ id: d.notice_id, status: 'resolved' });
    expect(notices()[0]!.context).toContain('known, fixed');
    // One the controller has: nothing to close, and the owner needs no notice of their own outcome.
    await setConfig({ auto_diagnose: 'act' });
    endRun('image build failed');
    const other = (await list('?filter[status]=sent'))[0]!;
    await call('POST', `/diagnoses/${other.id}/outcome`, { outcome: 'retry', note: 'started again' });
    expect(notices()).toHaveLength(1);
  });

  it('a held one goes to its controller once; its notice closes and the outcome comes as a new one', async () => {
    const { run, d } = await held();
    const res = await send(d.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: d.id, status: 'sent', outcome: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('project');
    expect(sent[0]!.text).toContain(`- run: ${run.id} (dev)`);
    expect(notices()[0]!.status).toBe('resolved');
    const again = await send(d.id);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: 'conflict', details: { reason: 'not_held' } } });
    expect(sent).toHaveLength(1);
    await report(d.id, { outcome: 'retry', note: 'flaky, retried once' });
    expect(notices().filter((n) => n.status === 'open')).toHaveLength(1);
  });

  it('stays held with its notice when the controller refuses the message', async () => {
    const { d } = await held();
    const opts = (app.diagnoses as unknown as { opts: Record<string, unknown> }).opts;
    opts.sendProject = async () => {
      throw new Error('no node');
    };
    expect((await send(d.id)).status).toBeGreaterThanOrEqual(500);
    expect((await list())[0]!.status).toBe('held');
    expect(notices()[0]!.status).toBe('open');
    opts.sendProject = undefined;
    expect((await send(d.id)).status).toBe(409);
  });

  it('never sends the Controller its own failure, and only the owner sends', async () => {
    const { d } = await held();
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await send(d.id, ctl)).status).toBe(403);
    mdb.repos.projects.update(project.id, { internal: true } as never);
    project = mdb.repos.projects.get(project.id) as Project;
    endRun('controller session crashed', { mode: 'controller' });
    const own = (await list()).find((x) => x.facts.mode === 'controller')!;
    expect((await send(own.id)).status).toBe(409);
    expect(sent).toEqual([]);
    expect((await send('01M979WWWRNAZH1HMVQTEZXSZZ')).status).toBe(404);
  });
});

describe('failures.auto_diagnose and the hourly limit', () => {
  it('off: nothing happens', async () => {
    await setConfig({ auto_diagnose: 'off' });
    endRun('agent exited with code 1');
    expect(await list()).toEqual([]);
    expect(sent).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it('notify: the owner gets the facts as a notice, no controller turn', async () => {
    await setConfig({ auto_diagnose: 'notify' });
    const run = endRun('agent exited with code 1');
    const [d] = await list();
    expect(d!.status).toBe('held');
    expect(sent).toEqual([]);
    const [n] = notices();
    expect(n!.title).toBe(`Failure: ${d!.title}`);
    expect(n!.context).toContain(`- run: ${run.id} (dev)`);
    expect(n!.context).toContain('failures.auto_diagnose notify');
    expect(d!.notice_id).toBe(n!.id);
  });

  it('act: at most DIAGNOSES_PER_HOUR (6) causes go to the controller, the rest reach the owner', async () => {
    for (const w of ['one', 'two', 'three', 'four', 'five', 'six', 'seven']) endRun(`cause ${w}`);
    const items = await list();
    expect(items.filter((d) => d.status === 'held')).toHaveLength(1);
    expect(sent).toHaveLength(6);
    expect(notices()[0]!.context).toContain('at most 6');
    // An hour later the controller is asked again.
    clock += 61 * 60_000;
    endRun('cause eight');
    expect(sent).toHaveLength(7);
  });
});

describe('API access', () => {
  it("a project controller reads and reports its own project's diagnoses; a run token cannot", async () => {
    endRun('agent exited with code 1');
    const [d] = await list();
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await call('GET', '/projects/shop/diagnoses', undefined, ctl)).status).toBe(200);
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const runTok = tokens.create({ scope: `run:${run.id}` }).secret;
    expect(
      (await call('POST', `/diagnoses/${d!.id}/outcome`, { outcome: 'none', note: 'nothing' }, runTok)).status,
    ).toBe(403);
    const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
    const otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
    expect(
      (await call('POST', `/diagnoses/${d!.id}/outcome`, { outcome: 'none', note: 'nothing' }, otherCtl)).status,
    ).toBe(403);
    expect(
      (await call<Diagnosis>('POST', `/diagnoses/${d!.id}/outcome`, { outcome: 'none', note: 'already fixed' }, ctl))
        .body.status,
    ).toBe('done');
    expect(
      (await call('POST', '/diagnoses/01M979WWWRNAZH1HMVQTEZXSZZ/outcome', { outcome: 'none', note: 'x y z' })).status,
    ).toBe(404);
  });
});

// The service is reachable for other code (the morning digest, the UI later).
it('is decorated on the app', () => {
  expect((app.diagnoses as DiagnosisService | undefined)?.list(project.id)).toEqual([]);
});

describe('jobs that fail repeatedly (VM-1122)', () => {
  /** A job of `kind` that ended `status` with `error`, a log line and its `job.finished` event. */
  function endJob(
    kind: string,
    status: 'failed' | 'succeeded' | 'cancelled',
    error: string | null,
    opts: { projectId?: string | null; result?: Record<string, unknown> } = {},
  ) {
    clock += 60_000;
    const projectId = opts.projectId === undefined ? project.id : opts.projectId;
    const created = mdb.repos.jobs.create({
      kind,
      scope: projectId ? 'project' : 'global',
      project_id: projectId,
      created_by: 'system',
    });
    mdb.repos.jobs.appendLog(created.id, 1, `attempt 1 failed: ${error ?? ''}`);
    const job = mdb.repos.jobs.update(created.id, {
      status,
      error,
      ended_at: new Date(clock).toISOString(),
      ...(opts.result ? { result: opts.result as never } : {}),
    })!;
    bus.publish({
      type: 'job.finished',
      actor: 'system',
      project_id: job.project_id,
      summary: `job ${kind} ${status}`,
      data: { job } as never,
    });
    return job;
  }

  it('a job failing twice in a row with the same cause opens one job_failed diagnosis', async () => {
    const first = endJob('automation.run', 'failed', 'script exited with code 2 after 13 s');
    expect(await list()).toEqual([]);
    expect(sent).toEqual([]);
    const second = endJob('automation.run', 'failed', 'script exited with code 2 after 41 s');
    const [d] = await list();
    expect(d).toMatchObject({
      kind: 'job_failed',
      status: 'sent',
      target: 'project',
      count: 1,
      facts: {
        run_id: null,
        status: 'failed',
        reason: 'script exited with code 2 after 41 s',
        job: { id: second.id, kind: 'automation.run', exit_code: 2, previous_id: first.id },
      },
    });
    expect(d!.facts.log).toEqual(['attempt 1 failed: script exited with code 2 after 41 s']);
    expect(d!.cause).toMatch(/^job_failed:automation\.run:/);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('project');
    expect(sent[0]!.text).toContain(
      `- job: ${second.id} (automation.run), exit code 2; the job before it (${first.id})`,
    );
    expect(sent[0]!.text).toContain('vibem job show <job>');
    // A third in a row joins it, never sent again.
    endJob('automation.run', 'failed', 'script exited with code 2 after 7 s');
    expect((await list()).map((x) => x.count)).toEqual([2]);
    expect(sent).toHaveLength(1);
  });

  it('a success in between, another cause or another kind is not a repeat; cancelled jobs do not count', async () => {
    endJob('deploy', 'failed', 'ssh: connection refused');
    endJob('deploy', 'succeeded', null);
    endJob('deploy', 'failed', 'ssh: connection refused');
    endJob('deploy', 'failed', 'disk full');
    endJob('runbook', 'failed', 'disk full');
    expect(await list()).toEqual([]);
    endJob('runbook', 'cancelled', null);
    endJob('runbook', 'failed', 'disk full');
    expect((await list()).map((d) => d.facts.job?.kind)).toEqual(['runbook']);
  });

  /** `job.result` of a test-machine script (task VM-2336). */
  const script = (over: Record<string, unknown> = {}) => ({
    result: {
      exit_code: 1,
      signal: null,
      timed_out: false,
      cancelled: false,
      duration_ms: 200,
      stdout_bytes: 2,
      stderr_bytes: 0,
      truncated: false,
      user: 'root (test machine cd67je45-2)',
      error: null,
      test_machine: 'cd67je45-2',
      node_id: '01M8KQ8ZPWCH0EG319J23WADPP',
      stdout_tail: '0',
      stderr_tail: '',
      ...over,
    },
  });

  it("a test-machine script's own non-zero exit is no failure: no diagnosis, no crash-loop item (VM-2336)", async () => {
    for (let i = 0; i < 4; i++) endJob('test_machine.exec', 'failed', 'exit 1', script());
    expect(await list()).toEqual([]);
    expect(sent).toEqual([]);
    expect(mdb.repos.inbox.list().filter((i) => i.dedup_key?.startsWith('job-loop:'))).toEqual([]);
  });

  it.each([
    ['machine gone', 'no test machine cd67je45-2 of run 01MAEY65SMR9ZC24KBCD67JE45 on this node', {}],
    ['node offline', 'node steamdeck is not connected', {}],
    [
      'timeout',
      'took longer than 600 s',
      script({ exit_code: null, timed_out: true, error: 'took longer than 600 s' }),
    ],
    ['exec not started', 'exit 1', script({ stderr_tail: 'exec /usr/bin/sh: argument list too long' })],
    [
      'exec refused by the runtime',
      'exit 126',
      script({
        exit_code: 126,
        stdout_tail: 'OCI runtime exec failed: exec failed: unable to start container process',
      }),
    ],
  ])('a test-machine script that the platform failed is still diagnosed: %s (VM-2336)', async (_name, error, opts) => {
    endJob('test_machine.exec', 'failed', error, opts);
    endJob('test_machine.exec', 'failed', error, opts);
    expect((await list()).map((d) => d.facts.job?.kind)).toEqual(['test_machine.exec']);
    endJob('test_machine.exec', 'failed', error, opts);
    expect(mdb.repos.inbox.list().map((i) => i.dedup_key)).toContain(`job-loop:test_machine.exec@${project.id}`);
  });

  it("a global job's repeated failure goes to the global controller under the internal project", async () => {
    const internal = mdb.repos.projects.create({ slug: 'vibemachine', name: 'VibeMachine', internal: true } as never);
    endJob('gc', 'failed', 'exit code 137', { projectId: null });
    endJob('gc', 'failed', 'exit code 137', { projectId: null });
    const [d] = mdb.repos.diagnoses.list(internal.id);
    expect(d).toMatchObject({ kind: 'job_failed', target: 'global', facts: { job: { kind: 'gc', exit_code: 137 } } });
    expect(sent.map((s) => s.to)).toEqual(['global']);
    expect(await list()).toEqual([]);
  });
});
