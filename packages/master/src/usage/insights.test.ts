// Task VM-1743: what counts as a task returned from review in the usage efficiency figures.
import { describe, expect, it } from 'vitest';
import type { TaskTransition } from '../db/repositories/usage-insights.js';
import { isReturn } from './insights.js';

const tr = (from: string | null, to: string, extra: Partial<TaskTransition> = {}): TaskTransition => ({
  task_id: 't',
  project_id: 'p',
  from,
  to,
  at: '2026-12-13T00:00:00.000Z',
  ...extra,
});

describe('isReturn (VM-1743)', () => {
  it('a rejection or a reopen out of review or an owner approval is a return', () => {
    expect(isReturn(tr('review', 'ready', { action: 'reject' }))).toBe(true);
    expect(isReturn(tr('review', 'blocked', { action: 'reject' }))).toBe(true);
    expect(isReturn(tr('verified', 'ready', { action: 'reject' }))).toBe(true);
    expect(isReturn(tr('review', 'ready', { action: 'reopen' }))).toBe(true);
    // Without the event: an attempt more.
    expect(isReturn(tr('review', 'ready', { prev_attempts: 0, attempts: 1 }))).toBe(true);
  });

  it('a release, a subtask rule or a move outside review is not', () => {
    expect(isReturn(tr('review', 'ready', { action: 'release' }))).toBe(false);
    expect(isReturn(tr('review', 'ready', { prev_attempts: 1, attempts: 1 }))).toBe(false);
    expect(isReturn(tr('review', 'ready'))).toBe(false);
    expect(isReturn(tr('in_progress', 'ready', { action: 'reject', prev_attempts: 0, attempts: 1 }))).toBe(false);
    expect(isReturn(tr('review', 'done', { action: 'verify' }))).toBe(false);
    expect(isReturn(tr(null, 'ready'))).toBe(false);
  });
});
