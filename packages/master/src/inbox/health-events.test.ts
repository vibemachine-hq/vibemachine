// Event-driven health items (task VM-165): a node going offline raises its health item at once, by code — no run,
// controller or provider involved — under the self-test's key; coming back resolves it.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { crashLoopKey, HealthEvents, jobLoopKey, limitWaitKey, nodeOfflineKey, oomKey } from './health-events.js';

let db: MasterDatabase;
let events: EventBus;
beforeEach(() => {
  db = memoryDb();
  events = new EventBus({ repos: db.repos, transaction: db.transaction });
});
afterEach(() => db.close());

const status = (s: string) => ({ type: 'node.status', data: { node_id: 'N1', name: 'pi5', status: s } });

describe('HealthEvents (task VM-165)', () => {
  it('node offline: one urgent item at once; back: resolved; nothing else is started', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    const item = h.onEvent(status('unreachable'));
    expect(item).toMatchObject({
      type: 'health',
      urgency: 'urgent',
      title: 'Node pi5 is offline',
      dedup_key: nodeOfflineKey('N1'),
      node_id: 'N1',
      created_by: 'system',
    });
    expect(h.onEvent(status('unreachable'))!.id).toBe(item!.id); // no duplicate
    expect(db.repos.inbox.list({ status: 'open' })).toHaveLength(1);
    const done = h.onEvent(status('ready'));
    expect(done).toMatchObject({ id: item!.id, status: 'resolved' });
    expect(done!.context).toMatch(/Recovered after .*: pi5 is back\./);
    expect(db.repos.runs.list()).toEqual([]);
    expect(db.repos.events.list({ type: 'inbox.created' })).toHaveLength(1);
  });

  it('ignores other events and other statuses without an open item', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    expect(h.onEvent({ type: 'run.ended', data: {} })).toBeNull();
    expect(h.onEvent(status('ready'))).toBeNull();
    expect(db.repos.inbox.list()).toEqual([]);
  });
});

