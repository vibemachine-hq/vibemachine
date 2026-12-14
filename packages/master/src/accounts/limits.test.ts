// Usage-limit handling (task 50): a simulated limit makes the provider unusable until the reset (wait); `fallback`
// switches to codex; `ask` raises one limit item whose `fallback` answer lets runs switch; `wait` past max_hours
// applies `wait.then`; account order; rolling usage windows.
import { randomBytes } from 'node:crypto';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import type { Account, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { RunService } from '../runs/service.js';
import { SecretVault } from '../secrets/vault.js';
import { UsageService } from '../usage/service.js';
import { LimitPolicy } from './limits.js';
import { AccountService } from './service.js';

const HOUR = 3_600_000;
let mdb: MasterDatabase;
let accounts: AccountService;
let limits: LimitPolicy;
let runs: RunService;
let project: Project;
let claude: Account;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  now = Date.parse('2026-11-26T08:00:00.000Z');
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
  accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => now });
  limits = new LimitPolicy({ repos: mdb.repos, events, now: () => now });
  project = mdb.repos.projects.create({ slug: 'loop', name: 'Loop' });
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(node.id, { status: 'ready' } as never);
  claude = accounts.create(
    { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
    'owner',
  );
  const codex = accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
  mdb.repos.accounts.update(codex.id, { nodes: [node.id] });
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    limitFallback: (p, provider) => limits.fallbackAllowed(p, provider),
    now: () => now,
  });
});
afterEach(() => mdb.close());

/** The run that hit the limit: the account turns `limited` (transcript ingest) and the run ends `limited`. */
function hitLimit(resetInHours: number): Run {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    account_id: claude.id,
  } as never) as Run;
  accounts.observe(run, {
    kind: 'limit',
    message: 'usage limit reached',
    resetAt: new Date(now + resetInHours * HOUR).toISOString(),
  } as never);
  return mdb.repos.runs.update(run.id, { status: 'limited', started_at: new Date(now).toISOString() } as never) as Run;
}

const setConfig = (limitsCfg: object) =>
  (project = mdb.repos.projects.update(project.id, { config_overrides: { limits: limitsCfg } } as never)!);
const start = () => runs.start(mdb.repos.projects.get(project.id)!, { mode: 'dev' }, 'scheduler');

describe("Claude's 5-hour limit wording (VM-1795)", () => {
  it('a rate_limit assistant error with only that text limits the account until the reset it names, not +1 h', () => {
    const text = "You've hit your 5-hour limit · resets 7pm (UTC)";
    const adapter = new ClaudeCodeAdapter({ now: () => new Date(now) });
    const events = [
      {
        type: 'assistant',
        error: 'rate_limit',
        message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
        session_id: 's',
      },
      { type: 'result', subtype: 'success', is_error: true, result: text, session_id: 's' },
    ].flatMap((l) => adapter.parse(JSON.stringify(l)));
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      account_id: claude.id,
    } as never) as Run;
    for (const ev of events)
      if (ev.kind === 'limit' || ev.kind === 'result' || ev.kind === 'error') accounts.observe(run, ev);
    // 08:00Z now → 19:00Z the same day.
    expect(mdb.repos.accounts.get(claude.id)).toMatchObject({
      state: 'limited',
      limited_until: '2026-11-26T19:00:00.000Z',
    });
  });
});

