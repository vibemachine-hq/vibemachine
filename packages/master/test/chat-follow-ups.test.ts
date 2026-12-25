// Follow-ups (task VM-1002): a controller or chat session registers a condition (an event or a time) and an
// instruction; the master answers the request when the condition holds and delivers the instruction to the session.
// The service with a fake delivery here: events and times, a condition that holds already or can no longer hold,
// expiry with a notice, the session's result, owner cancel, survival across a master restart (a new service over the
// same database), the list a refreshed controller sees. Real delivery and waking: scenarios-chat-requests.e2e.
import type { ChatRequest, InboxItem, Job, Project, Run, Task } from '@vibem/shared';
import { followUpConditionText, instructionHead, parseFollowUpWhen } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { HttpError } from '../src/errors.js';
import { ChatFollowUps } from '../src/runs/chat-follow-ups.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let project: Project;
let other: Project;
let clock: number;
let delivered: { run: string; text: string }[];
/** The session cannot take messages now (its node is away). */
let away: boolean;

beforeEach(() => {
  // The database's clock (event times) starts with the services' clock and runs on by a second per write.
  mdb = memoryDb(Date.parse('2026-12-07T02:00:00.000Z'));
  project = mdb.repos.projects.create({ name: 'Follow', slug: 'follow' } as never) as Project;
  other = mdb.repos.projects.create({ name: 'Other', slug: 'other' } as never) as Project;
  clock = Date.parse('2026-12-07T02:00:00.000Z');
  delivered = [];
  away = false;
});
afterEach(() => mdb.close());

/** A ChatRequests as the master builds it; a second one over the same database is the master after a restart. */
function service(): ChatRequests {
  const now = () => clock;
  return new ChatRequests({
    repos: mdb.repos,
    followUps: new ChatFollowUps({ repos: mdb.repos, now }),
    now,
    deliver: async (run, _project, text) => {
      if (away) throw HttpError.conflict("the session can't wake", { reason: 'resume_blocked' });
      delivered.push({ run: run.id, text });
      return run;
    },
  });
}

function session(mode = 'controller', status = 'running', projectId = project.id): Run {
  return mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never) as Run;
}

