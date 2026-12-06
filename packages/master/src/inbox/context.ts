/**
 * Grouping context of inbox items (task VM-929): each item read through the API carries its project
 * (`{id, slug, name}`) and its linked tasks (`{id, key, title, status}`), so the inbox groups by project and task
 * without a request per item. Read-only; the stored item is never changed.
 */
import type { InboxItem, InboxProjectRef, InboxTaskRef, Project, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

type Repos = Pick<Repositories, 'projects' | 'tasks'>;

/** A decorator for one response: projects and tasks are read once each, however many items name them. */
export function inboxContext(repos: Repos): (item: InboxItem) => InboxItem {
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
  return (item) => ({
    ...item,
    project: item.project_id ? projectOf(item.project_id) : null,
    tasks: item.task_ids.map(taskOf).filter((t): t is InboxTaskRef => t !== null),
  });
}
