/**
 * The branch rules of the git provider (VM-2839, expert mode; CLI: `vibem repo rulesets`), read only: the note on an
 * opened repo about a rule that refuses merges of runs, and "Branch rules at the provider" in the Edit repo dialog.
 */
import { useQuery } from '@tanstack/react-query';
import type { Project, Repo, RepoRuleset } from '@vibem/shared';
import { plainText } from '@vibem/shared/light';
import { TriangleAlert } from 'lucide-react';
import { useId } from 'react';
import { LoadError, Note, Pill } from '../../ui/kit.js';
import { useKitMode } from '../../ui/simple.js';
import { blockingNote, blockingRules, ruleText } from './blockingRules.js';
import { hostOp, notHosted, offerOf, useHostOps, WRAP, type Offer } from './repoHost.js';

export const branchRulesKey = (projectId: string, repo: string, branch: string) =>
  ['repo-host', 'rules', projectId, repo, branch] as const;

function useBranchRules(project: Pick<Project, 'id'>, repo: Repo) {
  const ops = useHostOps(project.id, !!repo.remote);
  const offer = offerOf(ops.data, 'repo.rulesets');
  const rules = useQuery({
    queryKey: branchRulesKey(project.id, repo.name, repo.merge_to),
    enabled: offer === 'yes',
    staleTime: 60_000,
    queryFn: () => hostOp<RepoRuleset[]>(project.id, 'repo.rulesets', { repo: repo.name, branch: repo.merge_to }),
  });
  return { ops, offer, rules };
}

/** On an opened repo: the rule that refuses the merges of runs. Nothing when none does or none can be read. */
export function BlockingRuleNote({ project, repo }: { project: Pick<Project, 'id'>; repo: Repo }) {
  if (useKitMode() === 'simple') return null;
  return <BlockingRuleNoteInner project={project} repo={repo} />;
}

function BlockingRuleNoteInner({ project, repo }: { project: Pick<Project, 'id'>; repo: Repo }) {
  const note = blockingNote(repo.merge_to, blockingRules(repo, useBranchRules(project, repo).rules.data ?? []));
  return note ? (
    <div className="border-t border-bd px-4 py-3">
      <Warning text={note} />
    </div>
  ) : null;
}

function Warning({ text }: { text: string }) {
  return (
    <p className={`flex items-start gap-2 text-[12px] text-yellow ${WRAP}`} data-testid="blocking-rule">
      <TriangleAlert size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className={WRAP}>{text}</span>
    </p>
  );
}

/** In the Edit repo dialog. */
export function BranchRules({ project, repo }: { project: Pick<Project, 'id'>; repo: Repo }) {
  const { ops, offer, rules } = useBranchRules(project, repo);
  if (!repo.remote) return null;
  const failed = ops.data ? rules : ops;
  return (
    <BranchRulesView
      repo={repo}
      offer={ops.data ? offer : ops.error ? 'yes' : null}
      sets={rules.data ?? null}
      error={failed.error}
      onRetry={() => void failed.refetch()}
      busy={failed.isFetching}
    />
  );
}

export function BranchRulesView({
  repo,
  offer,
  sets,
  error,
  onRetry,
  busy,
}: {
  repo: Pick<Repo, 'merge_to' | 'integration' | 'readonly' | 'role'>;
  /** null while it is not known yet. */
  offer: Offer | null;
  /** The rules of the merge target; null while they load. */
  sets: readonly RepoRuleset[] | null;
  error: unknown;
  onRetry: () => void;
  busy: boolean;
}) {
  const id = useId();
  const note = sets ? blockingNote(repo.merge_to, blockingRules(repo, sets)) : null;
  const away = notHosted(error);
  const line = (text: string) => <p className={`text-[12px] text-tx3 ${WRAP}`}>{text}</p>;
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2 border-t border-bd pt-3">
      <div>
        <h3 id={id} className="text-[13px] font-semibold text-tx">
          Branch rules at the provider
        </h3>
        <p className={`mt-0.5 text-[12px] text-tx3 ${WRAP}`}>
          {`What the git provider asks of changes to ${repo.merge_to}. Change the rules there.`}
        </p>
      </div>
      {offer === 'no' ? (
        line(
          'This git provider lists no branch rules to VibeMachine; GitHub does. "Test access" on the repo checks pushes.',
        )
      ) : offer === 'refused' ? (
        line('You may not read the branch rules here (permission integrations.ops_read).')
      ) : away ? (
        line(away)
      ) : error ? (
        <LoadError what="the branch rules" error={error} onRetry={onRetry} retrying={busy} />
      ) : !sets ? (
        <Note>Loading…</Note>
      ) : sets.length === 0 ? (
        line(`No ruleset applies to ${repo.merge_to}. Classic branch protection is not listed here.`)
      ) : (
        <>
          {note ? <Warning text={note} /> : line('None of these rules refuses the merges of VibeMachine.')}
          <ul
            className="flex min-w-0 flex-col divide-y divide-bd rounded-md border border-bd"
            aria-label="Branch rules"
          >
            {sets.map((s) => (
              <li key={s.id} className="flex min-w-0 flex-col gap-1 px-3 py-2 text-[12px]">
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={`font-semibold text-tx ${WRAP}`}>{plainText(s.name)}</span>
                  <Pill tone={s.enforcement === 'active' ? 'green' : 'gray'}>{plainText(s.enforcement)}</Pill>
                  <span className={`text-tx3 ${WRAP}`}>{plainText(s.source)}</span>
                </span>
                <ul className="list-disc pl-5 text-tx2">
                  {s.rules.map((r, i) => (
                    <li key={i} className={WRAP}>
                      {ruleText(r)}
                    </li>
                  ))}
                </ul>
                {s.bypass.length ? (
                  <span className={`text-tx3 ${WRAP}`}>{`May bypass: ${s.bypass.map(plainText).join(', ')}`}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
