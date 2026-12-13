// VM-1721 bug hunt (scheduler/accounts): reproductions. Each test asserts the CORRECT behaviour and fails while the
// bug is there.
import { randomBytes } from 'node:crypto';
import { ClaudeCodeAdapter, limitFromText } from '../../../../packages/agent-adapters/src/index.js';
import type { Project, Run } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { AccountService } from '../../../../packages/master/src/accounts/service.js';

const NOW = Date.parse('2026-12-10T16:00:00.000Z');
const H = 3_600_000;
const iso = (t: number) => new Date(t).toISOString();
let mdb: MasterDatabase;
let vault: SecretVault;
let svc: AccountService;
let clock: number;
let project: Project;

beforeEach(() => {
  mdb = memoryDb();
  clock = NOW;
  vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => clock });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
});
afterEach(() => mdb.close());

function runOf(accountId: string): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    account_id: accountId,
  } as never);
}
function vaultAccount(name: string) {
  const secret = `TOKEN_${name.toUpperCase().replace(/-/g, '_')}`;
  vault.put({ name: secret, value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  return svc.create({ provider: 'claude', name, kind: 'subscription', secret }, 'owner');
}
const q = () => ({ provider: 'claude' as const, projectId: project.id, nodeId: 'n1', mode: 'dev' as const });

describe('sched: Claude "5-hour limit" wording', () => {
  const text = "You've hit your 5-hour limit · resets 7pm (UTC)";

  it('the text fallback recognises the current Claude wording and its reset', () => {
    expect(limitFromText(text, new Date(NOW))).toEqual({ reason: 'usage', resetAt: '2026-12-10T19:00:00.000Z' });
  });

  it('a rate_limit assistant error with that text gives the account the real reset, not +1 h', () => {
    const adapter = new ClaudeCodeAdapter({ now: () => new Date(clock) } as never);
    const lines = [
      {
        type: 'assistant',
        error: 'rate_limit',
        message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
        session_id: 's',
      },
      { type: 'result', subtype: 'success', is_error: true, result: text, session_id: 's' },
    ];
    const evs = lines.flatMap((l) => adapter.parse(JSON.stringify(l)));
    const acc = vaultAccount('claude-a');
    const run = runOf(acc.id);
    for (const ev of evs) if (ev.kind === 'limit' || ev.kind === 'result' || ev.kind === 'error') svc.observe(run, ev);
    expect(svc.load(acc.id).limited_until).toBe('2026-12-10T19:00:00.000Z');
  });
});

describe('sched: limit learnt by one run is undone by a sibling run', () => {
  it("a sibling run's successful result (its turn ended before the limit) does not clear a fresh limit", () => {
    const acc = vaultAccount('claude-a');
    const a = runOf(acc.id);
    const b = runOf(acc.id);
    // Run A hits the 5 h limit (Claude: rate_limit_event rejected, no unifiedWindows), reset in 3 h.
    const adapter = new ClaudeCodeAdapter({ now: () => new Date(clock) } as never);
    const evs = adapter.parse(
      JSON.stringify({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: (NOW + 3 * H) / 1000, rateLimitType: 'five_hour' },
      }),
    );
    for (const ev of evs) svc.observe(a, ev);
    expect(svc.load(acc.id).state).toBe('limited');
    // 20 s later run B (parallel dev run on the same account) ends its last turn: its result arrives ok.
    clock += 20_000;
    svc.observe(b, { kind: 'result', ok: true, summary: 'done' } as never);
    // The scheduler must not place the next run on the account.
    expect(svc.select(q())).toBeUndefined();
  });
});

describe('sched: 5 h room check ignores runs in flight on the account (VM-1655)', () => {
  it('a window with room for one run does not take a third while two are running on it', () => {
    const acc = vaultAccount('claude-a');
    // $5 counted at 50 % → capacity $10, $5 left.
    mdb.repos.accounts.update(acc.id, {
      provider_limits: {
        windows: [{ name: 'five_hour', utilization: 0.5, resets_at: iso(NOW + H), status: null, window_minutes: null }],
        updated_at: iso(NOW),
      },
      usage_windows: {
        ...svc.load(acc.id).usage_windows,
        five_hour: { ...svc.load(acc.id).usage_windows.five_hour, window_start: iso(NOW - 4 * H), cost_usd: 5 },
      },
    });
    // Dev runs cost about $3 each.
    for (const cost of [2.5, 3, 3.5]) {
      const r = runOf(acc.id);
      mdb.repos.runs.update(r.id, { status: 'succeeded', ended_at: iso(NOW - H), usage: { ...r.usage, cost_usd: cost } } as never);
    }
    expect(svc.select(q())?.id).toBe(acc.id); // the first run fits
    runOf(acc.id); // started (parallel.dev_runs > 1), nothing spent yet
    runOf(acc.id); // and a second one
    // $5 left, two runs of ~$3 already in flight: a third start lands in a window that is used up.
    expect(svc.select(q())).toBeUndefined();
  });
});
