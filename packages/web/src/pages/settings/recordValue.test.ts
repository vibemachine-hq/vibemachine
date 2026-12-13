// Record keys (tools.pins, tools.policy, tools.exclude) are explained per entry (VM-1866).
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { buildPatch, type ConfigRow, type PendingEdit } from '../../ui/config.js';
import { recordValue, stageRecord } from './GeneralSettings.js';

const rows: ConfigRow[] = [
  { path: 'tools.policy.claude', value: 'auto', source: 'default', overridden: [] },
  { path: 'tools.policy.codex', value: 'manual', source: 'global', overridden: [{ source: 'default', value: 'auto' }] },
  { path: 'tools.pins.claude', value: '2.1.325', source: 'global', overridden: [] },
  { path: 'tools.pinsx', value: 1, source: 'default', overridden: [] },
];

function editing(initial: [string, PendingEdit][] = []) {
  const pending = new Map<string, PendingEdit>(initial);
  const e = {
    pending,
    edit: (p: string, x: PendingEdit) => pending.set(p, x),
    undo: (p: string) => pending.delete(p),
  };
  return e as unknown as ConfigEditing;
}

describe('recordValue', () => {
  it('assembles a record from its entry rows, not look-alike paths', () => {
    const e = editing();
    expect(recordValue(rows, e, 'tools.pins')).toEqual({ claude: '2.1.325' });
    expect(recordValue(rows, e, 'tools.policy')).toEqual({ claude: 'auto', codex: 'manual' });
    expect(recordValue(rows, e, 'tools.exclude')).toEqual({});
  });

  it('applies staged entries: set, and reset to the layer below or gone', () => {
    const e = editing([
      ['tools.pins.codex', { kind: 'set', value: '0.142.1' }],
      ['tools.pins.claude', { kind: 'reset' }],
      ['tools.policy.codex', { kind: 'reset' }],
    ]);
    expect(recordValue(rows, e, 'tools.pins')).toEqual({ codex: '0.142.1' });
    expect(recordValue(rows, e, 'tools.policy')).toEqual({ claude: 'auto', codex: 'auto' });
  });
});

describe('stageRecord', () => {
  it('stages entries; a removed entry patches null, an unchanged one is not staged', () => {
    const e = editing();
    stageRecord(rows, e, 'tools.pins', { codex: '0.142.1' });
    expect(buildPatch(e.pending)).toEqual({ tools: { pins: { claude: null, codex: '0.142.1' } } });
    expect(recordValue(rows, e, 'tools.pins')).toEqual({ codex: '0.142.1' });
    // Back to the stored record: nothing left staged.
    stageRecord(rows, e, 'tools.pins', { claude: '2.1.325' });
    expect(e.pending.size).toBe(0);
  });

  it('a policy change stages only that entry; a default entry is never reset', () => {
    const e = editing();
    stageRecord(rows, e, 'tools.policy', { ...recordValue(rows, e, 'tools.policy'), claude: 'notify' });
    expect(buildPatch(e.pending)).toEqual({ tools: { policy: { claude: 'notify' } } });
    stageRecord(rows, e, 'tools.policy', { codex: 'manual' });
    expect(e.pending.has('tools.policy.claude')).toBe(false);
  });
});