function task(projectId = project.id): Task {
  return mdb.repos.tasks.create({ project_id: projectId, title: 'Verify the push' } as never);
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const grantOf = (run: Run) => ({ kind: 'run' as const, run: run.id, project: run.project_id });

function followUp(svc: ChatRequests, run: Run, when: unknown, instruction = 'Check it and report.'): ChatRequest {
  return svc.create(run.id, { kind: 'follow_up', spec: { when, instruction } }, grantOf(run), `run:${run.id}`);
}

describe('follow-ups: conditions (VM-1002)', () => {
  it('a task event: waits, then fires once on the event with the instruction; the session reports its result', async () => {
    const svc = service();
    const chat = session();
    const t = task();
    const req = followUp(svc, chat, { on: 'task_done', task: t.key }, 'Verify VM-806 on main and tell the owner.');
    // Stored with the key and id; title from the condition; waits.
    expect(req).toMatchObject({
      kind: 'follow_up',
      state: 'pending',
      spec: { when: { on: 'task_done', task: t.key, task_id: t.id } },
    });
    await tick();
    expect(svc.get(req.id, undefined).state).toBe('pending');
    // Nobody answers it by hand.
    await expect(svc.answer(req.id, { text: 'x' }, 'owner')).rejects.toThrow(/answered by the master/);

    // review is not done yet: an event checks and leaves it waiting.
    mdb.repos.tasks.update(t.id, { status: 'review' });
    svc.onEvent({ type: 'task.updated', data: { task: t } });
    await tick();
    expect(svc.get(req.id, undefined).state).toBe('pending');
    // A log line never triggers a check.
    mdb.repos.tasks.update(t.id, { status: 'done', done_at: new Date(clock).toISOString() } as never);
    svc.onEvent({ type: 'run.log', data: {} });
    await tick();
    expect(delivered).toEqual([]);

    svc.onEvent({ type: 'task.updated', data: { task: t } });
    svc.onEvent({ type: 'task.updated', data: { task: t } });
    await tick();
    await tick();
    const fired = svc.get(req.id, undefined);
    expect(fired).toMatchObject({
      state: 'answered',
      resolved_by: 'system',
      delivered_to: chat.id,
      answer: { met: true, note: `${t.key} is done`, fired_at: '2026-12-07T02:00:00.000Z' },
      summary: `fired: ${t.key} is done`,
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toContain(`[follow-up ${req.id} fired] Follow-up: ${t.key} done → ${t.key} is done`);
    expect(delivered[0]!.text).toContain('Verify VM-806 on main and tell the owner.');
    expect(delivered[0]!.text).toContain(`vibem chat follow-up result ${req.id}`);

    // The session's result goes on the card; again replaces it.
    const grant = grantOf(chat);
    svc.results(req.id, [{ item: 'result', status: 'failed', note: 'not on main yet' }], grant, 'x');
    const done = svc.results(req.id, [{ item: 'result', status: 'applied', note: 'verified on main' }], grant, 'x');
    expect(done.answer).toMatchObject({ results: [{ item: 'result', status: 'applied', note: 'verified on main' }] });
    expect(done.summary).toBe(`fired: ${t.key} is done · result applied: verified on main`);
    expect(() => svc.results(req.id, [{ item: 'other', status: 'applied' }], grant, 'x')).toThrow(/one item, result/);
  });

  it('a time: fires at it (the sweep), not before; a cron fires at its next match', async () => {
    const svc = service();
    const chat = session();
    const at = '2026-12-07T02:30:00.000Z';
    const req = followUp(svc, chat, { on: 'time', at });
    // Waits until an hour after its time at least (the default 7 days here).
    expect(Date.parse(req.expires_at)).toBeGreaterThan(Date.parse(at));
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined).state).toBe('pending');
    clock = Date.parse(at);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
    expect(delivered.map((d) => d.text)).toEqual([expect.stringContaining('it is 2026-12-07 02:30 UTC')]);

    const cron = followUp(svc, chat, { on: 'cron', cron: '0 9 * * *' });
    expect(cron.spec).toMatchObject({ when: { on: 'cron', at: '2026-12-07T09:00:00.000Z' } });
    clock = Date.parse('2026-12-07T09:00:00.000Z');
    await svc.sweepFollowUps();
    expect(svc.get(cron.id, undefined).state).toBe('answered');

    // Refused: further than 30 days, a bad cron, something of another project.
    expect(() => followUp(svc, chat, { on: 'time', at: '2027-02-01T00:00:00.000Z' })).toThrow(/at most 30 days/);
    expect(() => followUp(svc, chat, { on: 'cron', cron: '99 * * * *' })).toThrow(/cron 99/);
    expect(() => followUp(svc, chat, { on: 'task_done', task: task(other.id).key })).toThrow(/not a task of this/);
  });

  it('a condition that holds already fires at once; one that can no longer hold fires as "cannot happen"', async () => {
    const svc = service();
    const chat = session();
    const done = task();
    mdb.repos.tasks.update(done.id, { status: 'verified' });
    const now = followUp(svc, chat, { on: 'task_merged', task: done.key });
    await tick();
    expect(svc.get(now.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });

    const dropped = task();
    const req = followUp(svc, chat, { on: 'task_verified', task: dropped.key });
    await tick();
    mdb.repos.tasks.update(dropped.id, { status: 'cancelled' });
    svc.onEvent({ type: 'task.updated', data: {} });
    await tick();
    expect(svc.get(req.id, undefined)).toMatchObject({
      state: 'answered',
      answer: { met: false, note: `${dropped.key} was cancelled` },
      summary: `cannot happen: ${dropped.key} was cancelled`,
    });
    expect(delivered.at(-1)!.text).toMatch(new RegExp(`^\\[follow-up ${req.id} cannot happen\\]`));
  });

  it('run pushed, run ended, merged, job finished, inbox answered: events after it was registered count', async () => {
    const svc = service();
    const chat = session();
    const dev = session('dev');
    const t = task();
    mdb.repos.runs.update(dev.id, { task_ids: [t.id] } as never);
    // A push before the follow-up does not count.
    const early = mdb.repos.events.append({
      type: 'run.pushed',
      actor: 'system',
      project_id: project.id,
      run_id: dev.id,
    });
    clock = Date.parse(early.ts) + 500;
    const pushed = followUp(svc, chat, { on: 'run_pushed', run: dev.id });
    const merged = followUp(svc, chat, { on: 'task_merged', task: t.key });
    const ended = followUp(svc, chat, { on: 'run_ended', run: dev.id });
    const job: Job = mdb.repos.jobs.create({
      kind: 'package_sync',
      scope: 'project',
      project_id: project.id,
      runs_on: 'master',
      created_by: 'owner',
    });
    const jobDone = followUp(svc, chat, { on: 'job_finished', job: job.id });
    const item = mdb.repos.inbox.create({
      project_id: project.id,
      type: 'question',
      title: 'Which region?',
      context: 'x',
      created_by: 'owner',
    } as never) as InboxItem;
    const answered = followUp(svc, chat, { on: 'inbox_answered', item: item.id });
    await tick();
    const pending = () => svc.list(chat.id, undefined, 'pending').items.map((r) => r.id);
    expect(pending()).toEqual([pushed.id, merged.id, ended.id, jobDone.id, answered.id]);

    clock += 1000;
    mdb.repos.events.append({
      type: 'run.agent_push',
      actor: 'system',
      project_id: project.id,
      run_id: dev.id,
      data: { result: 'refused' },
    });
    svc.onEvent({ type: 'activity', data: { type: 'run.agent_push' } });
    await tick();
    expect(pending()).toContain(pushed.id);
    mdb.repos.events.append({
      type: 'run.agent_push',
      actor: 'system',
      project_id: project.id,
      run_id: dev.id,
      summary: 'agent push ok: workspace vibem/run-x',
      data: { result: 'ok' },
    });
    mdb.repos.events.append({
      type: 'run.merged',
      actor: 'system',
      project_id: project.id,
      run_id: dev.id,
      summary: 'vibem/run-x (workspace) merged into main',
    });
    mdb.repos.runs.update(dev.id, { status: 'succeeded' } as never);
    mdb.repos.jobs.update(job.id, { status: 'succeeded' });
    mdb.repos.inbox.update(item.id, { status: 'answered', answer: { option: null, text: 'eu-west' } } as never);
    svc.onEvent({ type: 'activity', data: { type: 'run.merged' } });
    await tick();
    await tick();
    expect(pending()).toEqual([]);
    const notes = Object.fromEntries(
      [pushed, merged, ended, jobDone, answered].map((r) => [
        r.id,
        (svc.get(r.id, undefined).answer as { note: string }).note,
      ]),
    );
    expect(notes[pushed.id]).toBe(`run ${dev.id} pushed: agent push ok: workspace vibem/run-x`);
    expect(notes[merged.id]).toBe(`${t.key} is merged: vibem/run-x (workspace) merged into main`);
    expect(notes[ended.id]).toBe(`run ${dev.id} (dev) ended: succeeded`);
    expect(notes[jobDone.id]).toBe(`job ${job.id} (package_sync) succeeded`);
    expect(notes[answered.id]).toBe('inbox item "Which region?" was answered: eu-west');
  });
});

describe('follow-ups: lifecycle (VM-1002)', () => {
  it('survives a master restart: the new master fires what happened while it was down', async () => {
    const before = service();
    const chat = session();
    const t = task();
    const req = followUp(before, chat, { on: 'task_review', task: t.key });
    const timed = followUp(before, chat, { on: 'time', at: '2026-12-07T03:00:00.000Z' });
    await tick();
    // The master is down: the task moves on and the time passes; no event reaches anyone.
    mdb.repos.tasks.update(t.id, { status: 'review' });
    clock = Date.parse('2026-12-07T03:05:00.000Z');
    const after = service();
    after.startFollowUps(60_000);
    try {
      await tick();
      await tick();
      expect(after.get(req.id, undefined).state).toBe('answered');
      expect(after.get(timed.id, undefined).state).toBe('answered');
      expect(delivered.map((d) => d.text.split(']')[0])).toEqual([
        `[follow-up ${req.id} fired`,
        `[follow-up ${timed.id} fired`,
      ]);
    } finally {
      after.stopFollowUps();
    }
  });

  it('a time before the next sweep fires on its own timer', async () => {
    const svc = service();
    const chat = session();
    svc.startFollowUps(60_000);
    try {
      clock = Date.now();
      const req = followUp(svc, chat, { on: 'time', at: new Date(clock + 50).toISOString() });
      await tick();
      expect(svc.get(req.id, undefined).state).toBe('pending');
      clock += 60;
      await new Promise((r) => setTimeout(r, 120));
      expect(svc.get(req.id, undefined).state).toBe('answered');
    } finally {
      svc.stopFollowUps();
    }
  });

  it('expires unfired after its time and tells the session; the owner cancels one and the session is told', async () => {
    const svc = service();
    const chat = session();
    const t = task();
    const req = svc.create(
      chat.id,
      { kind: 'follow_up', spec: { when: { on: 'task_done', task: t.key }, instruction: 'x' }, expires_in_s: 3600 },
      grantOf(chat),
      'x',
    );
    clock += 3601_000;
    await svc.sweepFollowUps();
    await tick();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'expired', delivered_to: chat.id });
    expect(delivered.at(-1)!.text).toMatch(new RegExp(`^\\[follow-up ${req.id} expired\\]`));

    const other = followUp(svc, chat, { on: 'task_done', task: t.key });
    const cancelled = await svc.cancel(other.id, undefined, undefined, 'owner');
    expect(cancelled).toMatchObject({ state: 'cancelled', summary: 'dismissed by the owner' });
    expect(delivered.at(-1)!.text).toMatch(new RegExp(`^\\[chat request ${other.id} dismissed\\]`));
    // Cancelled stays cancelled when its condition holds later.
    mdb.repos.tasks.update(t.id, { status: 'done' });
    await svc.sweepFollowUps();
    expect(svc.get(other.id, undefined).state).toBe('cancelled');
  });

  it("a refreshed controller's session lists the waiting follow-ups of the earlier one and may cancel them", async () => {
    const svc = service();
    const old = session('controller');
    const t = task();
    const req = followUp(svc, old, { on: 'task_done', task: t.key });
    mdb.repos.runs.update(old.id, { status: 'succeeded' } as never);
    const current = session('controller');
    expect(svc.list(current.id, grantOf(current)).items.map((r) => r.id)).toEqual([req.id]);
    // Another project's controller and a chat session do not see it.
    expect(svc.list(session('controller', 'running', other.id).id, undefined).items).toEqual([]);
    expect(svc.list(session('chat').id, undefined).items).toEqual([]);
    const cancelled = await svc.cancel(req.id, 'not needed', grantOf(current), `run:${current.id}`);
    expect(cancelled.state).toBe('cancelled');
    // A dev run's token cannot.
    const req2 = followUp(svc, current, { on: 'task_done', task: t.key });
    const dev = session('dev');
    await expect(svc.cancel(req2.id, undefined, grantOf(dev), 'x')).rejects.toThrow(/own chat/);
  });

  it('only controller and chat sessions register follow-ups; a chat that ended cancels its own', async () => {
    const svc = service();
    const dev = session('dev');
    expect(() => followUp(svc, dev, { on: 'time', at: '2026-12-07T03:00:00.000Z' })).toThrow(
      /only controller and chat/,
    );
    const chat = session('chat');
    const req = followUp(svc, chat, { on: 'time', at: '2026-12-07T03:00:00.000Z' });
    mdb.repos.runs.update(chat.id, { status: 'stopped' } as never);
    clock = Date.parse('2026-12-07T03:00:00.000Z');
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'cancelled', summary: 'the chat ended' });
    expect(delivered).toEqual([]);
  });
});

