import { activityEntityIds, routes, type ActivityEntity, type ActivityEntry, type ActivityEvent } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { projectRestriction } from '../auth/authorize.js';
import type { Repositories } from '../db/index.js';
import { entryReadFilter } from '../events/read-rights.js';
import { HttpError } from '../errors.js';
import { decodeCursor, defaultLimit, encodeCursor } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Most entries one request looks through for a caller who reads only some; the cursor goes on from there. */
const SCAN_MAX = 5000;
const SCAN_PAGE = 500;

/** Names on each entry the task, run and milestone that no longer exist (VM-2546), each id looked up once. */
function withGone(
  repos: Pick<Repositories, 'tasks' | 'runs' | 'milestones'>,
  events: readonly ActivityEvent[],
): ActivityEntry[] {
  const lookup = { task: repos.tasks, run: repos.runs, milestone: repos.milestones };
  const known = new Map<string, boolean>();
  const exists = (kind: ActivityEntity, id: string) => {
    let found = known.get(id);
    if (found === undefined) known.set(id, (found = lookup[kind].get(id) !== undefined));
    return found;
  };
  return events.map((ev) => {
    const ids = Object.entries(activityEntityIds(ev)) as [ActivityEntity, string][];
    const gone = ids.filter(([kind, id]) => !exists(kind, id)).map(([kind]) => kind);
    return gone.length > 0 ? { ...ev, gone } : ev;
  });
}

/**
 * `GET /activity` (SPEC §11, API.md "Inbox, activity"): the activity / audit log, newest first. Owner and global
 * controllers see everything; a project controller only its project's entries (the guard rejects `?project=` of
 * another project with 403). A run gets the entries its direct reads answer (`read-rights.ts`, VM-2404).
 */
export function registerActivityRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'events' | 'inbox' | 'tasks' | 'runs' | 'milestones'> },
): void {
  registerRoute(api, routes.listActivity, deps, ({ query, principal }) => {
    let projectId: string | undefined;
    if (query.project) {
      const project = deps.repos.projects.resolve(query.project);
      if (!project) throw HttpError.notFound('project not found');
      projectId = project.id;
    }
    const own = principal ? projectRestriction(principal.grant) : null;
    if (own !== null) projectId = own;
    // Paged in the database, newest first: the cursor is the last seq (`before_seq` is the older spelling).
    const cursorSeq = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 1)[0];
    if (cursorSeq !== undefined && typeof cursorSeq !== 'number')
      throw new HttpError(400, 'validation_failed', 'invalid cursor');
    const beforeSeq = cursorSeq ?? query.before_seq;
    const limit = query.limit ?? defaultLimit(principal);
    const filter = {
      ...(projectId ? { project_id: projectId } : {}),
      ...(query.type ? { types: query.type } : {}),
      ...(query.without ? { without_types: query.without } : {}),
      ...(query.without_jobs ? { without_jobs: query.without_jobs } : {}),
      ...(query.since ? { since: query.since } : {}),
      ...(query.until ? { until: query.until } : {}),
      ...(query.actor ? { actor: query.actor } : {}),
      ...(query.run ? { run_id: query.run } : {}),
      ...(query.node ? { node_id: query.node } : {}),
      // Job progress ticks are live state (the Jobs page), not history: one backup must not fill the feed (VM-383).
      without_progress: true,
    };
    const read = (before: number | undefined, count: number) =>
      deps.repos.events.list({ ...filter, ...(before !== undefined ? { before_seq: before } : {}), limit: count });
    const readable = entryReadFilter({ repos: deps.repos, permissions: api.permissions }, principal?.grant);
    if (!readable) {
      const items = read(beforeSeq, limit + 1);
      const page = items.slice(0, limit);
      const last = page.at(-1);
      return {
        items: withGone(deps.repos, page),
        next_cursor: items.length > limit && last ? encodeCursor([last.seq]) : null,
      };
    }
    // Entries the caller may not read are left out and the page is filled with older ones.
    const items: ActivityEvent[] = [];
    let before = beforeSeq;
    for (let scanned = 0; scanned < SCAN_MAX;) {
      const rows = read(before, SCAN_PAGE);
      for (const row of rows) {
        if (!readable(row)) continue;
        if (items.length === limit)
          return { items: withGone(deps.repos, items), next_cursor: encodeCursor([items.at(-1)!.seq]) };
        items.push(row);
      }
      if (rows.length < SCAN_PAGE) return { items: withGone(deps.repos, items), next_cursor: null };
      scanned += rows.length;
      before = rows.at(-1)!.seq;
    }
    return { items: withGone(deps.repos, items), next_cursor: encodeCursor([before!]) };
  });
}
