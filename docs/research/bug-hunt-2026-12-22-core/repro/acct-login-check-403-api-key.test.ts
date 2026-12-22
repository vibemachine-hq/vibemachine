// VM-2222: the periodic login check turns an API-key account invalid (urgent re-login item, no run uses it) when the
// provider's model list answers HTTP 403, e.g. an OpenAI key restricted to model calls, or a proxy or region block.
// Expected: only an unambiguous 401 marks a login invalid; "every other answer (scope 403, 429, 5xx, a changed shape,
// no network) is `unchecked` and changes nothing" (DECISIONS VM-2208, SPEC login check, header of login-check.ts).
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountLoginChecks } from '../../../../packages/master/src/accounts/login-check.js';
import { AccountService } from '../../../../packages/master/src/accounts/service.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import type { FetchLike } from '../../../../packages/master/src/integrations/ai-accounts.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');
let mdb: MasterDatabase;
let svc: AccountService;
let vault: SecretVault;
beforeEach(() => {
  mdb = memoryDb();
  vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => NOW });
});
afterEach(() => mdb.close());

/** An OpenAI key that runs model calls fine; the periodic pass asks the model list, which answers `status`. */
async function passWith(status: number, body: unknown) {
  vault.put({ name: 'KEY', value: 'sk-proj-fake' }); // secret-scan: allow (fake)
  const acc = svc.create({ provider: 'codex', name: 'codex-api', kind: 'api_key', secret: 'KEY' }, 'owner');
  const fetch: FetchLike = async () => ({ status, ok: false, json: async () => body });
  const nodes = {
    canCheckAccountAuth: () => false,
    accountAuthCheck: async () => ({ status: 'unchecked' as const }),
    name: () => 'pi',
  };
  await new AccountLoginChecks({ accounts: svc, nodes, fetch, now: () => NOW }).pass();
  const open = mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.account_id === acc.id);
  return { state: svc.load(acc.id).state, items: open.map((i) => i.title) };
}

it('control: a 401 marks the key invalid with a re-login item', async () => {
  expect(await passWith(401, { error: { type: 'invalid_request_error', code: 'invalid_api_key' } })).toEqual({
    state: 'invalid',
    items: ['Re-login account codex-api'],
  });
});

it('control: a 503 changes nothing', async () => {
  expect(await passWith(503, {})).toEqual({ state: 'ok', items: [] });
});

it('a 403 (a restricted key without the model list scope) changes nothing', async () => {
  const body = { error: { message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read.' } };
  expect(await passWith(403, body)).toEqual({ state: 'ok', items: [] });
});
