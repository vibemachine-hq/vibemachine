/**
 * Pipeline triggers and rules (SPEC §17.45.3/§17.45.4, task VM-989): each trigger type starts a pipeline once per
 * event, conditions, windows (wait/skip), the loop guard, events of pipelines never trigger, schedules (missed slots
 * collapse), webhooks (HMAC), and approval (a card, then the run; rejected otherwise). The executor's jobs are not
 * started here: a started run stays `queued` (pipeline-runs.test.ts runs them).
 */
import { randomBytes } from 'node:crypto';
import type { ActivityEvent, Pipeline, PipelineRun } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { JobService } from '../src/jobs/index.js';
import { PipelineRunService, type PipelineApprovals } from '../src/pipelines/executor.js';
import {
  dueSlot,
  inWindows,
  nextWindowStart,
  verifyWebhookSignature,
  webhookSignature,
} from '../src/pipelines/rules.js';
import { PipelineService, type PipelineCaller } from '../src/pipelines/service.js';
import { PipelineTriggers } from '../src/pipelines/triggers.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

// Monday 2026-11-23 10:00 UTC.
const MONDAY_10 = Date.parse('2026-11-23T10:00:00.000Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };

let db: MasterDatabase;
let clock: number;
let runs: PipelineRunService;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let shopId: string;
let cards: { run: PipelineRun; plan: string; closed?: string }[];
let seq = 1000;

beforeEach(() => {
  clock = MONDAY_10;
  // Rows are stamped just after 10:00 (the fake DB clock), so the 10:00 cron slot is before the pipeline.
  db = memoryDb(MONDAY_10 + 5_000);
  shopId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  db.repos.repos.create({ project_id: shopId, name: 'web', role: 'code', remote: 'http://git/web.git' } as never);
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'HOOK_KEY', value: 'hook-key-for-tests-0001', project_ids: [shopId] }); // secret-scan: allow (fake)
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos, secrets: vault });
  cards = [];
  const approvals: PipelineApprovals = {
    open: (run, plan) => cards.push({ run, plan }),
    close: (run, note) => {
      const c = cards.find((x) => x.run.id === run.id);
      if (c) c.closed = note;
    },
  };
  runs = new PipelineRunService({
    repos: db.repos,
    pipelines,
    jobs,
    targets: {},
    secrets: vault,
    now: () => clock,
    timeZone: () => 'UTC',
    approvals,
  });
  triggers = new PipelineTriggers({ repos: db.repos, runs, secrets: vault, now: () => clock, timeZone: () => 'UTC' });
});
afterEach(() => db.close());

const add = (yaml: string): Pipeline => pipelines.create({ project: 'shop', yaml }, owner);

const event = (type: string, data: Record<string, unknown>, extra: Partial<ActivityEvent> = {}): ActivityEvent => ({
  id: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
  seq: ++seq,
  ts: new Date(clock).toISOString(),
  type,
  project_id: shopId,
  actor: 'system',
  summary: type,
  data: data as never,
  ...extra,
});

const runsOf = (p: Pipeline) => db.repos.pipelineRuns.list(p.id);

const STEP = `steps: [{name: s, target: {node: {}}, run: 'true'}]`;

