/**
 * Grouping context of inbox items (task VM-929): each item read through the API carries its project
 * (`{id, slug, name}`) and its linked tasks (`{id, key, title, status}`), so the inbox groups by project and task
 * without a request per item; and the inbox items it names by id with their live status (`refs`, task VM-1074).
 * Read-only; the stored item is never changed.
 */
import type { InboxItem, InboxProjectRef, InboxTaskRef, Project, Task } from '@vibem/shared';
import { projectRestriction } from '../auth/authorize.js';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { resolveRefs, type InboxRefLookup } from './refs.js';

type Repos = Pick<Repositories, 'projects' | 'tasks' | 'inbox'>;

/** The lookup `resolveRefs` reads inbox items through. */
export function inboxRefLookup(repos: Pick<Repositories, 'inbox'>): InboxRefLookup {
  return { get: (id) => repos.inbox.get(id), byPrefix: (p, project) => repos.inbox.byIdPrefix(p, project) };
}

/**
 * A decorator for one response to `reader` (null = internal, sees all): projects and tasks are read once each, however
 * many items name them.
 */
export function inboxContext(repos: Repos, reader: Grant | null): (item: InboxItem) => InboxItem {
  const projects = new Map<string, InboxProjectRef | null>();
  const tasks = new Map<string, InboxTaskRef | null>();
  const projectOf = (id: string): InboxProjectRef | null => {
    if (!projects.has(id)) {
      const p = repos.projects.get(id) as Project | undefined;
      projects.set(id, p ? { id: p.id, slug: p.slug, name: p.name } : null);
    }
    return projects.get(id) ?? null;
  };
  const taskOf = (id: string): InboxTaskRef | null => {
    if (!tasks.has(id)) {
      const t = repos.tasks.get(id) as Task | undefined;
      tasks.set(id, t ? { id: t.id, key: t.key, title: t.title, status: t.status } : null);
    }
    return tasks.get(id) ?? null;
  };
  const lookup = inboxRefLookup(repos);
  const confined = reader !== null && projectRestriction(reader) !== null;
  return (item) => {
    // Live status of the items it names (VM-1074); most items name none, so nothing is added to them.
    const refs = resolveRefs(`${item.title}\n${item.context}`, item.project_id, lookup, {
      confined,
      self: item.id,
    }).map((r) => r.ref);
    return {
      ...item,
      project: item.project_id ? projectOf(item.project_id) : null,
      tasks: item.task_ids.map(taskOf).filter((t): t is InboxTaskRef => t !== null),
      ...(refs.length ? { refs } : {}),
    };
  };
}
