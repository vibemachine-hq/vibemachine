/** Queries of builds (task VM-3140); `build.*` events refresh everything under `['builds']`. */
import { useQuery } from '@tanstack/react-query';
import type { Build } from '@vibem/shared';
import { allPages } from '../../lib/allPages.js';
import { api } from '../../lib/api.js';
import { idChunks } from './buildModel.js';

export const projectBuildsKey = (projectId: string) => ['builds', 'project', projectId] as const;
export const hasBuildsKey = (projectId: string) => ['builds', 'any', projectId] as const;
export const artifactBuildsKey = (ids: readonly string[]) => ['builds', 'artifacts', ...ids] as const;

export function useProjectBuilds(projectId: string) {
  return useQuery({
    queryKey: projectBuildsKey(projectId),
    queryFn: () => allPages<Build>((page) => api.ops.listBuilds({ query: { project: projectId, ...page } })),
  });
}

/** Whether the project has a build: simple mode shows the Builds tab only then. */
export function useHasBuilds(projectId: string | undefined, enabled: boolean): boolean {
  const q = useQuery({
    queryKey: hasBuildsKey(projectId ?? ''),
    queryFn: async () => (await api.ops.listBuilds({ query: { project: projectId!, limit: 1 } })).items.length > 0,
    enabled: enabled && !!projectId,
    staleTime: 60_000,
  });
  return q.data ?? false;
}

/** The builds these files are, by artifact id. */
export function useArtifactBuilds(artifactIds: readonly string[]): ReadonlyMap<string, Build> {
  const ids = [...artifactIds].sort();
  const q = useQuery({
    queryKey: artifactBuildsKey(ids),
    queryFn: async () => {
      const pages = await Promise.all(
        idChunks(ids).map((chunk) =>
          allPages<Build>((page) => api.ops.listBuilds({ query: { artifact: chunk.join(','), ...page } })),
        ),
      );
      return pages.flat();
    },
    enabled: ids.length > 0,
  });
  return new Map((q.data ?? []).flatMap((b) => (b.artifact_id ? [[b.artifact_id, b] as const] : [])));
}
