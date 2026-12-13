// Account registry (task 41): credential rules, selection, session env, state from transcripts.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import { DEFAULT_CONFIG, windowCapacity, type Project, type Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { SecretVault } from '../secrets/vault.js';
import { MemoryTranscriptStore, TranscriptService } from '../transcripts/index.js';
import { AccountService, DEFAULT_LIMIT_BACKOFF_MS } from './service.js';

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
let mdb: MasterDatabase;
let vault: SecretVault;
let events: EventBus;
let svc: AccountService;
let clock: number;
let project: Project;
let other: Project;
const node = (name: string) =>
  mdb.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64', labels: {}, capabilities: {} } as never);

beforeEach(() => {
  mdb = memoryDb();
  clock = NOW;
  vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  svc = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => clock });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  other = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
});
afterEach(() => mdb.close());

function runOf(accountId: string | null, projectId = project.id): Run {
  return mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    ...(accountId ? { account_id: accountId } : {}),
  } as never);
}

/** A vault-backed Claude account: usable on every node. */
function vaultAccount(name: string) {
  const secret = `TOKEN_${name.toUpperCase().replace(/-/g, '_')}`;
  vault.put({ name: secret, value: 'sk-ant-oat01-abcdef' });
  return svc.create({ provider: 'claude', name, kind: 'subscription', secret }, 'owner');
}

describe('AccountService credentials', () => {
  it('enforces the credential rules per provider and kind', () => {
    expect(() => svc.create({ provider: 'claude', name: 'c', kind: 'api_key' }, 'owner')).toThrow(/needs `secret`/);
    expect(() =>
      svc.create({ provider: 'codex', name: 'x', kind: 'subscription', secret: 'CODEX_TOKEN' }, 'owner'),
    ).toThrow(/device login/);
    expect(() =>
      svc.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'MISSING' }, 'owner'),
    ).toThrow(/vault secret MISSING not found/);
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
    const a = svc.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    expect(a).toMatchObject({ secret: 'CLAUDE_SETUP_TOKEN', state: 'ok', state_reason: null, nodes: [] });
    expect(() => svc.create({ provider: 'claude', name: 'claude-main', kind: 'subscription' }, 'owner')).toThrow(
      /already exists/,
    );
    const [ev] = mdb.repos.events.list({ type: 'account.created' });
    expect(ev?.summary).toContain('vault CLAUDE_SETUP_TOKEN');
    expect(JSON.stringify(ev)).not.toContain('sk-ant-oat01');
  });

  it('delivers vault credentials under the provider env names; node logins add nothing', () => {
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: ' sk-ant-oat01-abcdef\n' });
    vault.put({ name: 'OPENAI_KEY', value: 'sk-proj-123456' });
    const claude = svc.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const key = svc.create({ provider: 'codex', name: 'codex-key', kind: 'api_key', secret: 'OPENAI_KEY' }, 'o');
    const login = svc.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
    expect(svc.sessionEnv(runOf(claude.id))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-abcdef' });
    expect(svc.sessionEnv(runOf(key.id))).toEqual({
      CODEX_API_KEY: 'sk-proj-123456',
      OPENAI_API_KEY: 'sk-proj-123456',
    });
    expect(svc.sessionEnv(runOf(login.id))).toEqual({});
    expect(svc.sessionEnv(runOf(null))).toEqual({});
    // Restricted to another project: refused, not silently empty.
    svc.update(claude, { allowed_projects: ['beta'] }, 'owner');
    expect(() => svc.sessionEnv(runOf(claude.id))).toThrow(/not allowed/);
    expect(svc.sessionEnv(runOf(claude.id, other.id))).toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    vault.delete('CLAUDE_SETUP_TOKEN');
    expect(() => svc.sessionEnv(runOf(claude.id, other.id))).toThrow(/CLAUDE_SETUP_TOKEN is missing/);
  });
});

describe('AccountService.present (VM-1323)', () => {
  it('flags a vault-backed account whose secret is gone; node logins and present secrets carry no flag', () => {
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
    const acc = svc.create(
      { provider: 'claude', name: 'claude-max', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const node = svc.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
    expect(svc.present(acc).secret_missing).toBeUndefined();
    expect(svc.present(node).secret_missing).toBeUndefined();
    vault.delete('CLAUDE_SETUP_TOKEN');
    expect(svc.present(svc.load(acc.id)).secret_missing).toBe(true);
    // Never stored: the record itself stays as it was.
    expect(mdb.repos.accounts.get(acc.id)).not.toHaveProperty('secret_missing');
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-again' });
    expect(svc.present({ ...svc.load(acc.id), secret_missing: true }).secret_missing).toBeUndefined();
  });
});

describe('AccountService credential in one step (task 527)', () => {
  it('stores the credential as VIBEM_ACCOUNT_<NAME> (no project scope), never in events; removed with the account', () => {
    const a = svc.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', credential: ' sk-ant-oat01-onestep\n' },
      'owner',
    );
    expect(a.secret).toBe('VIBEM_ACCOUNT_CLAUDE_MAIN');
    expect(vault.get('VIBEM_ACCOUNT_CLAUDE_MAIN')?.project_ids).toEqual([]);
    expect(svc.sessionEnv(runOf(a.id))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-onestep' });
    expect(JSON.stringify(mdb.repos.events.list({ limit: 50 }))).not.toContain('onestep');
    // Both, or a credential for a Codex subscription (device login only): refused, nothing stored.
    expect(() =>
      svc.create({ provider: 'claude', name: 'c2', kind: 'subscription', secret: 'X', credential: 'tok' }, 'owner'),
    ).toThrow(/either/);
    expect(() =>
      svc.create({ provider: 'codex', name: 'cx', kind: 'subscription', credential: 'tok' }, 'owner'),
    ).toThrow(/device login/);
    expect(vault.get('VIBEM_ACCOUNT_CX')).toBeUndefined();
    // A name another account's secret already uses gets a suffix.
    vault.put({ name: 'VIBEM_ACCOUNT_KEY', value: 'unrelated' });
    const k = svc.create({ provider: 'codex', name: 'key', kind: 'api_key', credential: 'sk-proj-1' }, 'owner');
    expect(k.secret).toBe('VIBEM_ACCOUNT_KEY_2');
    expect(vault.reveal('VIBEM_ACCOUNT_KEY')).toBe('unrelated');
    svc.delete(a, 'owner');
    expect(vault.get('VIBEM_ACCOUNT_CLAUDE_MAIN')).toBeUndefined();
  });

  it('a fresh credential replaces the secret value and sets the account back to ok; a node login gets its own secret', () => {
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'old' });
    const a = svc.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    mdb.repos.accounts.update(a.id, { state: 'invalid', state_reason: 'token expired' });
    const fixed = svc.update(svc.load(a.id), { credential: 'sk-ant-oat01-new' }, 'owner');
    expect(fixed).toMatchObject({ secret: 'CLAUDE_SETUP_TOKEN', state: 'ok', state_reason: null });
    expect(vault.reveal('CLAUDE_SETUP_TOKEN')).toBe('sk-ant-oat01-new');
    // An owner's own secret is not deleted with the account.
    svc.delete(fixed, 'owner');
    expect(vault.get('CLAUDE_SETUP_TOKEN')).toBeDefined();

    const node = svc.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' }, 'owner');
    const moved = svc.update(node, { credential: 'sk-ant-oat01-pi' }, 'owner');
    expect(moved.secret).toBe('VIBEM_ACCOUNT_CLAUDE_PI');
    expect(vault.reveal('VIBEM_ACCOUNT_CLAUDE_PI')).toBe('sk-ant-oat01-pi');
    expect(vault.get('VIBEM_ACCOUNT_CLAUDE_PI')!.project_ids).toEqual([]);
  });

  it('replacing the token of an owner secret keeps its project scope (task 557)', () => {
    vault.put({ name: 'ANTHROPIC_API_KEY', value: 'sk-ant-api03-old', project_ids: [project.id] });
    const a = svc.create(
      { provider: 'claude', name: 'api-acct', kind: 'api_key', secret: 'ANTHROPIC_API_KEY' },
      'owner',
    );
    svc.update(a, { credential: 'sk-ant-api03-new' }, 'owner');
    expect(vault.reveal('ANTHROPIC_API_KEY')).toBe('sk-ant-api03-new');
    expect(vault.get('ANTHROPIC_API_KEY')!.project_ids).toEqual([project.id]);
  });
});

