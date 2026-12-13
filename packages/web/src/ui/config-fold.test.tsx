// Settings v2 (VM-1682): a per-mode group shows its default and only the modes that differ.
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ConfigTable } from './ConfigEditor.js';
import { buildPatch, foldModeRows, guardExceptionRows, type ConfigRow, type PendingEdit } from './config.js';

const MODES = ['dev', 'test', 'merge', 'research', 'design'] as const;
const row = (path: string, value: unknown, source: ConfigRow['source'] = 'default'): ConfigRow => ({
  path,
  value,
  source,
  overridden: [],
});
const runAs = (research: string, source: ConfigRow['source'] = 'global') =>
  MODES.map((m) => (m === 'research' ? row(`run_as.${m}`, research, source) : row(`run_as.${m}`, 'user')));

describe('foldModeRows (VM-1682)', () => {
  it('one default row in place of the modes, plus the modes that differ; other keys untouched', () => {
    const { rows, folded } = foldModeRows([row('cycle.size', 10), ...runAs('root'), row('stall.limit', 3)]);
    expect(rows.map((r) => [r.path, r.value, r.source])).toEqual([
      ['cycle.size', 10, 'default'],
      ['run_as.default', 'user', 'default'],
      ['run_as.research', 'root', 'global'],
      ['stall.limit', 3, 'default'],
    ]);
    expect(folded.get('run_as.default')!.hidden.map((m) => m.mode)).toEqual(['dev', 'test', 'merge', 'design']);
  });

  it('object groups fold per key; a stored layer in either form shows the same (the rows are the flat effective)', () => {
    const net = MODES.flatMap((m) => [
      row(`network.${m}.policy`, m === 'research' ? 'full' : 'allowlist', 'global'),
      row(`network.${m}.allow`, ['example.com'], 'global'),
    ]);
    const { rows } = foldModeRows(net);
    expect(rows.map((r) => r.path)).toEqual([
      'network.default.policy',
      'network.default.allow',
      'network.research.policy',
    ]);
    expect(rows[0]).toMatchObject({ value: 'allowlist', source: 'global' });
  });

  it('a pending edit shows its mode; a pending default edit sets the default; partial groups are not folded', () => {
    const pending = new Map<string, PendingEdit>([['run_as.dev', { kind: 'set', value: 'user' }]]);
    expect(foldModeRows(runAs('root'), pending).rows.map((r) => r.path)).toEqual([
      'run_as.default',
      'run_as.dev',
      'run_as.research',
    ]);
    const def = new Map<string, PendingEdit>([['run_as.default', { kind: 'set', value: 'root' }]]);
    const { rows } = foldModeRows(runAs('root'), def);
    expect(rows[0]).toMatchObject({ path: 'run_as.default', value: 'root' });
    // Now the modes on `user` differ from the staged default.
    expect(rows.map((r) => r.path)).toEqual([
      'run_as.default',
      'run_as.dev',
      'run_as.test',
      'run_as.merge',
      'run_as.design',
    ]);
    expect(buildPatch(def)).toEqual({ run_as: { default: 'root' } });
    // A deep link to a mode keeps its row.
    expect(foldModeRows(runAs('root'), new Map(), 'run_as.test').rows.map((r) => r.path)).toEqual([
      'run_as.default',
      'run_as.test',
      'run_as.research',
    ]);
    const partial = [row('run_as.dev', 'user'), row('run_as.test', 'user')];
    expect(foldModeRows(partial).rows).toEqual(partial);
  });
});

describe('ConfigTable with folded groups (VM-1682)', () => {
  const render = (rows: ConfigRow[], pending = new Map<string, PendingEdit>()) =>
    renderToString(
      <MemoryRouter>
        <ConfigTable
          rows={rows}
          layer="global"
          pending={pending}
          selected={null}
          onSelect={() => undefined}
          onEdit={() => undefined}
          onUndo={() => undefined}
        />
      </MemoryRouter>,
    );

  it('shows the default with "+ exception for…" and each exception with "Use the default"', () => {
    const html = render(runAs('root'));
    expect(html).toContain('Container user (default)');
    expect(html).toContain('Container user (research runs)');
    expect(html).not.toContain('Container user (dev runs)');
    expect(html).toContain('+ exception for…');
    expect(html).toMatch(/<option value="dev">dev<\/option>.*<option value="design">design<\/option>/);
    expect(html).not.toContain('<option value="research">');
    expect(html).toContain('Use the default (user)');
  });

  it('guards show the level and only the numbers a layer sets (VM-1729)', () => {
    const guards = [
      row('guards.level', 'loose', 'project'),
      ...MODES.map((m) =>
        row(`guards.run.${m}.api_calls`, m === 'test' ? 900 : 6000, m === 'test' ? 'global' : 'default'),
      ),
      row('guards.controller.api_calls', 20000),
      row('guards.rate.run.per_minute', 300),
    ];
    expect(guardExceptionRows(guards).map((r) => r.path)).toEqual([
      'guards.level',
      'guards.run.test.api_calls',
      'guards.rate.run.per_minute',
    ]);
    // A pending edit and a deep-linked number stay visible.
    const pending = new Map<string, PendingEdit>([['guards.run.dev.api_calls', { kind: 'set', value: 7000 }]]);
    expect(
      guardExceptionRows(guards, pending, 'guards.controller.api_calls')
        .map((r) => r.path)
        .filter((p) => p !== 'guards.level' && p !== 'guards.rate.run.per_minute'),
    ).toEqual(['guards.run.dev.api_calls', 'guards.run.test.api_calls', 'guards.controller.api_calls']);
    const html = render(guards);
    expect(html).toContain('Guard level');
    expect(html).toContain('API calls per test run');
    expect(html).not.toContain('API calls per dev run');
    expect(html).not.toContain('per controller session');
  });
});

describe('inbox auto-resolve per item kind (VM-1685)', () => {
  it('shows the default per urgency and only the kinds that differ; assumption stays its own row', () => {
    const kinds = ['question', 'decision', 'proposal', 'blocked'];
    const rows = [
      ...kinds.flatMap((k) => [
        row(`inbox.auto_resolve_minutes.${k}.low`, k === 'blocked' ? null : 1440),
        row(`inbox.auto_resolve_minutes.${k}.normal`, 2880),
        row(`inbox.auto_resolve_minutes.${k}.urgent`, null),
      ]),
      row('inbox.auto_resolve_minutes.assumption', 2880),
    ];
    expect(foldModeRows(rows).rows.map((r) => [r.path, r.value])).toEqual([
      ['inbox.auto_resolve_minutes.default.low', 1440],
      ['inbox.auto_resolve_minutes.default.normal', 2880],
      ['inbox.auto_resolve_minutes.default.urgent', null],
      ['inbox.auto_resolve_minutes.blocked.low', null],
      ['inbox.auto_resolve_minutes.assumption', 2880],
    ]);
  });
});
