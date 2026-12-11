// Which run mode takes a task type (VM-1617, part of VM-1596).
import { describe, expect, it } from 'vitest';
import { codeChangeHint, taskRoute, taskRouteText } from './task-route.js';

const modes = {
  research: { enabled: true, task_types: ['research'], write_paths: ['docs/proposals/**', 'docs/research/**'] },
  design: { enabled: false, task_types: ['design'], write_paths: ['docs/design/**'] },
};

describe('taskRoute (VM-1617)', () => {
  it('an enabled side mode takes its types; merge tasks a merge run; the rest a dev run', () => {
    expect(taskRoute('research', modes)).toEqual({
      mode: 'research',
      write_paths: ['docs/proposals/**', 'docs/research/**'],
    });
    // A disabled side mode hands its types back to dev runs.
    expect(taskRoute('design', modes)).toEqual({ mode: 'dev', write_paths: null });
    expect(taskRoute('merge', modes)).toEqual({ mode: 'merge', write_paths: null });
    expect(taskRoute('chore', modes)).toEqual({ mode: 'dev', write_paths: null });
    expect(taskRoute('research', undefined)).toEqual({ mode: 'dev', write_paths: null });
  });

  it('says it in one line', () => {
    expect(taskRouteText('research', taskRoute('research', modes))).toBe(
      'research → research run: writes only docs/proposals/**, docs/research/**',
    );
    expect(taskRouteText('chore', taskRoute('chore', modes))).toBe('chore → dev run');
  });

  it('hints when a side-mode task asks for code changes, removals or migrations (no block)', () => {
    const r = taskRoute('research', modes);
    expect(codeChangeHint('research', 'Audit and remove leftovers of the old flow', r)).toMatch(
      /^hint: a research task goes to a research run, which writes only docs\/proposals\/\*\*, docs\/research\/\*\*; .* dev tasks/,
    );
    for (const text of ['migrate the table', 'drop the column', 'rename the flag', 'implement the retry'])
      expect(codeChangeHint('research', text, r), text).not.toBeNull();
    expect(codeChangeHint('research', 'Compare Postgres and SQLite for one master', r)).toBeNull();
    // Dev tasks never get it.
    expect(codeChangeHint('chore', 'remove the old flow', taskRoute('chore', modes))).toBeNull();
  });
});
