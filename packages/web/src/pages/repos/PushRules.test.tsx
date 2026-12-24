// What runs may push (VM-2831): empty, filled, refused (no right) and error states, and what the preview promises.
import type { Project, Repo } from '@vibem/shared';
import { EXAMPLE_RUN_ID, runBranchName } from '@vibem/shared/light';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { renderBothModes, renderInMode } from '../../ui/renderModes.js';
import { pushPreview, pushRuleProblems, repoBody, repoForm } from './model.js';
import { PushRules } from './PushRules.js';
import { RepoDialog } from './ReposPage.js';

const none = () => undefined;
const repo = (over: Partial<Repo> = {}) =>
  ({
    id: 'R0',
    version: 1,
    name: 'workspace',
    role: 'workspace',
    remote: 'https://git.example.com/me/shop.git',
    path: '.',
    default_branch: 'main',
    merge_to: 'develop',
    readonly: false,
    credential: null,
    mirrors: [],
    push_allow: [],
    push_deny: [],
    agent_branch_pattern: 'vibem/run-{run}',
    ...over,
  }) as unknown as Repo;
const own = runBranchName('vibem/run-{run}', EXAMPLE_RUN_ID);

describe('push rules: what is sent and refused', () => {
  const form = (over: object, r = repo()) => ({ ...repoForm(r), ...over });
  it('sends only what changed; an empty pattern is the default', () => {
    expect(repoBody(repoForm(repo()), repo())).toEqual({});
    expect(
      repoBody(form({ push_allow: 'origin, backup origin', agent_branch_pattern: ' team/{run} ' }), repo()),
    ).toEqual({
      push_allow: ['origin', 'backup'],
      agent_branch_pattern: 'team/{run}',
    });
    const set = repo({ push_deny: ['origin'], agent_branch_pattern: 'team/{run}' });
    expect(repoBody(form({ push_deny: '', agent_branch_pattern: '' }, set), set)).toEqual({
      push_deny: [],
      agent_branch_pattern: 'vibem/run-{run}',
    });
  });

  it('names the field at fault; a stored value never blocks another edit', () => {
    expect(pushRuleProblems(form({ agent_branch_pattern: 'team/run' }), repo()).agent_branch_pattern).toContain(
      '{run}',
    );
    expect(pushRuleProblems(form({ agent_branch_pattern: 'develop/{run}' }), repo()).agent_branch_pattern).toContain(
      'no branch under develop/',
    );
    expect(pushRuleProblems(form({ push_deny: 'release/*' }), repo()).push_deny).toContain('not branches');
    const old = repo({ agent_branch_pattern: 'old pattern {run}' });
    expect(pushRuleProblems(form({ path: 'x' }, old), old)).toEqual({});
  });
});

describe('push preview', () => {
  const ask = (branch: string, over: object = {}, role: Repo['role'] = 'code') =>
    pushPreview({ role }, { ...repoForm(repo()), ...over }, 'vibem/run-{run}', branch);
  it('only the own branch, whatever is denied; origin allowed leaves it to the git server', () => {
    expect(ask(own).verdict).toBe('yes');
    expect(ask('develop')).toMatchObject({ verdict: 'no', text: expect.stringContaining('when VibeMachine merges') });
    expect(ask('feature').verdict).toBe('no');
    expect(ask(own, { push_deny: 'origin' }).verdict).toBe('yes');
    expect(ask('develop', { push_allow: 'origin' }).verdict).toBe('server');
    expect(ask('develop', { push_allow: 'origin', push_deny: 'origin' }).verdict).toBe('no');
    expect(ask('develop', { push_allow: 'backup' }).verdict).toBe('no');
  });
  it('nothing in a read-only or reference repo', () => {
    expect(ask(own, { readonly: true }).verdict).toBe('no');
    expect(ask(own, {}, 'reference').verdict).toBe('no');
  });
});

describe('What runs may push', () => {
  const show = (over: Partial<Parameters<typeof PushRules>[0]> = {}) =>
    renderInMode(
      <PushRules repo={repo()} form={repoForm(repo())} set={none} workspacePattern={null} problems={{}} {...over} />,
      'expert',
    );
  const input = (html: string, value: string) => html.split('<input').find((x) => x.includes(`value="${value}"`))!;

  it('empty: the merge target is protected without a rule', () => {
    const html = show();
    for (const s of [
      'Allowed remotes',
      'Denied remotes',
      'Branch name of runs',
      own,
      'No. Runs push only their own branch',
    ])
      expect(html).toContain(s);
    expect(html).not.toContain('disabled=""');
  });

  it('filled: the rules and the answer for the example branch', () => {
    const r = repo({ push_allow: ['origin'], agent_branch_pattern: 'team/{run}' });
    const html = show({ repo: r, form: repoForm(r) });
    expect(html).toContain('value="origin"');
    expect(html).toContain('The git server decides.');
    expect(show({ initialExample: own })).toContain('Yes, but only the run or chat it belongs to');
    expect(show({ initialExample: ' ' })).toContain('Type a branch');
  });

  it('a code repo shows the pattern of the workspace repo, locked', () => {
    const html = show({ repo: repo({ role: 'code' }), workspacePattern: 'team/{run}' });
    expect(input(html, 'team/{run}')).toContain('disabled=""');
    expect(html).toContain('Set on the workspace repo');
  });

  it('error: the reason at its field, no preview from a broken pattern', () => {
    const html = show({ problems: { agent_branch_pattern: 'The branch name must contain {run}.' } });
    expect(html).toMatch(/aria-invalid="true"[^>]*value="vibem\/run-\{run\}"/);
    expect(html).toMatch(/role="alert"[^>]*>The branch name must contain \{run\}\./);
    expect(html).toContain('Correct the branch name of runs first.');
  });

  it('in the dialog: expert mode only, not for a new repo, locked with the reason without the right', () => {
    const project = { id: 'P1', slug: 'shop' } as Project;
    const edit = <RepoDialog project={project} repo={repo()} onClose={none} />;
    const as = (scope: string) => ({
      seed: (c: { setQueryData: (k: readonly unknown[], v: unknown) => void }) => c.setQueryData(ME_KEY, { scope }),
    });
    const both = renderBothModes(edit, as('owner'));
    expect(both.simple).not.toContain('What runs may push');
    expect(both.expert).toContain('What runs may push');
    expect(both.expert).not.toContain('Only the owner changes');
    const refused = renderInMode(edit, 'expert', as('controller:shop'));
    expect(refused).toContain('Only the owner changes what runs may push.');
    expect(input(refused, 'vibem/run-{run}')).toContain('disabled=""');
    expect(renderInMode(<RepoDialog project={project} repo={null} onClose={none} />, 'expert')).not.toContain(
      'What runs may push',
    );
  });
});