describe('usage limits (task 50)', () => {
  it('wait: a limited provider is unusable until its reset, then runs again', async () => {
    hitLimit(2);
    expect(mdb.repos.accounts.get(claude.id)).toMatchObject({ state: 'limited' });
    await expect(start()).rejects.toThrow(/no usable claude account/);
    expect(limits.afterRun({ status: 'limited', project_id: project.id, provider: 'claude', mode: 'dev' })).toBeNull();
    now += 2 * HOUR + 1;
    expect((await start()).provider).toBe('claude');
  });

  it('fallback: runs switch to the fallback provider while claude is limited', async () => {
    setConfig({ on_limit: 'fallback' });
    hitLimit(2);
    const run = await start();
    expect(run).toMatchObject({ provider: 'codex', model: 'gpt-6-luna' });
    expect(run.stamps.model_reason).toMatch(/fallback to codex, models\.dev\.codex \(limits.on_limit fallback\)/);
  });

  it('ask: one limit item per provider; answering fallback lets runs switch until the reset', async () => {
    setConfig({ on_limit: 'ask' });
    const run = hitLimit(3);
    const item = limits.afterRun(run)!;
    expect(item).toMatchObject({ type: 'limit', status: 'open', default_option: 'wait' });
    expect(item.title).toBe('claude accounts are limited until 2026-11-26T11:00:00.000Z');
    expect(item.options.map((o) => o.key)).toEqual(['wait', 'fallback']);
    // A second limited run reuses the open item.
    expect(limits.afterRun(hitLimit(3))!.id).toBe(item.id);
    await expect(start()).rejects.toThrow(/no usable claude account/);
    mdb.repos.inbox.update(item.id, {
      status: 'answered',
      answer: { option: 'fallback', text: null, by: 'owner', at: new Date(now).toISOString() },
    });
    expect((await start()).provider).toBe('codex');
    // After the reset the grant is over and claude is usable again.
    now += 3 * HOUR + 1;
    expect(limits.fallbackAllowed(project, 'claude')).toBe(false);
    expect((await start()).provider).toBe('claude');
  });

  it('wait past wait.max_hours applies wait.then (fallback, or ask)', async () => {
    setConfig({ on_limit: 'wait', wait: { max_hours: 4, then: 'fallback' } });
    hitLimit(2);
    await expect(start()).rejects.toThrow(/no usable claude account/);
    hitLimit(10);
    expect((await start()).provider).toBe('codex');

    setConfig({ on_limit: 'wait', wait: { max_hours: 4, then: 'ask' } });
    expect(limits.afterRun(hitLimit(10))).toMatchObject({ type: 'limit' });
  });

  it('accounts are tried in limits.account_order, then priority', () => {
    const second = accounts.create(
      { provider: 'claude', name: 'claude-second', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const q = { provider: 'claude' as const, projectId: project.id, nodeId: mdb.repos.nodes.list()[0]!.id };
    expect(accounts.select(q)?.name).toBe('claude-main');
    setConfig({ account_order: ['claude-second', 'claude-main'] });
    expect(accounts.select(q)?.id).toBe(second.id);
  });

  it('usage windows: 5-hour and weekly windows accumulate and restart; ended runs are counted', () => {
    const usage = new UsageService({ repos: mdb.repos, accounts, now: () => now });
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'low',
      account_id: claude.id,
    } as never) as Run;
    const at = (h: number) => new Date(now + h * HOUR).toISOString();
    usage.record(run, at(0), { usage: { input: 100, output: 10, cost_usd: 0.5 } } as never);
    usage.record(run, at(1), { usage: { input: 50, output: 5, cost_usd: 0.25 } } as never);
    accounts.countRun({ account_id: claude.id, started_at: at(0) });
    let w = mdb.repos.accounts.get(claude.id)!.usage_windows;
    expect(w.five_hour).toMatchObject({ window_start: at(0), input: 150, output: 15, cost_usd: 0.75, runs: 1 });
    // Six hours later the 5-hour window restarts; the weekly one keeps adding.
    usage.record(run, at(6), { usage: { input: 1, output: 1, cost_usd: 0.01 } } as never);
    w = mdb.repos.accounts.get(claude.id)!.usage_windows;
    expect(w.five_hour).toMatchObject({ window_start: at(6), input: 1, runs: 0 });
    expect(w.weekly).toMatchObject({ window_start: at(0), input: 151, runs: 1 });
  });
});

describe('accounts per role (VM-503)', () => {
  it('a mode whose accounts are all limited waits with the reason; other modes keep running; fallback per on_limit', async () => {
    const tester = accounts.create(
      { provider: 'claude', name: 'claude-test', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    setConfig({ accounts: { test: ['claude-test'] }, reserved_accounts: ['claude-test'] });
    const startMode = (mode: 'dev' | 'test') => runs.start(mdb.repos.projects.get(project.id)!, { mode }, 'scheduler');
    expect((await startMode('test')).account_id).toBe(tester.id);
    // Reserved for test: dev runs never take it.
    expect((await startMode('dev')).account_id).toBe(claude.id);
    mdb.repos.accounts.update(tester.id, { state: 'limited', limited_until: new Date(now + 2 * HOUR).toISOString() });
    await expect(startMode('test')).rejects.toThrow(
      'pi: no usable claude account (test runs use only claude-test (limits.accounts.test): claude-test limited until 2026-11-26T10:00:00.000Z)',
    );
    expect((await startMode('dev')).account_id).toBe(claude.id);
    // on_limit fallback with a fallback provider for test: test runs switch to codex while dev stays on claude.
    setConfig({
      accounts: { test: ['claude-test'] },
      reserved_accounts: ['claude-test'],
      on_limit: 'fallback',
      fallback: { test: 'codex' },
    });
    expect((await startMode('test')).provider).toBe('codex');
    expect((await startMode('dev')).provider).toBe('claude');
  });
});
