// Record keys with free keys (tools.pins, tools.policy, tools.exclude; VM-1866): read from their per-key explain rows,
// staged per key so a removed key reaches the merge patch as null.
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { buildPatch, type ConfigRow, type PendingEdit } from '../../ui/config.js';
import { recordValue, stageRecord } from './GeneralSettings.js';

/** A ConfigEditing whose edits apply to one Map at once (the hook's functional updates, without React). */
function editor(): ConfigEditing {
  const pending = new Map<string, PendingEdit>();
  return {
    pending,
    selected: null,
    select: () => {},
    edit: (path, e) => void pending.set(path, e),
    undo: (path) => void pending.delete(path),
    discard: () => pending.clear(),
    submit: () => {},
    saving: false,
    error: null,
    invalid: false,
    fieldErrors: new Map(),
  };
}

// The global layer: claude pinned here, codex's policy from the defaults, a node exclusion here.
const rows: ConfigRow[] = [
  { path: 'tools.policy.claude', value: 'auto', source: 'default', overridden: [] },
  { path: 'tools.policy.codex', value: 'manual', source: 'global', overridden: [{ source: 'default', value: 'auto' }] },
  { path: 'tools.pins.claude', value: '2.1.325', source: 'global', overridden: [] },
  { path: 'tools.exclude.pi5', value: ['gh'], source: 'global', overridden: [] },
  { path: 'tools.preinstall', value: ['gh'], source: 'global', overridden: [] },
];

describe('record keys (VM-1866)', () => {
  it('reads a record from its per-key rows (there is no row for the record itself)', () => {
    expect(recordValue(rows, editor(), 'tools.pins')).toEqual({ claude: '2.1.325' });
    expect(recordValue(rows, editor(), 'tools.policy')).toEqual({ claude: 'auto', codex: 'manual' });
    expect(recordValue(rows, null, 'tools.exclude')).toEqual({ pi5: ['gh'] });
    expect(recordValue([], editor(), 'tools.pins')).toEqual({});
  });

  it('pin and unpin: a new key is set, a removed key is reset and patched as null; staged keys read back', () => {
    const e = editor();
    stageRecord(rows, e, 'tools.pins', { claude: '2.1.325', codex: '0.130.0' });
    expect([...e.pending]).toEqual([['tools.pins.codex', { kind: 'set', value: '0.130.0' }]]);
    expect(recordValue(rows, e, 'tools.pins')).toEqual({ claude: '2.1.325', codex: '0.130.0' });
    // Unpin claude (stored) and codex (only staged): claude becomes null in the patch, codex's edit is dropped.
    stageRecord(rows, e, 'tools.pins', {});
    expect(buildPatch(e.pending)).toEqual({ tools: { pins: { claude: null } } });
    expect(recordValue(rows, e, 'tools.pins')).toEqual({});
  });

  it('pins and unpins a nixpkgs attribute with a dot as one key (VM-2661)', () => {
    const path = 'tools.pins.python312Packages.requests';
    const commit = 'a'.repeat(40);
    const e = editor();
    stageRecord([], e, 'tools.pins', { 'python312Packages.requests': commit });
    expect(buildPatch(e.pending)).toEqual({ tools: { pins: { 'python312Packages.requests': commit } } });
    const stored: ConfigRow[] = [{ path, value: commit, source: 'global', overridden: [] }];
    const e2 = editor();
    stageRecord(stored, e2, 'tools.pins', {});
    expect(buildPatch(e2.pending)).toEqual({ tools: { pins: { 'python312Packages.requests': null } } });
  });

  it('a policy change stages its key only; setting it back drops the edit; a reset key falls back to the layer below', () => {
    const e = editor();
    stageRecord(rows, e, 'tools.policy', { claude: 'notify', codex: 'manual' });
    expect(buildPatch(e.pending)).toEqual({ tools: { policy: { claude: 'notify' } } });
    stageRecord(rows, e, 'tools.policy', { claude: 'auto', codex: 'manual' });
    expect(e.pending.size).toBe(0);
    e.edit('tools.policy.codex', { kind: 'reset' });
    expect(recordValue(rows, e, 'tools.policy')).toEqual({ claude: 'auto', codex: 'auto' });
  });

  it('an exclusion list per node: the emptied node is removed', () => {
    const e = editor();
    stageRecord(rows, e, 'tools.exclude', {});
    expect(buildPatch(e.pending)).toEqual({ tools: { exclude: { pi5: null } } });
  });
});
