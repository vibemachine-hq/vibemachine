// Node settings and scopes without the research and design modes (VM-2471, from the bug hunt VM-2222): they had no effect,
// so the catalog no longer offers them and stored ones go with one notice; a rerun changes nothing.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodeSettingMeta, NodeMountInput, NodeSettings, type Node } from '@vibem/shared';
import { memoryDb } from '../../test/db.js';
import { DATA_MIGRATIONS } from '../db/data-migrations.js';
import type { MasterDatabase } from '../db/index.js';
import { migrateNodeRunModes, NODE_RUN_MODES_MIGRATION_ID, nodeRunModesNeeded } from './run-modes-migration.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const node = (name: string, fields: object = {}) =>
  db.repos.nodes.update(db.repos.nodes.create({ name, arch: 'arm64' }).id, fields as Partial<Node>)!;
const mount = (id: string, modes?: string[]) => ({
  id,
  source: `/srv/${id}`,
  target: `/${id}`,
  mode: 'ro',
  scope: modes ? { modes } : {},
  required: false,
});

it('no node setting and no scope offers research or design', () => {
  for (const mode of ['research', 'design']) {
    expect(nodeSettingMeta(`max_runs_per_mode.${mode}`)).toBeUndefined();
    expect(NodeSettings.safeParse({ 'runtime.allowed_modes': ['dev', mode] }).success).toBe(false);
    expect(NodeMountInput.safeParse({ source: '/srv/a', scope: { modes: [mode] } }).success).toBe(false);
  }
});

describe('node run modes migration', () => {
  it('is registered and changes nothing without such values', () => {
    expect(DATA_MIGRATIONS.find((m) => m.id === NODE_RUN_MODES_MIGRATION_ID)).toMatchObject({ infrastructure: false });
    const fine = node('fine', { settings: { 'max_runs_per_mode.dev': 1 }, mounts: [mount('m1', ['dev'])] });
    expect(nodeRunModesNeeded(db)).toBe(false);
    expect(migrateNodeRunModes(db)).toEqual({ nodes: [], notice_id: null });
    expect(db.repos.nodes.get(fine.id)!.version).toBe(fine.version);
    expect(db.repos.inbox.list({})).toEqual([]);
  });

  it('drops the modes, turns a list of only these into dev and leaves one notice', () => {
    const board = node('board', {
      settings: {
        'max_runs_per_mode.research': 0,
        'max_runs_per_mode.dev': 2,
        // Closed for dev runs: stays closed.
        'runtime.allowed_modes': ['test', 'merge', 'research'],
      },
      mounts: [mount('m1', ['design', 'test']), mount('m2', ['research']), mount('m3')],
      env: [{ name: 'A', value: '1', scope: { projects: ['shop'], modes: ['research', 'design'] } }],
    });
    const lab = node('lab', { settings: { 'runtime.allowed_modes': ['research'] } });
    expect(nodeRunModesNeeded(db)).toBe(true);
    expect(migrateNodeRunModes(db).nodes.sort()).toEqual(['board', 'lab']);
    const after = db.repos.nodes.get(board.id)!;
    expect(after.settings).toEqual({ 'max_runs_per_mode.dev': 2, 'runtime.allowed_modes': ['test', 'merge'] });
    expect(NodeSettings.safeParse(after.settings).success).toBe(true);
    // Never an empty list: that scope would mean every mode.
    expect(after.mounts!.map((m) => m.scope)).toEqual([{ modes: ['test'] }, { modes: ['dev'] }, {}]);
    expect(after.env!.map((e) => e.scope)).toEqual([{ projects: ['shop'], modes: ['dev'] }]);
    expect(db.repos.nodes.get(lab.id)!.settings).toEqual({ 'runtime.allowed_modes': ['dev'] });
    const notices = db.repos.inbox.list({});
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      type: 'notice',
      blocking: false,
      title: 'Node settings: the research and design modes are gone from 2 nodes',
    });
    expect(notices[0]!.context).toContain('- `board`: `max_runs_per_mode.research` (0) removed');
    expect(notices[0]!.context).toContain('- `board`: mount `/m2`: modes research → dev');
    expect(migrateNodeRunModes(db)).toEqual({ nodes: [], notice_id: null });
    expect(db.repos.inbox.list({})).toHaveLength(1);
  });
});
