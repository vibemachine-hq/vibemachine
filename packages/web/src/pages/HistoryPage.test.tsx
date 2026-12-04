// History & undo (task 381): flattened field diff and the version list summary.
import type { HistoryEntry } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { actorLabel, diffLines, diffValueText, flatten, versionSummary } from './HistoryPage.js';

const entry = (version: number, data: Record<string, unknown>, op: HistoryEntry['op'] = 'update') =>
  ({
    seq: version,
    entity: 'config',
    entity_id: 'global',
    project_id: null,
    version,
    op,
    data,
    actor: 'owner',
    event_seq: null,
    at: '2026-11-27T10:00:00.000Z',
  }) as HistoryEntry;

describe('history diff (task 381)', () => {
  it('flattens nested objects to leaf paths and skips bookkeeping fields', () => {
    const m = flatten({ version: 3, updated_at: 'x', data: { modes: { test: { provider: 'codex' } }, tags: [1, 2] } });
    expect([...m]).toEqual([
      ['data.modes.test.provider', '"codex"'],
      ['data.tags', '[1,2]'],
    ]);
  });

  it('lists removed, changed and added paths only', () => {
    const lines = diffLines({ data: { a: 1, b: { c: 'x' }, keep: true } }, { data: { a: 2, keep: true, d: null } });
    expect(lines).toEqual([
      { path: 'data.a', kind: 'del', value: '1' },
      { path: 'data.a', kind: 'add', value: '2' },
      { path: 'data.b.c', kind: 'del', value: '"x"' },
      { path: 'data.d', kind: 'add', value: 'null' },
    ]);
  });

  it('summarises a version by its changed paths', () => {
    const v1 = entry(1, { data: {} }, 'create');
    const v2 = entry(2, { data: { schedule: { timezone: 'Europe/Lisbon' } } });
    const v3 = entry(3, { data: { schedule: { timezone: 'UTC' }, a: 1, b: 2, c: 3 } });
    expect(versionSummary(v1, undefined)).toBe('created');
    expect(versionSummary(v2, v1)).toBe('schedule.timezone');
    expect(versionSummary(v3, v2)).toBe('a, b, c +1');
    expect(versionSummary(entry(4, v3.data), v3)).toBe('no field changes');
  });

  it('names the sections of a config document’s first version and automation actors (task 401)', () => {
    expect(versionSummary(entry(1, { data: { schedule: {}, modes: {} } }, 'create'), undefined)).toBe(
      'created · schedule, modes',
    );
    expect(versionSummary(entry(1, { data: { a: 1, b: 2, c: 3, d: 4 } }, 'create'), undefined)).toBe(
      'created · a, b, c +1',
    );
    const autos = [{ id: '01AUTO', name: 'Deploy dev' }];
    expect(actorLabel('automation:01AUTO', autos)).toBe('automation · Deploy dev');
    expect(actorLabel('automation:01GONE', autos)).toBe('automation:01GONE');
    expect(actorLabel('owner', autos)).toBe('owner');
  });
});

describe('history diff values (VM-380)', () => {
  it('multi-line strings show real lines, indented under the path; other values stay JSON', () => {
    expect(diffValueText(JSON.stringify('gross.\nB2B orders'))).toBe('"gross.\n    B2B orders"');
    expect(diffValueText(JSON.stringify('one line'))).toBe('"one line"');
    expect(diffValueText('3')).toBe('3');
    expect(diffValueText('["a\\nb"]')).toBe('["a\\nb"]');
    expect(diffValueText('"broken')).toBe('"broken');
  });
});
