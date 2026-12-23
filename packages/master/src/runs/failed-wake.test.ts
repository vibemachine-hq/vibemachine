// VM-2477: a wake-up that fails on the node before the agent starts (Docker restarting, a folder not mounted) leaves the
// session asleep: what it was woken with waits again and wakes it later, without a tight loop; a work run kept on a usage
// limit keeps its 36 h, its account and its reason, and is tried again 5 min later (SPEC §6.4, §10).
import type { Account, Project, Run } from '@vibem/shared';
import { Redactor } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { NodeRunDispatcher } from './dispatch.js';
import { LIMIT_KEEP_MAX_MS, LIMIT_RESUME_RETRY_MS, LimitedSessions } from './limit-resume.js';
import { RunService } from './service.js';

const MIN = 60_000;
const START = Date.parse('2026-12-23T10:00:00Z');
const DOWN = 'connect ECONNREFUSED /var/run/docker.sock';

let mdb: MasterDatabase;
let project: Project;
let nodeId: string;
let now: number;
let runs: RunService;
let dispatcher: NodeRunDispatcher;
let sent: { prompt: string; account?: { id: string } | null; resume_from_account?: { id: string } }[];
/** Called while the node's answer to `run.start` is on its way. */
let onStart: () => void;

beforeEach(() => {
  mdb = memoryDb();
  now = START;
  sent = [];
  onStart = () => undefined;
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  runs = new RunService({ db: mdb, repos: mdb.repos, events, now: () => now });
  dispatcher = new NodeRunDispatcher({
    repos: mdb.repos,
    nodes: {
      startRun: (_node, run) => {
        sent.push(run as never);
        onStart();
        return Promise.resolve();
      },
      stopRun: () => Promise.resolve(true),
    },
    runs,
    tokens: new TokenService({ repos: mdb.repos }),
    events,
    redactor: new Redactor(),
    now: () => now,
  });
  runs.setDispatcher(dispatcher);
});
afterEach(() => mdb.close());

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const session = (extra: object = {}): Run => {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'chat',
    provider: 'claude',
    model: 'claude-opus-5-6',
    effort: 'medium',
    status: 'idle',
    node_id: nodeId,
    ...extra,
  } as never) as Run;
  return mdb.repos.runs.update(run.id, { session_ref: 'S1' } as never) as Run;
};
const get = (id: string) => mdb.repos.runs.get(id) as Run;
const exit = (id: string, extra: object) =>
  dispatcher.onExit(nodeId, {
    type: 'run.exit',
    run_id: id,
    outcome: 'idle',
    reason: DOWN,
    exit_code: null,
    oom: false,
    killed: false,
    at: new Date(now).toISOString(),
    ...extra,
  } as never);
const failWake = (id: string) => exit(id, { resume_failed: true });
const states = (id: string) => runs.inputs(get(id)).items.map((i) => [i.text, i.state]);
const types = (id: string) => mdb.repos.events.list({ run_id: id, limit: 100 }).map((e) => e.type);

