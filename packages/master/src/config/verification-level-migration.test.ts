// Verification level (VM-1756): the data migration moves each stored layer's verification keys to its nearest level
// with one notice, keeps what a layer means and leaves layers with a level, or nothing to move, alone.
import { resolveConfig, type ConfigOverrides } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { DATA_MIGRATIONS } from '../db/data-migrations.js';
import type { MasterDatabase } from '../db/index.js';
import {
  migrateVerificationLevel,
  VERIFICATION_LEVEL_MIGRATION_ID,
  verificationLevelNeeded,
} from './verification-level-migration.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

describe('verification settings become a level (VM-1756)', () => {
  it('moves the global and project layers, keeps their effective values, one notice; then nothing', () => {
    const global = {
      prompt_builder: { dev: { verification: 'minimal', ui_checks: 'off' }, test: { verification: 'queue' } },
    };
    mdb.repos.config.put(global as never);
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const shopLayer = { prompt_builder: { dev: { verification: 'full', subagents: 2 } } };
    mdb.repos.projects.update(shop.id, { config_overrides: shopLayer } as never);
    const docs = mdb.repos.projects.create({ slug: 'docs', name: 'Docs' });
    // Nearest is standard: left as it is (the key is an exception of the default level).
    mdb.repos.projects.update(docs.id, {
      config_overrides: { prompt_builder: { dev: { ui_checks: 'off' } } },
    } as never);
    const before = resolveConfig({ global: global as ConfigOverrides, project: shopLayer as ConfigOverrides }).config;

    expect(DATA_MIGRATIONS.map((m) => m.id)).toContain(VERIFICATION_LEVEL_MIGRATION_ID);
    expect(verificationLevelNeeded(mdb)).toBe(true);
    const report = migrateVerificationLevel(mdb, () => Date.parse('2026-12-14T08:00:00Z'));

    expect(mdb.repos.config.get()?.data).toEqual({
      verification: { level: 'quick' },
      prompt_builder: { test: { may_write_tests: true } },
    });
    // Its own level, plus what the global layer gave it before and its level would change.
    expect(mdb.repos.projects.get(shop.id)!.config_overrides).toEqual({
      verification: { level: 'thorough' },
      prompt_builder: { dev: { subagents: 2, ui_checks: 'off' }, test: { verification: 'queue' } },
    });
    expect(mdb.repos.projects.get(docs.id)!.config_overrides).toEqual({
      prompt_builder: { dev: { ui_checks: 'off' } },
    });
    const after = resolveConfig({
      global: mdb.repos.config.get()?.data as ConfigOverrides,
      project: mdb.repos.projects.get(shop.id)!.config_overrides as ConfigOverrides,
    }).config;
    expect(after.prompt_builder).toEqual(before.prompt_builder);
    // The other project keeps its effective values under the global level too.
    const docsAfter = resolveConfig({
      global: mdb.repos.config.get()?.data as ConfigOverrides,
      project: mdb.repos.projects.get(docs.id)!.config_overrides as ConfigOverrides,
    }).config.prompt_builder;
    expect(docsAfter.dev.ui_checks).toBe('off');
    expect(docsAfter.test.verification).toBe('queue');

    expect(report.moved.map((m) => [m.layer, m.level])).toEqual([
      ['global', 'quick'],
      ['project Shop', 'thorough'],
    ]);
    const notice = mdb.repos.inbox.get(report.notice_id!)!;
    expect(notice.title).toBe('Verification settings became a verification level (2 layers)');
    expect(notice.context).toContain('- project Shop: thorough');
    expect(notice.context).toContain(
      '`prompt_builder.dev.verification` full → `verification.level` thorough (its preset sets the same, VM-1756)',
    );
    expect(notice.context).toContain(
      '`prompt_builder.dev.ui_checks` off (the value it had) set as an exception of this project',
    );

    expect(verificationLevelNeeded(mdb)).toBe(false);
    expect(migrateVerificationLevel(mdb)).toEqual({ moved: [], notice_id: null });
  });
});
