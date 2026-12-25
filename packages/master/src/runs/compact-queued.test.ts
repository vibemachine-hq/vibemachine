/**
 * VM-2352 (bug hunt VM-2222): `/compact` waiting with other messages goes in as an input of its own. Claude Code takes
 * everything after `/compact` as instructions for the summary, so joined with a message (VM-1416) the message was never
 * answered, and behind one the command was plain text.
 */
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { RunService, type RunDispatcher } from './service.js';

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
let node: Node;
let sent: [kind: string, text: string][];
/** The next resume fails with this. */
let failResume: Error | null;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_A', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_A' }, 'owner');
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never) as Node;
  mdb.repos.nodes.recordHeartbeat(node.id, { runtimes: ['docker'] });
  mdb.repos.nodes.update(node.id, { status: 'ready' });
  sent = [];
  failResume = null;
  svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events });
  svc.setDispatcher({
    start: (_r: Run, o?: { message?: string }) => {
      sent.push(['start', o?.message ?? '']);
      return Promise.resolve();
    },
    stop: () => Promise.resolve(true),
    input: (_r: Run, text: string) => {
      sent.push(['input', text]);
      return Promise.resolve();
    },
    resume: (_r: Run, text: string) => {
      const err = failResume;
      failResume = null;
      if (err) return Promise.reject(err);
      sent.push(['resume', text]);
      return Promise.resolve();
    },
  } as unknown as RunDispatcher);
});
afterEach(() => {
  svc.stopPendingDelivery();
  mdb.close();
});

function session(status: 'running' | 'idle', provider = 'claude', mode = 'chat'): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider,
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    status,
    node_id: node.id,
  } as never) as Run;
  mdb.repos.runs.update(run.id, { session_ref: 'S1' } as never);
  if (status === 'running') svc.onRunEvents(run.id, [{ kind: 'text' }]); // a turn runs
  return run.id;
}
const get = (id: string) => mdb.repos.runs.get(id) as Run;
const say = (id: string, text: string) => svc.input(get(id), text, 'owner');
const flush = () => new Promise((r) => setImmediate(r));
async function turnEnds(id: string) {
  svc.onRunEvents(id, [{ kind: 'text' }, { kind: 'result', ok: true }]);
  await flush();
}
const states = (id: string) => svc.inputs(get(id)).items.map((i) => [i.text, i.state]);

describe('/compact queued in a running session', () => {
  it('alone it goes in after the turn', async () => {
    const id = session('running');
    await svc.compact(get(id), 'owner');
    expect(sent).toEqual([]);
    await turnEnds(id);
    expect(sent).toEqual([['input', '/compact']]);
  });

  it('a message after it waits for the end of the compaction', async () => {
    const id = session('running');
    await svc.compact(get(id), 'owner', 'keep the plan');
    await say(id, 'then deploy it to staging');
    await turnEnds(id);
    expect(sent).toEqual([['input', '/compact keep the plan']]);
    expect(states(id)).toEqual([
      ['/compact keep the plan', 'delivered'],
      ['then deploy it to staging', 'queued'],
    ]);
    svc.onRunEvents(id, [{ kind: 'compacting' }, { kind: 'result', ok: true }]);
    await flush();
    expect(sent.slice(1)).toEqual([['input', 'then deploy it to staging']]);
  });

  it('messages before it go in first, those after it together, each at the end of a turn', async () => {
    const id = session('running');
    for (const text of ['a', 'b']) await say(id, text);
    await svc.compact(get(id), 'owner');
    for (const text of ['c', '/compacting is slow']) await say(id, text);
    for (let i = 0; i < 4; i++) await turnEnds(id);
    expect(sent.map(([, text]) => text)).toEqual(['a\n\n---\n\nb', '/compact', 'c\n\n---\n\n/compacting is slow']);
    // Only what went in together is one group in the chat (VM-1416).
    const [a, b, compact, c, d] = svc.inputs(get(id)).items;
    expect([a!.group, b!.group, compact!.group, c!.group, d!.group]).toEqual([a!.id, a!.id, undefined, c!.id, c!.id]);
  });
});

