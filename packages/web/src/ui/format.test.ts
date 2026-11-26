import { describe, expect, it } from 'vitest';
import { readableSummary } from './format.js';

describe('readableSummary (task 342)', () => {
  it('turns ISO timestamps into a local day and clock time', () => {
    const out = readableSummary('budget hold until 2026-11-26T20:03:11.100Z');
    expect(out).not.toContain('2026-11-26T');
    expect(out).toMatch(/^budget hold until \w{3} \d{1,2} \w{3} \d{2}:\d{2}/);
  });

  it('humanises a trailing list of changed fields', () => {
    expect(readableSummary('SHO-2 updated (milestone_id)')).toBe('SHO-2 updated (milestone)');
    expect(readableSummary('repo app updated (merge_to, project_ids, title)')).toBe(
      'repo app updated (merge to, projects, title)',
    );
  });

  it('leaves other text alone', () => {
    expect(readableSummary('SHO-2 created (Add a greeting)')).toBe('SHO-2 created (Add a greeting)');
    expect(readableSummary('run 01J started')).toBe('run 01J started');
  });
});
