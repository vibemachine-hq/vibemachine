/** VM-2222: a real RunService with one account, one node, the project `shop` and the global controller; nothing is sent. */
import { randomBytes } from 'node:crypto';
import type { Node, Project, Run } from '@vibem/shared';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { GlobalController } from '../../../../packages/master/src/runs/global-controller.js';
import { RunService, type RunDispatcher } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

export interface Sent {
  kind: 'start' | 'input' | 'resume' | 'stop';
  run: string;
  text: string;
}

export function world() {
  const clock = { now: Date.parse('2026-12-22T10:00:00.000Z') };
  const mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_A', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => clock.now });
  accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_A' }, 'owner');
  const n: Node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.recordHeartbeat(n.id, { runtimes: ['docker'] });
  mdb.repos.nodes.update(n.id, { status: 'ready' } as never);
  const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  const internal = mdb.repos.projects.create({
    slug: 'global-controller',
    name: 'Global controller',
    internal: true,
  } as never) as Project;
  const sent: Sent[] = [];
  /** Set to hold what goes to the node until the test lets it through. */
  const gate: { wait: Promise<void> | null } = { wait: null };
  /** Runs whose stop reached the node: it refuses their input ("the run is stopping", node `runs.ts` input()). */
  const stopping = new Set<string>();
  const push = (kind: Sent['kind']) => async (r: Run, arg?: unknown) => {
    if (kind === 'input' && stopping.has(r.id)) throw new Error('the run is stopping');
    if (kind === 'stop') stopping.add(r.id);
    const text = kind === 'start' ? ((arg as { message?: string } | undefined)?.message ?? '') : String(arg ?? '');
    sent.push({ kind, run: r.id, text });
    if (gate.wait) await gate.wait;
    return true;
  };
  const svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => clock.now });
  svc.setDispatcher({
    start: push('start'),
    stop: push('stop'),
    input: push('input'),
    resume: push('resume'),
  } as unknown as RunDispatcher);
  const gc = new GlobalController({
    repos: mdb.repos,
    projects: { create: () => Promise.reject(new Error('the internal project exists')) },
    runs: svc,
  });
  const stored = (id: string) => mdb.repos.runs.get(id) as Run;
  return {
    clock,
    mdb,
    events,
    accounts,
    shop,
    internal,
    sent,
    gate,
    svc,
    gc,
    stored,
    /** The node reports the session as running, with its first turn over: it takes live input. */
    ready(id: string): Run {
      mdb.repos.runs.update(id, { status: 'running', session_ref: 'S1' } as never);
      svc.onRunEvents(id, [{ kind: 'text' }, { kind: 'result', ok: true }] as never);
      return stored(id);
    },
    /** The turn of a session ends well. */
    turnEnds(id: string) {
      svc.onRunEvents(id, [{ kind: 'text' }, { kind: 'result', ok: true }] as never);
    },
    close() {
      svc.stopPendingDelivery();
      mdb.close();
    },
  };
}
export const settle = () => new Promise((r) => setTimeout(r, 20));
