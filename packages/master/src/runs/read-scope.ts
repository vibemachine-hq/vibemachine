/**
 * Which runs a caller may read (task VM-883, VM-803 "T-reads", SPEC §12.1): show, transcript and system log of a run,
 * and the run list.
 *
 * - The owner and controllers: every run they reach (controllers: their project, by the route guard).
 * - Every run reads itself (`runs.read_own`, incl. its own system log).
 * - Other runs (`runs.read`): research, design and chat runs every run of their project; dev, test and merge runs
 *   only **related runs**: runs whose `task_ids` share a task the reading run holds (the dev run a test verifies, the
 *   branch a merge run merges, an earlier attempt).
 * - A config layer's explicit `runs.read` decides instead: `allow` = the whole project for any role, `deny` = 403 for
 *   every run but the caller's own (an unapproved `ask` raises the owner card, VM-899).
 */
import type { ActivityEvent, PermissionRole, Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';

/** Roles that read every run of their project by default (VM-883). */
export const PROJECT_RUN_READERS: ReadonlySet<PermissionRole> = new Set([
  'research',
  'design',
  'chat',
  'workshop_chat',
]);

/** `all`: everything the guard lets through; `related`: the run itself and runs sharing one of its held tasks. */
export type RunReadScope = { kind: 'all' } | { kind: 'related'; runId: string; taskIds: ReadonlySet<string> };

type ScopeRepos = Pick<Repositories, 'runs'>;

/**
 * The runs `grant` may read besides its own. Throws the 403 of an explicit `deny` of `runs.read` (callers that read
 * their own run only check that first). Without a permission service (bare tests) runs read only related runs.
 */
export function runReadScope(
  repos: ScopeRepos,
  permissions: PermissionService | undefined,
  grant: Grant | null | undefined,
): RunReadScope {
  if (!grant || grant.kind !== 'run') {
    // Controllers: an explicit deny of runs.read closes other runs' transcripts and logs too (VM-898).
    if (grant && permissions) permissions.overrideFor(permissions.subjectOf(grant), 'runs.read');
    return { kind: 'all' };
  }
  const subject = permissions?.subjectOf(grant) ?? null;
  const explicit = permissions?.overrideFor(subject, 'runs.read');
  if (explicit === true) return { kind: 'all' };
  if (subject && PROJECT_RUN_READERS.has(subject.role)) return { kind: 'all' };
  const self = repos.runs.get(grant.run);
  return { kind: 'related', runId: grant.run, taskIds: new Set(self?.task_ids ?? []) };
}

/** Whether `run` is inside `scope`. */
export function inRunScope(scope: RunReadScope, run: Pick<Run, 'id' | 'task_ids'>): boolean {
  if (scope.kind === 'all') return true;
  return run.id === scope.runId || run.task_ids.some((t) => scope.taskIds.has(t));
}

/**
 * Refuses a read of `runId` the caller may not make (403): a run token reading another run outside its scope. A run
 * reading itself always passes (`runs.read_own` is decided by the route guard).
 */
export function assertReadsRun(
  repos: ScopeRepos,
  permissions: PermissionService | undefined,
  grant: Grant | null | undefined,
  runId: string,
): void {
  if (grant?.kind === 'run' && grant.run === runId) return;
  const scope = runReadScope(repos, permissions, grant);
  if (scope.kind === 'all') return;
  const run = repos.runs.get(runId);
  // A missing run answers 404 later; the guard already confined the token to its project.
  if (!run) return;
  if (!inRunScope(scope, run)) {
    throw new HttpError(
      403,
      'forbidden',
      'a dev, test or merge run reads only its own run and related runs (runs that share a task it holds)',
      { reason: 'run_not_related', capability: 'runs.read' },
    );
  }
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
