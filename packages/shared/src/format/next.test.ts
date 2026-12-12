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
    expect(text).toContain('`vibem task pre-gate P-7 passed --passed N --failed 0`');
    expect(text).not.toContain('--and');
    expect(text.trimEnd().endsWith('No actionable task for test.\nno actionable test task')).toBe(true);
  });

  it('several gates are one batch: one report command naming the others with --and (VM-1707)', () => {
    const gate = (hold: string) => ({
      hold,
      run_id: `run-${hold}`,
      reasons: ['shared area e2e/ (1 file)'],
      repos: [{ repo: 'workspace', branch: `vibem/run-${hold}`, base: 'main' }],
      commands: ['pnpm test'],
    });
    const text = formatTaskNext({ task: null, answers: [], pre_gates: [gate('P-7'), gate('P-9'), gate('P-12')] });
    expect(text).toMatch(/^Pre-merge gates waiting \(3\)/);
    expect(text).toContain('Check them as one batch');
    expect(text).toContain('`vibem task pre-gate P-7 passed --passed N --failed 0 --and P-9,P-12`');
    expect(text.match(/ {2}pnpm test/g)).toHaveLength(1);
  });

  it('without gates the text is the task text as before', () => {
    expect(formatTaskNext({ task: null, answers: [] })).toBe('No actionable task.');
  });
});
