/**
 * Which activity entries a caller reads (SPEC §12.1, VM-2404): the activity feed (`GET /activity`) and the events
 * WebSocket show a run what its direct reads answer, like the search (VM-883):
 *
 * - inbox and notice entries carry the item: they follow `GET /inbox` — the run's own items and those linked to tasks,
 *   every item of the project with `inbox.read_project`;
 * - messages into sessions (`run.input`, `run.steer`) are part of a run's transcript: they follow `runs.read`.
 *
 * The owner and controllers read every entry of the projects they reach.
 */
import type { ActivityEvent, EventEnvelope, InboxItem } from '@vibem/shared';
import type { PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { readsOtherRuns } from '../runs/read-scope.js';

/** What the rules need of an entry. */
export type ReadableEntry = Pick<ActivityEvent, 'type' | 'project_id' | 'data'> & { run_id?: string | null };

/** `run.steer`, `run.input` and its changes (`run.input.updated`, …). */
const SESSION_TEXT = /^run\.(steer|input)(\.|$)/;

/**
 * Whether a grant sees every inbox item of a project (`inbox.read_project`): a config layer's explicit value, else the
 * shipped default (controllers and the owner all; of the runs only chats).
 */
export function seesProjectInbox(
  permissions: PermissionService | undefined,
  grant: Grant | null,
  projectId: string | null,
): boolean {
  if (!permissions) return grant?.kind !== 'run';
  const subject = permissions.subjectOf(grant);
  const hit = permissions.override(subject, 'inbox.read_project', projectId);
  if (hit) return hit.allowed;
  if (grant?.kind !== 'run') return true;
  return subject ? permissions.resolve(subject, 'inbox.read_project', projectId).value === 'allow' : false;
}

/** The items a run without `inbox.read_project` sees: its own, and those linked to tasks of its project (VM-140). */
export function runSeesItem(runId: string, item: Pick<InboxItem, 'run_id' | 'task_ids'>): boolean {
  return item.run_id === runId || item.task_ids.length > 0;
}

/** Inbox item ids an entry is about: the item (or its id) as the data, or the `items` of a bulk action. */
function itemIds(data: unknown): string[] {
  const d = (data ?? {}) as { id?: unknown; items?: unknown };
  const ids = Array.isArray(d.items) ? d.items.map((i) => (i as { id?: unknown } | null)?.id) : [d.id];
  return ids.every((id) => typeof id === 'string') ? (ids as string[]) : [];
}

/** The read rule of `grant` for activity entries; undefined = every entry of its projects. */
export function entryReadFilter(
  deps: { repos: Pick<Repositories, 'inbox'>; permissions?: PermissionService | undefined },
  grant: Grant | null | undefined,
): ((entry: ReadableEntry) => boolean) | undefined {
  if (grant?.kind !== 'run') return undefined;
  const { repos, permissions } = deps;
  return (entry) => {
    if (entry.type.startsWith('inbox.') || entry.type.startsWith('notice.')) {
      if (seesProjectInbox(permissions, grant, grant.project)) return true;
      const ids = itemIds(entry.data);
      return (
        ids.length > 0 &&
        ids.every((id) => {
          const item = repos.inbox.get(id);
          return !!item && item.project_id === grant.project && runSeesItem(grant.run, item);
        })
      );
    }
    if (SESSION_TEXT.test(entry.type)) return entry.run_id === grant.run || readsOtherRuns(permissions, grant);
    return true;
  };
}

/** The entry behind an envelope: an `activity` envelope carries the whole log entry, the others only its data. */
export function entryOf(event: EventEnvelope): ReadableEntry {
  if (event.type === 'activity') return event.data as ActivityEvent;
  return { type: event.type, project_id: event.project_id ?? null, data: event.data as ActivityEvent['data'] };
}