describe('/compact queued for a session that goes idle', () => {
  it('resumes it with the command, the message follows after the compaction', async () => {
    const id = session('running');
    await svc.compact(get(id), 'owner');
    await say(id, 'then deploy');
    svc.idle(get(id), 'idle', 'node:pi');
    await flush();
    expect(sent).toEqual([['resume', '/compact']]);
    mdb.repos.runs.update(id, { status: 'running' });
    await turnEnds(id);
    expect(sent.slice(1)).toEqual([['input', 'then deploy']]);
  });

  it('pressed while messages of a failed resume wait: they go in first', async () => {
    const id = session('running');
    await say(id, 'deploy');
    failResume = new Error('node pi is not connected');
    svc.idle(get(id), 'idle', 'node:pi');
    await vi.waitFor(() => expect(get(id).status).toBe('idle'));
    await flush();
    expect(states(id)).toEqual([['deploy', 'queued']]);
    await svc.compact(get(id), 'owner');
    await flush();
    expect(sent).toEqual([['resume', 'deploy']]);
    mdb.repos.runs.update(id, { status: 'running' });
    await turnEnds(id);
    expect(sent.slice(1)).toEqual([['input', '/compact']]);
    expect(states(id)).toEqual([
      ['deploy', 'delivered'],
      ['/compact', 'delivered'],
    ]);
  });

  it('a Codex session knows no such command: its messages stay together', async () => {
    const id = session('running', 'codex');
    for (const text of ['/compact', 'deploy']) await say(id, text);
    svc.idle(get(id), 'idle', 'node:pi');
    await flush();
    expect(sent).toEqual([['resume', '/compact\n\n---\n\ndeploy']]);
  });
});

describe('/compact and a fresh session', () => {
  async function lost(id: string) {
    svc.onRunEvents(id, [{ kind: 'error', reason: 'resume_not_found' }]);
    svc.end(get(id), 'failed', 'No conversation found', 'node:pi');
    await vi.waitFor(() => expect(sent.some(([kind]) => kind === 'start')).toBe(true));
    return sent.find(([kind]) => kind === 'start')![1];
  }

  it('resumed with it and lost: the fresh session gets the message without the command', async () => {
    const id = session('idle');
    await svc.compact(get(id), 'owner');
    await say(id, 'then deploy');
    const opening = await lost(id);
    expect(opening).toContain('then deploy');
    expect(opening).not.toContain('/compact');
  });

  it('held behind a message and lost: dropped, and the chat says so', async () => {
    const id = session('idle');
    await say(id, 'deploy');
    await svc.compact(get(id), 'owner');
    await say(id, 'and tag it');
    const opening = await lost(id);
    expect(opening).toContain('deploy\n\n---\n\nand tag it');
    expect(opening).not.toContain('/compact');
    expect(svc.inputs(get(id)).items).toContainEqual(
      expect.objectContaining({ text: '/compact', state: 'dropped', drop_reason: expect.stringContaining('compact') }),
    );
  });

  it('a usage limit holds the waiting messages, not the command', async () => {
    const id = session('running', 'claude', 'controller');
    await svc.compact(get(id), 'owner');
    await say(id, 'then deploy');
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    for (const a of mdb.repos.accounts.list()) {
      mdb.repos.runs.update(id, { account_id: a.id } as never);
      mdb.repos.accounts.update(a.id, { state: 'limited', limited_until: reset } as never);
    }
    svc.onRunEvents(id, [{ kind: 'limit', message: 'limit', resetAt: reset }]);
    await vi.waitFor(() => expect(svc.controllerPending(project).items.map((m) => m.text)).toEqual(['then deploy']));
  });
});
