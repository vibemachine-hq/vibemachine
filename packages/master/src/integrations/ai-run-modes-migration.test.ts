// ai integration run modes without research and design (VM-1904): stored lists map to dev with one notice; a rerun
// (or a master without such rows) changes nothing.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { DATA_MIGRATIONS } from '../db/data-migrations.js';
import type { MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH } from '../db/repositories/integrations.js';
import type { RunMode } from '@vibem/shared';
import { AI_RUN_MODES_MIGRATION_ID, aiRunModesNeeded, migrateAiRunModes } from './ai-run-modes-migration.js';

describe('ai integration run modes migration (VM-1904)', () => {
  let db: MasterDatabase;
  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.close());

  const row = (name: string, run_modes: RunMode[] | null) =>
    db.repos.integrations.create({
      name,
      provider: 'ollama',
      kinds: ['ai'],
      url: null,
      auth: { method: 'none', username: null, secret: null, extra: {} },
      settings: {},
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp: { enabled: false },
      health: UNKNOWN_HEALTH,
      source: 'owner',
      migrated_table: null,
      migrated_key: null,
      run_modes,
    });

  it('is registered and needed only while run modes list research or design', () => {
    const m = DATA_MIGRATIONS.find((d) => d.id === AI_RUN_MODES_MIGRATION_ID)!;
    expect(m.infrastructure).toBe(false);
    row('default', null);
    row('fine', ['dev', 'chat']);
    expect(aiRunModesNeeded(db)).toBe(false);
    expect(migrateAiRunModes(db)).toEqual({ integrations: [], notice_id: null });
    expect(db.repos.inbox.list({})).toEqual([]);
  });

  it('maps research and design to dev, keeps the rest and leaves one notice; a rerun changes nothing', () => {
    const only = row('only-research', ['research']);
    const mixed = row('mixed', ['chat', 'design', 'dev', 'research']);
    const fine = row('fine', ['test']);
    expect(aiRunModesNeeded(db)).toBe(true);
    const report = migrateAiRunModes(db, () => Date.parse('2026-12-14T00:00:00Z'));
    expect(report.integrations).toEqual(['only-research', 'mixed']);
    expect(db.repos.integrations.get(only.id)!.run_modes).toEqual(['dev']);
    expect(db.repos.integrations.get(mixed.id)!.run_modes).toEqual(['dev', 'chat']);
    expect(db.repos.integrations.get(fine.id)!.version).toBe(fine.version);
    const notices = db.repos.inbox.list({});
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ id: report.notice_id, type: 'notice', blocking: false });
    expect(notices[0]!.title).toBe('AI run modes: research and design became dev on 2 integrations');
    expect(notices[0]!.context).toContain('- `only-research`: research → dev');
    expect(notices[0]!.context).toContain('- `mixed`: chat, design, dev, research → dev, chat');
    expect(aiRunModesNeeded(db)).toBe(false);
    expect(migrateAiRunModes(db).notice_id).toBeNull();
    expect(db.repos.inbox.list({})).toHaveLength(1);
  });
});