describe('a chat whose wake-up fails on the node', () => {
  it('stays asleep and its message waits again; it wakes after 5, then 10 min, not at once', async () => {
    const { id } = session();
    await runs.input(get(id), 'go on', 'owner');
    expect(states(id)).toEqual([['go on', 'delivered']]);
    failWake(id);
    await settle();
    expect(get(id)).toMatchObject({ status: 'idle', ended_at: null });
    expect(get(id).reason).toContain(DOWN);
    expect(get(id).reason).toContain('10:05 UTC');
    expect(states(id)).toEqual([['go on', 'queued']]);
    expect(runs.isBusy(id)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(types(id)).toContain('run.wake_failed');
    expect(types(id)).toContain('run.input.requeued');
    // It did not go to sleep again: its 14 days count from the last time it was awake.
    expect(types(id)).not.toContain('run.idle');

    now = START + 4 * MIN;
    await runs.retryWakes();
    expect(sent).toHaveLength(1);
    now = START + 5 * MIN;
    await runs.retryWakes();
    expect(sent.map((s) => s.prompt)).toEqual(['go on', 'go on']);
    expect(states(id)).toEqual([['go on', 'delivered']]);
    failWake(id);
    now += 9 * MIN;
    await runs.retryWakes();
    expect(sent).toHaveLength(2);
    now += MIN;
    await runs.retryWakes();
    expect(sent).toHaveLength(3);
    // The agent works: nothing waits, nothing is woken again.
    runs.onRunEvents(id, [{ kind: 'text' }, { kind: 'result', ok: true }]);
    exit(id, { reason: 'idle for 30 min' });
    now += 120 * MIN;
    await runs.retryWakes();
    expect(sent).toHaveLength(3);
    expect(states(id)).toEqual([['go on', 'delivered']]);
  });

  it('the next message wakes it at once, after the ones that wait', async () => {
    const { id } = session();
    await runs.input(get(id), 'first', 'owner');
    await runs.input(get(id), 'second', 'owner');
    failWake(id);
    await settle();
    expect(sent).toHaveLength(1);
    expect(states(id)).toEqual([
      ['first', 'queued'],
      ['second', 'queued'],
    ]);
    await runs.input(get(id), 'third', 'owner');
    expect(sent).toHaveLength(2);
    const at = ['first', 'second', 'third'].map((t) => sent[1]!.prompt.indexOf(t));
    expect(at[0]).toBeGreaterThanOrEqual(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(states(id).map((s) => s[1])).toEqual(['delivered', 'delivered', 'delivered']);
  });

  it('a failure reported before the start was answered queues the message once', async () => {
    const { id } = session();
    onStart = () => failWake(id);
    await runs.input(get(id), 'go on', 'owner');
    expect(states(id)).toEqual([['go on', 'queued']]);
    expect(runs.isBusy(id)).toBe(false);
    now += 5 * MIN;
    await runs.retryWakes();
    expect(states(id)).toEqual([['go on', 'queued']]);
    onStart = () => undefined;
    now += 10 * MIN;
    await runs.retryWakes();
    expect(states(id)).toEqual([['go on', 'delivered']]);
  });

  it('a node that refuses the retry is asked again later, not on every look', async () => {
    const { id } = session();
    await runs.input(get(id), 'go on', 'owner');
    failWake(id);
    onStart = () => {
      throw new Error('node pi is not connected');
    };
    now += 5 * MIN;
    await runs.retryWakes();
    await runs.retryWakes();
    expect(sent).toHaveLength(2);
    expect(states(id)).toEqual([['go on', 'queued']]);
    now += 10 * MIN;
    await runs.retryWakes();
    expect(sent).toHaveLength(3);
  });

  it('a node restart while it wakes up puts the message back and wakes it again', async () => {
    const { id } = session();
    await runs.input(get(id), 'go on', 'owner');
    expect(get(id).status).toBe('starting');
    dispatcher.onNodeSessions(nodeId, []);
    await settle();
    expect(sent.map((s) => s.prompt)).toEqual(['go on', 'go on']);
    expect(get(id).status).toBe('starting');
  });

  it("a controller's turn record goes with the message", async () => {
    const { id } = session({ mode: 'controller' });
    await runs.input(get(id), 'go on', 'owner');
    expect(mdb.repos.controllerTurnInputs.list(id)).toHaveLength(1);
    failWake(id);
    expect(mdb.repos.controllerTurnInputs.list(id)).toEqual([]);
    expect(states(id)).toEqual([['go on', 'queued']]);
  });
});

describe('a run kept on a usage limit whose wake-up fails on the node', () => {
  const REASON =
    'usage limit (five_hour) — the session is kept and resumes after the reset or on another claude account';
  const KEPT = new Date(START - 60 * MIN).toISOString();
  const account = (name: string) =>
    mdb.repos.accounts.create({ provider: 'claude', name, kind: 'subscription', nodes: [nodeId] } as never) as Account;
  const kept = (accountId: string, at = KEPT) => {
    const { id } = session({ mode: 'dev', account_id: accountId, stamps: { limit_kept_at: at } });
    return mdb.repos.runs.update(id, { reason: REASON }) as Run;
  };
  const failKept = (id: string) => exit(id, { outcome: 'limited', session_kept: true, resume_failed: true });
  const limited = (to: Account, expired: string[] = []) =>
    new LimitedSessions({
      idle: () => mdb.repos.runs.list({ status: 'idle' }) as Run[],
      account: (id) => mdb.repos.accounts.get(id),
      usable: (a) => a.id === to.id,
      another: () => to,
      connected: () => true,
      resume: async (run, message, moveTo) => {
        await runs.resumeLimited(run, message, 'system', moveTo);
      },
      expire: async (run, why) => {
        expired.push(why);
        await runs.endLimitKept(run, why, 'system');
      },
      now: () => now,
    });

  it('gets its account and reason back, its 36 h go on, and is tried again after 5 min from the same account', async () => {
    const a = account('claude-a');
    const b = account('claude-b');
    const { id } = kept(a.id);
    const sessions = limited(b);
    expect(await sessions.tick()).toEqual([id]);
    expect(get(id)).toMatchObject({ status: 'starting', account_id: b.id });
    failKept(id);
    expect(get(id)).toMatchObject({ status: 'idle', account_id: a.id, reason: REASON });
    expect(get(id).stamps.limit_kept_at).toBe(KEPT);

    now += LIMIT_RESUME_RETRY_MS - 1000;
    expect(await sessions.tick()).toEqual([]);
    expect(sessions.due()).toEqual([]);
    now += 1000;
    // Also after a master restart.
    expect(await limited(b).tick()).toEqual([id]);
    expect(sent.map((s) => s.resume_from_account?.id)).toEqual([a.id, a.id]);
  });

  it('ends after 36 h when its wake-ups keep failing', async () => {
    const a = account('claude-a');
    const keptAt = START - LIMIT_KEEP_MAX_MS + 20 * MIN;
    const { id } = kept(a.id, new Date(keptAt).toISOString());
    const expired: string[] = [];
    const sessions = limited(a, expired);
    for (let i = 0; i < 20 && !expired.length; i++) {
      if ((await sessions.tick()).length) failKept(id);
      if (!expired.length) now += LIMIT_RESUME_RETRY_MS;
    }
    expect(expired).toEqual([expect.stringContaining('could not be resumed within 36 h')]);
    expect(get(id).status).toBe('limited');
    expect(now).toBeGreaterThanOrEqual(keptAt + LIMIT_KEEP_MAX_MS);
    expect(now).toBeLessThanOrEqual(keptAt + LIMIT_KEEP_MAX_MS + LIMIT_RESUME_RETRY_MS);
  });

  it('a node restart while it wakes up leaves it asleep, not lost', async () => {
    const a = account('claude-a');
    const { id } = kept(a.id);
    await limited(a).tick();
    dispatcher.onNodeSessions(nodeId, []);
    expect(get(id)).toMatchObject({ status: 'idle', account_id: a.id, reason: REASON });
  });
});
