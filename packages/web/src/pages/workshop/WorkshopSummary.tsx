/**
 * Workshop extras (task 331, DESIGN `Workshop`): the "Where we left off" strip above the chats — the newest chat
 * summary (memory `run_summary` tagged `chat`, task 440) — and the dormant pill of the header and the project list.
 */
import { useQuery } from '@tanstack/react-query';
import type { Memory, Project } from '@vibem/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Pill } from '../../ui/kit.js';
import { useKitMode } from '../../ui/simple.js';

export const workshopSummaryKey = (projectId: string) => ['memory', 'workshop-summary', projectId] as const;

export function WorkshopSummary({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: workshopSummaryKey(project.id),
    queryFn: async () =>
      (
        (await api.ops.listMemory({
          params: { id: project.id },
          query: { kind: 'run_summary', tag: 'chat', limit: 1 } as never,
        })) as { items: Memory[] }
      ).items[0] ?? null,
    staleTime: 30_000,
  });
  const m = q.data;
  if (!m) return null;
  return (
    <section
      aria-label="Where we left off"
      className="flex min-w-0 flex-col gap-1 rounded-lg border border-bd bg-s1 px-4 py-2.5 text-[13px]"
      style={{ borderLeft: '3px solid var(--teal)' }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="font-[650]">Where we left off</span>
        <span className="text-[12px] text-tx3" title={fullTime(m.created_at)}>
          {`summary of the last chat · ${ago(m.created_at)}`}
        </span>
        <span className="ml-auto flex gap-3 text-[12px]">
          <button type="button" className="text-blue hover:underline" onClick={() => setOpen((o) => !o)}>
            {open ? 'Less' : 'More'}
          </button>
          <Link
            to={`/projects/${encodeURIComponent(project.slug)}/memory?kind=run_summary`}
            className="text-blue hover:underline"
          >
            All summaries
          </Link>
        </span>
      </div>
      <p className={`min-w-0 max-w-[72ch] break-words whitespace-pre-line text-tx2 ${open ? '' : 'line-clamp-3'}`}>
        {m.body}
      </p>
    </section>
  );
}

/** "dormant" pill with when it went to sleep; nothing for an awake project. */
export function DormantPill({ project }: { project: Pick<Project, 'dormant_since'> }) {
  const simple = useKitMode() === 'simple';
  if (!project.dormant_since) return null;
  // Simple mode (VM-2204): "asleep", and when it wakes in the tooltip.
  return (
    <Pill
      tone="gray"
      title={
        simple
          ? `Asleep since ${fullTime(project.dormant_since)} — wakes on your next message`
          : `Asleep since ${fullTime(project.dormant_since)} — wakes on the next chat or runbook run`
      }
    >
      {simple ? 'asleep' : 'dormant'}
    </Pill>
  );
}

/** "workshop" kind pill (teal); products get none in headers, a blue one in mixed lists. */
export function KindPill({ kind, showProduct = false }: { kind: Project['kind']; showProduct?: boolean }) {
  if (kind === 'workshop') return <Pill tone="teal">workshop</Pill>;
  return showProduct ? <Pill tone="blue">product</Pill> : null;
}
