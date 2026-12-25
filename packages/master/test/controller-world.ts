/** Tests of messages to a project controller (VM-2353, VM-2355): a real RunService whose node is a recorder. */
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { AccountService } from '../src/accounts/index.js';
import { EventBus } from '../src/events/bus.js';
import { RunService, type RunDispatcher } from '../src/runs/service.js';
import { SecretVault } from '../src/secrets/vault.js';
import { memoryDb } from './db.js';

/** A real RunService with one account, one node and the project `shop`; what would go to the node is recorded. */
export function controllerWorld() {
  const clock = { now: Date.parse('2026-12-22T10:00:00.000Z') };
  const mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_A', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => clock.now });
  accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription', secret: 'CLAUDE_A' }, 'owner');
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.recordHeartbeat(node.id, { runtimes: ['docker'] });
  mdb.repos.nodes.update(node.id, { status: 'ready' } as never);
  const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  const sent: { run: string; text: string }[] = [];
  const push = (r: Run, text: string) => {
    sent.push({ run: r.id, text });
    return Promise.resolve();
  };
  const svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, now: () => clock.now });
  svc.setDispatcher({
    start: (r: Run, opts?: { message?: string }) => push(r, opts?.message ?? ''),
    stop: () => Promise.resolve(true),
    input: push,
    resume: push,
  } as unknown as RunDispatcher);
  return {
    clock,
    mdb,
    events,
    shop,
    sent,
    svc,
    stored: (id: string) => mdb.repos.runs.get(id) as Run,
    turnEnds: (id: string) => svc.onRunEvents(id, [{ kind: 'text' }, { kind: 'result', ok: true }] as never),
    close() {
      svc.stopPendingDelivery();
      mdb.close();
    },
  };
}
/**
 * Lets the deliveries the last event started run to their end. Held messages go out from a 0 ms timer, which a fast
 * event loop does not reach in 50 turns (VM-3025): a timer of the same length armed after it fires after it.
 */
export const settle = async () => {
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 0));
  }
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};
