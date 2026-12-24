/**
 * Memory retention (VM-1926, part 2 of VM-1762; SPEC §4.10):
 * - only the newest `memory.controller_summaries` controller session summaries of a project stay current; older ones
 *   go stale (`older than the newest N controller summaries`), so they leave prompts and default lists;
 * - retired entries (superseded or stale) are deleted `memory.retired_delete_days` after they were retired (stale:
 *   `stale_at`; superseded: `superseded_at`, VM-2387), by the daily `gc` job;
 * - `prune` is the one-shot cleanup behind `POST /projects/:id/memory/prune` (`vibem memory prune`).
 * Every deletion is one `memory.pruned` event per project in the activity log (counts by kind, the ids and titles).
 */
import { resolveConfig, type ConfigOverrides, type Memory, type MemoryKind } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';

const DAY_MS = 86_400_000;
/** The tag of a controller session summary (`run_summary` written by a project controller's refresh or end). */
export const CONTROLLER_SUMMARY_TAG = 'controller';
/** `stale_reason` of a controller summary past the newest N. */
export const OLDER_SUMMARY_REASON = 'older than the newest ';
/** Ids and titles a `memory.pruned` event lists at most. */
export const PRUNED_LISTED = 200;

type Repos = Pick<Repositories, 'memory'> & Partial<Pick<Repositories, 'config' | 'projects'>>;

export interface RetentionDeps {
  repos: Repos;
  events?: EventBus;
  now: () => number;
}

export interface MemoryRetention {
  /** Controller summaries kept current per project. */
  controller_summaries: number;
  /** Days after which retired entries are deleted; null = never. */
  retired_delete_days: number | null;
}

const DEFAULTS: MemoryRetention = { controller_summaries: 10, retired_delete_days: 90 };

/** The project's memory retention settings; the defaults when the config is invalid or not at hand. */
export function memoryRetention(
  repos: Partial<Pick<Repositories, 'config' | 'projects'>>,
  projectId: string,
): MemoryRetention {
  if (!repos.config || !repos.projects) return DEFAULTS;
  try {
    const { memory } = resolveConfig({
      global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: (repos.projects.get(projectId)?.config_overrides ?? {}) as ConfigOverrides,
    }).config;
    return { controller_summaries: memory.controller_summaries, retired_delete_days: memory.retired_delete_days };
  } catch {
    return DEFAULTS;
  }
}

/** Whether the entry is a controller session summary. */
export const isControllerSummary = (m: Pick<Memory, 'kind' | 'tags'>) =>
  m.kind === 'run_summary' && m.tags.includes(CONTROLLER_SUMMARY_TAG);

/**
 * Marks the project's current controller summaries past the newest `keep` stale; returns them (events
 * `memory.updated` with the fields `stale_at`, `stale_reason`).
 */
export function retireControllerSummaries(
  deps: RetentionDeps,
  projectId: string,
  keep: number = memoryRetention(deps.repos, projectId).controller_summaries,
  actor = 'system',
): Memory[] {
  const current = deps.repos.memory
    .list(projectId, { kind: 'run_summary', current_only: true })
    .filter(isControllerSummary);
  if (current.length <= keep) return [];
  const at = new Date(deps.now()).toISOString();
  const reason = `${OLDER_SUMMARY_REASON}${keep} controller summaries`;
  const changed: Memory[] = [];
  const mark = () => {
    // Newest first (the list's order): everything after the first `keep` goes.
    for (const m of current.slice(keep)) {
      const updated = deps.repos.memory.update(m.id, { stale_at: at, stale_reason: reason }) ?? m;
      changed.push(updated);
      deps.events?.publish({
        type: 'memory.updated',
        project_id: projectId,
        actor,
        summary: `run summary went stale: ${updated.title} (${reason})`,
        data: { memory: updated, fields: ['stale_at', 'stale_reason'] } as never,
      });
    }
  };
  if (deps.events) deps.events.atomic(mark);
  else mark();
  return changed;
}

/**
 * When an entry was retired (ms): stale since `stale_at`, superseded since `superseded_at`; else null. A superseded entry
 * without that date (imported from an export before VM-2387): when the younger of the two entries was written.
 */
