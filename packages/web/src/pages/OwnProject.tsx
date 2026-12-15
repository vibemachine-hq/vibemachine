/**
 * A task or run opened under another project's URL (VM-2092: a stale or hand-edited link, a link built with the wrong
 * slug) moves to its own project's page, so the header, tabs, Pause and Run now around it are its project's.
 */
import type { Project } from '@vibem/shared';
import { Navigate, useLocation } from 'react-router';
import { Note } from '../ui/kit.js';
import { useProjectMap } from '../ui/projects.js';

type Owner = Pick<Project, 'id' | 'slug' | 'name' | 'internal'>;

/** The same page under the item's own project (search and hash kept); nothing while the project list loads. */
export function OwnProjectRedirect({
  owner,
  what,
  hrefOf,
}: {
  /** `project_id` of the task or run. */
  owner: string;
  /** `This task`, `This run`. */
  what: string;
  hrefOf: (project: Owner) => string | null;
}) {
  const projects = useProjectMap();
  const location = useLocation();
  const target = ownProjectTarget(projects, owner, hrefOf, location);
  if (target.href) return <Navigate replace to={target.href} />;
  // Never the wrong project's view of it: while the list loads (or the project is not visible) say so.
  return <Note>{target.loading ? 'Loading…' : `${what} belongs to another project.`}</Note>;
}

/** Where the item's page lives: its project's href with the search and hash kept; loading while no list is known. */
export function ownProjectTarget(
  projects: Map<string, Owner>,
  owner: string,
  hrefOf: (project: Owner) => string | null,
  location: { search: string; hash: string },
): { href: string | null; loading: boolean } {
  const project = projects.get(owner);
  const href = project ? hrefOf(project) : null;
  return { href: href ? `${href}${location.search}${location.hash}` : null, loading: projects.size === 0 };
}

/** Whether `item` was loaded under another project's URL. */
export const inOtherProject = (project: Pick<Project, 'id'>, item: { project_id: string } | undefined) =>
  !!item && item.project_id !== project.id;
