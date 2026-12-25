import { describe, expect, it } from 'vitest';
import { shownProblem } from './formProblems.js';

describe('form problems (VM-2768)', () => {
  const name = { field: 'name', text: 'Give it a name.' };
  const title = { field: 'title', text: 'Give it a title.' };

  it('says nothing on open, then only what was left, after a try the first one', () => {
    expect(shownProblem([name, title], new Set(), false)).toBeNull();
    expect(shownProblem([name, title], new Set(['title']), false)).toBe(title);
    expect(shownProblem([name, title], new Set(['title']), true)).toBe(name);
    expect(shownProblem([], new Set(['name']), true)).toBeNull();
  });
});
