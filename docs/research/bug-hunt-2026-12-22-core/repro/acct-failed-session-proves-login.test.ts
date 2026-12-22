// VM-2222: a session that failed without reaching the provider (no network on the node) counts as proof of the login:
// `nodeLoginOk` runs on every `result` event, also on `ok: false`. The account loses its "not checked" state and the
// periodic login check skips it for 3 h, although nothing ever authenticated.
// Expected: `checked_at` / `last_ok_at` only from "a session that authenticated" (accountUnchecked, SPEC §4.9 VM-2189).
import { randomBytes } from 'node:crypto';
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../../../../packages/agent-adapters/src/index.js';
import { AccountService } from '../../../../packages/master/src/accounts/service.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { accountUnchecked } from '../../../../packages/shared/src/index.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');
let mdb: MasterDatabase;
let svc: AccountService;
beforeEach(() => {
  mdb = memoryDb();
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => NOW });
  vault.put({ name: 'TOKEN_SUB', value: 'sk-ant-oat01-fake' }); // secret-scan: allow (fake)
});
afterEach(() => mdb.close());

function session(result: object) {
  const a = svc.create({ provider: 'claude', name: 'claude-max', kind: 'subscription', secret: 'TOKEN_SUB' }, 'owner');
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'opus',
    effort: 'low',
    status: 'running',
    account_id: a.id,
  } as never) as Run;
  expect(accountUnchecked(svc.load(a.id))).toBe(true);
  for (const ev of new ClaudeCodeAdapter().parse(JSON.stringify(result))) svc.observe(run, ev as never);
  return svc.load(a.id);
}

it('control: a session that worked proves the login', () => {
  const a = session({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'done' });
  expect(a.checked_at).toBe(new Date(NOW).toISOString());
});

it('a session that never reached the provider leaves the login unproven', () => {
  const a = session({
    type: 'result',
    subtype: 'success',
    is_error: true,
    num_turns: 1,
    result: 'API Error: Unable to connect to API (ECONNREFUSED)',
  });
  expect({ checked_at: a.checked_at ?? null, unchecked: accountUnchecked(a) }).toEqual({
    checked_at: null,
    unchecked: true,
  });
});
