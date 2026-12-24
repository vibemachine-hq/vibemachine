/**
 * "What runs may push" in the Edit repo dialog (VM-2831, expert mode): the remotes a run may push to straight, the
 * branch name of runs, and whether an example branch may be pushed. `push_allow` / `push_deny` are names of git remotes
 * (SPEC §4.2), and only `origin` has an effect: branches need no rule, because a run pushes only its own.
 */
import type { Repo } from '@vibem/shared';
import { EXAMPLE_RUN_ID, runBranchName } from '@vibem/shared/light';
import { useId, useState, type ReactNode } from 'react';
import { INPUT } from '../controls.js';
import { DEFAULT_RUN_BRANCH, pushPreview, type PushRuleField, type RepoForm } from './model.js';

const TONE = { yes: 'text-green', no: 'text-tx', server: 'text-yellow' } as const;

export function PushRules({
  repo,
  form,
  set,
  workspacePattern,
  problems,
  refused = null,
  initialExample,
}: {
  repo: Repo;
  form: RepoForm;
  set: (field: PushRuleField, value: string) => void;
  /** The workspace repo's pattern, which names the run branch in every repo; null for the workspace repo itself. */
  workspacePattern: string | null;
  problems: Partial<Record<PushRuleField, string>>;
  /** Why this session may not change the rules. */
  refused?: string | null;
  initialExample?: string;
}) {
  const id = useId();
  const own = workspacePattern === null;
  const pattern = (own ? form.agent_branch_pattern.trim() : workspacePattern) || DEFAULT_RUN_BRANCH;
  const [example, setExample] = useState(initialExample ?? form.merge_to);
  const field = (k: PushRuleField, label: string, hint: ReactNode, value = form[k], locked = false) => (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={`${id}-${k}`} className="text-[12px] text-tx3">
        {label}
      </label>
      <input
        id={`${id}-${k}`}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        value={value}
        disabled={refused !== null || locked}
        onChange={(e) => set(k, e.target.value)}
        placeholder={k === 'agent_branch_pattern' ? DEFAULT_RUN_BRANCH : 'none'}
        aria-invalid={problems[k] ? true : undefined}
        aria-describedby={`${id}-${k}-hint`}
        className={`${INPUT} font-mono`}
      />
      {problems[k] ? (
        <span role="alert" className="text-[12px] text-red [overflow-wrap:anywhere]">
          {problems[k]}
        </span>
      ) : null}
      <span id={`${id}-${k}-hint`} className="text-[11px] text-tx3 [overflow-wrap:anywhere]">
        {hint}
      </span>
    </div>
  );
  const branch = example.trim();
  const preview = branch && !problems.agent_branch_pattern ? pushPreview(repo, form, pattern, branch) : null;
  return (
    <section aria-labelledby={`${id}-title`} className="flex min-w-0 flex-col gap-3 border-t border-bd pt-3">
      <div>
        <h3 id={`${id}-title`} className="text-[13px] font-semibold text-tx">
          What runs may push
        </h3>
        <p className="mt-0.5 text-[12px] text-tx3">
          By default a run pushes only its own branch, through VibeMachine, so other branches are protected without a
          rule.
        </p>
        {refused ? <p className="mt-1 text-[12px] text-tx2">{refused}</p> : null}
      </div>
      {field(
        'push_allow',
        'Allowed remotes',
        'Names of git remotes, not branches. Only origin has an effect: runs then push straight to the git server, and VibeMachine no longer checks the branch. Usually empty.',
      )}
      {field(
        'push_deny',
        'Denied remotes',
        'Wins over the allowed ones. Denying origin brings back the check; a run can still push its own branch.',
      )}
      {own
        ? field(
            'agent_branch_pattern',
            'Branch name of runs',
            'For new runs, in every repo of the project. {run} becomes the run id. Change it while no run is active.',
          )
        : field(
            'agent_branch_pattern',
            'Branch name of runs',
            'Set on the workspace repo: a run uses one branch name in every repo.',
            pattern,
            true,
          )}
      <div className="flex min-w-0 flex-col gap-1 rounded-md bg-s2 p-2.5">
        <label htmlFor={`${id}-example`} className="text-[12px] text-tx3">
          Example branch
        </label>
        <input
          id={`${id}-example`}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={example}
          onChange={(e) => setExample(e.target.value)}
          className={`${INPUT} font-mono`}
        />
        <p
          role="status"
          className={`text-[12px] [overflow-wrap:anywhere] ${preview ? TONE[preview.verdict] : 'text-tx3'}`}
        >
          {problems.agent_branch_pattern
            ? 'Correct the branch name of runs first.'
            : preview
              ? preview.text
              : 'Type a branch to see whether a run may push it.'}
        </p>
        {problems.agent_branch_pattern ? null : (
          <p className="text-[11px] text-tx3 [overflow-wrap:anywhere]">
            {'A run branch looks like '}
            <span className="font-mono">{runBranchName(pattern, EXAMPLE_RUN_ID)}</span>
          </p>
        )}
      </div>
    </section>
  );
}
