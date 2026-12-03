// Danger mode A3 (task VM-473): while `controllers.danger_mode` is on, the global controller's session runs on the
// host runtime of the mode's node (default: the master's own node) with full machine access; when the mode starts or
// ends, a session with the wrong rights ends at once and the next message starts one with the right ones.
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { RunService, type RunDispatcher } from './service.js';

let mdb: MasterDatabase;
let svc: RunService;
let global: Project;
let shop: Project;
let nowMs: number;
let stopped: string[];

const HOST_OK = { 'runtime.allow_full_access': true };
const node = (name: string, settings: Record<string, unknown> = {}): Node => {
  const n = mdb.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
  mdb.repos.nodes.recordHeartbeat(n.id, { runtimes: ['docker', 'host'] });
  return mdb.repos.nodes.update(n.id, { status: 'ready', settings } as never)!;
};
const until = (minutes: number) => new Date(nowMs + minutes * 60_000).toISOString();
const danger = (on: boolean, nodeId: string | null = null) =>
  mdb.repos.config.put({
    controllers: { danger_mode: on, danger_mode_until: on ? until(60) : null, danger_mode_node: on ? nodeId : null },
  } as never);

beforeEach(() => {
  nowMs = Date.parse('2026-12-03T12:00:00.000Z');
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create(
    { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
    'owner',
  );
  global = mdb.repos.projects.create({ slug: 'global-controller', name: 'Global controller', internal: true } as never);
  shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => nowMs });
  stopped = [];
  svc.setDispatcher({
    start: () => Promise.resolve(),
    stop: (r: Run) => {
      stopped.push(r.id);
      return Promise.resolve(true);
    },
    input: () => Promise.resolve(),
    resume: () => Promise.resolve(),
  } as unknown as RunDispatcher);
});
afterEach(() => mdb.close());

const say = (project: Project, text = 'hi') => svc.controllerSay(project, text, 'owner');
/** The node confirms the session runs (what dispatch would do). */
const running = (run: Run) => mdb.repos.runs.update(run.id, { status: 'running', session_ref: 'S1' } as never) as Run;

describe('danger mode session placement (VM-473)', () => {
  it("off: the global controller's session is a normal docker session without full access", async () => {
    node('pi', HOST_OK);
    expect(global.internal).toBe(true);
    const run = await say(global);
    expect(run).toMatchObject({ mode: 'controller', runtime: 'docker', full_access: false });
  });

  it("on: host runtime with full machine access on the master's own node by default, or the chosen node", async () => {
    const master = node('master-host', HOST_OK);
    const deck = node('deck', HOST_OK);
    danger(true);
    // No node of its own (role master only) and none chosen: refused with a way out.
    await expect(say(global)).rejects.toThrow(/has no node of its own/);
    svc.setMasterNode(master.id);
    const run = await say(global);
    expect(run).toMatchObject({ runtime: 'host', full_access: true, node_id: master.id });
    await svc.stop(run, 'owner', 'test');
    danger(true, deck.id);
    expect(await say(global)).toMatchObject({ runtime: 'host', full_access: true, node_id: deck.id });
  });

  it("never for project controllers; the node's own full-access allowance still counts", async () => {
    const pi = node('pi');
    svc.setMasterNode(pi.id);
    danger(true);
    expect(await say(shop)).toMatchObject({ runtime: 'docker', full_access: false });
    await expect(say(global)).rejects.toThrow(
      /full machine access not allowed \(node setting runtime.allow_full_access\)/,
    );
  });

  it('ending the mode ends the elevated session at once (mid-turn too); the next message starts a normal one', async () => {
    const pi = node('pi', HOST_OK);
    svc.setMasterNode(pi.id);
    danger(true);
    const elevated = running(await say(global));
    expect(elevated).toMatchObject({ runtime: 'host', full_access: true });
    // Still on: nothing to do.
    expect(await svc.dangerChanged(global)).toBeNull();
    danger(false);
    const ended = await svc.dangerChanged(global);
    // The stop goes to the node now (its unit and sudoers drop-in go with it); the node confirms the end later.
    expect(ended).toMatchObject({ id: elevated.id, reason: 'refreshed (danger mode ended)' });
    expect(stopped).toEqual([elevated.id]);
    const normal = await say(global, 'back to normal');
    expect(normal.id).not.toBe(elevated.id);
    expect(normal).toMatchObject({ runtime: 'docker', full_access: false });
  });

  it('expiry without the event (e.g. a restart): the next message ends the elevated session first', async () => {
    const pi = node('pi', HOST_OK);
    svc.setMasterNode(pi.id);
    danger(true);
    const elevated = running(await say(global));
    nowMs += 61 * 60_000;
    const next = await say(global);
    expect(stopped).toEqual([elevated.id]);
    expect(next).toMatchObject({ runtime: 'docker', full_access: false });
  });

  it('turning the mode on ends a normal session; the next message starts the elevated one', async () => {
    const pi = node('pi', HOST_OK);
    svc.setMasterNode(pi.id);
    const normal = running(await say(global));
    danger(true);
    expect(await svc.dangerChanged(global)).toMatchObject({ id: normal.id, reason: 'refreshed (danger mode started)' });
    expect(await say(global)).toMatchObject({ runtime: 'host', full_access: true, node_id: pi.id });
    // A project controller's session is never touched.
    const shopRun = running(await say(shop));
    expect(await svc.dangerChanged(shop)).toBeNull();
    expect(stopped).not.toContain(shopRun.id);
  });
});
