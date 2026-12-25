/**
 * The Work cycle section's extras (VM-1646, proposal VM-1592 §7): the live cycle line under Cycle (project settings),
 * the derived run-length line under each run length, and the Parallelism note (lanes on the Board, the cluster cap,
 * read-only here).
 */
import { useQuery } from '@tanstack/react-query';
import { runTimings, type ProjectCycles } from '@vibem/shared';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { useCatalogText } from '../../ui/simple.js';

/** "Cycle 14 · filling 6/10 (3 in progress, 3 in review) · cycle 13 testing"; null before the first cycle. */
export function cycleLiveLine(c: ProjectCycles | null | undefined): string | null {
  if (!c || (!c.filling && !c.testing)) return null;
  const parts: string[] = [];
  const f = c.filling;
  if (f) {
    parts.push(
      `Cycle ${f.seq} · ${f.state} ${f.tasks.total}${f.size > 0 ? `/${f.size}` : ''} (${f.tasks.in_progress} in progress, ${f.tasks.review} in review)`,
    );
  }
  const t = c.testing;
  if (t) {
    const what = t.state === 'testing' ? 'testing' : 'waits for a test pass';
    parts.push(
      f ? `cycle ${t.seq} ${what}` : `Cycle ${t.seq} ${what} (${t.tasks.total}${t.size > 0 ? `/${t.size}` : ''} tasks)`,
    );
  }
  return parts.join(' · ');
}

/** The live cycle line of a project (shares the header pill's query). */
export function CycleLiveLine({ projectId }: { projectId: string }) {
  const cycles = useQuery({
    queryKey: ['cycle', projectId],
    queryFn: () => api.ops.getProjectCycle({ params: { id: projectId } }),
    refetchInterval: 30_000,
  });
  const words = useCatalogText();
  const line = cycleLiveLine(cycles.data);
  return (
    <span data-testid="cycle-live-line">
      {cycles.isPending
        ? 'Loading the current cycle…'
        : words(line ?? 'No cycle yet: the first dev start opens cycle 1.')}
    </span>
  );
}

/** What a run length means for the end of a run (derived as the master derives it). */
export function runLengthHint(minutes: unknown): string | null {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return null;
  const t = runTimings(minutes);
  return `No new task in the last ${t.min_minutes_for_new_task} min, time warning ${t.warn_before_minutes} min before the end.`;
}

/** Lanes (optional) and the cluster cap, read-only here. */
export function ParallelismNote({ lanesHref, clusterCap }: { lanesHref?: string; clusterCap: unknown }) {
  return (
    <>
      {lanesHref ? (
        <>
          Lanes are optional:{' '}
          <Link className="whitespace-nowrap text-blue hover:underline" to={lanesHref}>
            Board › Lanes
          </Link>{' '}
          fixes owned paths or an order for a part of the work.{' '}
        </>
      ) : (
        'Lanes (optional, per project on Board › Lanes) fix owned paths or an order. '
      )}
      Cluster cap: {/* One line each: a link wrapped over two lines has no 44 px hit area on phones (VM-1900). */}
      <Link className="whitespace-nowrap text-blue hover:underline" to="/settings?setting=cluster.max_parallel_runs">
        {typeof clusterCap === 'number' ? `${clusterCap} runs at once` : 'runs at once'}
      </Link>{' '}
      across all projects.
    </>
  );
}
