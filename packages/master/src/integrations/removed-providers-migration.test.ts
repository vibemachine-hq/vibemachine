// Gemini and OpenRouter removed (VM-1726): their accounts and integration rows go, their names leave the stored
// account and ai role lists, the owner gets one notice; a rerun (or a master that never had them) changes nothing.
import type { Provider } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH } from '../db/repositories/integrations.js';
import { DATA_MIGRATIONS } from '../db/data-migrations.js';
import {
  migrateRemovedProviders,
  removedProvidersNeeded,
  REMOVED_PROVIDERS_MIGRATION_ID,
  withoutRemovedNames,
} from './removed-providers-migration.js';

describe('removed providers data migration (VM-1726)', () => {
  let db: MasterDatabase;
  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.close());

  const row = (name: string, provider: string, id?: string, secret: string | null = null) =>
    db.repos.integrations.create({
      ...(id ? { id } : {}),
      name,
      provider,
      kinds: ['ai'],
      url: null,
      auth: { method: secret ? 'token' : 'none', username: null, secret, extra: {} },
      settings: {},
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp: { enabled: false },
      health: UNKNOWN_HEALTH,
      source: id ? 'migrated' : 'owner',
      migrated_table: id ? 'accounts' : null,
      migrated_key: id ?? null,
    });

  it('is registered, backed up first and needed only while such records exist', () => {
    const m = DATA_MIGRATIONS.find((d) => d.id === REMOVED_PROVIDERS_MIGRATION_ID)!;
    expect(m.infrastructure).toBe(true);
    expect(removedProvidersNeeded(db)).toBe(false);
    expect(migrateRemovedProviders(db)).toMatchObject({ accounts: [], integrations: [], notice_id: null });
    expect(db.repos.inbox.list({})).toEqual([]);
  });

  it('deletes their accounts and rows, prunes the names from stored layers and leaves one notice', () => {
    const claude = db.repos.accounts.create({ provider: 'claude', name: 'max', kind: 'subscription' });
    const gem = db.repos.accounts.create({
      provider: 'gemini' as Provider,
      name: 'gem',
      kind: 'api_key',
      secret: 'GEMINI_KEY',
    });
    row('max', 'claude', claude.id);
    row('gem', 'gemini', gem.id, 'GEMINI_KEY');
    row('router', 'openrouter', undefined, 'OR_KEY');
    db.repos.config.put({
      limits: { account_order: ['gem', 'max'], accounts: { dev: ['gem'], test: ['max'] } },
      integrations: { roles: { ai: ['router', 'max'] } },
    });
    const p = db.repos.projects.create({ name: 'Shop', slug: 'shop', key_prefix: 'SH' } as never);
    db.repos.projects.update(p.id, { config_overrides: { limits: { reserved_accounts: ['gem'] } } });
    expect(removedProvidersNeeded(db)).toBe(true);

    const report = migrateRemovedProviders(db, () => Date.parse('2026-12-13T12:00:00Z'));
    expect(report).toMatchObject({
      accounts: ['gem'],
      integrations: ['gem', 'router'],
      secrets: ['GEMINI_KEY', 'OR_KEY'],
      layers: ['global', 'project Shop'],
    });
    expect(db.repos.accounts.list().map((a) => a.name)).toEqual(['max']);
    expect(db.repos.integrations.list().map((r) => r.name)).toEqual(['max']);
    expect(db.repos.config.get()?.data).toEqual({
      limits: { account_order: ['max'], accounts: { dev: [], test: ['max'] } },
      integrations: { roles: { ai: ['max'] } },
    });
    expect(db.repos.projects.get(p.id)?.config_overrides).toEqual({ limits: { reserved_accounts: [] } });
    const notice = db.repos.inbox.get(report.notice_id!)!;
    expect(notice).toMatchObject({ type: 'notice', urgency: 'low', blocking: false });
    expect(notice.title).toBe('Gemini and OpenRouter were removed: 2 records deleted');
    expect(notice.context).toContain('- account `gem` (gemini, key in vault secret `GEMINI_KEY`)');
    expect(notice.context).toContain('- integration `router` (openrouter)');
    expect(notice.context).toContain('`GEMINI_KEY`, `OR_KEY`');

    // Idempotent.
    expect(removedProvidersNeeded(db)).toBe(false);
    expect(migrateRemovedProviders(db).notice_id).toBeNull();
  });

  it('prunes design variant accounts in task_types.design and in a legacy modes.design (VM-1840)', () => {
    const gone = new Set(['gem']);
    const variant = { name: 'a', provider: 'claude', accounts: ['main', 'gem'] };
    for (const section of ['task_types', 'modes']) {
      const out = withoutRemovedNames({ [section]: { design: { variants: [variant] } } }, gone, new Set());
      expect(out).toEqual({ [section]: { design: { variants: [{ ...variant, accounts: ['main'] }] } } });
    }
    expect(
      withoutRemovedNames({ task_types: { design: { variants: [{ accounts: ['main'] }] } } }, gone, new Set()),
    ).toBeNull();
  });
});
