// Which branches of a repo are the runs' own (VM-2932): told by the workspace repo's pattern in every repo.
import { EXAMPLE_RUN_ID as ID, salvageBranch, type Repo } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { runBranchMatcher } from './ref-events.js';

const repo = (role: Repo['role'], agent_branch_pattern: string) =>
  ({ project_id: 'p', role, agent_branch_pattern }) as Repo;

function matcher(workspacePattern?: string) {
  const code = repo('code', 'other/{run}');
  const rows = workspacePattern === undefined ? [code] : [code, repo('workspace', workspacePattern)];
  return runBranchMatcher({ repos: { list: () => rows } as never }, code);
}

describe('runBranchMatcher (VM-2932)', () => {
  it.each([
    [undefined, `vibem/run-${ID}`],
    ['team/{run}', `team/${ID}`],
    ['{run}', ID],
    ['{run}-x', `${ID}-x`],
    ['team/{run}/work', `team/${ID}/work`],
  ])('workspace pattern %s: the run branch, its salvaged ones and chats are ours', (pattern, branch) => {
    const isRun = matcher(pattern);
    for (const own of [branch, salvageBranch(branch), `${salvageBranch(branch)}-0123abcd`, `vibem/chat-${ID}`])
      expect(isRun(own), own).toBe(true);
    for (const other of [
      'main',
      `other/${ID}`,
      `${branch}-more`,
      `x${branch}`,
      branch.replace(ID, 'fix'),
      'v-salvaged',
    ])
      expect(isRun(other), other).toBe(false);
  });

  it('the branches of workspace terminals are ours, whatever the pattern (VM-2939)', () => {
    const term = `vibem/term-${ID.toLowerCase()}`;
    for (const isRun of [matcher(), matcher('team/{run}')]) {
      for (const own of [term, salvageBranch(term), `${salvageBranch(term)}-0123abcd`])
        expect(isRun(own), own).toBe(true);
      for (const other of ['vibem/term-fix', `${term}-more`, `x${term}`, `vibem/term-${ID}`])
        expect(isRun(other), other).toBe(false);
    }
  });
});