describe('AccountService selection (SPEC §9)', () => {
  it('gemini (VM-1155): an API key only, delivered as GEMINI_API_KEY + GOOGLE_GENERATIVE_AI_API_KEY, selected for gemini', () => {
    vault.put({ name: 'GEMINI_KEY', value: 'AIza-fake-gemini-0123456789' });
    expect(() => svc.create({ provider: 'gemini', name: 'g-sub', kind: 'subscription' }, 'owner')).toThrow(/API key/);
    const g = svc.create({ provider: 'gemini', name: 'gemini-key', kind: 'api_key', secret: 'GEMINI_KEY' }, 'owner');
    expect(svc.sessionEnv(runOf(g.id))).toEqual({
      GEMINI_API_KEY: 'AIza-fake-gemini-0123456789',
      GOOGLE_GENERATIVE_AI_API_KEY: 'AIza-fake-gemini-0123456789',
    });
    vault.put({ name: 'TOK', value: 'sk-ant-oat01-abcdef' });
    svc.create({ provider: 'claude', name: 'claude-v', kind: 'subscription', secret: 'TOK' }, 'owner');
    const n = node('pi');
    // A vault key works on every node; a claude account never serves a gemini run.
    expect(svc.select({ provider: 'gemini', projectId: project.id, nodeId: n.id })?.name).toBe('gemini-key');
    expect(svc.select({ provider: 'claude', projectId: project.id, nodeId: n.id })?.name).toBe('claude-v');
  });

  it('openrouter (VM-1313): an API key only, delivered as OPENROUTER_API_KEY, selected for openrouter', () => {
    vault.put({ name: 'OR_KEY', value: 'sk-or-v1-fake-0123456789' });
    expect(() => svc.create({ provider: 'openrouter', name: 'or-sub', kind: 'subscription' }, 'owner')).toThrow(
      /API key/,
    );
    const o = svc.create({ provider: 'openrouter', name: 'or-key', kind: 'api_key', secret: 'OR_KEY' }, 'owner');
    expect(svc.sessionEnv(runOf(o.id))).toEqual({ OPENROUTER_API_KEY: 'sk-or-v1-fake-0123456789' });
    const n = node('pi');
    expect(svc.select({ provider: 'openrouter', projectId: project.id, nodeId: n.id })?.name).toBe('or-key');
    expect(svc.select({ provider: 'gemini', projectId: project.id, nodeId: n.id })).toBeUndefined();
  });

  it('credits (VM-1313): a credits window, exhausted when used up, ok again when credits are back', () => {
    vault.put({ name: 'OR_KEY', value: 'sk-or-v1-fake-0123456789' });
    const o = svc.create({ provider: 'openrouter', name: 'or-key', kind: 'api_key', secret: 'OR_KEY' }, 'owner');
    const reset = '2026-12-01T00:00:00.000Z';
    svc.recordCredits(o.id, { limit: 10, remaining: 2.5, usage: 7.5, resetsAt: reset });
    let a = mdb.repos.accounts.get(o.id)!;
    expect(a.state).toBe('ok');
    expect(a.provider_limits?.windows).toEqual([
      { name: 'credits', utilization: 0.75, resets_at: reset, status: 'allowed', window_minutes: null },
    ]);
    svc.recordCredits(o.id, { limit: 10, remaining: 0, usage: 10, resetsAt: reset });
    a = mdb.repos.accounts.get(o.id)!;
    expect(a).toMatchObject({ state: 'exhausted', limited_until: null });
    expect(a.state_reason).toContain("credits used up: $0.00 left of the key's $10.00 limit");
    expect(a.provider_limits?.windows[0]).toMatchObject({ utilization: 1, status: 'rejected' });
    const n = node('pi');
    expect(svc.select({ provider: 'openrouter', projectId: project.id, nodeId: n.id })).toBeUndefined();
    svc.recordCredits(o.id, { limit: 20, remaining: 10, usage: 10, resetsAt: null });
    expect(mdb.repos.accounts.get(o.id)).toMatchObject({ state: 'ok', state_reason: null });
    // A key without a credit limit changes nothing.
    svc.recordCredits(o.id, { limit: null, remaining: null, usage: 99, resetsAt: null });
    expect(mdb.repos.accounts.get(o.id)!.provider_limits?.windows[0]).toMatchObject({ utilization: 0.5 });
  });

  it('a key refused on an integration Test makes an API-key account invalid; a fresh key makes it ok (VM-1351)', () => {
    vault.put({ name: 'OR_KEY', value: 'sk-or-v1-fake-0123456789' });
    const o = svc.create({ provider: 'openrouter', name: 'or-key', kind: 'api_key', secret: 'OR_KEY' }, 'owner');
    svc.recordRefusedKey(o.id, 'the provider refused the API key (HTTP 401)');
    expect(mdb.repos.accounts.get(o.id)).toMatchObject({
      state: 'invalid',
      state_reason: 'the provider refused the API key (HTTP 401) (integration Test)',
    });
    expect(svc.select({ provider: 'openrouter', projectId: project.id, nodeId: node('pi').id })).toBeUndefined();
    svc.update(mdb.repos.accounts.get(o.id)!, { credential: 'sk-or-v1-fake-9876543210' }, 'owner');
    expect(mdb.repos.accounts.get(o.id)).toMatchObject({ state: 'ok', state_reason: null });
    // A subscription (no key of the master's) is never touched.
    const sub = svc.create({ provider: 'claude', name: 'max-x', kind: 'subscription' }, 'owner');
    svc.recordRefusedKey(sub.id, 'refused');
    expect(mdb.repos.accounts.get(sub.id)!.state).toBe('ok');
  });

  it('picks the first usable account in priority order: state, project, node availability', () => {
    vault.put({ name: 'TOK', value: 'sk-ant-oat01-abcdef' });
    const n1 = node('pi');
    const n2 = node('x86');
    const vaultAcc = svc.create(
      { provider: 'claude', name: 'b-vault', kind: 'subscription', secret: 'TOK', priority: 2 },
      'owner',
    );
    const nodeAcc = svc.create({ provider: 'claude', name: 'a-node', kind: 'subscription', priority: 1 }, 'owner');
    mdb.repos.accounts.update(nodeAcc.id, { nodes: [n1.id] });
    // The first account went into limits.account_order (VM-120); this test is about priority.
    mdb.repos.config.put({ limits: { account_order: [] } });
    const q = { provider: 'claude' as const, projectId: project.id, nodeId: n1.id };
    expect(svc.select(q)?.name).toBe('a-node');
    // The node login is not on x86: the vault account works everywhere.
    expect(svc.select({ ...q, nodeId: n2.id })?.name).toBe('b-vault');
    expect(svc.select({ ...q, provider: 'codex' })).toBeUndefined();
    // Limited until a future reset → skipped; once the reset passed it is usable again.
    mdb.repos.accounts.update(nodeAcc.id, { state: 'limited', limited_until: '2026-11-25T13:00:00.000Z' });
    expect(svc.select(q)?.name).toBe('b-vault');
    // A kept limited session moves only within its login kind (VM-1677): a node login's has no vault account.
    expect(svc.select({ ...q, login: 'node' })).toBeUndefined();
    expect(svc.select({ ...q, login: 'vault' })?.name).toBe('b-vault');
    clock = Date.parse('2026-11-25T13:00:01.000Z');
    expect(svc.select(q)?.name).toBe('a-node');
    expect(svc.select({ ...q, login: 'node' })?.name).toBe('a-node');
    // invalid/exhausted never; allowed_projects restricts.
    mdb.repos.accounts.update(nodeAcc.id, { state: 'invalid' });
    svc.update(svc.load(vaultAcc.id), { allowed_projects: [other.slug] }, 'owner');
    expect(svc.select(q)).toBeUndefined();
    expect(svc.select({ ...q, projectId: other.id })?.name).toBe('b-vault');
  });
});

describe('AccountService rename (task VM-46)', () => {
  it('keeps account_order, the pick and the old name working; audits the rename; names stay unique', () => {
    const solo = svc.create({ provider: 'claude', name: 'claude-solo', kind: 'subscription' }, 'owner');
    const spare = svc.create({ provider: 'claude', name: 'claude-spare', kind: 'subscription' }, 'owner');
    mdb.repos.config.put({ limits: { account_order: ['claude-spare', 'claude-solo'] } });
    mdb.repos.projects.update(project.id, {
      config_overrides: { limits: { account_order: ['claude-solo', 'claude-spare'] } },
    });
    const n = node('pi');
    const q = { provider: 'claude' as const, projectId: project.id, nodeId: n.id };
    mdb.repos.accounts.update(solo.id, { nodes: [n.id] } as never);
    mdb.repos.accounts.update(spare.id, { nodes: [n.id] } as never);
    expect(svc.select(q)?.id).toBe(solo.id);

    expect(() => svc.update(svc.load('claude-solo'), { name: 'claude-spare' }, 'owner')).toThrow(/already exists/);
    const renamed = svc.update(svc.load('claude-solo'), { name: 'claude-main' }, 'owner');
    expect(renamed).toMatchObject({ id: solo.id, name: 'claude-main' });
    expect(mdb.repos.config.get()?.data).toMatchObject({ limits: { account_order: ['claude-spare', 'claude-main'] } });
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toMatchObject({
      limits: { account_order: ['claude-main', 'claude-spare'] },
    });
    // Runs still pick it first in this project; the other project follows the global order.
    expect(svc.select(q)?.id).toBe(solo.id);
    expect(svc.select({ ...q, projectId: other.id })?.id).toBe(spare.id);
    const [ev] = mdb.repos.events.list({ type: 'account.renamed' });
    expect(ev).toMatchObject({
      summary: 'account renamed claude-solo → claude-main (account lists in global, alpha)',
      data: { account_id: solo.id, from: 'claude-solo', name: 'claude-main' },
    });
    // The old name still finds it (callers see the new name); a reused old name wins over the alias.
    expect(svc.load('claude-solo').id).toBe(solo.id);
    const reused = svc.create({ provider: 'codex', name: 'claude-solo', kind: 'subscription' }, 'owner');
    expect(svc.load('claude-solo').id).toBe(reused.id);
    expect(() => svc.load('never-existed')).toThrow(/not found/);
  });
});

