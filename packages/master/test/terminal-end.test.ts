// VM-2479: the master hears of every end of a workspace terminal, once: it merges the pushed branch and revokes the
// terminal's git tokens only then (SPEC 14.1), whoever ended it and whatever crosses the node's commit and push.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { TERMINAL_MISSING_MS } from '../src/terminals/service.js';
import { memoryDb } from './db.js';
import { BRANCH, TERM, terminalWorld, tick } from './terminal-world.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const pushed = [{ repo: 'workspace', branch: BRANCH, commits: 2 }];
const once = [{ id: TERM, pushed }];
const workspace = { kind: 'workspace', project: 'shop' } as const;
const noClient = { data: () => undefined, end: () => undefined } as never;

/** An open terminal whose push ends with `finishPush`. */
async function gated() {
  let finish = () => undefined as void;
  const w = terminalWorld(db, () => new Promise((r) => (finish = () => r({ pushed, errors: [] }))));
  await w.service.open(workspace, 'owner');
  return { ...w, finishPush: () => finish() };
}
const closedEvents = (w: Pick<ReturnType<typeof terminalWorld>, 'events'>) =>
  w.events.filter((e) => e.type === 'terminal.closed');

describe('a list while the node commits and pushes a closed terminal', () => {
  it('keeps its push token and its merge', async () => {
    const w = await gated();
    const closed = w.service.close(TERM, 'owner');
    await tick();
    await w.service.list(); // the sweep, or the Workbench's terminal list
    expect(w.revoked).toEqual([]);
    w.finishPush();
    await closed;
    expect(w.merged).toEqual(once);
    expect(w.revoked).toHaveLength(1);
  });

  it('comes from the Workbench itself: its socket ends first, then the page lists', async () => {
    const w = await gated();
    const listed: Promise<unknown>[] = [];
    w.manager.attach(TERM, { data: () => undefined, end: () => void listed.push(w.service.list()) });
    const closed = w.service.close(TERM, 'owner');
    await tick();
    expect(listed).toHaveLength(1);
    w.finishPush();
    await closed;
    expect(w.merged).toEqual(once);
  });

  it('may bring the result before the close is answered: one merge, one event, in the name of who closed it', async () => {
    const w = await gated();
    let answer = () => undefined as void;
    w.channel.holdClose = new Promise((r) => (answer = () => r()));
    const closed = w.service.close(TERM, 'owner');
    await tick();
    w.finishPush();
    await tick();
    await w.service.list();
    expect(w.merged).toEqual(once);
    answer();
    await closed;
    await w.service.list();
    expect(w.merged).toEqual(once);
    expect(closedEvents(w)).toMatchObject([{ actor: 'owner', data: { pushed } }]);
  });

  it('a second close waits for the first instead of ending the terminal under it', async () => {
    const w = await gated();
    const both = [w.service.close(TERM, 'owner'), w.service.close(TERM, 'owner')];
    await tick();
    expect(w.revoked).toEqual([]);
    w.finishPush();
    await Promise.all(both);
    expect(w.merged).toEqual(once);
    expect(closedEvents(w)).toHaveLength(1);
  });
});

describe('a close the master got no answer to', () => {
  it('is merged when the push ends after the request timed out', async () => {
    const w = await gated();
    let expire = (_: Error) => undefined as void;
    w.channel.closeTimeout = new Promise<never>((_, reject) => (expire = reject));
    const closed = w.service.close(TERM, 'owner');
    await tick();
    expire(new Error('the node did not answer in time'));
    await expect(closed).rejects.toThrow(/did not answer/);
    await w.service.list();
    expect(w.revoked).toEqual([]);
    w.finishPush();
    await tick();
    for (let i = 0; i < 3; i++) await w.service.list();
    expect(w.merged).toEqual(once);
    expect(closedEvents(w)).toMatchObject([{ actor: 'owner' }]);
  });
});

describe('commits made outside the terminal branch (VM-2891)', () => {
  const aside = { repo: 'workspace', branch: `${BRANCH}-salvaged-0123abcd`, commits: 1 };
  const end = async (saved: typeof pushed) => {
    const w = terminalWorld(db, async () => ({ pushed: saved, errors: [] }));
    await w.service.open(workspace, 'owner');
    await w.service.close(TERM, 'owner');
    return { merged: w.merged, event: closedEvents(w)[0] as { summary?: string; data?: object } };
  };

  it('are named in the audit trail; only the terminal branch merges', async () => {
    const { merged, event } = await end([...pushed, aside]);
    expect(merged).toEqual(once);
    expect(event.data).toMatchObject({ pushed: [...pushed, aside], merge: 'auto' });
    expect(event.summary).toContain(
      `${aside.branch} of workspace (1 commit made outside the terminal branch, not merged)`,
    );
  });

  it('alone they start no merge', async () => {
    const { merged, event } = await end([aside]);
    expect(merged).toEqual([]);
    expect(event.data).toMatchObject({ pushed: [aside], merge: 'manual' });
  });
});

