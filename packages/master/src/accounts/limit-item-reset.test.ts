// The `limit` question names the limit the runs wait for now, and is asked only when no account is free (VM-2328).
import type { Account, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LimitPolicy } from '../accounts/limits.js';
import { AccountService } from '../accounts/service.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { memoryDb } from '../../test/db.js';

const HOUR = 3_600_000;
let mdb: MasterDatabase;
let now: number;
let accounts: AccountService;
let limits: LimitPolicy;
let project: Project;
let claude: Account;

beforeEach(() => {
  mdb = memoryDb();
  now = Date.parse('2026-12-22T08:00:00.000Z');
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  accounts = new AccountService({ db: mdb, repos: mdb.repos, events, now: () => now });
  limits = new LimitPolicy({ repos: mdb.repos, events, now: () => now });
  project = mdb.repos.projects.create({
    slug: 'loop',
    name: 'Loop',
    config_overrides: { limits: { on_limit: 'ask' } },
  } as never);
  claude = accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription' }, 'owner');
});
afterEach(() => mdb.close());

/** A run hits the account's limit and ends `limited`; the policy then asks the owner. */
function hitLimit(resetInHours: number) {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    account_id: claude.id,
  } as never) as Run;
  const resetAt = new Date(now + resetInHours * HOUR).toISOString();
  accounts.observe(run, { kind: 'limit', reason: 'usage', message: 'usage limit reached', resetAt } as never);
  return { item: limits.afterRun({ ...run, status: 'limited' })!, resetAt };
}
const answerFallback = (id: string) =>
  mdb.repos.inbox.update(id, {
    status: 'answered',
    answer: { option: 'fallback', text: null, by: 'owner', at: new Date(now).toISOString() },
  });

it('control: fallback on the item of the current limit lets runs switch until its reset', () => {
  const { item } = hitLimit(3);
  answerFallback(item.id);
  expect(limits.fallbackAllowed(project, 'claude')).toBe(true);
});

it('fallback on the item still open from an earlier limit lets runs switch until the current reset', () => {
  hitLimit(3); // 11:00Z; the owner does not answer and the limit resets by itself
  now += 24 * HOUR;
  expect(accounts.load(claude.id).state).toBe('ok');
  const { item, resetAt } = hitLimit(4); // the next day's limit
  expect(mdb.repos.accounts.get(claude.id)!.limited_until).toBe(resetAt);
  answerFallback(item.id);
  expect({ names: item.title.includes(resetAt), allowed: limits.fallbackAllowed(project, 'claude') }).toEqual({
    names: true,
    allowed: true,
  });
});

it('does not ask while another account of the provider is free', () => {
  // The item would say "every claude account it may use hit its usage limit", which is not so: the next run takes B.
  accounts.create({ provider: 'claude', name: 'claude-b', kind: 'subscription' }, 'owner');
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    account_id: claude.id,
  } as never) as Run;
  const resetAt = new Date(now + 3 * HOUR).toISOString();
  accounts.observe(run, { kind: 'limit', reason: 'usage', message: 'usage limit reached', resetAt } as never);
  expect(limits.afterRun({ ...run, status: 'limited' })?.context ?? null).toBeNull();
});
