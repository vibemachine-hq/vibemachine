/** The Docker line of a node card, apart from the containers panel (VM-3085). */
import { type NodeInventoryView, type Project, type ProjectContainers } from '@vibem/shared';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { plural } from '../../ui/format.js';
import { bytes, fromNodeInventory, INVENTORY_MAX_ITEMS, summary, type ContainersData } from './model.js';

export const containersKey = (scope: Scope) =>
  scope.project ? ['containers', 'project', scope.project.id] : ['containers', 'node', scope.nodeId];

export type Scope = { project: Project; nodeId?: undefined } | { project?: undefined; nodeId: string };

/** Loads the scope's data: the project view across nodes, or one node's inventory (managed + unmanaged). */
export function useContainers(scope: Scope) {
  return useQuery({
    queryKey: containersKey(scope),
    queryFn: async (): Promise<
      ContainersData & { receivedAt?: string | null; error?: string | null; truncated?: boolean }
    > => {
      if (scope.project) {
        return (await api.ops.getProjectContainers({ params: { id: scope.project.id } })) as ProjectContainers;
      }
      const v = (await api.ops.getNodeInventory({ params: { id: scope.nodeId } })) as NodeInventoryView;
      return {
        ...fromNodeInventory(v),
        receivedAt: v.received_at,
        error: v.inventory?.error ?? null,
        truncated: v.inventory?.truncated ?? false,
      };
    },
    // Nodes report every 60 s and after every Docker action.
    refetchInterval: 20_000,
  });
}

/**
 * Dashboard counter of one node (SPEC §17.28 "Dashboard: counts of running containers and disk used by
 * images/volumes"): `Docker 3 running · images 4.2 GB · 2 volumes`, from the node's last inventory report.
 */
export function NodeDockerLine({ nodeId, showError = true }: { nodeId: string; showError?: boolean }) {
  const q = useContainers({ nodeId });
  if (!q.data) return null;
  // An inventory error is a problem, not a missing line (VM-608); the caller hides it when the node's problem line
  // already says "Docker unavailable".
  if (q.data.error) {
    return showError ? (
      <p className="mt-2 truncate text-[12px] text-red" aria-label="Docker usage" title={q.data.error}>
        {`Docker unavailable: ${q.data.error}`}
      </p>
    ) : null;
  }
  const s = summary(q.data);
  return (
    <p className="mt-2 truncate text-[12px] text-tx3" aria-label="Docker usage">
      {`Docker ${s.running} running · images ${bytes(s.imageBytes)} · ${
        q.data.truncated && s.volumes >= INVENTORY_MAX_ITEMS ? `${s.volumes}+ volumes` : plural(s.volumes, 'volume')
      }`}
    </p>
  );
}