describe('vibem chat follow-up --when (VM-1002)', () => {
  const now = Date.parse('2026-12-07T02:00:00.000Z');
  it('parses every form', () => {
    expect(parseFollowUpWhen('in:45m', now)).toEqual({ on: 'time', at: '2026-12-07T02:45:00.000Z' });
    expect(parseFollowUpWhen('in:2h', now)).toEqual({ on: 'time', at: '2026-12-07T04:00:00.000Z' });
    expect(parseFollowUpWhen('at:2026-12-08T09:00Z', now)).toEqual({ on: 'time', at: '2026-12-08T09:00:00.000Z' });
    expect(parseFollowUpWhen('cron:0 9 * * 1-5@Europe/Berlin', now)).toEqual({
      on: 'cron',
      cron: '0 9 * * 1-5',
      tz: 'Europe/Berlin',
    });
    expect(parseFollowUpWhen('cron:@daily', now)).toEqual({ on: 'cron', cron: '@daily' });
    expect(parseFollowUpWhen('merged:VM-806', now)).toEqual({ on: 'task_merged', task: 'VM-806' });
    expect(parseFollowUpWhen('done:VM-1', now)).toEqual({ on: 'task_done', task: 'VM-1' });
    expect(parseFollowUpWhen('pushed:01M97272K07QWVTYACY6P5VC43', now)).toEqual({
      on: 'run_pushed',
      run: '01M97272K07QWVTYACY6P5VC43',
    });
    expect(parseFollowUpWhen('deployed', now)).toEqual({ on: 'deployed' });
    expect(parseFollowUpWhen('deployed:prod', now)).toEqual({ on: 'deployed', pipeline: 'prod' });
    // VM-1112: a project after @.
    expect(parseFollowUpWhen('deployed:prod@shop', now)).toEqual({ on: 'deployed', pipeline: 'prod', project: 'shop' });
    expect(parseFollowUpWhen('deployed@shop', now)).toEqual({ on: 'deployed', project: 'shop' });
    expect(() => parseFollowUpWhen('deployed:prod@', now)).toThrow('needs a project');
    expect(() => parseFollowUpWhen('soon', now)).toThrow(/one of in:/);
    expect(() => parseFollowUpWhen('in:soon', now)).toThrow(/a duration/);
    expect(() => parseFollowUpWhen('merged:', now)).toThrow(/needs task/);
  });
});