describe('AccountService state from transcripts', () => {
  it('limit → limited (reset or +1 h), credits → exhausted, node-login auth → node invalid + one inbox item; owner resets', () => {
    const acc = svc.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
    const run = runOf(acc.id);
    const transcripts = new TranscriptService({ repos: mdb.repos, store: new MemoryTranscriptStore(), accounts: svc });
    const n = node('pi');
    mdb.repos.runs.update(run.id, { node_id: n.id } as never);
    let seq = 0;
    const ingest = (ev: object) =>
      transcripts.ingest(n.id, run.id, [
        { seq: ++seq, at: new Date(clock).toISOString(), line: '{}', events: [ev] },
      ] as never);

    ingest({ kind: 'limit', message: 'usage limit', reason: 'usage', resetAt: '2026-11-25T15:00:00.000Z' });
    expect(svc.load(acc.id)).toMatchObject({ state: 'limited', limited_until: '2026-11-25T15:00:00.000Z' });
    // A follow-up without a reset keeps the later stored one (VM-738).
    ingest({ kind: 'limit', message: 'usage limit', reason: 'usage' });
    expect(svc.load(acc.id).limited_until).toBe('2026-11-25T15:00:00.000Z');
    ingest({ kind: 'limit', message: 'insufficient_quota', reason: 'credits' });
    expect(svc.load(acc.id)).toMatchObject({
      state: 'exhausted',
      limited_until: null,
      state_reason: 'insufficient_quota',
    });

    ingest({ kind: 'error', message: 'some tool failed' });
    expect(svc.load(acc.id).state).toBe('exhausted');
    const burnt = 'Your access token could not be refreshed because your refresh token was already used.';
    ingest({ kind: 'error', message: burnt, reason: 'auth' });
    ingest({ kind: 'error', message: burnt, reason: 'auth' });
    // A node login is refused on its node only (task 215); the account keeps its own state.
    expect(svc.load(acc.id)).toMatchObject({ state: 'exhausted' });
    expect(svc.load(acc.id).node_states[n.id]).toMatchObject({ state: 'invalid', reason: burnt });
    const items = mdb.repos.inbox.list({}).filter((i) => i.title === 'Re-login account codex-pi on node pi');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'health',
      urgency: 'urgent',
      run_id: run.id,
      dedup_key: `account:${acc.id}@${n.id}`,
    });
    const states = mdb.repos.events.list({ type: 'account.state', order: 'asc' }).map((e) => e.summary);
    expect(states).toHaveLength(3);
    expect(states[2]).toMatch(/codex-pi on pi: ok → invalid/);

    const reset = svc.update(svc.load(acc.id), { state: 'ok' }, 'owner');
    expect(reset).toMatchObject({ state: 'ok', limited_until: null, state_reason: null, node_states: {} });
    // Back to ok: the node's re-login item is resolved (VM-166).
    expect(mdb.repos.inbox.get(items[0]!.id)).toMatchObject({ status: 'resolved' });
    expect(mdb.repos.inbox.get(items[0]!.id)?.context).toMatch(/Recovered after .*: set back to ok by owner\./);
  });

  it('limited goes back to ok once limited_until passed (list/get) and on a successful result (VM-452)', () => {
    const acc = svc.create({ provider: 'claude', name: 'claude-a', kind: 'subscription' }, 'owner');
    const run = runOf(acc.id);
    svc.observe(run, { kind: 'limit', message: 'usage limit', reason: 'usage', resetAt: '2026-11-25T13:00:00.000Z' });
    // Inside the window: still limited, on every read.
    clock = Date.parse('2026-11-25T12:59:59.000Z');
    expect(svc.load(acc.id)).toMatchObject({ state: 'limited', limited_until: '2026-11-25T13:00:00.000Z' });
    expect(svc.list()[0]).toMatchObject({ state: 'limited' });
    // An error result says nothing about the limit.
    svc.observe(run, { kind: 'result', ok: false, summary: 'limit' });
    expect(svc.load(acc.id).state).toBe('limited');
    // The reset passed: list and get report ok and store it, with one account.state event limited → ok.
    clock = Date.parse('2026-11-25T13:00:00.000Z');
    expect(svc.list()[0]).toMatchObject({ state: 'ok', limited_until: null, state_reason: null });
    expect(mdb.repos.accounts.get(acc.id)).toMatchObject({ state: 'ok', limited_until: null });
    expect(svc.load(acc.id).state).toBe('ok');
    let states = mdb.repos.events.list({ type: 'account.state', order: 'asc' });
    expect(states.map((e) => e.summary)).toEqual([
      'account claude-a: ok → limited until 2026-11-25T13:00:00.000Z',
      'account claude-a: limited → ok (the limit window reset)',
    ]);
    expect(states[1]!.data).toMatchObject({ previous: 'limited', account: { state: 'ok' } });

    // A successful result of a run of a limited account clears the limit before its reset.
    svc.observe(run, { kind: 'limit', message: 'usage limit', reason: 'usage', resetAt: '2026-11-25T18:00:00.000Z' });
    expect(mdb.repos.accounts.get(acc.id)?.state).toBe('limited');
    svc.observe(run, { kind: 'result', ok: true });
    expect(mdb.repos.accounts.get(acc.id)).toMatchObject({ state: 'ok', limited_until: null });
    states = mdb.repos.events.list({ type: 'account.state', order: 'asc' });
    expect(states.at(-1)).toMatchObject({
      summary: `account claude-a: limited → ok (run ${run.id} succeeded)`,
      run_id: run.id,
      data: { previous: 'limited' },
    });
    // Another result on an ok account publishes nothing more; exhausted/invalid are not touched by results.
    svc.observe(run, { kind: 'result', ok: true });
    mdb.repos.accounts.update(acc.id, { state: 'exhausted' });
    svc.observe(run, { kind: 'result', ok: true });
    expect(svc.load(acc.id).state).toBe('exhausted');
    expect(mdb.repos.events.list({ type: 'account.state' })).toHaveLength(states.length);
  });

  it('a limit without a reset never shortens a stored later reset; alone it gets +1 h (VM-738)', () => {
    const acc = vaultAccount('claude-w');
    const run = runOf(acc.id);
    const weekly = '2026-11-28T09:00:00.000Z';
    svc.observe(run, { kind: 'limit', message: 'usage limit (seven_day)', reason: 'usage', resetAt: weekly });
    svc.observe(run, { kind: 'limit', message: "You've hit your weekly limit", reason: 'usage' });
    svc.observe(run, { kind: 'limit', message: "You've hit your weekly limit", reason: 'usage' });
    expect(svc.load(acc.id)).toMatchObject({ state: 'limited', limited_until: weekly });
    // An earlier explicit reset does not shorten it either; a later one extends it.
    svc.observe(run, { kind: 'limit', message: 'resets 3pm', reason: 'usage', resetAt: '2026-11-25T15:00:00.000Z' });
    expect(svc.load(acc.id).limited_until).toBe(weekly);
    svc.observe(run, { kind: 'limit', message: 'x', reason: 'usage', resetAt: '2026-11-29T09:00:00.000Z' });
    expect(svc.load(acc.id).limited_until).toBe('2026-11-29T09:00:00.000Z');
    expect(mdb.repos.events.list({ type: 'account.state', order: 'asc' }).map((e) => e.summary)).toEqual([
      `account claude-w: ok → limited until ${weekly}`,
      'account claude-w: limited → limited until 2026-11-29T09:00:00.000Z',
    ]);
    // Placement skips it until that reset.
    const q = { provider: 'claude' as const, projectId: project.id, nodeId: 'n1' };
    clock = Date.parse('2026-11-29T08:59:00.000Z');
    expect(svc.select(q)).toBeUndefined();
    expect(svc.explain(q)).toBe('claude-w limited until 2026-11-29T09:00:00.000Z');
    clock = Date.parse('2026-11-29T09:00:00.000Z');
    expect(svc.select(q)?.id).toBe(acc.id);

    // A past stored reset does not hold a new limit back: the default +1 h applies.
    svc.observe(run, { kind: 'limit', message: 'usage limit', reason: 'usage' });
    expect(svc.load(acc.id).limited_until).toBe(new Date(clock + DEFAULT_LIMIT_BACKOFF_MS).toISOString());
  });

  it('the replayed weekly-limit Claude transcript leaves the account limited until the reset in it (VM-738)', () => {
    clock = Date.parse('2026-12-04T06:22:00.000Z');
    const acc = svc.create({ provider: 'claude', name: 'claude-team', kind: 'subscription' }, 'owner');
    const run = runOf(acc.id);
    const adapter = new ClaudeCodeAdapter({ now: () => new Date(clock) });
    const lines = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'agent-adapters', 'test', 'fixtures', 'claude', 'weekly-limit.jsonl'),
      'utf8',
    ).split('\n');
    const evs = lines.flatMap((l) => adapter.parse(l));
    // Every limit event carries the reset (the rate_limit_event's resetsAt and the dated message) ...
    const limits = evs.filter((e) => e.kind === 'limit');
    expect(limits.length).toBeGreaterThanOrEqual(3);
    for (const l of limits) expect(l).toMatchObject({ resetAt: '2026-12-06T09:00:00.000Z' });
    // ... and the CLI's result of the limit hit is not a success that would clear the limit.
    expect(evs.filter((e) => e.kind === 'result')).toEqual([expect.objectContaining({ ok: false })]);
    for (const ev of evs) svc.observe(run, ev);
    expect(svc.load(acc.id)).toMatchObject({ state: 'limited', limited_until: '2026-12-06T09:00:00.000Z' });
    // Even with text the adapter cannot date, follow-ups keep the stored reset.
    svc.observe(run, { kind: 'limit', message: 'usage limit reached', reason: 'usage' });
    clock += 2 * 3_600_000;
    expect(svc.load(acc.id)).toMatchObject({ state: 'limited', limited_until: '2026-12-06T09:00:00.000Z' });
  });

  it('ignores runs without an account', () => {
    const run = runOf(null);
    svc.observe(run, { kind: 'error', message: 'x', reason: 'auth' });
    expect(mdb.repos.events.list({ type: 'account.state' })).toHaveLength(0);
  });
});

describe('AccountService.syncNodeLogins (heartbeat accounts)', () => {
  it('adds and removes the node on node-login accounts matched by id or name; vault accounts untouched', () => {
    vault.put({ name: 'TOK', value: 'sk-ant-oat01-abcdef' });
    const pi = node('pi');
    const byName = svc.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
    const byId = svc.create({ provider: 'claude', name: 'claude-oauth', kind: 'subscription' }, 'owner');
    const vaultAcc = svc.create({ provider: 'claude', name: 'claude-vault', kind: 'subscription', secret: 'TOK' }, 'o');
    const changed = svc.syncNodeLogins(pi.id, ['codex/codex-pi', `claude/${byId.id}`, 'claude/claude-vault']);
    expect(changed.map((a) => a.name).sort()).toEqual(['claude-oauth', 'codex-pi']);
    expect(svc.load(byName.id).nodes).toEqual([pi.id]);
    expect(svc.load(vaultAcc.id).nodes).toEqual([]);
    // Unchanged report → no writes; a provider mismatch does not count.
    expect(svc.syncNodeLogins(pi.id, ['codex/codex-pi', `claude/${byId.id}`])).toEqual([]);
    expect(svc.syncNodeLogins(pi.id, ['claude/codex-pi'])).toHaveLength(2);
    expect(svc.load(byName.id).nodes).toEqual([]);
    expect(mdb.repos.events.list({ type: 'account.updated' }).length).toBe(4);
  });
});

describe('AccountService plans (VM-970)', () => {
  it("a node's login reports the plan; the owner's wins and null hands it back to the provider", () => {
    const pi = node('pi');
    const a = svc.create({ provider: 'claude', name: 'claude-max', kind: 'subscription' }, 'owner');
    svc.syncNodeLogins(pi.id, [`claude/${a.id}`], { [`claude/${a.id}`]: 'max_20x' });
    expect(svc.load(a.id)).toMatchObject({ plan: 'max_20x', plan_source: 'provider' });
    const ev = mdb.repos.events.list({ type: 'account.updated' }).map((e) => e.summary);
    expect(ev).toContain(`account claude-max: plan Max 20x (from its login on node ${pi.id})`);
    // Same plan again → no write; the owner's choice is kept against the login's.
    expect(svc.syncNodeLogins(pi.id, [`claude/${a.id}`], { [`claude/${a.id}`]: 'max_20x' })).toEqual([]);
    svc.update(svc.load(a.id), { plan: 'max_5x' }, 'owner');
    expect(svc.load(a.id)).toMatchObject({ plan: 'max_5x', plan_source: 'owner' });
    svc.syncNodeLogins(pi.id, [`claude/${a.id}`], { [`claude/${a.id}`]: 'max_20x' });
    expect(svc.load(a.id).plan).toBe('max_5x');
    svc.update(svc.load(a.id), { plan: null }, 'owner');
    expect(svc.load(a.id)).toMatchObject({ plan: null, plan_source: null });
    svc.syncNodeLogins(pi.id, [`claude/${a.id}`], { [`claude/${a.id}`]: 'max_20x' });
    expect(svc.load(a.id)).toMatchObject({ plan: 'max_20x', plan_source: 'provider' });
    // A malformed plan from a node is ignored.
    svc.syncNodeLogins(pi.id, [`claude/${a.id}`], { [`claude/${a.id}`]: 'Max 20x!' });
    expect(svc.load(a.id).plan).toBe('max_20x');
  });
});

