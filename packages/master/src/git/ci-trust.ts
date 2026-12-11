/**
 * When CI output is trusted (task VM-1538). A run that reads CI logs, annotations or run titles reads text the workflow
 * printed: output of the project's own code when the workflow ran on a protected ref of its own repo, but possibly
 * attacker text when a pull request (from a fork or an outside user) started it. So a CI run is **trusted** when
 *
 * - its event is `push`, `schedule` or `workflow_dispatch` (only people with write access to the repo, or its own
 *   schedule, start these; `pull_request*`, `issue_comment`, `workflow_run`, … are not trusted),
 * - its code came from the repo itself, not a fork (a host that does not say is judged by the event alone), and
 * - its ref is protected: the repo's default or merge branch, `main`/`master`, or a release tag (`v1.2.3`).
 *
 * Everything else stays untrusted input (VM-844/VM-856: a run that read it has its merge held for the owner). Each
 * verdict carries a reason, shown in the audit event and on the untrusted-merge card.
 */
import type { CiRunInfo, Repo } from '@vibem/shared';

/** Events only the repo's writers or its own schedule start. */
export const TRUSTED_CI_EVENTS: ReadonlySet<string> = new Set(['push', 'schedule', 'workflow_dispatch']);
/** Release tags (`v1`, `v0.5.0`, `v1.2.3-rc.1`). */
const RELEASE_TAG = /^v\d+(\.\d+)*([-+][0-9A-Za-z.-]+)?$/;

export interface CiTrust {
  trusted: boolean;
  /** Why, in a few words (`CI run 123: push on develop`, `CI run 9: pull_request from fork x/y`). */
  reason: string;
}

/** The refs a CI run must be on to be trusted: the repo's default and merge branch, `main`, `master`. */
export function protectedRefs(repo: Pick<Repo, 'default_branch' | 'merge_to'> | undefined): string[] {
  return [...new Set([repo?.default_branch, repo?.merge_to, 'main', 'master'].filter((b): b is string => !!b))];
}

/** The verdict on one CI run, given the refs that count as protected ({@link protectedRefs}). */
export function ciRunTrust(run: RunLike, refs: readonly string[]): CiTrust {
  const by = run.actor ? ` by ${run.actor}` : '';
  const what = `CI run ${run.id}: ${run.event || 'unknown event'} on ${run.branch || 'unknown ref'}${by}`;
  if (run.fork) {
    const from = run.head_repo ? `fork ${run.head_repo}` : 'a fork';
    return { trusted: false, reason: `CI run ${run.id}: ${run.event || 'unknown event'} from ${from}${by}` };
  }
  if (!TRUSTED_CI_EVENTS.has(run.event)) {
    return { trusted: false, reason: `${what} (only push, schedule and workflow_dispatch runs are trusted)` };
  }
  if (!refs.includes(run.branch) && !RELEASE_TAG.test(run.branch)) {
    return { trusted: false, reason: `${what} (not a protected branch or release tag)` };
  }
  return { trusted: true, reason: what };
}

/**
 * The verdict on an op's result that holds CI runs (`ci.run`, `ci.runs`, `ci.logs`): trusted when every run in it is;
 * the reason names the first untrusted run, else the run (or how many). No run = nothing from outside.
 */
export function ciResultTrust(result: unknown, refs: readonly string[]): CiTrust {
  const runs = ciRunsOf(result);
  if (!runs.length) return { trusted: true, reason: 'no CI run in the answer' };
  const verdicts = runs.map((r) => ciRunTrust(r, refs));
  const bad = verdicts.find((v) => !v.trusted);
  if (bad) return bad;
  return verdicts.length === 1
    ? verdicts[0]!
    : { trusted: true, reason: `${verdicts.length} CI runs, all push/schedule/dispatch on protected refs` };
}

export type RunLike = Pick<CiRunInfo, 'id' | 'event' | 'branch'> &
  Partial<Pick<CiRunInfo, 'head_repo' | 'fork' | 'actor'>>;

/** The runs in a `ci.*` answer: a run, a list of runs, or `{ run, jobs }`. */
function ciRunsOf(result: unknown): RunLike[] {
  const isRun = (v: unknown): v is RunLike =>
    !!v && typeof v === 'object' && typeof (v as RunLike).id === 'string' && typeof (v as RunLike).event === 'string';
  if (Array.isArray(result)) return result.filter(isRun).concat(result.some((r) => !isRun(r)) ? [unknownRun] : []);
  if (isRun(result)) return [result];
  if (result && typeof result === 'object' && 'run' in result) {
    const run = (result as { run: unknown }).run;
    if (run === null) return [];
    return isRun(run) ? [run] : [unknownRun];
  }
  return result === null ? [] : [unknownRun];
}

/** Something that is not a CI run as the provider answers it: judged untrusted. */
const unknownRun: RunLike = { id: '?', event: '', branch: '' };
