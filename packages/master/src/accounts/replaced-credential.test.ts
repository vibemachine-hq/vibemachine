// VM-2249 (bug hunt VM-2222): a session still running with the replaced credential marks the account invalid again after the owner stored
// a fresh one: the refusal says nothing about the new credential, yet no run uses the account and a new urgent
// re-login item asks for the credential the owner just pasted. The same for a login check that was under way.
// Expected: an outcome of the old credential does not touch the new one, as a limit is only proved gone by a run that
// started after it (VM-1796 `ranAfterLimit`), and storing a fresh credential sets the account back to ok.
import { randomBytes } from 'node:crypto';
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountLoginChecks } from './login-check.js';
import { AccountService } from './service.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import type { FetchLike } from '../integrations/ai-accounts.js';
import { SecretVault } from '../secrets/vault.js';
import { memoryDb } from '../../test/db.js';

let now: number;
let mdb: MasterDatabase;
let svc: AccountService;
let vault: SecretVault;
let project: string;
beforeEach(() => {
  now = Date.parse('2026-12-22T10:00:00Z');
  mdb = memoryDb();
  vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => now });
  project = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  vault.put({ name: 'TOKEN_SUB', value: 'sk-ant-oat01-fake-old' }); // secret-scan: allow (fake)
});
afterEach(() => mdb.close());

const account = () =>
  svc.create({ provider: 'claude', name: 'claude-max', kind: 'subscription', secret: 'TOKEN_SUB' }, 'owner');
function startRun(accountId: string): Run {
  const run = mdb.repos.runs.create({
    project_id: project,
    mode: 'dev',
    provider: 'claude',
    model: 'opus',
    effort: 'low',
    status: 'running',
    account_id: accountId,
  } as never);
  return mdb.repos.runs.update(run.id, { started_at: new Date(now).toISOString() } as never) as Run;
}
const refused = { kind: 'error', reason: 'auth', message: 'OAuth token has expired. Please obtain a new token.' };
const paste = (id: string) => svc.update(svc.load(id), { credential: 'sk-ant-oat01-fake-new' } as never, 'owner'); // secret-scan: allow (fake)
const view = (id: string) => ({
  state: svc.load(id).state,
  open: mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.account_id === id).length,
});

it('control: a run that started with the new credential and is refused marks the account invalid', () => {
  const a = account();
  svc.observe(startRun(a.id), refused as never);
  now += 60_000;
  paste(a.id);
  expect(view(a.id)).toEqual({ state: 'ok', open: 0 });
  now += 60_000;
  svc.observe(startRun(a.id), refused as never);
  expect(view(a.id)).toEqual({ state: 'invalid', open: 1 });
});

it('a second session of the old credential does not mark the fresh credential invalid', () => {
  const a = account();
  const [one, two] = [startRun(a.id), startRun(a.id)]; // two sessions share the vault token
  now += 3_600_000;
  svc.observe(one, refused as never); // the token expires: the first session to call the provider is refused
  expect(view(a.id)).toEqual({ state: 'invalid', open: 1 });
  now += 60_000;
  paste(a.id); // the owner answers the item with a fresh setup token
  expect(view(a.id)).toEqual({ state: 'ok', open: 0 });
  now += 60_000;
  svc.observe(two, refused as never); // the other session finishes its long tool call and is refused: the old token
  expect(view(a.id)).toEqual({ state: 'ok', open: 0 });
});

it('a login check of the old credential that ends after the paste does not mark the fresh one invalid', async () => {
  const a = account();
  let answer!: () => void;
  const body = { error: { type: 'authentication_error', message: 'OAuth token has expired.' } };
  const fetch: FetchLike = () =>
    new Promise((r) => (answer = () => r({ status: 401, ok: false, json: async () => body })));
  const nodes = {
    canCheckAccountAuth: () => false,
    accountAuthCheck: async () => ({ status: 'unchecked' as const }),
    name: () => 'pi',
  };
  const pass = new AccountLoginChecks({ accounts: svc, nodes, fetch, now: () => now }).pass();
  paste(a.id);
  answer();
  await pass;
  expect(view(a.id)).toEqual({ state: 'ok', open: 0 });
});

it('a session that got the new credential counts although its run started before the paste, also the other way round', () => {
  const a = account();
  const [woken, late] = [startRun(a.id), startRun(a.id)];
  svc.sessionEnv(woken);
  now += 60_000;
  svc.sessionEnv(late); // the old credential, delivered just before the paste; reported running just after it
  paste(a.id);
  now += 1_000;
  mdb.repos.runs.update(late.id, { started_at: new Date(now).toISOString() });
  svc.observe(late, refused as never);
  expect(view(a.id)).toEqual({ state: 'ok', open: 0 });
  // Re-adopted after a node restart: the session keeps the credential it started with.
  svc.sessionEnv(late, { adopt: true });
  svc.observe(late, refused as never);
  expect(view(a.id)).toEqual({ state: 'ok', open: 0 });
  svc.sessionEnv(woken); // its next session gets the new credential
  svc.observe(woken, refused as never);
  expect(view(a.id)).toEqual({ state: 'invalid', open: 1 });
});

it('the vault secret replaced by hand (`vibem secret set`) while sessions run', () => {
  const a = account();
  const run = startRun(a.id);
  svc.sessionEnv(run);
  vault.put({ name: 'TOKEN_SUB', value: 'sk-ant-oat01-fake-new' }); // secret-scan: allow (fake)
  svc.observe(run, refused as never);
  expect(view(a.id)).toEqual({ state: 'ok', open: 0 });
});

it('neither a success nor spent credits of the old credential count for the new one', () => {
  const a = account();
  const run = startRun(a.id);
  now += 60_000;
  paste(a.id);
  svc.observe(run, { kind: 'result', ok: true } as never);
  expect(svc.load(a.id).checked_at).toBeNull();
  svc.observe(run, { kind: 'limit', reason: 'credits', message: 'Credit balance is too low' } as never);
  expect(view(a.id)).toEqual({ state: 'ok', open: 0 });
});

it('an integration Test of a key replaced meanwhile changes nothing', () => {
  const a = account();
  paste(a.id);
  svc.recordRefusedKey(a.id, 'refused', 'sk-ant-oat01-fake-old'); // secret-scan: allow (fake)
  svc.markChecked(a.id, 'sk-ant-oat01-fake-old'); // secret-scan: allow (fake)
  expect(svc.load(a.id)).toMatchObject({ state: 'ok', checked_at: null });
  svc.recordRefusedKey(a.id, 'refused', 'sk-ant-oat01-fake-new'); // secret-scan: allow (fake)
  expect(svc.load(a.id).state).toBe('invalid');
});
