/**
 * Which runs a caller may read (task VM-883, VM-1773, SPEC §12.1): show, transcript and system log of a run, and the
 * run list.
 *
 * - The owner and controllers: every run they reach (controllers: their project, by the route guard).
 * - Every run reads itself (`runs.read_own`, incl. its own system log).
 * - Other runs (`runs.read`): every run of its project, whatever its role (VM-1773: a dev run debugging a failure reads
 *   the failed run's log; until then dev, test and merge runs read only runs sharing a task they held). Transcripts
 *   and logs are redacted on write, as controllers read them; the guard keeps every run token in its project.
 * - A config layer's explicit `runs.read: deny` closes other runs for every run but the caller's own (an unapproved
 *   `ask` raises the owner card, VM-899).
 */
import type { ActivityEvent, Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';

/**
 * Whether `grant` may read other runs of its project. Throws the 403 of an explicit deny of `runs.read` (or the ask
 * card of an unapproved `ask`); callers that read their own run only check that first.
 */
export function assertReadsOtherRuns(
  permissions: PermissionService | undefined,
  grant: Grant | null | undefined,
): void {
  // An explicit deny of runs.read closes other runs' transcripts and logs for controllers too (VM-898).
  if (grant && permissions) permissions.overrideFor(permissions.subjectOf(grant), 'runs.read');
}

/** {@link assertReadsOtherRuns} as a boolean: false under an explicit deny or an unapproved ask. */
export function readsOtherRuns(permissions: PermissionService | undefined, grant: Grant | null | undefined): boolean {
  try {
    assertReadsOtherRuns(permissions, grant);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses a read of `runId` the caller may not make (403): another run under an explicit deny of `runs.read`. A run
 * reading itself always passes (`runs.read_own` is decided by the route guard); the guard confined the token to its
 * project already.
 */
export function assertReadsRun(
  permissions: PermissionService | undefined,
  grant: Grant | null | undefined,
  runId: string,
): void {
  if (grant?.kind === 'run' && grant.run === runId) return;
  assertReadsOtherRuns(permissions, grant);
}

/**
 * Audits a transcript read of `target` by another run (VM-883): one `run.read` event per reader/run pair, so polling a
 * live transcript does not flood the feed.
 */
export function auditTranscriptRead(
  repos: Pick<Repositories, 'runs' | 'events'>,
  grant: Grant | null | undefined,
  target: Pick<Run, 'id' | 'project_id'>,
): ActivityEvent | undefined {
  if (grant?.kind !== 'run' || grant.run === target.id) return undefined;
  const actor = `run:${grant.run}`;
  const seen = repos.events.list({ type: 'run.read', run_id: target.id, actor, limit: 1 });
  if (seen.length > 0) return undefined;
  const reader = repos.runs.get(grant.run);
  return repos.events.append({
    type: 'run.read',
    actor,
    project_id: target.project_id,
    run_id: target.id,
    summary: `${reader ? `${reader.mode} run` : 'run'} ${grant.run} read the transcript of run ${target.id}`,
    data: { reader: grant.run, reader_mode: reader?.mode ?? null, target: target.id },
  });
}
