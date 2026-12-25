// Terminal pane helpers (task 483).
import { describe, expect, it } from 'vitest';
import {
  attachUrl,
  chosenTarget,
  finalClose,
  reconnectDelay,
  resizeFrame,
  shortContainer,
  shortTabLabel,
  targetHint,
  tabLabel,
  withCtrl,
} from './terminal-model.js';

describe('terminal model (task 483)', () => {
  it('labels tabs by run or container, with read-only for runs not taken over', () => {
    const run = { kind: 'run' as const, run_id: '01HZZZZZZZZZZZZZZZZZZABCDEF', container: 'x', node_name: 'pi' };
    expect(tabLabel({ ...run, writable: false })).toBe('run zzabcdef · pi · read-only');
    expect(tabLabel({ ...run, writable: true })).toBe('run zzabcdef · pi');
    expect(
      tabLabel({ kind: 'container', run_id: null, container: 'vibem-env-shop-db', node_name: 'pi', writable: true }),
    ).toBe('env-shop-db · pi');
    expect(shortContainer('vibem-run-01hzzzzzzzzzzzzzzzzzabcdef')).toBe('run-zzabcdef');
    expect(shortContainer('postgres')).toBe('postgres');
    expect(
      tabLabel({
        kind: 'workspace',
        run_id: null,
        container: 'vibem-run-01hzzzzzzzzzzzzzzzzzabcdef',
        node_name: 'pi',
        writable: true,
      }),
    ).toBe('workspace · pi');
    // With its id: several workspace terminals tell apart (task 499).
    expect(
      tabLabel({
        id: '01HZZZZZZZZZZZZZZZZZABCDEF',
        kind: 'workspace',
        run_id: null,
        container: 'vibem-run-01hzzzzzzzzzzzzzzzzzabcdef',
        node_name: 'pi',
        writable: true,
      }),
    ).toBe('workspace zzabcdef · pi');
    expect(shortTabLabel({ id: '01HZZZZZZZZZZZZZZZZZABCDEF', kind: 'workspace', run_id: null, container: 'x' })).toBe(
      'ws zzabcdef',
    );
    expect(shortTabLabel({ kind: 'node', run_id: null, container: 'host' })).toBe('node');
  });

  it('Ctrl turns letters into control codes; other keys do not apply', () => {
    expect(withCtrl('c')).toBe('\x03');
    expect(withCtrl('D')).toBe('\x04');
    expect(withCtrl('[')).toBe('\x1b');
    expect(withCtrl(' ')).toBe('\x00');
    expect(withCtrl('1')).toBeNull();
    expect(withCtrl('ab')).toBeNull();
  });

  it('backoff, socket URL, frames and final close codes', () => {
    expect([1, 2, 3, 10].map(reconnectDelay)).toEqual([500, 1000, 2000, 10_000]);
    expect(attachUrl('/api/v1/terminals/X/attach', { protocol: 'https:', host: 'vm:3100' })).toBe(
      'wss://vm:3100/api/v1/terminals/X/attach',
    );
    expect(attachUrl('/a', { protocol: 'http:', host: 'pi:3100' })).toBe('ws://pi:3100/a');
    expect(JSON.parse(resizeFrame(1000, 2))).toEqual({ t: 'r', cols: 500, rows: 4 });
    expect([1000, 4404, 1006, 1011].map(finalClose)).toEqual([true, true, false, false]);
  });
});

describe('chosenTarget: the entry the New terminal form opens (VM-2668)', () => {
  const workspace = { value: 'workspace', label: 'Workspace · new branch' };
  const run = { value: 'run:R1', label: 'Run 1 · dev · read-only' };
  it('is the choice while it is listed, the first entry before one', () => {
    expect(chosenTarget([workspace, run], null)).toEqual({ selected: workspace, gone: null });
    const taken = { ...run, label: 'Run 1 · dev · taken over' };
    expect(chosenTarget([workspace, taken], run)).toEqual({ selected: taken, gone: null });
  });
  it('falls back to the first entry when the choice left the list, and says so', () => {
    expect(chosenTarget([workspace], run)).toEqual({
      selected: workspace,
      gone: '“Run 1 · dev · read-only” is not available any more. “Workspace · new branch” is chosen instead.',
    });
    expect(chosenTarget([], run)).toEqual({
      selected: null,
      gone: '“Run 1 · dev · read-only” is not available any more.',
    });
  });
});

describe('targetHint: one line on the chosen target (VM-2769)', () => {
  it('a workspace says what happens to the changes, as the project has it', () => {
    expect(targetHint({ kind: 'workspace' }, { merge: 'auto' })).toContain('merged when you close it');
    expect(targetHint({ kind: 'workspace' }, { merge: 'manual' })).toContain('merging it is up to you');
    expect(targetHint({ kind: 'workspace' })).not.toContain('merg');
  });
  it('a run is read-only until it is taken over; a node shell is audited', () => {
    expect(targetHint({ kind: 'run' })).toContain('Read-only');
    expect(targetHint({ kind: 'run' }, { takenOver: true })).not.toContain('Read-only');
    expect(targetHint({ kind: 'node' })).toContain('recorded in Activity');
    expect(targetHint({ kind: 'container' })).toContain('container');
  });
});
