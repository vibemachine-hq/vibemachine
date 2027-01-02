import type { RepoRulesetSpec } from '@vibem/shared';
import { expect, it } from 'vitest';
import { completeRuleset, sameRuleset } from './repo-rulesets.js';

const host: RepoRulesetSpec = {
  name: 'main',
  target: 'branch',
  enforcement: 'active',
  bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
  conditions: { ref_name: { include: ['refs/heads/a', 'refs/heads/b'], exclude: [] } },
  rules: [{ type: 'deletion' }, { type: 'pull_request', parameters: { required_approving_review_count: 1, x: false } }],
};
const given = { name: 'main', target: 'branch', enforcement: 'active' } as const;

it('keeps what is left out: bypass list, conditions and the parameters of a rule; replaces the list of rules', () => {
  const to = completeRuleset(
    { ...given, rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 2 } }] },
    host,
  );
  expect(to).toEqual({
    ...host,
    rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 2, x: false } }],
  });
  expect(sameRuleset(host, to)).toBe(false);
});

it('the order of lists and empty fields make no difference, a nested value does', () => {
  const again = completeRuleset(
    {
      ...given,
      conditions: { ref_name: { include: ['refs/heads/b', 'refs/heads/a'] } },
      rules: [...host.rules].reverse(),
    },
    host,
  );
  expect(sameRuleset(host, again)).toBe(true);
  const checks = (integration_id?: number): RepoRulesetSpec => ({
    ...host,
    rules: [
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci', integration_id }] } },
    ],
  });
  expect(sameRuleset(checks(1), checks())).toBe(false);
});

it('a bypass list the host does not show is never taken for an empty one', () => {
  const { bypass_actors: _hidden, ...shown } = host;
  expect(sameRuleset(shown, completeRuleset({ ...shown, bypass_actors: [] }, shown))).toBe(false);
  expect(sameRuleset(shown, completeRuleset(shown, shown))).toBe(true);
});