describe('event triggers (VM-989)', () => {
  it('task: fires once per event on the status, with labels and type; conditions apply', () => {
    const p = add(`
name: on-verified
triggers: [{type: task, to: verified, labels: [web], task_type: feature}]
rules: {if: {data.task.milestone: M1}}
${STEP}`);
    const task = { type: 'feature', labels: ['web', 'x'], milestone: 'M1', key: 'SHOP-1' };
    const hit = event('task.updated', { to: 'verified', task });
    expect(triggers.onEvent(hit)).toHaveLength(1);
    // The same event again (a redelivery) starts nothing.
    expect(triggers.onEvent(hit)).toHaveLength(0);
    expect(runsOf(p)).toHaveLength(1);
    expect(runsOf(p)[0]).toMatchObject({
      status: 'queued',
      trigger: { type: 'task', event_seq: hit.seq, data: { to: 'verified', event: 'task.updated' } },
      created_by: 'trigger:task',
    });
    // Other status, missing label, other type, failing condition: nothing.
    expect(triggers.onEvent(event('task.updated', { to: 'done', task }))).toHaveLength(0);
    expect(triggers.onEvent(event('task.updated', { to: 'verified', task: { ...task, labels: ['x'] } }))).toHaveLength(
      0,
    );
    expect(triggers.onEvent(event('task.updated', { to: 'verified', task: { ...task, type: 'bug' } }))).toHaveLength(0);
    expect(
      triggers.onEvent(event('task.updated', { to: 'verified', task: { ...task, milestone: 'M2' } })),
    ).toHaveLength(0);
    expect(runsOf(p)).toHaveLength(1);
    // task.done counts as `to: done`.
    const done = add(`
name: on-done
triggers: [{type: task, to: done}]
${STEP}`);
    expect(triggers.onEvent(event('task.done', { task }))).toHaveLength(1);
    expect(runsOf(done)).toHaveLength(1);
  });

  it('deploys once for a mixed run and uses the matching moved repo for filters and variables (VM-1998)', () => {
    const all = add(`name: all-merges
triggers: [{type: merge}]
${STEP}`);
    const web = add(`name: web-merge
triggers: [{type: merge, branch: main}]
rules: {if: {data.repo: web}}
${STEP}`);
    const id = { run_id: '01JZZZZZZZZZZZZZZZZZZZZZZZ' };
    const result = { status: 'merged', sha: 'web-head' };
    expect(
      triggers.onEvent(event('run.merged', { repo: 'web', base: 'main', branch: 'work', result }, id)),
    ).toHaveLength(0);
    const repos = [
      { repo: 'web', base: 'main', status: 'up_to_date' },
      { repo: 'api', base: 'main', status: 'fast_forward', sha: 'api-head' },
      { repo: 'web', base: 'main', branch: 'work', ...result },
    ];
    expect(triggers.onEvent(event('run.integrated', { mode: 'dev', repos }, id))).toHaveLength(2);
    expect(runsOf(all)[0]?.trigger.sha).toBe('api-head');
    expect(runsOf(web)[0]?.trigger).toMatchObject({ ref: 'main', sha: 'web-head', data: { repo: 'web', result } });
    expect(triggers.onEvent(event('run.integrated', { mode: 'pull_request', repos }, id))).toHaveLength(0);
  });

  it('milestone_done, merge (run.merged and repo.pushed on the merge branch), tag', () => {
    db.repos.milestones.create({ project_id: shopId, key: 'M19', title: 'Launch' });
    const ms = add(`
name: on-milestone
triggers: [{type: milestone_done, milestone: M19}]
${STEP}`);
    expect(triggers.onEvent(event('milestone.done', { key: 'M18' }))).toHaveLength(0);
    expect(triggers.onEvent(event('milestone.done', { key: 'M19' }))).toHaveLength(1);
    expect(runsOf(ms)).toHaveLength(1);

    const merge = add(`
name: on-merge
triggers: [{type: merge, repo: web}]
${STEP}`);
    const merged = event('run.merged', {
      repo: 'web',
      branch: 'vibem/run-1',
      base: 'main',
      result: { status: 'merged', sha: 'abc123' },
    });
    expect(triggers.onEvent(merged)).toHaveLength(1);
    expect(runsOf(merge)[0]!.trigger).toMatchObject({ type: 'merge', ref: 'main', sha: 'abc123' });
    // The cleanup event of a deleted merged branch is not a merge; another repo is not this trigger's.
    expect(
      triggers.onEvent(
        event('run.merged', { repo: 'web', branch: 'x', base: 'main', result: { status: 'branch_deleted' } }),
      ),
    ).toHaveLength(0);
    expect(
      triggers.onEvent(
        event('run.merged', { repo: 'api', branch: 'x', base: 'main', result: { status: 'merged', sha: 'd' } }),
      ),
    ).toHaveLength(0);
    // The owner's push to main counts; a push to another branch does not.
    expect(
      triggers.onEvent(event('repo.pushed', { repo: 'web', branch: 'main', before: 'a', after: 'b2' })),
    ).toHaveLength(1);
    expect(
      triggers.onEvent(event('repo.pushed', { repo: 'web', branch: 'feature', before: 'a', after: 'b3' })),
    ).toHaveLength(0);
    expect(runsOf(merge)).toHaveLength(2);

    const tag = add(`
name: on-tag
triggers: [{type: tag, pattern: "v*"}]
${STEP}`);
    expect(triggers.onEvent(event('repo.tagged', { repo: 'web', tag: 'nightly', sha: 's1' }))).toHaveLength(0);
    expect(triggers.onEvent(event('repo.tagged', { repo: 'web', tag: 'v1.2.0', sha: 's2' }))).toHaveLength(1);
    expect(runsOf(tag)[0]!.trigger).toMatchObject({ type: 'tag', ref: 'refs/tags/v1.2.0', sha: 's2' });
  });

  it('an event of a git webhook delivery fires once per delivery, even as a new event (VM-1273)', () => {
    const tag = add(`
name: on-tag
triggers: [{type: tag, pattern: "v*"}]
${STEP}`);
    const data = { repo: 'web', tag: 'v2.0.0', sha: 's3', delivery: '3f1c2b7e-0000-4000-8000-000000000001' };
    expect(triggers.onEvent(event('repo.tagged', data))).toHaveLength(1);
    // The same delivery again as a new event (the webhook did not recognise it: a master restart in between).
    expect(triggers.onEvent(event('repo.tagged', data))).toHaveLength(0);
    // Another delivery of the same push (a real second push of the tag) is another fire.
    expect(triggers.onEvent(event('repo.tagged', { ...data, delivery: 'another' }))).toHaveLength(1);
    expect(runsOf(tag)).toHaveLength(2);
  });

  it('never fires on events a pipeline caused, of another project, or when disabled', () => {
    const p = add(`
name: on-done
triggers: [{type: task, to: done}]
${STEP}`);
    expect(triggers.onEvent(event('task.done', {}, { actor: `pipeline:${p.id}` }))).toHaveLength(0);
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    expect(triggers.onEvent(event('task.done', {}, { project_id: other.id }))).toHaveLength(0);
    db.repos.pipelines.update(p.id, { enabled: false });
    expect(triggers.onEvent(event('task.done', {}))).toHaveLength(0);
    expect(runsOf(p)).toHaveLength(0);
  });

  it('loop guard: more than max_per_hour fires in an hour are skipped and reported once', () => {
    const p = add(`
name: loop
triggers: [{type: task, to: done}]
rules: {max_per_hour: 2, concurrency: queue}
${STEP}`);
    for (let i = 0; i < 4; i++) triggers.onEvent(event('task.done', {}));
    expect(runsOf(p)).toHaveLength(2);
    const items = db.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key === `pipeline-loop:${p.id}`);
    expect(items).toHaveLength(1);
    // An hour later it fires again.
    clock += 3_600_001;
    expect(triggers.onEvent(event('task.done', {}))).toHaveLength(1);
  });
});

