/**
 * A post-run push the remote refuses for auth/permission (task VM-2182). The repo's credential can read (the clone
 * worked) but not write: a read-only token (Gitea `read:repository`, a GitHub fine-grained token without Contents:
 * write), a read-only deploy key. Every run of the project fails the same way, so such a run ends `failed` with the
 * remote's message as its reason (prefix {@link PUSH_DENIED_PREFIX}), costs its tasks no attempt, and counts as a setup
 * failure: the second one in a row holds the project with one inbox item naming the repo and the fix (setup-hold.ts).
 * The node's own refusals (huge files, {@link PUSH_REFUSED}) and other push errors (non-fast-forward, network) are not
 * denials.
 */
import { PUSH_DENIED_PREFIX, PUSH_REFUSED, type Run } from '@vibem/shared';

/** A node's post-run push error: `<repo>: git push failed: <stderr>` (node workspace.ts `gitFailure`). */
const PUSH_ERROR = /^([^:\s]+): git push failed: ([\s\S]*)$/;
/** What git and the providers answer when the credential may read but not write, or is not accepted at all. */
const DENIED =
  /\b40[13]\b|forbidden|unauthori[sz]ed|authentication failed|invalid username or password|could not read (username|password)|permission (to \S+ )?denied|access denied|not allowed to push|write access|read[- ]only|does not have (write|push)|insufficient (scope|permission)/i;

export interface PushDenial {
  repo: string;
  message: string;
}

/** The auth/permission refusals among a run's post-run `git_errors`. */
export function pushDenials(errors: readonly string[] | undefined): PushDenial[] {
  const out: PushDenial[] = [];
  for (const e of errors ?? []) {
    if (e.includes(PUSH_REFUSED)) continue;
    const m = PUSH_ERROR.exec(e);
    if (!m || !DENIED.test(m[2]!)) continue;
    out.push({ repo: m[1]!, message: m[2]!.replace(/\s+/g, ' ').trim().slice(0, 600) });
  }
  return out;
}

/** The ended run's reason: the prefix, then each repo with the remote's message. */
export function pushDeniedReason(denials: readonly PushDenial[]): string {
  return `${PUSH_DENIED_PREFIX}${denials.map((d) => `${d.repo}: git push failed: ${d.message}`).join('; ')}`;
}

/** A run that ended failed because the remote refused its push. */
export function isPushDenied(run: Pick<Run, 'status' | 'reason'>): boolean {
  return run.status === 'failed' && !!run.reason?.startsWith(PUSH_DENIED_PREFIX);
}

/** The repos a {@link pushDeniedReason} names. */
export function pushDeniedRepos(reason: string | null | undefined): string[] {
  if (!reason?.startsWith(PUSH_DENIED_PREFIX)) return [];
  const rest = reason.slice(PUSH_DENIED_PREFIX.length);
  return [...rest.matchAll(/(?:^|; )([^:\s;]+): git push failed: /g)].map((m) => m[1]!);
}