describe('AccountService node-login state (task 215)', () => {
  it("the recorded Codex '401 Unauthorized' stream refuses the node login with one inbox item (task 293)", () => {
    const pi = node('pi');
    const codex = svc.create({ provider: 'codex', name: 'codex-mock', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(codex.id, { nodes: [pi.id] });
    const run = { ...runOf(codex.id), node_id: pi.id };
    const adapter = new CodexAdapter();
    const lines = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'agent-adapters', 'test', 'fixtures', 'codex', 'recorded-401.jsonl'),
      'utf8',
    ).split('\n');
    for (const ev of lines.flatMap((l) => adapter.parse(l))) svc.observe(run, ev);
    expect(svc.load(codex.id).node_states[pi.id]).toMatchObject({
      state: 'invalid',
      reason: expect.stringMatching(/^unexpected status 401 Unauthorized/),
    });
    expect(mdb.repos.inbox.list({}).filter((i) => i.title === 'Re-login account codex-mock on node pi')).toHaveLength(
      1,
    );
  });

  it('an auth failure refuses only that node; placement uses other nodes; re-login on the node resets it', () => {
    const pi = node('pi');
    const x86 = node('x86');
    const codex = svc.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
    mdb.repos.accounts.update(codex.id, { nodes: [pi.id, x86.id] });
    const q = (nodeId: string) => ({ provider: 'codex' as const, projectId: project.id, nodeId });
    const run = { ...runOf(codex.id), node_id: pi.id };

    // A session that authenticated: last_ok_at for the pair.
    svc.observe(run, { kind: 'result', ok: true } as never);
    expect(svc.load(codex.id).node_states[pi.id]).toMatchObject({
      state: 'ok',
      last_ok_at: new Date(NOW).toISOString(),
    });

    clock += 60_000;
    svc.observe(run, { kind: 'error', reason: 'auth', message: 'refresh token was already used' } as never);
    const refused = svc.load(codex.id);
    expect(refused.state).toBe('ok');
    expect(refused.node_states[pi.id]).toEqual({
      state: 'invalid',
      reason: 'refresh token was already used',
      invalid_at: new Date(NOW + 60_000).toISOString(),
      last_ok_at: new Date(NOW).toISOString(),
    });
    expect(svc.select(q(pi.id))).toBeUndefined();
    expect(svc.select(q(x86.id))?.id).toBe(codex.id);
    // One inbox item per transition, naming the node and the commands.
    svc.observe(run, { kind: 'error', reason: 'auth', message: 'again' } as never);
    svc.observe(run, { kind: 'result', ok: false } as never);
    const items = mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.title.startsWith('Re-login'));
    expect(items.map((i) => i.title)).toEqual(['Re-login account codex-pi on node pi']);
    expect(items[0]!.context).toContain('vibem account set codex-pi --state ok --node pi');
    // The item names the account and node, so the inbox can offer Re-login (task 555).
    expect(items[0]).toMatchObject({ type: 'health', account_id: codex.id, node_id: pi.id, created_by: 'system' });
    expect(svc.load(codex.id).node_states[pi.id]?.state).toBe('invalid');

    // `vibem account set codex-pi --state ok --node pi`
    expect(() => svc.update(svc.load(codex.id), { node: 'pi' }, 'owner')).toThrow(/only goes with `state: ok`/);
    expect(() => svc.update(svc.load(codex.id), { state: 'ok', node: 'nope' }, 'owner')).toThrow(/node not found/);
    const reset = svc.update(svc.load(codex.id), { state: 'ok', node: 'pi' }, 'owner');
    expect(reset.node_states[pi.id]).toBeUndefined();
    expect(mdb.repos.inbox.get(items[0]!.id)?.status).toBe('resolved');
    expect(svc.select(q(pi.id))?.id).toBe(codex.id);
    const types = mdb.repos.events.list({ limit: 50 }).map((e) => e.summary);
    expect(types).toEqual(
      expect.arrayContaining([
        'account codex-pi on pi: ok → invalid (refresh token was already used)',
        'account codex-pi on pi: invalid → ok',
      ]),
    );
  });

  it('a vault credential is one credential everywhere: an auth failure invalidates the whole account', () => {
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
    const pi = node('pi');
    const claude = svc.create(
      { provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    svc.observe({ ...runOf(claude.id), node_id: pi.id }, {
      kind: 'error',
      reason: 'auth',
      message: 'bad token',
    } as never);
    expect(svc.load(claude.id)).toMatchObject({ state: 'invalid', node_states: {} });
    const item = mdb.repos.inbox.list({ status: 'open' }).find((i) => i.title === 'Re-login account claude-main');
    expect(item).toMatchObject({
      type: 'health',
      account_id: claude.id,
      node_id: null,
      dedup_key: `account:${claude.id}`,
    });
    // A fresh credential (the inbox's Re-login, task 555) answers the item.
    expect(svc.update(svc.load(claude.id), { credential: 'sk-ant-oat01-fresh' }, 'owner').state).toBe('ok');
    expect(mdb.repos.inbox.get(item!.id)?.status).toBe('resolved');
    // `--state ok` without a node clears everything.
    expect(svc.update(svc.load(claude.id), { state: 'ok' }, 'owner')).toMatchObject({ state: 'ok', node_states: {} });
  });
});

describe('logins cut off by a master restart (task 290)', () => {
  it('a login_started without an outcome is reported failed on start; finished ones are left alone', () => {
    const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const a = mdb.repos.accounts.create({ provider: 'codex', name: 'codex-a', kind: 'subscription' });
    const b = mdb.repos.accounts.create({ provider: 'codex', name: 'codex-b', kind: 'subscription' });
    const c = mdb.repos.accounts.create({ provider: 'codex', name: 'codex-c', kind: 'subscription' });
    const started = (id: string) =>
      events.publish({
        type: 'account.login_started',
        actor: 'owner',
        node_id: node.id,
        summary: 'started',
        data: { account_id: id, node_id: node.id },
      });
    started(a.id);
    started(b.id);
    started(c.id);
    svc.loginDone(node.id, { account_id: b.id, ok: false, error: 'denied' });
    svc.loginDone(node.id, { account_id: c.id, ok: true });
    expect(svc.failInterruptedLogins()).toBe(1);
    const failed = mdb.repos.events
      .list({ type: 'account.login_failed', order: 'asc' })
      .map((e) => e.data as { account_id: string; error: string });
    expect(failed.map((f) => f.account_id)).toEqual([b.id, a.id]);
    expect(failed[1]!.error).toBe('the master restarted during the login; start it again');
    // Idempotent: the failure is an outcome now.
    expect(svc.failInterruptedLogins()).toBe(0);
  });
});

describe('AccountService provider limits (task 528)', () => {
  it('the recorded Claude stream fills the account-wide windows; a later partial report keeps the other window', () => {
    const acc = svc.create({ provider: 'claude', name: 'claude-limits', kind: 'subscription' }, 'owner');
    expect(svc.load(acc.id).provider_limits).toBeNull();
    const adapter = new ClaudeCodeAdapter();
    const lines = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'agent-adapters', 'test', 'fixtures', 'claude', 'tool-call.jsonl'),
      'utf8',
    ).split('\n');
    for (const ev of lines.flatMap((l) => adapter.parse(l))) svc.observe(runOf(acc.id), ev);
    const limits = svc.load(acc.id).provider_limits!;
    expect(limits.updated_at).toBe(new Date(clock).toISOString());
    expect(limits.windows).toEqual([
      {
        name: 'five_hour',
        utilization: 0.34,
        resets_at: new Date(1795609800 * 1000).toISOString(),
        status: 'allowed',
        window_minutes: null,
      },
      {
        name: 'seven_day',
        utilization: 0.09,
        resets_at: new Date(1795834800 * 1000).toISOString(),
        status: 'allowed',
        window_minutes: null,
      },
    ]);
    // Still `ok`: a report below the limit never limits the account.
    expect(svc.load(acc.id).state).toBe('ok');
    svc.observe(runOf(acc.id), { kind: 'rate_windows', windows: [{ name: 'five_hour', utilization: 0.5 }] });
    expect(svc.load(acc.id).provider_limits!.windows.map((w) => [w.name, w.utilization])).toEqual([
      ['five_hour', 0.5],
      ['seven_day', 0.09],
    ]);
  });
});

describe('AccountService on/off switch (VM-739)', () => {
  it('a switched-off account is not usable for any mode, explain names it; on again restores it', () => {
    const a = vaultAccount('claude-a');
    const b = vaultAccount('claude-b');
    svc.update(a, { enabled: false }, 'owner');
    const modes = [undefined, 'dev', 'test', 'merge', 'controller', 'global_controller', 'chat'] as const;
    for (const mode of modes) {
      const q = { provider: 'claude' as const, projectId: project.id, nodeId: 'n1', ...(mode ? { mode } : {}) };
      expect(svc.select(q)?.id, mode).toBe(b.id);
    }
    svc.update(svc.load(b.id), { enabled: false }, 'owner');
    const q = { provider: 'claude' as const, projectId: project.id, nodeId: 'n1' };
    expect(svc.select(q)).toBeUndefined();
    expect(svc.explain(q)).toBe('claude-a disabled, claude-b disabled');
    // Limit events still update the state of a switched-off account; it stays off.
    svc.observe(runOf(a.id), { kind: 'limit', message: 'x', reason: 'usage', resetAt: '2026-11-25T15:00:00.000Z' });
    expect(svc.load(a.id)).toMatchObject({ enabled: false, state: 'limited' });
    svc.update(svc.load(b.id), { enabled: true }, 'owner');
    expect(svc.select(q)?.id).toBe(b.id);
  });
});

