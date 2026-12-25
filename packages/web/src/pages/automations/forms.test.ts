// The selects of the rule and schedule dialogs (VM-2768): what they can show, and that nothing is lost on the way.
import { cronProblem, EVENT_PAYLOADS, type AutomationWhen } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { cronFormOf, cronOfForm } from './cronForm.js';
import { TEMPLATES } from './model.js';
import { freeFields, newRow, rowProblem, WHEN_EVENTS, whenFormOf, whenOfForm, withEvent } from './whenForm.js';

describe('rule When and If as selects (VM-2768)', () => {
  it('shows and returns single events with single known values', () => {
    for (const when of [
      { events: ['run.ended'] },
      { events: ['run.ended'], if: { 'data.run.mode': 'dev', 'data.run.status': 'failed' } },
      { events: ['task.updated'], if: { 'data.task.priority': 0 } },
      { events: ['repo.pushed'], if: { 'data.branch': '42' } },
      ...TEMPLATES.map((t) => t.rule.when),
    ])
      expect(whenOfForm(whenFormOf(when)!)).toEqual(when);
  });

  it('leaves what the selects cannot show to the text', () => {
    const text: AutomationWhen[] = [
      { events: ['task'] },
      { events: ['run.ended', 'task.updated'] },
      { events: ['run.ended'], if: { 'data.run.status': ['failed', 'lost'] } },
      { events: ['run.ended'], if: { actor: 'owner' } },
      { events: ['run.ended'], if: { 'data.run.status': 'nope' } },
      { events: ['repo.pushed'], if: { 'data.branch': 42 } },
    ];
    for (const when of text) expect(whenFormOf(when)).toBeNull();
  });

  it('another event keeps the conditions it has too; a new row takes a free field', () => {
    const rows = [
      { path: 'data.run.mode', value: 'dev' },
      { path: 'data.run.status', value: 'failed' },
    ];
    const started = withEvent(rows, 'run.started');
    expect(started.rows).toEqual([rows[0]]);
    expect(freeFields(started)).toEqual([]);
    const pushed = withEvent(rows, 'repo.pushed');
    expect(freeFields(pushed).map((f) => f.path)).toEqual(['data.branch', 'data.repo']);
    const row = newRow(freeFields(pushed)[0]!);
    expect(rowProblem({ ...pushed, rows: [row] })).toBe('Fill in the condition “Branch”.');
    expect(rowProblem({ ...pushed, rows: [{ ...row, value: 'main' }] })).toBeNull();
  });

  it('offers only events the master knows', () => {
    // Published without a payload schema of their own.
    const loose = ['run.started', 'schedule.fired'];
    const known = new Set([...EVENT_PAYLOADS.types(), ...loose]);
    expect(WHEN_EVENTS.map((e) => e.type).filter((t) => !known.has(t))).toEqual([]);
  });
});

describe('schedule When as selects (VM-2768)', () => {
  it('reads the simple expressions and writes the same times', () => {
    for (const e of ['0 3 * * *', '30 9 * * 1', '5 0 * * 1-5', '0 9 31 * *'])
      expect(cronOfForm(cronFormOf(e)!)).toBe(e);
    expect(cronOfForm(cronFormOf('0 6 * * MON')!)).toBe('0 6 * * 1');
    expect(cronOfForm(cronFormOf('0 6 * * 7')!)).toBe('0 6 * * 0');
    expect(cronOfForm(cronFormOf('@weekly')!)).toBe('0 0 * * 0');
  });

  it('leaves the rest to cron', () => {
    for (const e of [
      '*/5 * * * *',
      '15 * * * *',
      '0 9 1 * 1',
      '0 9 * 2 *',
      '0 9 * * 1,3',
      '99 9 * * *',
      '@yearly',
      'x',
    ])
      expect(cronFormOf(e)).toBeNull();
  });

  it('has no expression without a time', () => {
    expect(cronProblem(cronOfForm({ every: 'day', time: '', weekday: 1, day: 1 }))).not.toBeNull();
  });
});
