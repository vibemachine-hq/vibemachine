// Which run takes a task type (VM-1617, part of VM-1596; VM-1839: research/design tasks are dev work).
import { describe, expect, it } from 'vitest';
import { codeChangeHint, taskRoute, taskRouteText } from './task-route.js';

const types = {
  research: { write_paths: ['docs/proposals/**', 'docs/research/**'] },
};

describe('taskRoute (VM-1617)', () => {
  it('dev runs take every type but merge; research/design types add their task_types rules', () => {
    expect(taskRoute('research', types)).toEqual({
      mode: 'dev',
      kind: 'research',
      write_paths: ['docs/proposals/**', 'docs/research/**'],
    });
    // No rules for the type (a partial config): plain dev work.
    expect(taskRoute('design', types)).toEqual({ mode: 'dev', kind: null, write_paths: null });
    expect(taskRoute('merge', types)).toEqual({ mode: 'merge', kind: null, write_paths: null });
    expect(taskRoute('chore', types)).toEqual({ mode: 'dev', kind: null, write_paths: null });
    expect(taskRoute('research', undefined)).toEqual({ mode: 'dev', kind: null, write_paths: null });
  });

  it('says it in one line', () => {
    expect(taskRouteText('research', taskRoute('research', types))).toBe(
      'research → dev run (research rules): writes only docs/proposals/**, docs/research/**',
    );
    expect(taskRouteText('chore', taskRoute('chore', types))).toBe('chore → dev run');
  });

  it('hints when a research/design task asks for code changes, removals or migrations (no block)', () => {
    const r = taskRoute('research', types);
    expect(codeChangeHint('research', 'Audit and remove leftovers of the old flow', r)).toMatch(
      /^hint: a research task goes to a dev run of research work, which writes only docs\/proposals\/\*\*, docs\/research\/\*\*; .* dev tasks/,
    );
    for (const text of ['migrate the table', 'drop the column', 'rename the flag', 'implement the retry'])
      expect(codeChangeHint('research', text, r), text).not.toBeNull();
    expect(codeChangeHint('research', 'Compare Postgres and SQLite for one master', r)).toBeNull();
    // Dev tasks never get it.
    expect(codeChangeHint('chore', 'remove the old flow', taskRoute('chore', types))).toBeNull();
  });
});
