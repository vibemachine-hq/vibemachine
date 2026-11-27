import { describe, expect, it } from 'vitest';
import { COMMANDS } from './index.js';

// Help is user-facing copy: no internal backlog references like '(task 80)' (task 437).
describe('CLI help copy', () => {
  it('no summary or option description names a task number', () => {
    const offending: string[] = [];
    for (const c of COMMANDS) {
      const texts = [c.summary, ...Object.values(c.options ?? {}).map((o) => o.description)];
      for (const t of texts) if (/\btasks? \d+/i.test(t)) offending.push(`${c.path.join(' ')}: ${t}`);
    }
    expect(offending).toEqual([]);
  });
});
