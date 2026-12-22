// Setup failure hold (task VM-49): two identical setup failures in a row hold the loop with one inbox item; the
// owner's answer, a project resume or a run that gets past setup ends it; different errors or started runs do not.
import type { InboxCreate, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { InboxService } from '../inbox/index.js';
import { TaskService } from '../tasks/index.js';
import { isSetupFailure, SetupHoldMonitor, setupErrorKey, setupFixHint } from './setup-hold.js';

let mdb: MasterDatabase;
let events: EventBus;
let inbox: InboxService;
let monitor: SetupHoldMonitor;
let project: Project;

const TRANSPORT = 'workspace: remote transport file is not allowed on this node';

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tasks = new TaskService({ db: mdb, events });
  inbox = new InboxService({ db: mdb, tasks, events });
  project = mdb.repos.projects.create({ slug: 'loop', name: 'Loop' });
  monitor = new SetupHoldMonitor({
    repos: mdb.repos,
    events,
    createItem: (input: InboxCreate) => inbox.create(input, null, { kind: 'controller', actor: 'system' }),
  });
});
afterEach(() => mdb.close());

/** A dev run that failed with `reason`; `started` = it got past setup first. */
function endRun(reason: string, opts: { started?: boolean; status?: Run['status'] } = {}): { run: Run; held: boolean } {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;
  if (opts.started) mdb.repos.runs.update(run.id, { status: 'running', started_at: run.created_at } as never);
  const ended = mdb.repos.runs.update(run.id, {
    status: opts.status ?? 'failed',
    reason,
    ended_at: new Date().toISOString(),
  } as never) as Run;
  return { run: ended, held: monitor.check(ended).held };
}

const items = () => mdb.repos.inbox.list({ project_id: project.id }).filter((i) => i.type === 'blocked');

describe('SetupHoldMonitor (task VM-49)', () => {
  it('the same setup error twice holds the loop with one inbox item carrying the error and a fix hint', () => {
    const first = endRun(TRANSPORT);
    expect(first.held).toBe(false);
    expect(monitor.heldBy(project)).toBeNull();
    const second = endRun(TRANSPORT);
    expect(second.held).toBe(true);
    expect(monitor.heldBy(project)).toMatchObject({ reason: TRANSPORT });
    const [item] = items();
    expect(item).toMatchObject({ title: 'Loop: runs fail before the agent starts', status: 'open', blocking: false });
    expect(item!.context).toContain(TRANSPORT);
    expect(item!.context).toContain('vibem repo set');
    expect(item!.context).toContain(first.run.id);
    expect(mdb.repos.events.list({ type: 'project.setup_held' })[0]?.data).toMatchObject({
      item_id: item!.id,
      runs: [second.run.id, first.run.id],
    });
    // Further failures (manual runs) while held: covered by the hold (no stall check, VM-1806), no second item.
    expect(endRun(TRANSPORT).held).toBe(true);
    expect(items()).toHaveLength(1);
  });

  it('the owner ends the hold by answering (not "wait"), resolving or resuming the project; counting restarts', () => {
    endRun(TRANSPORT);
    endRun(TRANSPORT);
    const [item] = items();
    inbox.answer(item!, { option: 'wait' }, { kind: 'owner', actor: 'owner' });
    expect(monitor.heldBy(project)).not.toBeNull();
    inbox.resolve(mdb.repos.inbox.get(item!.id)!, { kind: 'owner', actor: 'owner' });
    expect(monitor.heldBy(project)).toBeNull();
    // One more failure after the hold is not enough; the second holds again with a new item.
    expect(endRun(TRANSPORT).held).toBe(false);
    expect(endRun(TRANSPORT).held).toBe(true);
    expect(items()).toHaveLength(2);
    const second = items().find((i) => i.status === 'open')!;
    inbox.answer(second, { option: 'resume' }, { kind: 'owner', actor: 'owner' });
    expect(monitor.heldBy(project)).toBeNull();
    endRun(TRANSPORT);
    endRun(TRANSPORT);
    expect(monitor.heldBy(project)).not.toBeNull();
    // Pause → resume of the project ends it too.
    events.publish({ type: 'project.resumed', actor: 'owner', project_id: project.id, summary: 'resumed', data: {} });
    expect(monitor.heldBy(project)).toBeNull();
  });

  it('a run that gets past setup (fixed, started by hand) ends the hold', () => {
    endRun(TRANSPORT);
    endRun(TRANSPORT);
    expect(monitor.heldBy(project)).not.toBeNull();
    endRun('agent exited 1', { started: true });
    expect(monitor.heldBy(project)).toBeNull();
  });

  it('different errors, started runs and other outcomes do not hold', () => {
    endRun(TRANSPORT);
    expect(endRun('image: pull failed').held).toBe(false);
    expect(endRun('agent exited 1', { started: true }).held).toBe(false);
    expect(endRun(TRANSPORT).held).toBe(false);
    expect(endRun('stopped by owner', { status: 'stopped' }).held).toBe(false);
    expect(endRun(TRANSPORT).held).toBe(false);
    expect(items()).toHaveLength(0);
  });

  it('errors that differ only in ids, numbers and temp paths are the same error', () => {
    expect(setupErrorKey('dispatch failed: run 01M8KR46GPV7VTG5D1MXA81T9F on node n2 timed out after 30 s')).toBe(
      setupErrorKey('dispatch failed: run 01M8KR19VPQWAQAP6Q4M86HS9F on node n7 timed out after 31 s'),
    );
    expect(setupErrorKey('clone into /tmp/vibem-a1/x failed')).toBe(setupErrorKey('clone into /tmp/vibem-b2/y failed'));
    expect(setupErrorKey(TRANSPORT)).not.toBe(setupErrorKey('image: pull failed'));
    expect(setupFixHint(TRANSPORT)).toMatch(/repo remotes/);
    for (const missing of [
      'session directory incomplete: a mounted directory does not exist on the node: /data/node-prod/sessions/x/meta',
      'POST /containers/create: invalid mount config for type "bind": bind source path does not exist: /data/node-prod/sessions/x/meta',
    ]) {
      expect(setupFixHint(missing)).toMatch(/start a fresh session/);
      expect(setupFixHint(missing)).not.toMatch(/suitable node/);
    }
    expect(setupFixHint('no account available for claude')).toMatch(/accounts/);
    expect(isSetupFailure({ mode: 'chat', status: 'failed', started_at: null })).toBe(false);
    expect(isSetupFailure({ mode: 'merge', status: 'failed', started_at: null })).toBe(true);
  });
});
