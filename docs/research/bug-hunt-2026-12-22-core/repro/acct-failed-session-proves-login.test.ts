// VM-2222: a session that failed without reaching the provider (no network on the node) counts as proof of the login:
// `nodeLoginOk` runs on every `result` event, also on `ok: false`. The account loses its "not checked" state and the
// periodic login check skips it for 3 h, although nothing ever authenticated. A login kept on a node never shows "not
// checked" (its device login proved it once), but its check is skipped the same way.
// Expected: `checked_at` / `last_ok_at` only from "a session that authenticated" (accountUnchecked, SPEC §4.9 VM-2189,
// SPEC §17.30.1). Both failed results are real: OFFLINE is what Claude Code 2.1.354 printed (exit 1) with a local
// address nobody listens on as its API and a made-up token, shortened to the fields that matter; `resume-not-found` is
// the repo's recorded fixture of a resume that ends before any model call.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Account, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../../../../packages/agent-adapters/src/index.js';
import { AccountLoginChecks } from '../../../../packages/master/src/accounts/login-check.js';
import { AccountService } from '../../../../packages/master/src/accounts/service.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { accountUnchecked } from '../../../../packages/shared/src/index.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const WORKED = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'done' });
const OFFLINE = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: true,
  num_turns: 1,
  terminal_reason: 'api_error',
  api_error_status: null,
  api_error: 'connection_failed',
  result: 'API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)',
  total_cost_usd: 0,
  modelUsage: {},
  model_usage_since_last_result: {},
});
const NO_CONVERSATION = readFileSync(
  join(import.meta.dirname, '../../../../packages/agent-adapters/test/fixtures/claude/resume-not-found.jsonl'),
  'utf8',
);

let mdb: MasterDatabase;
let svc: AccountService;
let asked: string[];
beforeEach(() => {
  mdb = memoryDb();
  asked = [];
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => NOW });
  vault.put({ name: 'TOKEN_SUB', value: 'sk-ant-oat01-fake' }); // secret-scan: allow (fake)
});
afterEach(() => mdb.close());

/** One session of a new account whose CLI printed `output`; then the periodic login check runs. */
async function session(login: 'vault' | 'node', output: string) {
  const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const a = svc.create(
    login === 'vault'
      ? { provider: 'claude', name: 'claude-max', kind: 'subscription', secret: 'TOKEN_SUB' }
      : { provider: 'claude', name: 'claude-max', kind: 'subscription' },
    'owner',
  );
  if (login === 'node') mdb.repos.accounts.update(a.id, { nodes: [node.id] } as never);
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'opus',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    account_id: a.id,
  } as never) as Run;
  const shown = () => (accountUnchecked(svc.load(a.id)) ? 'not checked' : 'ok');
  expect(shown()).toBe(login === 'vault' ? 'not checked' : 'ok');
  const adapter = new ClaudeCodeAdapter();
  for (const line of output.split('\n').filter(Boolean))
    for (const ev of adapter.parse(line)) svc.observe(run, ev as never);
  const after = svc.load(a.id) as Account;
  const state = { shown: shown(), proven: !!(after.checked_at ?? after.node_states[node.id]?.last_ok_at) };
  await new AccountLoginChecks({
    accounts: svc,
    nodes: {
      canCheckAccountAuth: () => true,
      accountAuthCheck: async () => (asked.push('node'), { status: 'unchecked' as const }),
    },
    fetch: async () => (asked.push('provider'), { status: 503, ok: false, json: async () => ({}) }),
    now: () => NOW + 3_600_000,
  }).pass();
  return { ...state, asked };
}

describe('a token in the vault', () => {
  it('control: a session that worked proves the login; the check an hour later skips it', async () => {
    expect(await session('vault', WORKED)).toEqual({ shown: 'ok', proven: true, asked: [] });
  });

  it('a session that never reached the provider leaves the login unproven and the check asks', async () => {
    expect(await session('vault', OFFLINE)).toEqual({ shown: 'not checked', proven: false, asked: ['provider'] });
  });

  it('a resume that ended before any model call leaves the login unproven and the check asks', async () => {
    expect(await session('vault', NO_CONVERSATION)).toEqual({
      shown: 'not checked',
      proven: false,
      asked: ['provider'],
    });
  });
});

describe('a login kept on the node', () => {
  it('control: a session that worked proves the login; the check an hour later skips it', async () => {
    expect(await session('node', WORKED)).toEqual({ shown: 'ok', proven: true, asked: [] });
  });

  it('a session that never reached the provider leaves the login unproven and the check asks', async () => {
    expect(await session('node', OFFLINE)).toEqual({ shown: 'ok', proven: false, asked: ['node'] });
  });
});