describe('windows (VM-989)', () => {
  it('outside the windows a run waits (and starts when the window opens) or is skipped', async () => {
    const wait = add(`
name: in-hours
triggers: [{type: task, to: done}]
rules: {windows: [{days: mon-fri, from: "12:00", to: "14:00"}]}
${STEP}`);
    const skip = add(`
name: in-hours-skip
triggers: [{type: task, to: done}]
rules: {windows: [{days: mon-fri, from: "12:00", to: "14:00"}], window_policy: skip}
${STEP}`);
    triggers.onEvent(event('task.done', {}));
    expect(runsOf(wait)[0]!.status).toBe('waiting_window');
    expect(runsOf(skip)[0]).toMatchObject({ status: 'skipped', error: expect.stringContaining('outside') });
    // The dry-run says so too.
    const plan = await new PipelineService({ repos: db.repos, now: () => clock, timeZone: () => 'UTC' }).test(
      wait.id,
      {},
      undefined,
      owner,
    );
    expect(plan.checks).toContainEqual({
      check: 'windows',
      status: 'warn',
      detail: 'outside its windows now (UTC): a run would wait until 2026-11-23T12:00:00.000Z',
    });
    expect(triggers.tick().windows).toBe(0);
    clock = Date.parse('2026-11-23T12:00:30.000Z');
    expect(triggers.tick().windows).toBe(1);
    const run = runsOf(wait)[0]!;
    expect(run.status).toBe('queued');
    expect(run.job_id).not.toBeNull();
  });

  it('window helpers: days, daily, next start', () => {
    const w = [{ days: 'sat,sun', from: '09:00', to: '10:00' }];
    expect(inWindows(MONDAY_10, w, 'UTC')).toBe(false);
    expect(inWindows(MONDAY_10, [{ days: 'daily', from: '09:00', to: '11:00' }], 'UTC')).toBe(true);
    expect(inWindows(MONDAY_10, undefined, 'UTC')).toBe(true);
    // Lisbon is UTC+0 in November; Berlin UTC+1: 10:00 UTC is 11:00 there.
    expect(inWindows(MONDAY_10, [{ days: 'mon', from: '11:00', to: '12:00' }], 'Europe/Berlin')).toBe(true);
    expect(new Date(nextWindowStart(MONDAY_10, w, 'UTC')!).toISOString()).toBe('2026-11-28T09:00:00.000Z');
  });
});

