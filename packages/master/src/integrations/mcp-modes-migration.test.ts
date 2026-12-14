// "MCP for agents" modes without research and design (VM-1903): stored modes map to dev with one notice; reads and
// writes map them too; a rerun (or a master without such rows) changes nothing.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { DATA_MIGRATIONS } from '../db/data-migrations.js';
import type { MasterDatabase } from '../db/index.js';
import { UNKNOWN_HEALTH } from '../db/repositories/integrations.js';
import { toggleOf } from './mcp-proxy.js';
import { mcpToggle } from './service.js';
import { MCP_MODES_MIGRATION_ID, mcpModesNeeded, migrateMcpModes } from './mcp-modes-migration.js';

describe('integration MCP modes migration (VM-1903)', () => {
  let db: MasterDatabase;
  beforeEach(() => {
    db = memoryDb();
  });
  afterEach(() => db.close());

  const row = (name: string, mcp: { enabled: boolean } & Record<string, unknown>) =>
    db.repos.integrations.create({
      name,
      provider: 'github',
      kinds: ['tracker'],
      url: null,
      auth: { method: 'none', username: null, secret: null, extra: {} },
      settings: {},
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp,
      health: UNKNOWN_HEALTH,
      source: 'owner',
      migrated_table: null,
      migrated_key: null,
    });

  it('is registered and needed only while a toggle lists research or design', () => {
    const m = DATA_MIGRATIONS.find((d) => d.id === MCP_MODES_MIGRATION_ID)!;
    expect(m.infrastructure).toBe(false);
    row('plain', { enabled: false });
    row('fine', { enabled: true, modes: ['dev', 'chat'] });
    expect(mcpModesNeeded(db)).toBe(false);
    expect(migrateMcpModes(db)).toEqual({ integrations: [], notice_id: null });
    expect(db.repos.inbox.list({})).toEqual([]);
  });

  it('maps research and design to dev, keeps the rest and leaves one notice; a rerun changes nothing', () => {
    const only = row('only-research', { enabled: true, modes: ['research'], tool_allowlist: ['a'] });
    const mixed = row('mixed', { enabled: true, modes: ['chat', 'design', 'dev', 'research'] });
    const fine = row('fine', { enabled: true, modes: ['test'] });
    expect(mcpModesNeeded(db)).toBe(true);
    const report = migrateMcpModes(db, () => Date.parse('2026-12-14T00:00:00Z'));
    expect(report.integrations).toEqual(['only-research', 'mixed']);
    expect(db.repos.integrations.get(only.id)!.mcp).toEqual({ enabled: true, modes: ['dev'], tool_allowlist: ['a'] });
    expect(db.repos.integrations.get(mixed.id)!.mcp.modes).toEqual(['dev', 'chat']);
    expect(db.repos.integrations.get(fine.id)!.version).toBe(fine.version);
    const notices = db.repos.inbox.list({});
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ id: report.notice_id, type: 'notice', blocking: false });
    expect(notices[0]!.title).toBe('MCP for agents: research and design became dev on 2 integrations');
    expect(notices[0]!.context).toContain('- `only-research`: research → dev');
    expect(notices[0]!.context).toContain('- `mixed`: chat, design, dev, research → dev, chat');
    expect(mcpModesNeeded(db)).toBe(false);
    expect(migrateMcpModes(db).notice_id).toBeNull();
    expect(db.repos.inbox.list({})).toHaveLength(1);
  });

  it('writes map research and design to dev', () => {
    const server = { transport: 'http' as const, url: 'https://mcp.example.com/mcp' };
    expect(
      mcpToggle({ enabled: true, server, modes: ['research', 'test', 'design'] }, { enabled: false }).modes,
    ).toEqual(['dev', 'test']);
    expect(mcpToggle({ enabled: true, server }, { enabled: false, modes: ['research'] }).modes).toEqual(['dev']);
  });

  it('reads map a stored research or design to dev before the migration ran', () => {
    expect(toggleOf({ mcp: { enabled: true, modes: ['design', 'merge'] } }).modes).toEqual(['dev', 'merge']);
    expect(toggleOf({ mcp: { enabled: true } }).modes).toEqual(['dev', 'test', 'controller', 'chat']);
  });
});
