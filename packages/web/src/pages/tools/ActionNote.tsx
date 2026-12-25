/**
 * What became of the owner's last action on the Tools pages (VM-2697): a line of text, or the jobs it queued, followed
 * until they ended ("Garbage collection running…" → "done." / "failed: …") with a link to them.
 */
import { useQueries } from '@tanstack/react-query';
import type { Job, NodeToolChange } from '@vibem/shared';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { useCatalogText } from '../../ui/simple.js';
import { jobKey } from '../JobsPage.js';

export type ActionResult = { text: string } | { what: string; jobs: readonly string[] };

type JobState = Pick<Job, 'id' | 'status' | 'error'>;

const ENDED: readonly Job['status'][] = ['succeeded', 'failed', 'cancelled'];

/** `jobs`: as far as they were read (`undefined` = not yet, counts as queued). `open` = the job the link opens. */
export function jobsLine(
  what: string,
  jobs: readonly (JobState | undefined)[],
): { text: string; failed: boolean; open: string | null } {
  if (jobs.length === 0) return { text: `${what}: no connected node with Nix.`, failed: false, open: null };
  const bad = jobs.find((j) => j?.status === 'failed') ?? jobs.find((j) => j?.status === 'cancelled');
  const failed = jobs.some((j) => j?.status === 'failed');
  if (jobs.length === 1) {
    const j = jobs[0];
    const state =
      !j || j.status === 'queued'
        ? ' queued.'
        : j.status === 'running'
          ? ' running…'
          : j.status === 'succeeded'
            ? ' done.'
            : ` ${j.status}${j.error ? `: ${j.error}` : '.'}`;
    return { text: `${what}${state}`, failed, open: j?.id ?? null };
  }
  const count = (s: Job['status']) => jobs.filter((j) => j?.status === s).length;
  const parts = [
    `${count('succeeded')} of ${jobs.length} nodes done`,
    ...(['failed', 'cancelled'] as const).filter((s) => count(s) > 0).map((s) => `${count(s)} ${s}`),
  ];
  const waits = jobs.some((j) => !j || !ENDED.includes(j.status));
  return { text: `${what}: ${parts.join(', ')}${waits ? '…' : '.'}`, failed, open: bad?.id ?? null };
}

/** `Updated claude to 2.1.0 on pi5.`, or that it already was the newest. */
export function toolChangeText(c: Pick<NodeToolChange, 'name' | 'node_name' | 'current' | 'action'>): string {
  const version = c.current ? ` ${c.current}` : '';
  return c.action === 'unchanged'
    ? `${c.name}${version} is already current on ${c.node_name}.`
    : `${c.name} on ${c.node_name} is now${version || ' updated'}.`;
}

export function ActionNote({ result, className = '' }: { result: ActionResult | null; className?: string }) {
  const words = useCatalogText();
  const ids = result && 'jobs' in result ? result.jobs : [];
  const jobs = useQueries({
    queries: ids.map((id) => ({
      queryKey: jobKey(id),
      queryFn: () => api.ops.getJob({ params: { id } }) as Promise<Job>,
      refetchInterval: (q: { state: { data?: Job | undefined } }) =>
        q.state.data && ENDED.includes(q.state.data.status) ? (false as const) : 2000,
    })),
  });
  if (!result) return null;
  const line =
    'jobs' in result
      ? jobsLine(
          result.what,
          jobs.map((q) => q.data),
        )
      : { text: result.text, failed: false, open: null };
  return (
    <p role="status" className={`text-[12px] [overflow-wrap:anywhere] text-tx2 ${className}`}>
      <span className={line.failed ? 'text-red' : ''}>
        {'jobs' in result && result.jobs.length !== 1 ? words(line.text) : line.text}
      </span>
      {ids.length ? (
        <>
          {' '}
          <Link
            to={line.open ? `/activity/jobs?job=${encodeURIComponent(line.open)}` : '/activity/jobs'}
            className="text-blue hover:underline"
          >
            {line.open ? 'Open job' : 'Open Jobs'}
          </Link>
        </>
      ) : null}
    </p>
  );
}
