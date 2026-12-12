import { describe, expect, it } from 'vitest';
import { formatTaskNext } from './next.js';

describe('formatTaskNext with pre-merge gates (VM-1706)', () => {
  it('lists the gates with their branches and the steps before the task text', () => {
    const text = formatTaskNext(
      {
        task: null,
        answers: [],
        reason: 'no actionable test task',
        pre_gates: [
          {
            hold: 'P-7',
            run_id: '01M9RUN',
            reasons: ['shared area e2e/ (2 files)'],
            repos: [{ repo: 'workspace', branch: 'vibem/run-01M9RUN', base: 'develop' }],
            commands: ['pnpm test', 'pnpm e2e'],
          },
        ],
      },
      { mode: 'test' },
    );
    expect(text.split('\n')).toEqual(
      expect.arrayContaining([
        'P-7 (run 01M9RUN): shared area e2e/ (2 files)',
        '- repo workspace: branch vibem/run-01M9RUN onto develop',
        '  pnpm test',
        '  pnpm e2e',
      ]),
    );
    expect(text).toMatch(/^Pre-merge gates waiting \(1\): settle them before the review tasks/);
    expect(text).toContain('vibem task pre-gate <hold> passed');
    expect(text.trimEnd().endsWith('No actionable task for test.\nno actionable test task')).toBe(true);
  });

  it('without gates the text is the task text as before', () => {
    expect(formatTaskNext({ task: null, answers: [] })).toBe('No actionable task.');
  });
});