export function retiredAt(m: Memory, get: (id: string) => Memory | undefined): number | null {
  if (m.stale_at !== null) return Date.parse(m.stale_at);
  if (m.superseded_by === null) return null;
  if (m.superseded_at !== null) return Date.parse(m.superseded_at);
  const by = get(m.superseded_by);
  return Math.max(Date.parse(m.created_at), by ? Date.parse(by.created_at) : 0);
}

/** Selection of a one-shot prune (`POST /projects/:id/memory/prune`). */
export interface PruneSelection {
  kind: MemoryKind;
  /** Only entries written more than this many days ago. */
  older_than_days?: number;
  /** Only retired entries (superseded or stale). */
  stale?: boolean;
}

/** The entries a prune would delete, newest first; never the current project state. */
export function pruneCandidates(deps: RetentionDeps, projectId: string, sel: PruneSelection): Memory[] {
  const cutoff = sel.older_than_days !== undefined ? deps.now() - sel.older_than_days * DAY_MS : null;
  return deps.repos.memory
    .list(projectId, { kind: sel.kind, ...(sel.stale ? { retired_only: true } : {}) })
    .filter((m) => cutoff === null || Date.parse(m.created_at) < cutoff)
    .filter((m) => !(m.kind === 'state' && m.superseded_by === null && m.stale_at === null));
}

/** Retired entries of the project retired more than `days` days ago, newest first. */
export function expiredRetired(deps: RetentionDeps, projectId: string, days: number): Memory[] {
  const cutoff = deps.now() - days * DAY_MS;
  const get = (id: string) => deps.repos.memory.get(id);
  return deps.repos.memory.list(projectId, { retired_only: true }).filter((m) => {
    const at = retiredAt(m, get);
    return at !== null && !Number.isNaN(at) && at < cutoff;
  });
}

/**
 * Deletes the entries in one transaction and logs one `memory.pruned` event. An entry left behind that was superseded
 * by a deleted one would become current again (the foreign key sets `superseded_by` to null): it is marked stale
 * instead, so it stays retired.
 */
export function deleteEntries(
  deps: RetentionDeps,
  projectId: string,
  doomed: readonly Memory[],
  actor: string,
  why: string,
): number {
  if (doomed.length === 0) return 0;
  const ids = new Set(doomed.map((m) => m.id));
  const at = new Date(deps.now()).toISOString();
  let deleted = 0;
  const run = () => {
    for (const m of deps.repos.memory.list(projectId)) {
      if (ids.has(m.id) || m.superseded_by === null || !ids.has(m.superseded_by) || m.stale_at !== null) continue;
      deps.repos.memory.update(m.id, { stale_at: at, stale_reason: 'its newer entry was deleted' });
    }
    for (const m of doomed) if (deps.repos.memory.delete(m.id)) deleted++;
    const kinds: Record<string, number> = {};
    for (const m of doomed) kinds[m.kind] = (kinds[m.kind] ?? 0) + 1;
    deps.events?.publish({
      type: 'memory.pruned',
      project_id: projectId,
      actor,
      summary: `${deleted} memory ${deleted === 1 ? 'entry' : 'entries'} deleted (${why})`,
      data: {
        count: deleted,
        reason: why,
        kinds,
        entries: doomed.slice(0, PRUNED_LISTED).map((m) => ({ id: m.id, kind: m.kind, title: m.title })),
      } as never,
    });
  };
  if (deps.events) deps.events.atomic(run);
  else run();
  return deleted;
}

/**
 * The daily cleanup of every project (the `gc` job): controller summaries past the newest N go stale, retired entries
 * past `memory.retired_delete_days` are deleted. Returns the counts.
 */
export function memoryRetentionSweep(
  deps: RetentionDeps & { repos: Repos & Pick<Repositories, 'projects'> },
  transaction: <T>(fn: () => T) => T = (fn) => fn(),
): { retired: number; deleted: number } {
  let retired = 0;
  let deleted = 0;
  for (const project of deps.repos.projects.list()) {
    const settings = memoryRetention(deps.repos, project.id);
    retired += transaction(() => retireControllerSummaries(deps, project.id, settings.controller_summaries)).length;
    const days = settings.retired_delete_days;
    if (days === null) continue;
    deleted += transaction(() =>
      deleteEntries(
        deps,
        project.id,
        expiredRetired(deps, project.id, days),
        'system',
        `retired over ${days} days ago`,
      ),
    );
  }
  return { retired, deleted };
}