describe('follow-ups: ls and rm (VM-1413)', () => {
  it('lists the pending follow-ups of the chat with the condition in words, title and instruction head', async () => {
    const svc = service();
    const ctl = session('controller');
    const t = task();
    const merged = followUp(svc, ctl, { on: 'task_merged', task: t.key }, 'Verify it on main.\nThen tell the owner.');
    const timed = svc.create(
      ctl.id,
      {
        kind: 'follow_up',
        spec: {
          when: { on: 'time', at: '2026-12-10T03:00:00.000Z' },
          instruction: 'Check the nightly.',
          title: 'Nightly',
        },
      },
      grantOf(ctl),
      'x',
    );
    // An answered text request and a fired follow-up are not listed.
    svc.create(ctl.id, { kind: 'text', spec: { title: 'Which?' } }, grantOf(ctl), 'x');
    const items = svc.listFollowUps(ctl.id, grantOf(ctl)).items;
    expect(items.map((i) => i.id)).toEqual([merged.id, timed.id]);
    expect(items[0]).toMatchObject({
      run_id: ctl.id,
      project: 'follow',
      title: `Follow-up: ${t.key} merged`,
      condition: `when ${t.key} is merged`,
      instruction_head: 'Verify it on main. …',
      instruction: 'Verify it on main.\nThen tell the owner.',
      created_at: merged.created_at,
      expires_at: merged.expires_at,
    });
    expect(items[1]).toMatchObject({ title: 'Nightly', condition: 'at 2026-12-10 03:00 UTC' });
  });

  it("--all: the global controller sees every project controller's follow-ups and withdraws one with a reason", async () => {
    const internal = mdb.repos.projects.create({ name: 'Internal', slug: 'internal-ctl', internal: true } as never);
    const svc = service();
    const global = session('controller', 'running', internal.id);
    const ctlA = session('controller');
    const ctlB = session('controller', 'running', other.id);
    const chat = session('chat');
    const gGrant = { kind: 'controller' as const, project: null };
    const own = followUp(svc, global, { on: 'deployed' });
    const a = followUp(svc, ctlA, { on: 'task_done', task: task().key });
    const b = followUp(svc, ctlB, { on: 'task_review', task: task(other.id).key });
    followUp(svc, chat, { on: 'task_done', task: task().key });
    expect(svc.listFollowUps(global.id, gGrant).items.map((i) => i.id)).toEqual([own.id]);
    expect(svc.listFollowUps(global.id, gGrant, true).items.map((i) => [i.id, i.project])).toEqual([
      [own.id, 'internal-ctl'],
      [a.id, 'follow'],
      [b.id, 'other'],
    ]);
    // A project controller with --all: its own project's controller sessions only.
    const pGrant = { kind: 'controller' as const, project: project.id };
    expect(svc.listFollowUps(ctlA.id, pGrant, true).items.map((i) => i.id)).toEqual([a.id]);
    // A chat session: its own (none here besides the chat's own), never the controllers'.
    expect(svc.listFollowUps(chat.id, grantOf(chat), true).items.map((i) => i.run_id)).toEqual([chat.id]);
    // Another project's controller may not touch it.
    await expect(svc.cancel(b.id, 'no', pGrant, 'controller')).rejects.toMatchObject({ statusCode: 403 });

    const done = await svc.cancel(b.id, 'VM-9 was cancelled', gGrant, 'controller:global');
    expect(done).toMatchObject({ state: 'cancelled', summary: 'withdrawn by the session: VM-9 was cancelled' });
    // The session withdrew it: no message to itself.
    expect(delivered).toEqual([]);
    expect(svc.listFollowUps(global.id, gGrant, true).items.map((i) => i.id)).toEqual([own.id, a.id]);
  });

  it('the condition and instruction head in words', () => {
    expect(followUpConditionText({ on: 'task_merged', task: 'VM-1385' })).toBe('when VM-1385 is merged');
    expect(followUpConditionText({ on: 'deployed' })).toBe('after the next deploy');
    expect(followUpConditionText({ on: 'deployed', pipeline: 'prod', project: 'shop' })).toBe(
      'after the next succeeded run of pipeline prod of shop',
    );
    expect(followUpConditionText({ on: 'deployed', project_id: null })).toBe(
      'after the next deploy of the global pipelines',
    );
    expect(followUpConditionText({ on: 'cron', cron: '0 3 * * *', at: '2026-12-10T03:00:00.000Z' })).toBe(
      'at the next match of cron 0 3 * * *, 2026-12-10 03:00 UTC',
    );
    expect(followUpConditionText({ on: 'run_ended', run: 'R' })).toBe('when run R ends');
    expect(followUpConditionText({ on: 'inbox_answered', item: 'I' })).toBe('when inbox item I is answered');
    expect(instructionHead('\n  one line  ')).toBe('one line');
    expect(instructionHead('x'.repeat(300))).toHaveLength(200);
  });
});

