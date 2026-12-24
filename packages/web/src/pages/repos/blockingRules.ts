/**
 * Which rules of the git provider can refuse the merge of a run (VM-2839). A run of a `direct` repo is merged by a push
 * to the merge target, so rules on deleting or force-pushing a branch do not concern it.
 */
import type { Repo, RepoRule, RepoRuleset } from '@vibem/shared';
import { plainText } from '@vibem/shared/light';

/** Rule types that refuse a push, or one that lacks something, and what they ask for. */
const REFUSES: Record<string, string> = {
  update: 'only listed users may change the branch',
  pull_request: 'changes only through a pull request',
  merge_queue: 'changes only through the merge queue',
  required_status_checks: 'checks must pass first',
  required_deployments: 'a deployment must succeed first',
  required_signatures: 'commits must be signed',
  required_linear_history: 'no merge commits',
  workflows: 'a workflow must pass first',
  code_scanning: 'code scanning must pass first',
  code_quality: 'code quality must pass first',
  commit_message_pattern: 'commit messages must match a pattern',
  commit_author_email_pattern: 'author emails must match a pattern',
  committer_email_pattern: 'committer emails must match a pattern',
};
/** These refuse every push; the others only one that lacks what they ask for. */
const ALWAYS = new Set(['update', 'pull_request', 'merge_queue']);

const HARMLESS: Record<string, string> = {
  deletion: 'the branch cannot be deleted',
  non_fast_forward: 'no force pushes',
  creation: 'only listed users may create the branch',
};

/** A rule in words: `pull_request` → "changes only through a pull request, 2 approvals". */
export function ruleText(rule: RepoRule): string {
  const known = Object.hasOwn(REFUSES, rule.type)
    ? REFUSES[rule.type]!
    : Object.hasOwn(HARMLESS, rule.type)
      ? HARMLESS[rule.type]!
      : plainText(rule.type).replaceAll('_', ' ');
  const p = rule.parameters ?? {};
  if (rule.type === 'required_status_checks' && Array.isArray(p.required_status_checks)) {
    const names = p.required_status_checks
      .map((c: unknown) => plainText(String((c as { context?: unknown } | null)?.context ?? '')))
      .filter(Boolean);
    if (names.length) return `${known}: ${names.join(', ')}`;
  }
  const approvals = p.required_approving_review_count;
  if (rule.type === 'pull_request' && typeof approvals === 'number' && approvals > 0) {
    return `${known}, ${approvals} approval${approvals === 1 ? '' : 's'}`;
  }
  return known;
}

export interface BlockingRule {
  ruleset: string;
  text: string;
  /** `will` = refuses every push nobody exempted; `may` = depends on the push or on who may bypass the rule. */
  sure: 'will' | 'may';
}

/** The rules that can refuse the merge of a run into the repo's merge target; `sets` are those of that branch. */
export function blockingRules(repo: Pick<Repo, 'integration' | 'readonly' | 'role'>, sets: readonly RepoRuleset[]) {
  if (repo.integration !== 'direct' || repo.readonly || repo.role === 'reference') return [];
  return sets
    .filter((s) => s.enforcement === 'active' && s.target === 'branch')
    .flatMap((s) =>
      s.rules
        .filter((r) => Object.hasOwn(REFUSES, r.type))
        .map((r): BlockingRule => ({
          ruleset: plainText(s.name),
          text: ruleText(r),
          sure: ALWAYS.has(r.type) && s.bypass.length === 0 ? 'will' : 'may',
        })),
    );
}

/** The note on the repo: which rule stands in the way of merges into `branch`; null = none. */
export function blockingNote(branch: string, rules: readonly BlockingRule[]): string | null {
  if (!rules.length) return null;
  const sure = rules.filter((r) => r.sure === 'will');
  const named = (list: readonly BlockingRule[]) => list.map((r) => `“${r.ruleset}” (${r.text})`).join('; ');
  return sure.length
    ? `The git provider refuses merges of runs into ${branch}: ${named(sure)}. Exempt VibeMachine there, or set Integration to pull request.`
    : `The git provider may refuse merges of runs into ${branch}: ${named(rules)}. Merges pass if VibeMachine is exempt or meets the rule.`;
}
