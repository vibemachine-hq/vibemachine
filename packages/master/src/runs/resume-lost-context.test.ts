// VM-1771: a lost controller/chat session's replacement starts with a resume block (the old session's last messages,
// open chat requests and follow-ups) before the replayed message; "No conversation found" only in the exit reason and
// a lost session after a master restart are handled the same way. Fake provider: a recording dispatcher.
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run, TranscriptEntry } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { RESUME_BLOCK_HEAD, resumeBlock } from './resume-block.js';
import { RunService, type RunDispatcher } from './service.js';

const NOT_FOUND = 'No conversation found with session ID: 6972dedd-0000-4000-8000-000000000000';

let mdb: MasterDatabase;
let events: EventBus;
let accounts: AccountService;
let project: Project;
let pi: Node;
let tails: Map<string, TranscriptEntry[]>;
let starts: { run: Run; message: string }[];

const service = () => {
  const svc = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => n.id === pi.id),
    resumeBlock: (run, cause, pending) =>
      resumeBlock({ repos: mdb.repos, transcriptTail: (id) => tails.get(id) ?? [] }, run, cause, pending),
  });
  svc.setDispatcher({
    start: (r, opts) => {
      starts.push({ run: r, message: opts?.message ?? '' });
      return Promise.resolve();
    },
    stop: () => Promise.resolve(true),
    input: () => Promise.resolve(),
    resume: () => Promise.resolve(),
  } as RunDispatcher);
  return svc;
};

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create(
    { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
    'owner',
  );
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  pi = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  mdb.repos.nodes.update(pi.id, { status: 'ready' });
  tails = new Map();
  starts = [];
});
afterEach(() => mdb.close());

const settle = () => new Promise((r) => setTimeout(r, 20));
const get = (id: string) => mdb.repos.runs.get(id) as Run;

/** A sleeping session with a history: two owner messages, two answers, an open request and two follow-ups. */
function history(mode: 'controller' | 'chat'): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    status: 'idle',
    node_id: pi.id,
  } as never) as Run;
  mdb.repos.runs.update(run.id, {
    session_ref: '6972dedd-0000-4000-8000-000000000000',
    started_at: '2026-12-13T08:00:00.000Z',
  } as never);
  const input = (text: string) =>
    events.publish({
      type: 'run.input',
      actor: 'owner',
      project_id: project.id,
      run_id: run.id,
      data: { text },
    } as never);
  input('deploy VM-806 to prod tonight');
  tails.set(run.id, [
    { seq: 1, at: new Date().toISOString(), line: '', events: [{ kind: 'text', text: 'Looking at the pipeline.' }] },
    {
      seq: 2,
      at: new Date(Date.now() + 1).toISOString(),
      line: '',
      events: [{ kind: 'result', ok: true, summary: 'Scheduled the prod deploy for 22:00 after VM-806 merges.' }],
    },
  ]);
  mdb.repos.chatRequests.create({
    project_id: project.id,
    run_id: run.id,
    kind: 'text',
    spec: { title: 'Which time zone is 22:00 in?' },
    created_by: `run:${run.id}`,
    expires_at: '2099-01-01T00:00:00.000Z',
  });
  mdb.repos.chatRequests.create({
    project_id: project.id,
    run_id: run.id,
    kind: 'follow_up',
    spec: { when: { on: 'task_merged', task: 'VM-806' }, instruction: 'Start the prod pipeline.' },
    created_by: `run:${run.id}`,
    expires_at: '2099-01-01T00:00:00.000Z',
  });
  const base = mdb.repos.tasks.create({
    project_id: project.id,
    title: 'Remove the pids overrides',
    created_by: 'owner',
  });
  mdb.repos.followups.create({
    project_id: project.id,
    task_id: base.id,
    kind: 'merged',
    ref_id: base.id,
    env: null,
    for: 'controller',
    when: 'merged:VM-758',
    created_by: `run:${run.id}`,
  } as never);
  events.publish({ type: 'run.idle', actor: 'system', project_id: project.id, run_id: run.id, data: {} } as never);
  return run;
}