describe('AccountService provider-reported full windows (VM-738)', () => {
  const weekly = '2026-11-29T09:00:00.000Z';
  const q = () => ({ provider: 'claude' as const, projectId: project.id, nodeId: 'n1' });

  it('a 5 h or weekly window at 100 % with a future reset limits the account until that reset', () => {
    const acc = vaultAccount('claude-p');
    svc.recordProviderLimits(acc.id, [
      { name: 'five_hour', utilization: 0, resetsAt: '2026-11-25T14:00:00.000Z' },
      { name: 'seven_day', utilization: 1, resetsAt: weekly, status: 'rejected' },
    ]);
    expect(svc.load(acc.id)).toMatchObject({ state: 'limited', limited_until: weekly });
    expect(svc.select(q())).toBeUndefined();
    expect(svc.explain(q())).toBe(`claude-p limited until ${weekly} (provider window at 100%)`);
    const [ev] = mdb.repos.events.list({ type: 'account.state' });
    expect(ev).toMatchObject({ summary: `account claude-p: ok → limited until ${weekly}`, run_id: null });
    // A successful result (a run that finished before the limit) does not clear it while the window is full.
    svc.observe(runOf(acc.id), { kind: 'result', ok: true });
    expect(svc.load(acc.id).state).toBe('limited');
    clock = Date.parse(weekly);
    expect(svc.select(q())?.id).toBe(acc.id);
    expect(svc.load(acc.id).state).toBe('ok');
  });

  it('usable() honours a full window stored before the state was (no new report needed)', () => {
    const acc = vaultAccount('claude-s');
    // Stored as the owner's account was: limited until +1 h, the weekly window full until Sunday.
    mdb.repos.accounts.update(acc.id, {
      state: 'limited',
      limited_until: '2026-11-25T13:00:00.000Z',
      provider_limits: {
        windows: [{ name: 'seven_day', utilization: 1, resets_at: weekly, status: null, window_minutes: null }],
        updated_at: new Date(clock).toISOString(),
      },
    });
    clock = Date.parse('2026-11-25T13:30:00.000Z');
    expect(svc.usable(mdb.repos.accounts.get(acc.id)!, q())).toBe(false);
    expect(svc.select(q())).toBeUndefined();
    // A limit event without a reset takes the provider's.
    svc.observe(runOf(acc.id), { kind: 'limit', message: 'usage limit reached', reason: 'usage' });
    expect(svc.load(acc.id).limited_until).toBe(weekly);
  });

  it('below 100 %, a past reset or a model-only window does not limit', () => {
    const acc = vaultAccount('claude-o');
    svc.recordProviderLimits(acc.id, [
      // Below the 98 % near-limit line (VM-1655).
      { name: 'five_hour', utilization: 0.97, resetsAt: '2026-11-25T14:00:00.000Z' },
      { name: 'seven_day', utilization: 1, resetsAt: '2026-11-25T11:00:00.000Z' },
      { name: 'seven_day_opus', utilization: 1, resetsAt: weekly },
    ]);
    expect(svc.load(acc.id).state).toBe('ok');
    expect(svc.select(q())?.id).toBe(acc.id);
  });
});

describe('AccountService provider reports clear a limit (VM-1459)', () => {
  const later = '2026-11-25T22:50:00.000Z';
  const free = [
    { name: 'five_hour', utilization: 0.03, resetsAt: '2026-11-25T17:00:00.000Z', status: 'allowed' },
    { name: 'seven_day', utilization: 0, resetsAt: '2026-12-01T09:00:00.000Z', status: 'allowed' },
  ];
  const states = () => mdb.repos.events.list({ type: 'account.state', order: 'asc' });

  it('a limits refresh with every window free turns a limited account ok, with an activity entry', () => {
    const acc = vaultAccount('claude-bio');
    svc.observe(runOf(acc.id), { kind: 'limit', message: 'usage limit', reason: 'usage', resetAt: later });
    expect(svc.load(acc.id).state).toBe('limited');
    svc.recordProviderLimits(acc.id, free);
    expect(svc.load(acc.id)).toMatchObject({ state: 'ok', limited_until: null, state_reason: null });
    expect(states().at(-1)).toMatchObject({
      summary: 'account claude-bio: limited → ok (the provider reports free limit windows)',
      run_id: null,
      data: { previous: 'limited', reason: 'the provider reports free limit windows' },
    });
    // An ok account publishes nothing more on the next free report.
    const n = states().length;
    svc.recordProviderLimits(acc.id, free);
    expect(states()).toHaveLength(n);
  });

  it('the same for windows reported by a run event, the entry names the run', () => {
    const acc = vaultAccount('claude-run');
    const run = runOf(acc.id);
    svc.observe(run, { kind: 'limit', message: 'usage limit', reason: 'usage' });
    expect(svc.load(acc.id).state).toBe('limited');
    svc.observe(run, { kind: 'rate_windows', windows: free });
    expect(svc.load(acc.id).state).toBe('ok');
    expect(states().at(-1)).toMatchObject({
      summary: 'account claude-run: limited → ok (the provider reports free limit windows)',
      run_id: run.id,
    });
  });

  it('a rejected or full window keeps it limited; a partial report cannot clear a stored full window', () => {
    const acc = vaultAccount('claude-trofa');
    svc.recordProviderLimits(acc.id, [
      { name: 'five_hour', utilization: 0.1, resetsAt: '2026-11-25T17:00:00.000Z', status: 'allowed' },
      { name: 'seven_day', utilization: 1, resetsAt: later, status: 'rejected' },
    ]);
    expect(svc.load(acc.id)).toMatchObject({ state: 'limited', limited_until: later });
    // Only the 5 h window: the stored weekly one is still used up.
    svc.recordProviderLimits(acc.id, [{ name: 'five_hour', utilization: 0.2, status: 'allowed' }]);
    expect(svc.load(acc.id)).toMatchObject({ state: 'limited', limited_until: later });
    // Rejected below 100 % (overage refused) is no free window either.
    svc.recordProviderLimits(acc.id, [
      { name: 'five_hour', utilization: 0.2, status: 'allowed' },
      { name: 'seven_day', utilization: 0.4, resetsAt: later, status: 'rejected' },
    ]);
    expect(svc.load(acc.id).state).toBe('limited');
    // A model-only window or credits say nothing about the 5 h / weekly limit.
    const other = vaultAccount('claude-other');
    svc.observe(runOf(other.id), { kind: 'limit', message: 'usage limit', reason: 'usage', resetAt: later });
    svc.recordProviderLimits(other.id, [{ name: 'seven_day_opus', utilization: 0.1, status: 'allowed' }]);
    expect(svc.load(other.id).state).toBe('limited');
    // Exhausted or invalid accounts are not touched by window reports.
    mdb.repos.accounts.update(other.id, { state: 'exhausted', limited_until: null });
    svc.recordProviderLimits(other.id, free);
    expect(svc.load(other.id).state).toBe('exhausted');
  });
});

describe('limits.account_order holds existing accounts only (task VM-120)', () => {
  const order = () => (mdb.repos.config.get()?.data as { limits?: { account_order?: string[] } } | undefined)?.limits;
  const health = () => mdb.repos.inbox.list({ status: 'open', type: 'health' });

  it('the first account of an empty pool goes into the global order; later ones do not', () => {
    const first = svc.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' }, 'owner');
    expect(order()).toEqual({ account_order: ['claude-pi'] });
    expect(mdb.repos.events.list({ type: 'account.created' })[0]).toMatchObject({
      summary: expect.stringContaining('added to limits.account_order'),
      data: { account_order: ['global'] },
    });
    svc.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' }, 'owner');
    expect(order()).toEqual({ account_order: ['claude-pi'] });
    // Pool empty again → the next first account is added again.
    svc.delete(svc.load('codex-pi'), 'owner');
    svc.delete(first, 'owner');
    svc.create({ provider: 'claude', name: 'claude-new', kind: 'subscription' }, 'owner');
    expect(order()).toEqual({ account_order: ['claude-new'] });
  });

  it('deleting an account removes it from every layer; an emptied order stays empty with one low item', () => {
    const a = svc.create({ provider: 'claude', name: 'claude-a', kind: 'subscription' }, 'owner');
    const b = svc.create({ provider: 'claude', name: 'claude-b', kind: 'subscription' }, 'owner');
    mdb.repos.config.put({ limits: { account_order: ['claude-a'] } });
    mdb.repos.projects.update(project.id, {
      config_overrides: { limits: { account_order: ['claude-b', 'claude-a'] } },
    });
    svc.delete(a, 'owner');
    expect(order()).toEqual({ account_order: [] });
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({ limits: { account_order: ['claude-b'] } });
    expect(mdb.repos.events.list({ type: 'account.deleted' })[0]).toMatchObject({
      summary: 'account claude-a deleted (removed from account_order in global, alpha)',
      data: { name: 'claude-a', config: ['global', 'alpha'] },
    });
    expect(health()).toEqual([
      expect.objectContaining({
        title: 'Account order is empty',
        urgency: 'low',
        dedup_key: 'account-order-empty:global',
      }),
    ]);
    svc.delete(b, 'owner');
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({ limits: { account_order: [] } });
    expect(health().map((i) => [i.dedup_key, i.title, i.project_id])).toEqual(
      expect.arrayContaining([
        ['account-order-empty:global', 'Account order is empty', null],
        ['account-order-empty:alpha', 'Account order is empty in alpha', project.id],
      ]),
    );
    expect(health()).toHaveLength(2);
    // The next first account fills the global order again and ends its item.
    svc.create({ provider: 'claude', name: 'claude-c', kind: 'subscription' }, 'owner');
    expect(health().map((i) => i.dedup_key)).toEqual(['account-order-empty:alpha']);
  });

  it('the start sweep drops unknown names from stored orders, with an event', () => {
    svc.create({ provider: 'claude', name: 'claude-pi', kind: 'subscription' }, 'owner');
    mdb.repos.config.put({ limits: { account_order: ['claude-main', 'claude-pi', 'codex-main'] } });
    mdb.repos.projects.update(other.id, { config_overrides: { limits: { account_order: ['gone'] } } });
    expect(svc.cleanAccountOrder()).toEqual({ global: ['claude-main', 'codex-main'], beta: ['gone'] });
    expect(order()).toEqual({ account_order: ['claude-pi'] });
    expect(mdb.repos.projects.get(other.id)?.config_overrides).toEqual({ limits: { account_order: [] } });
    expect(mdb.repos.events.list({ type: 'config.cleaned' })[0]).toMatchObject({
      data: { path: 'limits.account_order', removed: { global: ['claude-main', 'codex-main'], beta: ['gone'] } },
    });
    expect(svc.cleanAccountOrder()).toEqual({});
    expect(mdb.repos.events.list({ type: 'config.cleaned' })).toHaveLength(1);
  });
});

