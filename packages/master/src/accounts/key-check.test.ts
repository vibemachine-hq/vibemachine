// API-key accounts checked on save (VM-2189): `check: true` asks the provider's model list (a fake here: tests never
// call providers); a refused or unreadable key creates nothing, an accepted one creates the account checked. A new
// credential clears the check, a session that authenticated sets it again.
import { randomBytes } from 'node:crypto';
import { accountUnchecked, type Run } from '@vibem/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import type { ApiKeyCheck } from '../integrations/ai-accounts.js';
import { SecretVault } from '../secrets/vault.js';
import { AccountService } from './service.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const GOOD = 'sk-ant-api03-good-fake-key'; // secret-scan: allow (fake)
const DOWN = 'sk-ant-api03-provider-down'; // secret-scan: allow (fake)

describe('API key check on save (VM-2189)', () => {
  let mdb: MasterDatabase;
  let vault: SecretVault;
  let svc: AccountService;
  let clock = NOW;
  const asked: { provider: string; key: string }[] = [];
  const keyCheck = (provider: string, key: string): Promise<ApiKeyCheck> => {
    asked.push({ provider, key });
    if (key === GOOD) return Promise.resolve({ ok: true, reachable: true, detail: null });
    if (key === DOWN)
      return Promise.resolve({ ok: false, reachable: false, detail: 'provider not reachable: timeout' });
    return Promise.resolve({
      ok: false,
      reachable: true,
      refused: true,
      detail: 'the provider refused the API key (HTTP 401)',
    });
  };

  beforeAll(() => {
    mdb = memoryDb();
    vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
    svc = new AccountService({ db: mdb, repos: mdb.repos, vault, now: () => clock, keyCheck });
  });
  afterAll(() => mdb.close());
  beforeEach(() => {
    asked.length = 0;
    clock = NOW;
  });

  it('a refused key creates nothing (422 key_refused), stores no secret, and Add anyway creates it unchecked', async () => {
    const input = {
      provider: 'claude' as const,
      name: 'typo-key',
      kind: 'api_key' as const,
      credential: 'sk-ant-typo',
    };
    await expect(svc.createChecked({ ...input, check: true }, 'owner')).rejects.toMatchObject({
      statusCode: 422,
      code: 'key_refused',
      message: expect.stringContaining('HTTP 401'),
    });
    expect(asked).toEqual([{ provider: 'claude', key: 'sk-ant-typo' }]);
    expect(mdb.repos.accounts.getByName('typo-key')).toBeUndefined();
    expect(vault.get('VIBEM_ACCOUNT_TYPO_KEY')).toBeUndefined();

    const anyway = await svc.createChecked(input, 'owner');
    expect(asked).toHaveLength(1);
    expect(anyway).toMatchObject({ state: 'ok', checked_at: null });
    expect(accountUnchecked(anyway)).toBe(true);
  });

  it('an unreachable provider is key_unchecked; an accepted key is created checked', async () => {
    await expect(
      svc.createChecked(
        { provider: 'codex', name: 'down-key', kind: 'api_key', credential: DOWN, check: true },
        'owner',
      ),
    ).rejects.toMatchObject({ statusCode: 422, code: 'key_unchecked' });
    expect(mdb.repos.accounts.getByName('down-key')).toBeUndefined();

    // A key from the vault is checked by its value.
    vault.put({ name: 'ANTHROPIC_KEY', value: GOOD });
    const ok = await svc.createChecked(
      { provider: 'claude', name: 'good-key', kind: 'api_key', secret: 'ANTHROPIC_KEY', check: true },
      'owner',
    );
    expect(asked.at(-1)).toEqual({ provider: 'claude', key: GOOD });
    expect(ok.checked_at).toBe(new Date(NOW).toISOString());
    expect(accountUnchecked(ok)).toBe(false);
  });

  it('a subscription is never checked on save; a missing vault secret is still a 404', async () => {
    vault.put({ name: 'SETUP_TOKEN', value: 'sk-ant-oat01-x' }); // secret-scan: allow (fake)
    await svc.createChecked(
      { provider: 'claude', name: 'sub', kind: 'subscription', secret: 'SETUP_TOKEN', check: true },
      'owner',
    );
    expect(asked).toEqual([]);
    await expect(
      svc.createChecked({ provider: 'claude', name: 'k2', kind: 'api_key', secret: 'NOPE', check: true }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('a new credential clears the check; a session that authenticated sets it again, at most hourly', () => {
    const a = svc.create({ provider: 'claude', name: 'rotating', kind: 'api_key', credential: GOOD }, 'owner', true);
    expect(a.checked_at).not.toBeNull();
    const rotated = svc.update(a, { credential: 'sk-ant-api03-new' }, 'owner'); // secret-scan: allow (fake)
    expect(rotated.checked_at).toBeNull();

    const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      account_id: a.id,
    } as never) as Run;
    svc.observe(run, { kind: 'result', ok: true, summary: 'done' } as never);
    const after = mdb.repos.accounts.get(a.id)!;
    expect(after.checked_at).toBe(new Date(NOW).toISOString());
    clock = NOW + 10 * 60_000;
    svc.observe(run, { kind: 'result', ok: true, summary: 'done' } as never);
    expect(mdb.repos.accounts.get(a.id)!.version).toBe(after.version);
  });
});
