// VM-2222: the periodic login check turns an API-key account invalid (urgent re-login item, no run uses it) when the
// provider's model list answers HTTP 403: the key was accepted, it only may not list models. An OpenAI key restricted
// to model calls runs sessions fine and is taken out of use.
// Expected: only an unambiguous 401 marks a login invalid; "every other answer (scope 403, 429, 5xx, a changed shape,
// no network) is `unchecked` and changes nothing" (DECISIONS VM-2208, header of login-check.ts).
// The 403 bodies are scripted. OpenAI: github.com/langfuse/langfuse pull 22257 and github.com/n8n-io/nod pull 121 (keys
// that run models but may not list them, "Missing scopes: api.model.read"). Anthropic: `permission_error`, which
// login-check.ts itself reads as "the token authenticated" for a setup token.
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

/** An API key account; the periodic pass asks the provider's model list, which answers `status`. */
async function passWith(status: number, body: unknown, provider: 'claude' | 'codex' = 'claude') {
  vault.put({ name: 'KEY', value: 'sk-fake' }); // secret-scan: allow (fake)
  const acc = svc.create({ provider, name: `${provider}-api`, kind: 'api_key', secret: 'KEY' }, 'owner');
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
  expect(await passWith(401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } })).toEqual({
    state: 'invalid',
    items: ['Re-login account claude-api'],
  });
});

it('control: a 503 changes nothing', async () => {
  expect(await passWith(503, {})).toEqual({ state: 'ok', items: [] });
});

it('Claude: a 403 permission_error (the key authenticated) changes nothing', async () => {
  const body = {
    type: 'error',
    error: {
      type: 'permission_error',
      message: 'Your API key does not have permission to use the specified resource.',
    },
  };
  expect(await passWith(403, body)).toEqual({ state: 'ok', items: [] });
});

it('Codex: a 403 for a restricted key that may run models but not list them changes nothing', async () => {
  const message = 'You have insufficient permissions for this operation. Missing scopes: api.model.read.';
  expect(await passWith(403, { error: { message } }, 'codex')).toEqual({ state: 'ok', items: [] });
});