describe('accounts per role (VM-503)', () => {
  const n = () => node('pi');
  const claude = (name: string) => {
    vault.put({ name: `TOK_${name.toUpperCase().replace(/-/g, '_')}`, value: 'sk-ant-oat01-abcdef' });
    return svc.create(
      {
        provider: 'claude',
        name,
        kind: 'subscription',
        secret: `TOK_${name.toUpperCase().replace(/-/g, '_')}`,
      },
      'owner',
    );
  };
  const limit = (id: string, until = '2026-11-25T18:00:00.000Z') =>
    mdb.repos.accounts.update(id, { state: 'limited', limited_until: until });

  it('a mode with its own list uses only those accounts, in that order; the others keep the common order', () => {
    const pi = n();
    const a = claude('claude-a');
    const b = claude('claude-b');
    claude('claude-c');
    mdb.repos.config.put({
      limits: { account_order: ['claude-a', 'claude-c', 'claude-b'], accounts: { design: ['claude-b'] } },
    });
    const q = { provider: 'claude' as const, projectId: project.id, nodeId: pi.id };
    expect(svc.select({ ...q, mode: 'design' })?.name).toBe('claude-b');
    expect(svc.select({ ...q, mode: 'dev' })?.name).toBe('claude-a');
    expect(svc.select({ ...q, mode: 'test' })?.name).toBe('claude-a');
    expect(svc.forMode(project.id, 'claude', 'design').map((x) => x.name)).toEqual(['claude-b']);
    expect(svc.forMode(project.id, 'claude', 'dev').map((x) => x.name)).toEqual(['claude-a', 'claude-c', 'claude-b']);
    // Every account of the design list limited: design waits (no account), dev and test go on.
    limit(b.id);
    expect(svc.select({ ...q, mode: 'design' })).toBeUndefined();
    expect(svc.explain({ ...q, mode: 'design' })).toBe(
      'design runs use only claude-b (limits.accounts.design): claude-b limited until 2026-11-25T18:00:00.000Z',
    );
    expect(svc.select({ ...q, mode: 'dev' })?.id).toBe(a.id);
    // A project layer gives its design runs another list.
    mdb.repos.projects.update(project.id, { config_overrides: { limits: { accounts: { design: ['claude-c'] } } } });
    expect(svc.select({ ...q, mode: 'design' })?.name).toBe('claude-c');
    expect(svc.select({ ...q, projectId: other.id, mode: 'design' })).toBeUndefined();
    // A list without accounts of the run's provider (a Codex fallback of dev) leaves that provider's common order.
    expect(svc.select({ ...q, provider: 'codex', mode: 'design' })).toBeUndefined();
  });

  it('a reserved account is never picked by modes outside its list: a dev run with only the reserved account free waits', () => {
    const pi = n();
    const main = claude('claude-main');
    const ctl = claude('claude-ctl');
    mdb.repos.config.put({
      limits: {
        account_order: ['claude-ctl', 'claude-main'],
        accounts: { controller: ['claude-ctl'], merge: ['claude-ctl', 'claude-main'] },
        reserved_accounts: ['claude-ctl'],
      },
    });
    const q = { provider: 'claude' as const, projectId: project.id, nodeId: pi.id };
    // First in the common order, but reserved: dev and test skip it.
    expect(svc.select({ ...q, mode: 'dev' })?.id).toBe(main.id);
    expect(svc.select({ ...q, mode: 'controller' })?.id).toBe(ctl.id);
    expect(svc.select({ ...q, mode: 'merge' })?.id).toBe(ctl.id);
    expect(svc.select({ ...q, mode: 'global_controller' })?.id).toBe(main.id);
    limit(main.id);
    expect(svc.select({ ...q, mode: 'dev' })).toBeUndefined();
    expect(svc.explain({ ...q, mode: 'dev' })).toBe('claude-main limited until 2026-11-25T18:00:00.000Z');
    expect(svc.select({ ...q, mode: 'test' })).toBeUndefined();
    expect(svc.select({ ...q, mode: 'controller' })?.id).toBe(ctl.id);
    // Without a mode (an owner check) the common order applies as before.
    expect(svc.select(q)?.id).toBe(ctl.id);
  });

  it('a mode list must hold accounts of the mode’s provider', () => {
    claude('claude-a');
    svc.create({ provider: 'codex', name: 'codex-a', kind: 'subscription' }, 'owner');
    const cfg = (limits: object, extra: object = {}) =>
      ({
        ...DEFAULT_CONFIG,
        ...extra,
        limits: { ...DEFAULT_CONFIG.limits, ...limits },
      }) as typeof DEFAULT_CONFIG;
    expect(
      svc.modeAccountProblems(cfg({ accounts: { ...DEFAULT_CONFIG.limits.accounts, design: ['claude-a'] } })),
    ).toEqual([]);
    expect(
      svc.modeAccountProblems(cfg({ accounts: { ...DEFAULT_CONFIG.limits.accounts, dev: ['claude-a', 'codex-a'] } })),
    ).toEqual([
      'limits.accounts.dev: codex-a is a codex account, but dev runs use claude (modes.dev.provider); list accounts of that provider or change the provider first',
    ]);
    // A Codex role: with the mode's provider switched, its Codex account is fine.
    expect(
      svc.modeAccountProblems(
        cfg(
          { accounts: { ...DEFAULT_CONFIG.limits.accounts, research: ['codex-a'] } },
          { modes: { ...DEFAULT_CONFIG.modes, research: { ...DEFAULT_CONFIG.modes.research, provider: 'codex' } } },
        ),
      ),
    ).toEqual([]);
    expect(
      svc.modeAccountProblems(cfg({ accounts: { ...DEFAULT_CONFIG.limits.accounts, global_controller: ['codex-a'] } })),
    ).toEqual([expect.stringContaining('global_controller runs use claude (controller.provider)')]);
  });

  it('rename and delete follow the mode lists and the reserved accounts; an emptied mode list gets a low item', () => {
    const a = claude('claude-a');
    claude('claude-b');
    mdb.repos.config.put({
      limits: {
        account_order: [],
        accounts: { design: ['claude-a'], merge: ['claude-b', 'claude-a'] },
        reserved_accounts: ['claude-a'],
      },
    });
    mdb.repos.projects.update(project.id, { config_overrides: { limits: { accounts: { controller: ['claude-a'] } } } });
    svc.update(a, { name: 'claude-design' }, 'owner');
    expect(mdb.repos.config.get()?.data).toMatchObject({
      limits: {
        accounts: { design: ['claude-design'], merge: ['claude-b', 'claude-design'] },
        reserved_accounts: ['claude-design'],
      },
    });
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({
      limits: { accounts: { controller: ['claude-design'] } },
    });
    svc.delete(svc.load('claude-design'), 'owner');
    expect(mdb.repos.config.get()?.data).toMatchObject({
      limits: { accounts: { design: [], merge: ['claude-b'] }, reserved_accounts: [] },
    });
    expect(mdb.repos.projects.get(project.id)?.config_overrides).toEqual({ limits: { accounts: { controller: [] } } });
    const items = mdb.repos.inbox.list({ status: 'open', type: 'health' }).map((i) => i.title);
    expect(items).toEqual(
      expect.arrayContaining([
        'Account list of design runs is empty',
        'Account list of controller runs is empty in alpha',
      ]),
    );
    expect(mdb.repos.events.list({ type: 'account.deleted' })[0]!.summary).toContain(
      'removed from mode account lists in global, alpha',
    );
  });

  it('the start sweep drops unknown names from the mode lists and the reserved accounts too', () => {
    claude('claude-a');
    mdb.repos.config.put({
      limits: { account_order: ['claude-a'], accounts: { design: ['gone', 'claude-a'] }, reserved_accounts: ['old'] },
    });
    expect(svc.cleanAccountOrder()).toEqual({ global: ['gone', 'old'] });
    expect(mdb.repos.config.get()?.data).toMatchObject({
      limits: { accounts: { design: ['claude-a'] }, reserved_accounts: [] },
    });
  });
});

describe('account strategy (VM-968)', () => {
  const q = () => ({ provider: 'claude' as const, projectId: project.id, nodeId: 'n1' });
  const report = (id: string, u5: number, u7: number) =>
    svc.recordProviderLimits(id, [
      { name: 'five_hour', utilization: u5, resetsAt: '2026-11-25T14:00:00.000Z' },
      { name: 'seven_day', utilization: u7, resetsAt: '2026-11-29T09:00:00.000Z' },
    ]);
  const ended = (accountId: string, cost: number, mode: Run['mode'] = 'dev') => {
    const r = mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      account_id: accountId,
    } as never);
    mdb.repos.runs.update(r.id, {
      status: 'succeeded',
      ended_at: new Date(clock).toISOString(),
      usage: { ...r.usage, cost_usd: cost },
    } as never);
  };

  it('balanced (the default) picks the account with the most headroom and explains it; order keeps the order', () => {
    const team = vaultAccount('claude-team');
    const solo = vaultAccount('claude-solo');
    mdb.repos.config.put({ limits: { account_order: ['claude-team', 'claude-solo'] } });
    expect(svc.select(q())?.id).toBe(team.id); // no reports yet: a tie, the order decides
    report(team.id, 0.6, 0.06);
    report(solo.id, 0.03, 0.34);
    const chosen = svc.choose(q());
    expect(chosen?.account.id).toBe(solo.id);
    expect(chosen?.strategy).toBe('balanced');
    expect(chosen?.reason).toBe(
      'claude-solo by balanced: claude-solo 0.34 (5h 3%, 7d 34%) · claude-team 0.60 (5h 60%, 7d 6%)',
    );
    mdb.repos.config.put({ limits: { account_order: ['claude-team', 'claude-solo'], account_strategy: 'order' } });
    expect(svc.choose(q())).toMatchObject({
      account: { id: team.id },
      reason: 'claude-team: order: first usable account in the account order',
    });
    // A project layer may choose its own strategy.
    mdb.repos.projects.update(project.id, { config_overrides: { limits: { account_strategy: 'pace' } } });
    expect(svc.choose(q())?.strategy).toBe('pace');
  });

  it('mode lists and reserved accounts still narrow the pool; a design variant pins its order', () => {
    const a = vaultAccount('claude-a');
    const b = vaultAccount('claude-b');
    const c = vaultAccount('claude-c');
    report(a.id, 0.9, 0.9);
    report(b.id, 0.5, 0.5);
    report(c.id, 0.1, 0.1);
    mdb.repos.config.put({
      limits: { account_order: [], accounts: { design: ['claude-a', 'claude-b'] }, reserved_accounts: ['claude-c'] },
    });
    // Design: only a and b, balanced between them → b. Dev: c is reserved → b (a is fuller).
    expect(svc.select({ ...q(), mode: 'design' })?.id).toBe(b.id);
    expect(svc.select({ ...q(), mode: 'dev' })?.id).toBe(b.id);
    expect(svc.choose({ ...q(), mode: 'dev' })?.reason).not.toContain('claude-c');
    // A design variant naming a: pinned, whatever its use.
    expect(svc.choose({ ...q(), mode: 'design', names: ['claude-a'] })).toMatchObject({
      account: { id: a.id },
      reason: 'claude-a: pinned by the design variant',
      strategy: 'order',
    });
    // Only one usable account: no scores needed.
    mdb.repos.accounts.update(b.id, { enabled: false });
    expect(svc.choose({ ...q(), mode: 'dev' })?.reason).toBe('claude-a: the only usable account');
  });

  it('expected run cost: median of the last ended runs of the project and mode, else of the mode anywhere', () => {
    const a = vaultAccount('claude-a');
    expect(svc.expectedRunCost(project.id, 'dev')).toBeNull();
    for (const cost of [1, 3, 2, 0]) ended(a.id, cost);
    ended(a.id, 50, 'merge');
    expect(svc.expectedRunCost(project.id, 'dev')).toBe(2);
    expect(svc.expectedRunCost(project.id, 'merge')).toBe(50);
    expect(svc.expectedRunCost(other.id, 'dev')).toBe(2);
    expect(svc.expectedRunCost(project.id, 'test')).toBeNull();
  });
});