describe('follow-ups: deployed in another project (VM-1112)', () => {
  const pipeline = (projectId: string | null, name: string) =>
    mdb.repos.pipelines.create({
      project_id: projectId,
      name,
      triggers: [{ type: 'manual' }],
      rules: {},
      vars: {},
      secrets: [],
      steps: [{ name: 's', target: { http: { url: 'https://example.com/' } } }],
      rollback_steps: [],
      created_by: 'owner',
    });
  const succeeded = (p: { id: string; name: string; project_id: string | null }) =>
    mdb.repos.pipelineRuns.create({
      pipeline_id: p.id,
      pipeline_name: p.name,
      pipeline_version: 1,
      project_id: p.project_id,
      trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
      vars: {},
      status: 'succeeded',
      steps: [],
      rerun_of: null,
      from_step: null,
      created_by: 'owner',
      started_at: new Date(clock).toISOString(),
    });
  const when = (r: ChatRequest) => (r.spec as { when: Record<string, unknown> }).when;

  it('the global controller names a project; without one it waits for the global pipelines', async () => {
    const internal = mdb.repos.projects.create({ name: 'Internal', slug: 'internal-ctl', internal: true } as never);
    const svc = service();
    const ctl = session('controller', 'running', internal.id);
    const prod = pipeline(project.id, 'prod');
    const deploy = pipeline(null, 'prod-deploy');
    const named = followUp(svc, ctl, { on: 'deployed', pipeline: 'prod', project: 'follow' });
    expect(when(named)).toEqual({
      on: 'deployed',
      pipeline: 'prod',
      pipeline_id: prod.id,
      project: 'follow',
      project_id: project.id,
    });
    const global = followUp(svc, ctl, { on: 'deployed', pipeline: 'prod-deploy' });
    expect(when(global).project_id).toBeNull();
    clock += 60_000;
    succeeded(prod);
    await svc.sweepFollowUps();
    expect(svc.get(named.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
    expect(svc.get(global.id, undefined).state).toBe('pending');
    succeeded(deploy);
    await svc.sweepFollowUps();
    expect(svc.get(global.id, undefined)).toMatchObject({
      state: 'answered',
      answer: { met: true, note: expect.stringContaining('pipeline prod-deploy succeeded') },
    });
    // Unknown project or pipeline: refused at request time.
    expect(() => followUp(svc, ctl, { on: 'deployed', project: 'nope' })).toThrow('project nope');
    expect(() => followUp(svc, ctl, { on: 'deployed', pipeline: 'prod', project: 'other' })).toThrow(
      'no pipeline prod in project other',
    );
  });

  it('a project session names only its own project', () => {
    const svc = service();
    const chat = session();
    pipeline(other.id, 'prod');
    expect(() => followUp(svc, chat, { on: 'deployed', project: 'other' })).toThrow(
      "project other is not this session's project",
    );
    expect(when(followUp(svc, chat, { on: 'deployed', project: 'follow' })).project_id).toBe(project.id);
    // Without a project: the session's own, stored as sent.
    expect(when(followUp(svc, chat, { on: 'deployed' }))).toEqual({ on: 'deployed' });
  });

  it('a renamed pipeline is still the one named, a deleted one ends it (VM-2376)', async () => {
    const svc = service();
    const chat = session('chat');
    const [prod, stage] = [pipeline(project.id, 'prod'), pipeline(project.id, 'stage')];
    const renamed = followUp(svc, chat, { on: 'deployed', pipeline: 'prod' });
    // An id from the caller is not taken over.
    const deleted = followUp(svc, chat, { on: 'deployed', pipeline: 'stage', pipeline_id: prod.id });
    expect(when(deleted).pipeline_id).toBe(stage.id);
    mdb.repos.pipelines.update(prod.id, { name: 'release-prod' });
    // Named by its new name (VM-2950); the other one is left alone.
    expect(when(svc.get(renamed.id, undefined))).toMatchObject({ pipeline: 'release-prod', pipeline_id: prod.id });
    expect(when(svc.get(deleted.id, undefined)).pipeline).toBe('stage');
    mdb.repos.pipelines.delete(stage.id);
    await svc.sweepFollowUps();
    expect(svc.get(renamed.id, undefined).state).toBe('pending');
    expect(svc.get(deleted.id, undefined)).toMatchObject({
      state: 'answered',
      answer: { met: false, note: 'pipeline stage is gone' },
    });
    clock += 60_000;
    succeeded({ ...prod, name: 'release-prod' });
    await svc.sweepFollowUps();
    expect(svc.get(renamed.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
  });

  // The bug hunt's repro (VM-1298): "tell me when the running deploy is done".
  it('a deploy running when the follow-up is registered fires it when it succeeds; one that ended before does not', async () => {
    const svc = service();
    const chat = session('chat');
    const prod = pipeline(project.id, 'prod');
    const earlier = succeeded(prod);
    mdb.repos.pipelineRuns.update(earlier.id, {
      started_at: new Date(clock - 10 * 60_000).toISOString(),
      ended_at: new Date(clock - 5 * 60_000).toISOString(),
    });
    const deploy = mdb.repos.pipelineRuns.create({
      pipeline_id: prod.id,
      pipeline_name: prod.name,
      pipeline_version: 1,
      project_id: project.id,
      trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
      vars: {},
      status: 'running',
      steps: [],
      rerun_of: null,
      from_step: null,
      created_by: 'owner',
      started_at: new Date(clock - 60_000).toISOString(),
    });
    const req = followUp(svc, chat, { on: 'deployed', pipeline: 'prod' }, 'Smoke-test prod.');
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'pending' }); // the earlier deploy does not count
    clock += 5 * 60_000;
    mdb.repos.pipelineRuns.update(deploy.id, { status: 'succeeded', ended_at: new Date(clock).toISOString() });
    svc.onEvent({ type: 'pipeline.succeeded', data: {} } as never);
    await svc.sweepFollowUps();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
    expect(delivered.map((d) => d.text)).toEqual([expect.stringContaining(`succeeded (run ${deploy.id})`)]);
  });
});

describe('follow-ups past their expiry when the master starts again (VM-2377)', () => {
  const at = '2026-12-21T03:00:00.000Z';

  it.each([
    ['the check comes first', false],
    ['the open chat page reads the requests first', true],
  ])('a time two weeks ahead that passed hours ago fires: %s', async (_what, readFirst) => {
    const chat = session();
    const req = followUp(service(), chat, { on: 'time', at }, 'Renew the domain.');
    clock = Date.parse('2026-12-21T07:30:00.000Z');
    expect(Date.parse(req.expires_at)).toBeLessThan(clock);
    const restarted = service();
    if (readFirst) expect(restarted.get(req.id, undefined).state).toBe('pending');
    await restarted.sweepFollowUps();
    await restarted.sweepFollowUps();
    expect(restarted.get(req.id, undefined)).toMatchObject({ state: 'answered', answer: { met: true } });
    expect(delivered.map((d) => d.text)).toEqual([expect.stringContaining(`[follow-up ${req.id} fired]`)]);
  });

  it('an event that happened fires it; one that did not, or a time after the expiry asked for, expires', async () => {
    const svc = service();
    const chat = session();
    const [done, open] = [task(), task()];
    const held = followUp(svc, chat, { on: 'task_done', task: done.key });
    const lapsed = followUp(svc, chat, { on: 'task_done', task: open.key });
    const short = svc.create(
      chat.id,
      { kind: 'follow_up', spec: { when: { on: 'time', at }, instruction: 'x' }, expires_in_s: 3600 },
      grantOf(chat),
      `run:${chat.id}`,
    );
    mdb.repos.tasks.update(done.id, { status: 'done' } as never);
    clock = Date.parse('2026-12-22T00:00:00.000Z');
    const restarted = service();
    await restarted.sweepFollowUps();
    expect([held, lapsed, short].map((r) => restarted.get(r.id, undefined).state)).toEqual([
      'answered',
      'expired',
      'expired',
    ]);
  });
});

describe('follow-ups a session could not take (VM-2226)', () => {
  it('an open chat gets it with a later sweep, once, also after a master restart', async () => {
    const chat = session('chat', 'idle');
    const ended = session('chat', 'idle');
    const at = '2026-12-07T02:30:00.000Z';
    const svc = service();
    const req = followUp(svc, chat, { on: 'time', at });
    const lapsed = followUp(svc, chat, { on: 'task_done', task: task().key }, 'Never happens.');
    const gone = followUp(svc, ended, { on: 'time', at });
    away = true;
    clock = Date.parse(at);
    await svc.sweepFollowUps();
    clock = Date.parse(lapsed.expires_at);
    await svc.sweepFollowUps();
    await tick();
    expect(svc.get(req.id, undefined)).toMatchObject({ state: 'answered', delivered_to: null });
    expect(svc.get(lapsed.id, undefined)).toMatchObject({ state: 'expired', delivered_to: null });
    expect(delivered).toEqual([]);

    mdb.repos.runs.update(ended.id, { status: 'stopped' } as never);
    away = false;
    const restarted = service();
    await restarted.sweepFollowUps();
    await restarted.sweepFollowUps();
    expect(delivered.map((d) => [d.run, d.text])).toEqual([
      [chat.id, expect.stringContaining(`[follow-up ${req.id} fired]`)],
      [chat.id, expect.stringContaining(`[follow-up ${lapsed.id} expired]`)],
    ]);
    expect(restarted.get(req.id, undefined).delivered_to).toBe(chat.id);
    expect(restarted.get(gone.id, undefined).delivered_to).toBeNull();
  });
});