describe('schedule triggers (VM-989)', () => {
  it('fires the due slot once, collapses missed slots, never replays slots before the pipeline', () => {
    const p = add(`
name: hourly
triggers: [{type: schedule, cron: "0 * * * *"}]
${STEP}`);
    // The pipeline was created just now (10:00:xx): the 10:00 slot is before it.
    expect(triggers.tick().fired).toBe(0);
    clock = Date.parse('2026-11-23T11:00:10.000Z');
    expect(triggers.tick().fired).toBe(1);
    expect(triggers.tick().fired).toBe(0);
    expect(runsOf(p)[0]!.trigger).toMatchObject({ type: 'schedule', data: { slot: '2026-11-23T11:00:00.000Z' } });
    // Down for three hours: one catch-up fire for the newest slot.
    clock = Date.parse('2026-11-23T14:30:00.000Z');
    expect(triggers.tick().fired).toBe(1);
    expect(runsOf(p)[0]!.trigger.data).toMatchObject({ slot: '2026-11-23T14:00:00.000Z' });
    expect(runsOf(p)).toHaveLength(2);
  });

  it('dueSlot', () => {
    const t = (s: string) => Date.parse(s);
    expect(dueSlot('*/15 * * * *', t('2026-11-23T10:00:00Z'), t('2026-11-23T10:14:00Z'), 'UTC')).toBeNull();
    expect(dueSlot('*/15 * * * *', t('2026-11-23T10:00:00Z'), t('2026-11-23T10:50:00Z'), 'UTC')).toBe(
      t('2026-11-23T10:45:00Z'),
    );
  });
});

describe('webhook triggers (VM-989)', () => {
  it('starts on a signed body, refuses a bad signature, dedupes by delivery id', async () => {
    const p = add(`
name: hook
triggers: [{type: webhook, secret: HOOK_KEY}]
${STEP}`);
    const body = JSON.stringify({ version: '1.2.3' });
    const sig = webhookSignature(body, 'hook-key-for-tests-0001');
    await expect(triggers.webhook(p.id, body, { signature: 'sha256=00' })).rejects.toThrow(/Signature/);
    await expect(triggers.webhook(p.id, body, {})).rejects.toThrow(/Signature/);
    const ok = await triggers.webhook(p.id, body, { signature: sig, delivery: 'd-1' });
    expect(ok.status).toBe(202);
    expect((await triggers.webhook(p.id, body, { signature: sig, delivery: 'd-1' })).body).toEqual({
      outcome: 'duplicate',
    });
    expect(runsOf(p)).toHaveLength(1);
    expect(runsOf(p)[0]!.trigger).toMatchObject({ type: 'webhook', data: { version: '1.2.3' } });
    await expect(triggers.webhook(p.id, 'x'.repeat(70_000), { signature: sig })).rejects.toThrow(/larger/);
    const other = add(`name: plain\n${STEP}`);
    await expect(triggers.webhook(other.id, body, { signature: sig })).rejects.toThrow(/not found/);
    expect(verifyWebhookSignature(body, 'hook-key-for-tests-0001', sig.slice('sha256='.length))).toBe(true);
  });
});

describe('approval (VM-989)', () => {
  it('an approval-on pipeline waits for the owner’s card; approve runs it, anything else rejects it', () => {
    const p = add(`
name: careful
approval: true
triggers: [{type: task, to: done}]
vars: {APP: web}
steps:
  - {name: deploy, target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: HOOK_KEY}}, run: './update.sh'}
`);
    triggers.onEvent(event('task.done', {}));
    const waiting = runsOf(p)[0]!;
    expect(waiting.status).toBe('waiting_approval');
    expect(waiting.job_id).toBeNull();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.plan).toContain('1. deploy: ssh deploy@192.0.2.10: ./update.sh');
    expect(cards[0]!.plan).toContain('Trigger: task');
    const approved = runs.decide(waiting.id, true, 'owner')!;
    expect(approved.status).toBe('queued');
    expect(approved.job_id).not.toBeNull();

    triggers.onEvent(event('task.done', {}));
    const second = runsOf(p)[0]!;
    expect(runs.decide(second.id, false, 'owner')).toMatchObject({
      status: 'rejected',
      error: 'not approved by owner',
    });

    // Cancelling a waiting run closes its card.
    triggers.onEvent(event('task.done', {}));
    const third = runsOf(p)[0]!;
    runs.cancel(third.id, owner);
    expect(cards.find((c) => c.run.id === third.id)!.closed).toContain('cancelled by owner');

    // Approval-off pipelines start at once; the owner's manual run of an approval pipeline is its approval.
    const quick = add(`
name: quick
triggers: [{type: task, to: done}]
${STEP}`);
    triggers.onEvent(event('task.done', {}));
    expect(runsOf(quick)[0]!.status).toBe('queued');
    expect(runs.manual('careful', {}, 'shop', owner).status).not.toBe('waiting_approval');
    const ctl: PipelineCaller = { actor: `controller:${shopId}`, project: shopId, kind: 'controller' };
    expect(runs.manual('careful', {}, undefined, ctl).status).toBe('waiting_approval');
  });
});