describe('usage windows aligned to the provider (VM-969)', () => {
  const H = 3_600_000;
  const iso = (t: number) => new Date(t).toISOString();
  const usage = (accountId: string, at: number, cost: number) =>
    mdb.repos.usage.add({
      at: iso(at),
      project_id: project.id,
      account_id: accountId,
      provider: 'claude',
      model: 'm',
      input: 100,
      output: 10,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      requests: 1,
      cost_usd: cost,
      unpriced: 0,
    });

  it('our windows start where the provider window started and restart with it', () => {
    const acc = vaultAccount('claude-a');
    svc.recordProviderLimits(acc.id, [
      { name: 'five_hour', utilization: 0.2, resetsAt: iso(NOW + 2 * H) },
      { name: 'seven_day', utilization: 0.05, resetsAt: iso(NOW + 72 * H) },
    ]);
    svc.recordUsage(acc.id, iso(NOW), { input: 10, output: 1, cache_read: 0, cache_write: 0, cost_usd: 1 });
    expect(svc.load(acc.id).usage_windows.five_hour).toMatchObject({ window_start: iso(NOW - 3 * H), cost_usd: 1 });
    expect(svc.load(acc.id).usage_windows.weekly).toMatchObject({ window_start: iso(NOW - 96 * H), cost_usd: 1 });
    // The next usage in the same provider window adds up.
    clock = NOW + H;
    svc.recordUsage(acc.id, iso(clock), { input: 10, output: 1, cache_read: 0, cache_write: 0, cost_usd: 2 });
    expect(svc.load(acc.id).usage_windows.five_hour).toMatchObject({ window_start: iso(NOW - 3 * H), cost_usd: 3 });
    // The provider's next 5 h window (a new report after the reset) restarts ours at its start.
    clock = NOW + 3 * H;
    svc.recordProviderLimits(acc.id, [{ name: 'five_hour', utilization: 0.01, resetsAt: iso(NOW + 7 * H) }]);
    svc.recordUsage(acc.id, iso(clock), { input: 10, output: 1, cache_read: 0, cache_write: 0, cost_usd: 4 });
    expect(svc.load(acc.id).usage_windows.five_hour).toMatchObject({ window_start: iso(NOW + 2 * H), cost_usd: 4 });
    // Without a report the old rule applies: a fresh window at the first usage after ours elapsed.
    const b = vaultAccount('claude-b');
    svc.recordUsage(b.id, iso(clock), { input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 1 });
    expect(svc.load(b.id).usage_windows.five_hour.window_start).toBe(iso(clock));
  });

  it("a report re-cuts a misaligned window from the usage buckets (the owner's weekly that began 6 days early)", () => {
    const acc = vaultAccount('claude-team');
    // Ours began at the first use on Monday; usage on Monday ($5), and after the provider's window began ($2 + $3).
    const weekStart = NOW - 24 * H; // the provider's seven_day began yesterday (resets in 6 days)
    usage(acc.id, NOW - 5 * 24 * H, 5);
    usage(acc.id, weekStart + H, 2);
    usage(acc.id, NOW - H, 3);
    mdb.repos.accounts.update(acc.id, {
      usage_windows: {
        five_hour: {
          window_start: iso(NOW - H),
          input: 100,
          output: 10,
          cache_read: 0,
          cache_write: 0,
          cost_usd: 3,
          runs: 0,
        },
        weekly: {
          window_start: iso(NOW - 5 * 24 * H),
          input: 300,
          output: 30,
          cache_read: 0,
          cache_write: 0,
          cost_usd: 10,
          runs: 2,
        },
      },
    });
    const ended = runOf(acc.id);
    mdb.repos.runs.update(ended.id, { status: 'succeeded', ended_at: iso(NOW - 2 * H) } as never);
    svc.recordProviderLimits(acc.id, [
      { name: 'five_hour', utilization: 0.3, resetsAt: iso(NOW + 4 * H) },
      { name: 'seven_day', utilization: 0.25, resetsAt: iso(weekStart + 168 * H) },
    ]);
    const w = svc.load(acc.id).usage_windows;
    expect(w.weekly).toEqual({
      window_start: iso(weekStart),
      input: 200,
      output: 20,
      cache_read: 0,
      cache_write: 0,
      cost_usd: 5,
      runs: 1,
    });
    // Our 5 h window began 1 h ago, inside the provider's (began 1 h ago too): within a minute, kept as it is.
    expect(w.five_hour).toMatchObject({ window_start: iso(NOW - H), cost_usd: 3 });
    // Capacity: $5 at 25 % → $20 per week; $3 at 30 % → $10 per 5 h.
    const a = svc.load(acc.id);
    expect(windowCapacity(a, 'weekly', NOW)).toBe(20);
    expect(windowCapacity(a, 'five_hour', NOW)).toBe(10);
  });

  it('no capacity below 10 % utilization, after the reported reset, or from a count older than the window', () => {
    const acc = vaultAccount('claude-c');
    const base = (u: number, reset: number, ours: number) => ({
      provider_limits: {
        windows: [
          {
            name: 'five_hour',
            utilization: u,
            resets_at: iso(reset),
            status: null,
            window_minutes: null as number | null,
          },
        ],
        updated_at: iso(NOW),
      },
      usage_windows: {
        ...acc.usage_windows,
        five_hour: { ...acc.usage_windows.five_hour, window_start: iso(ours), cost_usd: 2 },
      },
    });
    expect(windowCapacity(base(0.5, NOW + H, NOW - 4 * H), 'five_hour', NOW)).toBe(4);
    expect(windowCapacity(base(0.05, NOW + H, NOW - 4 * H), 'five_hour', NOW)).toBeNull();
    expect(windowCapacity(base(0.5, NOW - H, NOW - 4 * H), 'five_hour', NOW)).toBeNull();
    expect(windowCapacity(base(0.5, NOW + H, NOW - 9 * H), 'five_hour', NOW)).toBeNull();
    // Codex reports the window length: a 300-minute primary window.
    const codex = base(0.5, NOW + H, NOW - 4 * H);
    codex.provider_limits.windows[0] = { ...codex.provider_limits.windows[0]!, name: 'primary', window_minutes: 300 };
    expect(windowCapacity(codex, 'five_hour', NOW)).toBe(4);
  });
});

describe('usage windows never lose counted usage (VM-1163)', () => {
  const H = 3_600_000;
  const iso = (t: number) => new Date(t).toISOString();
  const bucket = (accountId: string, at: number, cost: number) =>
    mdb.repos.usage.add({
      at: iso(at),
      project_id: project.id,
      account_id: accountId,
      provider: 'claude',
      model: 'm',
      input: 100,
      output: 10,
      cache_read: 1000,
      cache_write: 0,
      reasoning: 0,
      requests: 1,
      cost_usd: cost,
      unpriced: 0,
    });
  const win = (start: number, cost: number, runs = 0) => ({
    window_start: iso(start),
    input: 100,
    output: 10,
    cache_read: 1000,
    cache_write: 0,
    cost_usd: cost,
    runs,
  });
  const weekStart = NOW - 26 * H; // the provider's seven_day began 26 h ago (team: 12-06 09:00 → 12-07 11:00)
  const limits = (fiveStart: number) => [
    { name: 'five_hour', utilization: 0.1, resetsAt: iso(fiveStart + 5 * H) },
    { name: 'seven_day', utilization: 0.42, resetsAt: iso(weekStart + 168 * H) },
  ];

  it('the team case: a wiped weekly counter is summed again from the usage buckets (at start and on reports)', () => {
    const team = vaultAccount('claude-team');
    // $319 + $205 spent in the provider's week; the counter only holds the $2.84 since the 5 h window began.
    bucket(team.id, weekStart + 2 * H, 319);
    bucket(team.id, NOW - 3 * H, 202.16);
    bucket(team.id, NOW - 20 * 60_000, 2.84);
    for (let i = 0; i < 3; i++) {
      const r = runOf(team.id);
      mdb.repos.runs.update(r.id, { status: 'succeeded', ended_at: iso(NOW - (i + 1) * H) } as never);
    }
    mdb.repos.accounts.update(team.id, {
      provider_limits: {
        windows: limits(NOW - H).map((w) => ({
          name: w.name,
          utilization: w.utilization,
          resets_at: w.resetsAt,
          status: null,
          window_minutes: null,
        })),
        updated_at: iso(NOW),
      },
      usage_windows: { five_hour: win(NOW - H, 2.84), weekly: win(weekStart, 2.84) },
    });
    expect(windowCapacity(svc.load(team.id), 'weekly', NOW)).toBeCloseTo(6.76, 2);
    // The master's start: every account's windows are summed again.
    expect(svc.resyncWindows()).toEqual(['claude-team']);
    const w = svc.load(team.id).usage_windows;
    expect(w.weekly).toEqual({
      window_start: iso(weekStart),
      input: 300,
      output: 30,
      cache_read: 3000,
      cache_write: 0,
      cost_usd: 524,
      runs: 3,
    });
    expect(w.five_hour).toMatchObject({ window_start: iso(NOW - H), cost_usd: 2.84, runs: 1 });
    expect(windowCapacity(svc.load(team.id), 'weekly', NOW)).toBeCloseTo(1247.6, 1);
    // Nothing to fix: no change.
    expect(svc.resyncWindows()).toEqual([]);
    // A provider report sums again too, at most every 10 minutes per account.
    mdb.repos.accounts.update(team.id, { usage_windows: { five_hour: w.five_hour, weekly: win(weekStart, 1) } });
    clock = NOW + 11 * 60_000;
    svc.recordProviderLimits(team.id, limits(NOW - H));
    expect(svc.load(team.id).usage_windows.weekly.cost_usd).toBe(524);
    mdb.repos.accounts.update(team.id, { usage_windows: { five_hour: w.five_hour, weekly: win(weekStart, 1) } });
    clock = NOW + 15 * 60_000;
    svc.recordProviderLimits(team.id, limits(NOW - H));
    expect(svc.load(team.id).usage_windows.weekly.cost_usd).toBe(1);
  });

  it('a usage event never empties a window of ours that began before the provider window but runs into it', () => {
    const acc = vaultAccount('claude-a');
    // Ours began 30 h ago (4 h before the provider's): $10 before the provider's start, $40 after it.
    bucket(acc.id, weekStart - 2 * H, 10);
    bucket(acc.id, weekStart + H, 40);
    mdb.repos.accounts.update(acc.id, {
      provider_limits: {
        windows: limits(NOW - H).map((w) => ({
          name: w.name,
          utilization: w.utilization,
          resets_at: w.resetsAt,
          status: null,
          window_minutes: null,
        })),
        updated_at: iso(NOW),
      },
      usage_windows: { five_hour: win(NOW - H, 0), weekly: win(weekStart - 4 * H, 50) },
    });
    // The usage service writes the bucket first, then the windows.
    bucket(acc.id, NOW, 3);
    svc.recordUsage(acc.id, iso(NOW), { input: 100, output: 10, cache_read: 1000, cache_write: 0, cost_usd: 3 });
    // Before VM-1163: { window_start: weekStart, cost_usd: 3 } — the $40 of the provider's week were gone.
    expect(svc.load(acc.id).usage_windows.weekly).toMatchObject({ window_start: iso(weekStart), cost_usd: 43 });
  });

  it('without the usage repository a re-cut keeps the counts; only a window that fully elapsed before starts empty', () => {
    const bare = new AccountService({
      db: mdb,
      repos: {
        accounts: mdb.repos.accounts,
        projects: mdb.repos.projects,
        runs: mdb.repos.runs,
        inbox: mdb.repos.inbox,
      },
      vault,
      now: () => clock,
    });
    const acc = vaultAccount('claude-a');
    mdb.repos.accounts.update(acc.id, {
      usage_windows: { five_hour: win(NOW - 9 * H, 7), weekly: win(weekStart - 4 * H, 50, 4) },
    });
    bare.recordProviderLimits(acc.id, limits(NOW - H));
    const w = bare.load(acc.id).usage_windows;
    // Weekly: ours ran into the provider's window → kept with the provider's start (was: empty).
    expect(w.weekly).toEqual({ ...win(weekStart, 50, 4) });
    // 5 h: ours ended 4 h ago, before the provider's began 1 h ago → a new window, empty.
    expect(w.five_hour).toMatchObject({ window_start: iso(NOW - H), cost_usd: 0, runs: 0 });
    // A usage event in the same situation adds to the kept counts.
    mdb.repos.accounts.update(acc.id, { usage_windows: { ...w, weekly: win(weekStart - 4 * H, 50, 4) } });
    bare.recordUsage(acc.id, iso(NOW), { input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 2 });
    expect(bare.load(acc.id).usage_windows.weekly).toMatchObject({ window_start: iso(weekStart), cost_usd: 52 });
  });
});

