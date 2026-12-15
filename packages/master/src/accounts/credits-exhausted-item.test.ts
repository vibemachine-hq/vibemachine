// VM-2032 (found by VM-1993): an account whose run reports spent credits ("Credit balance is too low", adapter `limit` reason `credits`)
// turns `exhausted` — only the owner can end it (top up, `vibem account set --state ok`) — but no inbox item is raised
// (the run ends `limited`, so the owner only gets "Runs wait for … usage limits … nothing to do"), and a run that worked
// 5+ min is kept idle for a reset that never comes (keepOnLimit sees `limited` only), holding its tasks up to 36 h.
// Expected (SPEC §6.4): "Spend/credit exhaustion → account `exhausted`, inbox item"; only usage limits keep (VM-1677).
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from './service.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { memoryDb } from '../../test/db.js';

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

it('the item names the account and the message, is raised once, and goes when the owner sets the account back to ok', () => {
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
  svc.observe(run, { kind: 'limit', message: 'Credit balance is too low', reason: 'credits' });
  const open = () => mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.account_id === acc.id);
  expect(open()).toHaveLength(1);
  expect(open()[0]!.title).toContain(acc.name);
  expect(open()[0]!.context).toContain('Credit balance is too low');
  svc.update(svc.load(acc.id), { state: 'ok' }, 'owner');
  expect(open()).toHaveLength(0);
});
