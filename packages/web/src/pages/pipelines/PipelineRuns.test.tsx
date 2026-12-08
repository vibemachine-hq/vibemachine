// Pipeline run page (VM-1252): an http step shows its status, not a made-up exit code; the owner's own start of an
// approval pipeline says it counted as the approval.
import type { PipelineRun } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StepCode, ownStartApproved } from './PipelineRuns.js';

describe('pipeline run page (VM-1252)', () => {
  it('http steps show HTTP <status> (or nothing when it failed: the error names it); commands show exit N', () => {
    expect(renderToString(<StepCode step={{ target: 'http', exit_code: 0, outputs: { status: '200' } }} />)).toContain(
      'HTTP <!-- -->200',
    );
    expect(renderToString(<StepCode step={{ target: 'http', exit_code: 1, outputs: {} }} />)).toBe('');
    expect(renderToString(<StepCode step={{ target: 'node', exit_code: 2, outputs: {} }} />)).toContain(
      'exit <!-- -->2',
    );
    expect(renderToString(<StepCode step={{ target: 'node', exit_code: null, outputs: {} }} />)).toBe('');
  });

  it("the owner's own manual start of an approval pipeline is its approval", () => {
    const run = (type: string, by: string): Pick<PipelineRun, 'trigger' | 'created_by'> => ({
      trigger: { type, event_seq: null, ref: null, sha: null, data: {} },
      created_by: by,
    });
    expect(ownStartApproved(run('manual', 'owner'), { approval: true })).toBe(true);
    expect(ownStartApproved(run('manual', 'owner'), { approval: false })).toBe(false);
    expect(ownStartApproved(run('manual', 'controller:shop'), { approval: true })).toBe(false);
    expect(ownStartApproved(run('merge', 'owner'), { approval: true })).toBe(false);
    expect(ownStartApproved(run('manual', 'owner'), undefined)).toBe(false);
  });
});
