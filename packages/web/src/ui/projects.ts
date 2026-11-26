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

/** id → project (slug, name); empty while loading. */
export function useProjectMap(): Map<string, Pick<Project, 'id' | 'slug' | 'name'>> {
  const q = useProjects();
  return new Map((q.data ?? []).map((p) => [p.id, p]));
}