describe('lost session: the replacement starts from a resume block (VM-1771)', () => {
  it('controller: last messages, open requests and follow-ups before the replayed message', async () => {
    const svc = service();
    const run = history('controller');
    await svc.input(get(run.id), 'шото в нас почали рани фейлитись', 'owner');
    svc.onRunEvents(run.id, [{ kind: 'error', message: NOT_FOUND, reason: 'resume_not_found' }]);
    svc.end(get(run.id), 'failed', NOT_FOUND, 'node:pi');
    await settle();
    expect(starts).toHaveLength(1);
    const sent = starts[0]!.message;
    expect(sent.startsWith(RESUME_BLOCK_HEAD)).toBe(true);
    expect(sent).toContain(`previous controller session (run ${run.id}) could not be resumed`);
    expect(sent).toContain('- Owner: deploy VM-806 to prod tonight');
    expect(sent).toContain('- You: Scheduled the prod deploy for 22:00 after VM-806 merges.');
    expect(sent).toContain('Which time zone is 22:00 in?');
    expect(sent).toMatch(/Follow-up: .*VM-806.* — then: Start the prod pipeline\./);
    expect(sent).toContain('when merged:VM-758 (for controller)');
    // The replayed message comes last, once.
    expect(
      sent.endsWith('шото в нас почали рани фейлитись\n') || sent.endsWith('шото в нас почали рани фейлитись'),
    ).toBe(true);
    expect(sent.split('шото в нас почали рани фейлитись')).toHaveLength(2);
    // The chat shows the owner's message as sent, marked as resumed from the lost session.
    const fresh = starts[0]!.run.id;
    const opening = mdb.repos.events.list({ run_id: fresh, types: ['run.input'] }).find((e) => e.type === 'run.input');
    expect(opening?.data).toMatchObject({ text: 'шото в нас почали рани фейлитись', resumed_from: run.id });
    expect(mdb.repos.events.list({ type: 'run.resume_lost' })[0]?.data).toMatchObject({ continued_in: fresh });
  });

  it('chat: the same block, provider/model/effort kept', async () => {
    const svc = service();
    const run = history('chat');
    await svc.input(get(run.id), 'clean up the TV', 'owner');
    svc.onRunEvents(run.id, [{ kind: 'error', message: NOT_FOUND, reason: 'resume_not_found' }]);
    svc.end(get(run.id), 'failed', NOT_FOUND, 'node:pi');
    await settle();
    expect(starts[0]!.run).toMatchObject({ mode: 'chat', model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(starts[0]!.message).toMatch(
      /could not be resumed: the provider lost its conversation[\s\S]*- Owner: deploy VM-806[\s\S]*clean up the TV\n?$/,
    );
  });

  it('"No conversation found" only in the exit reason (no adapter event) continues the same way', async () => {
    const svc = service();
    const run = history('controller');
    await svc.input(get(run.id), 'status?', 'owner');
    svc.end(get(run.id), 'failed', `exit 1: ${NOT_FOUND}`, 'node:pi');
    expect(get(run.id)).toMatchObject({ status: 'stopped' });
    await settle();
    expect(starts).toHaveLength(1);
    expect(starts[0]!.message.startsWith(RESUME_BLOCK_HEAD)).toBe(true);
    expect(starts[0]!.message).toMatch(/status\?\n?$/);
  });

  it('after a master restart (no in-memory resume record) the unanswered message comes from the activity log', async () => {
    const run = history('controller');
    await service().input(get(run.id), 'is the gate green?', 'owner');
    // A new master process: nothing in memory about the resume.
    const restarted = service();
    restarted.onRunEvents(run.id, [{ kind: 'error', message: NOT_FOUND, reason: 'resume_not_found' }]);
    restarted.end(get(run.id), 'failed', NOT_FOUND, 'node:pi');
    await settle();
    expect(starts).toHaveLength(1);
    expect(starts[0]!.message).toMatch(/- Owner: deploy VM-806[\s\S]*is the gate green\?\n?$/);
    // A failure for another reason after a restart still just fails.
    const other = history('controller');
    await service().input(get(other.id), 'go on', 'owner');
    service().end(get(other.id), 'failed', 'Tool crashed', 'node:pi');
    await settle();
    expect(get(other.id)).toMatchObject({ status: 'failed', reason: 'Tool crashed' });
    expect(starts).toHaveLength(1);
  });

  it('a session with nothing recorded still gets the note, then the message', () => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'chat',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'idle',
    } as never) as Run;
    const block = resumeBlock({ repos: mdb.repos }, run, 'the provider lost its conversation');
    expect(block).toContain(RESUME_BLOCK_HEAD);
    expect(block).toContain('Nothing of it was recorded beyond this note');
  });
});