describe('HealthEvents: crash loops, OOM kills, limit waits (task VM-167)', () => {
  let projectId: string;
  beforeEach(() => {
    projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  });

  /** A work run of the project that ended now with `status` / `reason`, and its `run.ended` event. */
  const ended = (status: string, reason = 'x', extra: { mode?: string; provider?: string; project?: string } = {}) => {
    const run = db.repos.runs.create({
      project_id: extra.project ?? projectId,
      mode: extra.mode ?? 'dev',
      provider: extra.provider ?? 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    const done = db.repos.runs.update(run.id, { status, reason, ended_at: new Date().toISOString() } as never);
    return { type: 'run.ended', data: { run: done, reason } };
  };
  const open = () => db.repos.inbox.list({ status: 'open', type: 'health' });

  it('three failed work runs in a row raise one crash-loop item; a success resolves it; no run is started', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    expect(h.onEvent(ended('failed', 'boom 1'))).toBeNull();
    expect(h.onEvent(ended('failed', 'boom 2', { mode: 'chat' }))).toBeNull(); // chats do not count
    expect(h.onEvent(ended('failed', 'boom 3'))).toBeNull();
    const item = h.onEvent(ended('failed', 'boom 4'));
    expect(item).toMatchObject({
      type: 'health',
      title: 'Runs of Shop keep failing',
      dedup_key: crashLoopKey(projectId),
      project_id: projectId,
      created_by: 'system',
    });
    expect(item!.context).toContain('boom 4');
    expect(h.onEvent(ended('failed', 'boom 5'))!.id).toBe(item!.id); // no duplicate
    const done = h.onEvent(ended('succeeded'));
    expect(done).toMatchObject({ id: item!.id, status: 'resolved' });
    expect(open()).toEqual([]);
    // Only the runs this test ended exist: nothing was started for the item.
    expect(db.repos.runs.list().every((r) => r.ended_at)).toBe(true);
  });

  it('a success in between breaks the streak', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    h.onEvent(ended('failed'));
    h.onEvent(ended('failed'));
    h.onEvent(ended('succeeded'));
    expect(h.onEvent(ended('failed'))).toBeNull();
    expect(open()).toEqual([]);
  });

  it('an OOM kill raises an item at once with the memory fix; a success resolves it', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    const item = h.onEvent(ended('failed', 'oom: the run exceeded its memory limit'));
    expect(item).toMatchObject({ dedup_key: oomKey(projectId), urgency: 'normal' });
    expect(item!.title).toBe('Shop: a run was killed for using too much memory');
    expect(item!.context).toContain('vibem config set -p shop resources.limits.memory_mb');
    expect(h.onEvent(ended('succeeded'))).toMatchObject({ id: item!.id, status: 'resolved' });
  });

  it('a limited run raises a low-urgency wait item unless a limit question is open; a run of that provider resolves it', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    const item = h.onEvent(ended('limited', 'usage limit'));
    expect(item).toMatchObject({ dedup_key: limitWaitKey('claude'), urgency: 'low', project_id: null });
    expect(item!.title).toBe('Runs wait for claude usage limits');
    expect(item!.context).toContain('- Shop: until the reset');
    // Another provider's run does not end the wait; a claude run that got through does.
    h.onEvent(ended('failed', 'x', { provider: 'codex' }));
    expect(db.repos.inbox.get(item!.id)?.status).toBe('open');
    h.onEvent(ended('failed', 'x'));
    expect(db.repos.inbox.get(item!.id)?.status).toBe('resolved');
    // Policy `ask` already put a `limit` question in the inbox: no second item.
    db.repos.inbox.create({
      project_id: projectId,
      type: 'limit',
      title: 'claude accounts are limited',
      context: '<!-- vibem-limit:claude:2026-12-01T00:00:00.000Z -->',
      created_by: 'system',
    });
    expect(h.onEvent(ended('limited', 'usage limit'))).toBeNull();
  });

  it('a short throttle raises no wait item; a throttle of hours does (VM-2334)', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    const throttle = 'API Error: Server is temporarily limiting requests (not your usage limit)';
    expect(h.onEvent(ended('limited', throttle))).toBeNull();
    expect(open()).toEqual([]);
    const daily = 'Rate limit reached for gpt-5.1 on requests per day (RPD). Please try again in 2h24m0s.';
    expect(h.onEvent(ended('limited', daily, { provider: 'codex' }))).toMatchObject({ urgency: 'low' });
  });

  it('one wait item per provider and episode: projects join and leave it, the last one out resolves it (VM-1672)', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    const blog = db.repos.projects.create({ slug: 'blog', name: 'Blog' }).id;
    const item = h.onEvent(ended('limited', 'usage limit'))!;
    expect(h.onEvent(ended('limited', 'usage limit'))!.id).toBe(item.id); // the same project again: unchanged
    const joined = h.onEvent(ended('limited', 'usage limit', { project: blog }))!;
    expect(joined.id).toBe(item.id);
    expect(joined.context).toMatch(/- Shop: .*\n- Blog: /);
    expect(open()).toHaveLength(1);
    expect(db.repos.events.list({ type: 'inbox.created' })).toHaveLength(1);
    // Shop got through: it leaves the list, the item stays open for Blog.
    h.onEvent(ended('succeeded'));
    const left = db.repos.inbox.get(item.id)!;
    expect(left.status).toBe('open');
    expect(left.context).not.toContain('- Shop:');
    expect(left.context).toContain('latest: Shop got through');
    // A codex run of Blog changes nothing; Blog's claude run that got through resolves it.
    h.onEvent(ended('failed', 'x', { provider: 'codex', project: blog }));
    expect(db.repos.inbox.get(item.id)!.status).toBe('open');
    h.onEvent(ended('failed', 'x', { project: blog }));
    expect(db.repos.inbox.get(item.id)!.status).toBe('resolved');
  });

  it('an item still open under the per-project key of before VM-1672 is resolved by the next good run', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    const old = db.repos.inbox.create({
      project_id: projectId,
      type: 'health',
      title: 'Runs of Shop wait for claude usage limits',
      context: 'old',
      dedup_key: `limit-wait:${projectId}:claude`,
      created_by: 'system',
    });
    expect(h.onEvent(ended('succeeded'))).toMatchObject({ id: old.id, status: 'resolved' });
  });

  it('three failed jobs of one kind in a row raise one item; a success of that kind resolves it', () => {
    const h = new HealthEvents({ repos: db.repos, events });
    const job = (status: string, kind = 'backup', id = 'J1') => ({
      type: 'job.finished',
      data: { job: { id, kind, status, project_id: null, node_id: null, error: 'exit 1' } },
    });
    expect(h.onEvent(job('failed'))).toBeNull();
    expect(h.onEvent(job('failed', 'tool_update'))).toBeNull(); // another kind
    expect(h.onEvent(job('failed'))).toBeNull();
    expect(h.onEvent(job('cancelled'))).toBeNull(); // neither breaks nor counts
    const item = h.onEvent(job('failed', 'backup', 'J3'));
    expect(item).toMatchObject({
      dedup_key: jobLoopKey('backup', null),
      title: 'backup jobs keep failing',
    });
    expect(item!.context).toContain('vibem job show J3');
    expect(h.onEvent(job('succeeded'))).toMatchObject({ id: item!.id, status: 'resolved' });
  });
});
