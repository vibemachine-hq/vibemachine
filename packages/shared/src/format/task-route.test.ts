// Which run takes a task type (VM-1617, part of VM-1596; VM-1839: research/design tasks are dev work).
import { describe, expect, it } from 'vitest';
import { codeChangeHint, taskRoute, taskRouteText } from './task-route.js';

const modes = {
  research: { enabled: true, task_types: ['research'], write_paths: ['docs/proposals/**', 'docs/research/**'] },
  design: { enabled: false, task_types: ['design'], write_paths: ['docs/design/**'] },
};

describe('taskRoute (VM-1617)', () => {
  it('dev runs take every type but merge; an enabled research/design entry adds its rules', () => {
    expect(taskRoute('research', modes)).toEqual({
      mode: 'dev',
      kind: 'research',
      write_paths: ['docs/proposals/**', 'docs/research/**'],
    });
    // A disabled entry: its types are plain dev work.
    expect(taskRoute('design', modes)).toEqual({ mode: 'dev', kind: null, write_paths: null });
    expect(taskRoute('merge', modes)).toEqual({ mode: 'merge', kind: null, write_paths: null });
    expect(taskRoute('chore', modes)).toEqual({ mode: 'dev', kind: null, write_paths: null });
    expect(taskRoute('research', undefined)).toEqual({ mode: 'dev', kind: null, write_paths: null });
  });

  it('says it in one line', () => {
    expect(taskRouteText('research', taskRoute('research', modes))).toBe(
      'research → dev run (research rules): writes only docs/proposals/**, docs/research/**',
    );
    expect(taskRouteText('chore', taskRoute('chore', modes))).toBe('chore → dev run');
  });

  it('hints when a research/design task asks for code changes, removals or migrations (no block)', () => {
    const r = taskRoute('research', modes);
    expect(codeChangeHint('research', 'Audit and remove leftovers of the old flow', r)).toMatch(
      /^hint: a research task goes to a dev run of research work, which writes only docs\/proposals\/\*\*, docs\/research\/\*\*; .* dev tasks/,
    );
    for (const text of ['migrate the table', 'drop the column', 'rename the flag', 'implement the retry'])
      expect(codeChangeHint('research', text, r), text).not.toBeNull();
    expect(codeChangeHint('research', 'Compare Postgres and SQLite for one master', r)).toBeNull();
    // Dev tasks never get it.
    expect(codeChangeHint('chore', 'remove the old flow', taskRoute('chore', modes))).toBeNull();
  });
});