describe('a terminal that ended by itself', () => {
  async function exited(kept = false) {
    const w = terminalWorld(db, async () => ({
      pushed,
      errors: kept ? ['lib: refused'] : [],
      ...(kept ? { kept } : {}),
    }));
    await w.service.open(workspace, 'owner');
    w.exitShell();
    await tick();
    const run = db.repos.runs.create({
      project_id: w.project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'succeeded',
    } as never);
    db.repos.runs.update(run.id, { node_id: w.node.id } as never);
    return { ...w, runId: run.id };
  }

  it('is merged whoever asks the node first: a run that ends there, or an attach', async () => {
    const w = await exited();
    await w.service.closeRun(w.runId);
    expect(w.merged).toEqual(once);
    db.close();
    db = memoryDb();
    const v = await exited();
    await expect(v.service.attach(TERM, noClient)).rejects.toThrow(/not found/);
    expect(v.merged).toEqual(once);
  });

  it('is merged once when the answer with its report got lost', async () => {
    const w = await exited();
    w.channel.loseLists = 1;
    await w.service.list();
    expect(w.merged).toEqual([]);
    for (let i = 0; i < 3; i++) await w.service.list();
    expect(w.merged).toEqual(once);
    expect(closedEvents(w)).toMatchObject([{ actor: 'system' }]);
    // Confirmed: the node forgot it.
    expect(w.manager.takeReports([])).toEqual({ ended: [], kept: [] });
  });

  it('tells the owner that work was not saved, also when a run end asks first', async () => {
    const w = await exited(true);
    await w.service.closeRun(w.runId);
    await w.service.list();
    expect(db.repos.inbox.list({ project_id: w.project.id }).map((i) => i.title)).toEqual([
      `Work of terminal ${TERM} not saved yet`,
    ]);
    expect(w.merged).toEqual([]);
  });

  it('an older master gets each report once, and none of the closes it asked for', async () => {
    const w = await exited();
    w.channel.old = true;
    await w.service.list();
    await w.service.list();
    expect(w.merged).toEqual(once);
    db.close();
    db = memoryDb();
    const v = await gated();
    v.channel.old = true;
    const closed = v.service.close(TERM, 'owner');
    await tick();
    v.finishPush();
    await closed;
    expect(v.manager.takeReports()).toEqual({ ended: [], kept: [] });
    expect(v.merged).toEqual(once);
  });
});

describe('a terminal opened before the master restarted', () => {
  async function restarted() {
    const w = terminalWorld(db, async () => ({ pushed, errors: [] }));
    await w.service.open(workspace, 'owner');
    const service = w.restartMaster();
    await service.list(); // the node reconnected; its terminal is listed as before
    return { ...w, service };
  }

  it('is merged and loses its git tokens when the owner closes it', async () => {
    const w = await restarted();
    await w.service.close(TERM, 'owner');
    expect(w.merged).toEqual(once);
    expect(w.revoked).toHaveLength(1);
  });

  it('is merged and loses its git tokens when its shell exits', async () => {
    const w = await restarted();
    w.exitShell();
    await tick();
    await w.service.list();
    expect(w.merged).toEqual(once);
    expect(w.revoked).toHaveLength(1);
  });

  it('counts for max_runs_per_mode.terminal', async () => {
    const w = await restarted();
    db.repos.nodes.update(w.node.id, { settings: { 'max_runs_per_mode.terminal': 1 } } as never);
    await expect(w.service.open(workspace, 'owner')).rejects.toThrow(/terminal limit/);
  });
});

it('a terminal missing for long loses its tokens; a report that still comes is merged', async () => {
  const w = await gated();
  w.exitShell();
  await tick();
  await w.service.list();
  w.clock.now += TERMINAL_MISSING_MS - 1;
  await w.service.list();
  expect(w.revoked).toEqual([]);
  w.clock.now += 1;
  await w.service.list();
  expect(w.revoked).toHaveLength(1);
  w.finishPush();
  await tick();
  await w.service.list();
  expect(w.merged).toEqual(once);
});