describe('limit-aware placement (VM-1655)', () => {
  const H = 3_600_000;
  const iso = (t: number) => new Date(t).toISOString();
  const weekly = '2026-11-29T09:00:00.000Z';
  const q = () => ({ provider: 'claude' as const, projectId: project.id, nodeId: 'n1', mode: 'dev' as const });
  const ended = (accountId: string, cost: number) => {
    const r = runOf(accountId);
    mdb.repos.runs.update(r.id, {
      status: 'succeeded',
      ended_at: iso(clock),
      usage: { ...r.usage, cost_usd: cost },
    } as never);
  };

  it('two starts right after a limit report are both refused (the 2026-12-03 22:47 race)', () => {
    const acc = vaultAccount('claude-w');
    const first = runOf(acc.id);
    expect(svc.select(q())?.id).toBe(acc.id);
    // 22:47:32: the running dev run reports the weekly limit ...
    svc.observe(first, { kind: 'limit', message: 'weekly usage limit reached', reason: 'usage', resetAt: weekly });
    // ... 22:47:42 and 22:47:43: two more starts on the same account.
    clock += 10_000;
    expect(svc.select(q())).toBeUndefined();
    clock += 1_000;
    expect(svc.choose(q())).toBeUndefined();
    expect(svc.explain(q())).toBe(`claude-w limited until ${weekly}`);
  });

  it('a window at 98 % or reported limited takes no new run; the reset frees it', () => {
    const acc = vaultAccount('claude-n');
    svc.recordProviderLimits(acc.id, [{ name: 'five_hour', utilization: 0.985, resetsAt: iso(NOW + H) }]);
    expect(svc.load(acc.id).state).toBe('ok'); // not a limit yet, only no new run
    expect(svc.select(q())).toBeUndefined();
    expect(svc.explain(q())).toBe(`claude-n at its limit until ${iso(NOW + H)} (five_hour 99%)`);
    svc.recordProviderLimits(acc.id, [
      { name: 'five_hour', utilization: 0.4, resetsAt: iso(NOW + H), status: 'rejected' },
    ]);
    expect(svc.select(q())).toBeUndefined();
    clock = NOW + H;
    expect(svc.select(q())?.id).toBe(acc.id);
    // A model-only window near its limit still leaves the account usable.
    svc.recordProviderLimits(acc.id, [{ name: 'seven_day_opus', utilization: 0.99, resetsAt: weekly }]);
    expect(svc.select(q())?.id).toBe(acc.id);
  });

  it('skips an account whose 5 h window has less room than the run is expected to cost (VM-969 estimates)', () => {
    const tight = vaultAccount('claude-tight');
    const roomy = vaultAccount('claude-roomy');
    mdb.repos.config.put({ limits: { account_order: ['claude-tight', 'claude-roomy'], account_strategy: 'order' } });
    // Our 5 h window counted $8 at 80 % → capacity $10, $2 left; the other: $2 at 20 % → $10, $8 left.
    const window = (id: string, u: number, cost: number) =>
      mdb.repos.accounts.update(id, {
        provider_limits: {
          windows: [{ name: 'five_hour', utilization: u, resets_at: iso(NOW + H), status: null, window_minutes: null }],
          updated_at: iso(NOW),
        },
        usage_windows: {
          ...svc.load(id).usage_windows,
          five_hour: { ...svc.load(id).usage_windows.five_hour, window_start: iso(NOW - 4 * H), cost_usd: cost },
        },
      });
    window(tight.id, 0.8, 8);
    window(roomy.id, 0.2, 2);
    // No cost history: nothing to compare, the order decides.
    expect(svc.select(q())?.id).toBe(tight.id);
    // Dev runs cost $3 each: $2 left is too little.
    for (const cost of [2.5, 3, 3.5]) ended(roomy.id, cost);
    expect(svc.select(q())?.id).toBe(roomy.id);
    // Both too full: none, and explain says why.
    window(roomy.id, 0.9, 9);
    expect(svc.select(q())).toBeUndefined();
    expect(svc.explain(q())).toContain(
      'claude-tight 5h window too full for the run (about $2.00 of $10.00 left, run about $3.00)',
    );
    // Cheaper runs fit again.
    for (const cost of [0.5, 0.5, 0.5, 0.5, 0.5]) ended(roomy.id, cost);
    expect(svc.select(q())?.id).toBe(tight.id);
  });

  it('an account without a measured capacity is not skipped for room', () => {
    const acc = vaultAccount('claude-new');
    svc.recordProviderLimits(acc.id, [{ name: 'five_hour', utilization: 0.9, resetsAt: iso(NOW + H) }]);
    for (const cost of [5, 5, 5]) ended(acc.id, cost);
    expect(svc.select(q())?.id).toBe(acc.id);
  });
});

describe('a limit learnt by one run is not undone by a sibling run (VM-1796, bug hunt VM-1721)', () => {
  const H = 3_600_000;
  const q = () => ({ provider: 'claude' as const, projectId: project.id, nodeId: 'n1', mode: 'dev' as const });
  const hitLimit = (run: Run) => {
    // Claude's 5 h limit: rate_limit_event rejected, no unifiedWindows, reset in 3 h.
    const adapter = new ClaudeCodeAdapter({ now: () => new Date(clock) } as never);
    const line = JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', resetsAt: (clock + 3 * H) / 1000, rateLimitType: 'five_hour' },
    });
    for (const ev of adapter.parse(line)) svc.observe(run, ev);
  };

  it("a sibling run's successful result (its turn ended before the limit) does not clear a fresh limit", () => {
    const acc = vaultAccount('claude-a');
    const a = runOf(acc.id);
    const b = runOf(acc.id);
    hitLimit(a);
    expect(svc.load(acc.id).state).toBe('limited');
    // 20 s later run B (a parallel dev run on the same account) ends its last turn: its result arrives ok.
    clock += 20_000;
    svc.observe(b, { kind: 'result', ok: true, summary: 'done' } as never);
    expect(svc.load(acc.id).state).toBe('limited');
    // The scheduler does not place the next run on the account.
    expect(svc.select(q())).toBeUndefined();
  });

  it('a run that started after the limit, or the run that hit it, proves it gone', () => {
    const acc = vaultAccount('claude-a');
    const a = runOf(acc.id);
    hitLimit(a);
    clock += 60_000;
    const later = runOf(acc.id);
    mdb.repos.runs.update(later.id, { started_at: new Date(clock).toISOString() } as never);
    svc.observe(later, { kind: 'result', ok: true, summary: 'done' } as never);
    expect(svc.load(acc.id).state).toBe('ok');
    // Limited again by run A; A's own later success clears it.
    clock += 60_000;
    hitLimit(a);
    expect(svc.load(acc.id).state).toBe('limited');
    svc.observe(a, { kind: 'result', ok: true, summary: 'done' } as never);
    expect(svc.load(acc.id).state).toBe('ok');
  });

  it('after a restart no result clears a limit learnt before it; the reset still does', () => {
    const acc = vaultAccount('claude-a');
    const a = runOf(acc.id);
    hitLimit(a);
    const restarted = new AccountService({ db: mdb, repos: mdb.repos, vault, events, now: () => clock });
    restarted.observe(a, { kind: 'result', ok: true, summary: 'done' } as never);
    expect(restarted.load(acc.id).state).toBe('limited');
    clock += 3 * H;
    expect(restarted.load(acc.id).state).toBe('ok');
  });
});
