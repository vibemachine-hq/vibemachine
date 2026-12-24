// The branch name pattern of runs (VM-2831).
import { describe, expect, it } from 'vitest';
import { RepoPatch } from '../schemas/repo.js';
import { agentBranchPatternProblem, EXAMPLE_RUN_ID, isRunBranch, runBranchName } from './run-branch.js';

describe('agent branch pattern', () => {
  it('takes names git and the push grant accept, with {run} once', () => {
    for (const p of ['vibem/run-{run}', '{run}', 'team/agents/{run}-x', 'a.b_{run}'])
      expect(agentBranchPatternProblem(p), p).toBeUndefined();
    for (const p of ['', 'agent/fixed', '{run}/{run}', 'a b/{run}', '/{run}', '-{run}', 'a..b/{run}', 'a//{run}'])
      expect(agentBranchPatternProblem(p), p).toBeTruthy();
    for (const p of [
      '{run}/',
      '{run}.lock',
      '{run}.',
      'x.lock/{run}',
      'x/.{run}',
      'команда/{run}',
      'x'.repeat(190) + '{run}',
    ])
      expect(agentBranchPatternProblem(p), p).toBeTruthy();
  });

  it('the API refuses what the field refuses, with the same reason', () => {
    expect(RepoPatch.safeParse({ agent_branch_pattern: 'team/{run}' }).success).toBe(true);
    const bad = RepoPatch.safeParse({ agent_branch_pattern: 'my team/{run}' });
    expect(bad.error?.issues[0]).toMatchObject({
      path: ['agent_branch_pattern'],
      message: agentBranchPatternProblem('my team/{run}'),
    });
  });

  it('tells a run branch from others', () => {
    const own = runBranchName('team/{run}-x', EXAMPLE_RUN_ID);
    expect(own).toBe(`team/${EXAMPLE_RUN_ID}-x`);
    expect(isRunBranch('team/{run}-x', own)).toBe(true);
    for (const b of ['main', 'team/-x', 'team/x', `team/${EXAMPLE_RUN_ID}`, `other/${EXAMPLE_RUN_ID}-x`])
      expect(isRunBranch('team/{run}-x', b), b).toBe(false);
  });
});
