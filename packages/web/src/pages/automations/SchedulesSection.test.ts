import { describe, expect, it } from 'vitest';
import { cronInWords, scheduleActionText } from './SchedulesSection.js';

describe('schedules UI (task 104)', () => {
  it('says common expressions in words', () => {
    expect(cronInWords('0 3 * * *')).toBe('every day at 03:00');
    expect(cronInWords('30 9 * * 1')).toBe('every Monday at 09:30');
    expect(cronInWords('0 9 * * 1-5')).toBe('every weekday at 09:00');
    expect(cronInWords('0 0 1 * *')).toBe('on day 1 of every month at 00:00');
    expect(cronInWords('15 * * * *')).toBe('every hour at :15');
    expect(cronInWords('@weekly')).toBe('every Sunday at 00:00');
    expect(cronInWords('*/5 * * * *')).toBeNull();
    expect(cronInWords('0 6 * * mon')).toBeNull();
  });

  it('summarises actions', () => {
    expect(scheduleActionText({ kind: 'start_run', mode: 'test' })).toBe('start a test run');
    expect(scheduleActionText({ kind: 'create_task', title: 'Update deps' })).toBe('create task “Update deps”');
    expect(scheduleActionText({ kind: 'event' })).toBe('fire schedule.fired');
  });
});
