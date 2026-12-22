// VM-2222: Claude Code reports every HTTP 429 as an assistant error `rate_limit`, also one that is no used-up plan
// limit: "Server is temporarily limiting requests (not your usage limit)", "Request rejected (429) · this may be a
// temporary capacity issue" (both in Claude Code's error reference, shown after its own retries). The adapter takes each
// as a used-up plan window without a reset, so the account is `limited` for the default hour, for every project. The
// same for Codex with an API key: "Rate limit reached … Please try again in 11.054s".
// Expected: a short throttle takes the account out for minutes at most (or only this run fails).
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../../../../packages/agent-adapters/src/claude.js';
import { CodexAdapter } from '../../../../packages/agent-adapters/src/codex.js';
import { AccountService } from '../../../../packages/master/src/accounts/service.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

/** The lines Claude Code 2.1.337 printed for a 429 without usage-limit headers (VM-823), with another error text. */
const RECORDED_TEXT = 'API Error: Request rejected (429) · Rate limit exceeded';
const refused = (text: string) =>
  readFileSync(new URL('../../vm-823/fixtures/claude-code-anthropic-compat-429.jsonl', import.meta.url), 'utf8')
    .replaceAll(RECORDED_TEXT, text)
    .split('\n')
    .filter(Boolean);

let now: number;
let mdb: MasterDatabase;
let svc: AccountService;
let run: Run;
beforeEach(() => {
  now = Date.parse('2026-12-22T10:00:00Z');
  mdb = memoryDb();
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => now });
  vault.put({ name: 'TOKEN_SUB', value: 'sk-ant-oat01-fake-token' }); // secret-scan: allow (fake)
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  const account = svc.create(
    { provider: 'claude', name: 'claude-max', kind: 'subscription', secret: 'TOKEN_SUB' },
    'owner',
  );
  run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-opus-5-6',
    effort: 'low',
    status: 'running',
    account_id: account.id,
  } as never) as Run;
});
afterEach(() => mdb.close());

/** What the node and the master do with the CLI's lines; `minutes` = how long the account is out from now on. */
function feed(
  lines: string[],
  adapter: Pick<ClaudeCodeAdapter, 'parse'> = new ClaudeCodeAdapter({ now: () => new Date(now) }),
) {
  for (const ev of lines.flatMap((l) => adapter.parse(l))) svc.observe(run, ev);
  const a = mdb.repos.accounts.get(run.account_id!)!;
  if (a.state === 'ok') return { state: a.state, minutes: 0 };
  return { state: a.state, minutes: a.limited_until ? (Date.parse(a.limited_until) - now) / 60_000 : Infinity };
}

describe('Claude Code error "rate_limit" (HTTP 429)', () => {
  it('control: a used-up plan window limits the account until its reset', () => {
    expect(feed(refused("You've hit your 5-hour limit · resets 7pm (UTC)"))).toEqual({
      state: 'limited',
      minutes: 540,
    });
  });

  it('control: a used-up plan window without a reset time limits the account for the default hour', () => {
    expect(feed(refused("You've hit your weekly limit"))).toEqual({ state: 'limited', minutes: 60 });
  });

  it.each([
    'API Error: Server is temporarily limiting requests (not your usage limit)',
    'API Error: Request rejected (429) · this may be a temporary capacity issue',
  ])('a short throttle takes the account out for minutes at most: %s', (text) => {
    expect(refused(text).join('\n')).toContain(text);
    expect(feed(refused(text)).minutes).toBeLessThanOrEqual(10);
  });
});

describe('Codex', () => {
  // The text is from Codex's own tests (codex-api, `rate_limit_error_preserves_retry_delay`): an API key's tokens per
  // minute, over in 11 seconds.
  const text =
    'Rate limit reached for gpt-5.1 in organization org-AAA on tokens per min (TPM): Limit 30000, Used 22999, ' +
    'Requested 12528. Please try again in 11.054s. Visit https://platform.openai.com/account/rate-limits to learn more.';

  it('a limit per minute takes the account out for minutes at most', () => {
    const lines = [{ type: 'error', message: text }, { type: 'turn.failed', error: { message: text } }];
    const codex = new CodexAdapter({ now: () => new Date(now) });
    expect(feed(lines.map((l) => JSON.stringify(l)), codex).minutes).toBeLessThanOrEqual(10);
  });
});
