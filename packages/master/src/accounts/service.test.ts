// Account registry (task 41): credential rules, selection, session env, state from transcripts.
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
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

describe('AccountService selection (SPEC §9)', () => {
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
    const q = { provider: 'claude' as const, projectId: project.id, nodeId: n1.id };
    expect(svc.select(q)?.name).toBe('a-node');
    // The node login is not on x86: the vault account works everywhere.
    expect(svc.select({ ...q, nodeId: n2.id })?.name).toBe('b-vault');
    expect(svc.select({ ...q, provider: 'codex' })).toBeUndefined();
    // Limited until a future reset → skipped; once the reset passed it is usable again.
    mdb.repos.accounts.update(nodeAcc.id, { state: 'limited', limited_until: '2026-11-25T13:00:00.000Z' });
    expect(svc.select(q)?.name).toBe('b-vault');
    clock = Date.parse('2026-11-25T13:00:01.000Z');
    expect(svc.select(q)?.name).toBe('a-node');
    // invalid/exhausted never; allowed_projects restricts.
    mdb.repos.accounts.update(nodeAcc.id, { state: 'invalid' });
    svc.update(svc.load(vaultAcc.id), { allowed_projects: [other.slug] }, 'owner');
    expect(svc.select(q)).toBeUndefined();
    expect(svc.select({ ...q, projectId: other.id })?.name).toBe('b-vault');
  });
});

describe('AccountService state from transcripts', () => {
  it('limit → limited (reset or +1 h), credits → exhausted, auth → invalid + one inbox item; owner resets to ok', () => {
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
    ingest({ kind: 'limit', message: 'usage limit', reason: 'usage' });
    expect(svc.load(acc.id).limited_until).toBe(new Date(NOW + DEFAULT_LIMIT_BACKOFF_MS).toISOString());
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
    expect(svc.load(acc.id)).toMatchObject({ state: 'invalid', state_reason: burnt });
    const items = mdb.repos.inbox.list({}).filter((i) => i.title === 'Re-login account codex-pi');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ urgency: 'urgent', run_id: run.id });
    const states = mdb.repos.events.list({ type: 'account.state', order: 'asc' }).map((e) => e.summary);
    expect(states).toHaveLength(4);
    expect(states[3]).toMatch(/exhausted → invalid/);

    const reset = svc.update(svc.load(acc.id), { state: 'ok' }, 'owner');
    expect(reset).toMatchObject({ state: 'ok', limited_until: null, state_reason: null });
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
