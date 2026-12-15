// VM-1993: an account whose run reports spent credits ("Credit balance is too low", adapter `limit` reason `credits`)
// turns `exhausted` — only the owner can end it (top up, `vibem account set --state ok`) — but no inbox item is raised
// (the run ends `limited`, so the owner only gets "Runs wait for … usage limits … nothing to do"), and a run that worked
// 5+ min is kept idle for a reset that never comes (keepOnLimit sees `limited` only), holding its tasks up to 36 h.
// Expected (SPEC §6.4): "Spend/credit exhaustion → account `exhausted`, inbox item"; only usage limits keep (VM-1677).
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/service.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let svc: AccountService;
let project: Project;

beforeEach(() => {
  mdb = memoryDb();
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => Date.parse('2026-12-15T10:00:00Z') });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  vault.put({ name: 'TOKEN_API', value: 'sk-ant-api03-abcdef' }); // secret-scan: allow (fake)
  svc.create({ provider: 'claude', name: 'claude-api', kind: 'api_key', secret: 'TOKEN_API' }, 'owner');
});
afterEach(() => mdb.close());

it('an account that ran out of credits raises an inbox item for the owner', () => {
  const acc = svc.load('claude-api');
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    account_id: acc.id,
  } as never) as Run;
  svc.observe(run, { kind: 'limit', message: 'Credit balance is too low', reason: 'credits' });
  expect(svc.load(acc.id).state).toBe('exhausted');
  const items = mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.account_id === acc.id);
  expect(items.map((i) => i.title)).toHaveLength(1);
});

// The same exhaustion after 5+ minutes of work is kept idle "until the reset" (VM-1677) like a usage limit, though an
// exhausted account never resets: the node's outcome is `limited` for both and keepOnLimit cannot tell them apart.
// With no other account of the provider the run then holds its tasks for 36 h (LimitedSessions) before it ends.
it('a run that ran out of credits is not kept waiting for a reset (only usage limits are, VM-1677)', async () => {
  const { keepOnLimit, outcomeOf } = await import('../../../../packages/node/src/runs.js');
  const exit = outcomeOf(
    { exitCode: 1, killed: false, oom: false, pids: false, stderrTail: '' } as never,
    { limit: 'Credit balance is too low', result: false } as never,
    undefined,
  );
  expect(exit.outcome).toBe('limited');
  const kept = keepOnLimit({ limit_keep: { after_s: 300 }, interactive: false } as never, exit.outcome, {
    stopped: false,
    sessionId: 'S1',
    workedMs: 20 * 60_000,
    host: false,
  });
  expect(kept, 'a credits exhaustion keeps the session for a reset that never comes').toBe(false);
});
