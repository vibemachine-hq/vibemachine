/** Project lookup for screens that show project names next to ids (inbox, activity, runs). */
import { useQuery } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { PROJECT_STATUSES } from '@vibem/shared';
import { api } from '../lib/api.js';

export const PROJECTS_KEY = ['projects', 'all'] as const;

/**
 * The action that turns a project active again (`POST /projects/:id/resume` accepts paused, archived and done,
 * VM-2099): Resume a paused one, Unarchive an archived one, Reopen a done one; null for the rest.
 */
export function reactivateLabel(status: Project['status']): 'Resume' | 'Unarchive' | 'Reopen' | null {
  return status === 'paused' ? 'Resume' : status === 'archived' ? 'Unarchive' : status === 'done' ? 'Reopen' : null;
}

/** Query key of the project behind a route's `:slug` (shared by the project page and the shell, VM-707). */
export const projectKey = (slug: string) => ['projects', 'one', slug] as const;

const ULID_REF = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/**
 * `GET /projects` query of the project behind a route's `:slug` (VM-616): by slug, or by id for a ULID; the internal
 * project and every status (a trashed project shows its page too), at most one item.
 */
export const projectRefQuery = (ref: string) =>
  ({
    internal: 'true',
    limit: 1,
    filter: { ...(ULID_REF.test(ref) ? { id: ref } : { slug: ref }), status: PROJECT_STATUSES.join(',') },
  }) as const;

/** The project behind a route's `:slug`; null = no such project (VM-616: an empty page, not a 404). */
export function useProjectByRef(slug: string, enabled = true) {
  return useQuery({
    queryKey: projectKey(slug),
    queryFn: async () =>
      ((await api.ops.listProjects({ query: projectRefQuery(slug) })).items[0] ?? null) as Project | null,
    enabled: enabled && slug !== '',
  });
}

export function useProjects() {
  return useQuery({
    queryKey: PROJECTS_KEY,
    queryFn: async () => (await api.ops.listProjects({ query: { limit: 200 } })).items as Project[],
    staleTime: 60_000,
  });
}

/** Every project including the master's internal one (the Controller's), for id → name lookups (task 419). */
export function useAllProjects() {
  return useQuery({
    queryKey: [...PROJECTS_KEY, 'with-internal'],
    queryFn: async () => (await api.ops.listProjects({ query: { limit: 200, internal: 'true' } })).items as Project[],
    staleTime: 60_000,
  });
}

/** id → project (slug, name, internal); empty while loading. Knows the internal "Controller" project too. */
export function useProjectMap(): Map<string, Pick<Project, 'id' | 'slug' | 'name' | 'internal'>> {
  // The plain list (shared with the sidebar and pickers) answers at once; the full one adds the internal project.
  const plain = useProjects();
  const all = useAllProjects();
  return new Map([...(plain.data ?? []), ...(all.data ?? [])].map((p) => [p.id, p]));
}

/** Where a run of a project opens: the Controller's runs on its page, others under their project. */
export function runHref(project: { slug: string; internal?: boolean } | undefined, runId: string): string | null {
  if (!project) return null;
  return project.internal ? '/controller' : `/projects/${encodeURIComponent(project.slug)}/runs/${runId}`;
}
