import { describe, expect, it } from 'vitest';
import { createTaskAction, cronInWords, runbookInputs, scheduleActionText } from './SchedulesSection.js';

describe('schedules UI (task 104)', () => {
  it('says common expressions in words', () => {
    expect(cronInWords('0 3 * * *')).toBe('every day at 03:00');
    expect(cronInWords('30 9 * * 1')).toBe('every Monday at 09:30');
    expect(cronInWords('0 9 * * 1-5')).toBe('every weekday at 09:00');
    expect(cronInWords('0 0 1 * *')).toBe('on day 1 of every month at 00:00');
    expect(cronInWords('15 * * * *')).toBe('every hour at :15');
    expect(cronInWords('@weekly')).toBe('every Sunday at 00:00');
    expect(cronInWords('*/5 * * * *')).toBeNull();
    // VM-2078: weekday names (the dialog's own example), in any case, and 7 for Sunday.
    expect(cronInWords('0 9 * * mon')).toBe('every Monday at 09:00');
    expect(cronInWords('0 6 * * MON')).toBe('every Monday at 06:00');
    expect(cronInWords('0 9 * * mon-fri')).toBe('every weekday at 09:00');
    expect(cronInWords('0 9 * * sun')).toBe('every Sunday at 09:00');
    expect(cronInWords('0 9 * * 7')).toBe('every Sunday at 09:00');
    expect(cronInWords('0  9 * *  sat')).toBe('every Saturday at 09:00');
    expect(cronInWords('0 9 * * mon,wed')).toBeNull();
  });

  it('summarises actions', () => {
    expect(scheduleActionText({ kind: 'start_run', mode: 'test' })).toBe('start a test run');
    expect(scheduleActionText({ kind: 'create_task', title: 'Update deps' })).toBe('create task “Update deps”');
    expect(scheduleActionText({ kind: 'event' })).toBe('fire schedule.fired');
    expect(scheduleActionText({ kind: 'runbook', runbook_id: 'x' }, 'Debloat TV')).toBe('run runbook “Debloat TV”');
    expect(scheduleActionText({ kind: 'runbook', runbook_id: 'x' })).toBe('run a runbook');
  });

  it('keeps the priority of the task to create, 0 included (VM-2577)', () => {
    expect(createTaskAction(' Update deps ', ' all ', '0')).toEqual({
      kind: 'create_task',
      title: 'Update deps',
      description: 'all',
      priority: 0,
    });
    expect(createTaskAction('Update deps', '', '')).toEqual({ kind: 'create_task', title: 'Update deps' });
    expect(createTaskAction(' ', 'all', '1')).toBeNull();
  });

  it("collects the picked runbook's inputs and names missing required ones (task 460)", () => {
    const rb = { inputs: [{ name: 'ip' }, { name: 'packages', default: 'com.tcl.ads' }] };
    expect(runbookInputs(rb, {})).toEqual({ value: undefined, error: 'Fill the required input ip.' });
    expect(runbookInputs(rb, { ip: ' 10.0.0.5 ', packages: '', foo: '1' })).toEqual({
      value: { ip: '10.0.0.5' },
      error: null,
    });
    expect(runbookInputs({ inputs: [{ name: 'a' }, { name: 'b' }] }, {}).error).toBe('Fill the required inputs a, b.');
    expect(runbookInputs(undefined, { ip: '1' })).toEqual({ value: undefined, error: null });
  });
});
