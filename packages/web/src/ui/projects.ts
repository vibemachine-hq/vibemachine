/** Project lookup for screens that show project names next to ids (inbox, activity, runs). */
import { useQuery } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { api } from '../lib/api.js';

export const PROJECTS_KEY = ['projects', 'all'] as const;

export function useProjects() {
  return useQuery({
    queryKey: PROJECTS_KEY,
    queryFn: async () => (await api.ops.listProjects({ query: { limit: 200 } as never })).items as Project[],
    staleTime: 60_000,
  });
}

/** Every project including the master's internal one (the global controller's), for id → name lookups (task 419). */
export function useAllProjects() {
  return useQuery({
    queryKey: [...PROJECTS_KEY, 'with-internal'],
    queryFn: async () =>
      (await api.ops.listProjects({ query: { limit: 200, internal: 'true' } as never })).items as Project[],
    staleTime: 60_000,
  });
}

/** id → project (slug, name, internal); empty while loading. Knows the internal "Global controller" project too. */
export function useProjectMap(): Map<string, Pick<Project, 'id' | 'slug' | 'name' | 'internal'>> {
  // The plain list (shared with the sidebar and pickers) answers at once; the full one adds the internal project.
  const plain = useProjects();
  const all = useAllProjects();
  return new Map([...(plain.data ?? []), ...(all.data ?? [])].map((p) => [p.id, p]));
}

/** Where a run of a project opens: the global controller's runs on its page, others under their project. */
export function runHref(project: { slug: string; internal?: boolean } | undefined, runId: string): string | null {
  if (!project) return null;
  return project.internal ? '/controller' : `/projects/${encodeURIComponent(project.slug)}/runs/${runId}`;
}
