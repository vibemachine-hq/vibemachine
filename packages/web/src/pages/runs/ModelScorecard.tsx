/**
 * The model scorecard card (VM-1659, proposal VM-1597 §3.5) on the project Runs tab, below the work cycle card:
 * `GET /projects/:id/cycle/models?days=30`, collapsed to its findings (or how many profiles ran), expandable to one row
 * per mode × model × effort.
 */
import { useQuery } from '@tanstack/react-query';
import type { ModelScore, ModelScorecard } from '@vibem/shared';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { Card } from '../../ui/kit.js';

export const SCORECARD_DAYS = 30;
export const scorecardKey = (projectId: string) => ['cycle', projectId, 'models', SCORECARD_DAYS] as const;

const pct = (rate: number | null) => (rate === null ? '—' : `${Math.round(rate * 100)} %`);
const usd = (n: number | null) => (n === null ? '—' : `$${n.toFixed(2)}`);

/** One-line summary: the first finding, else how many profiles ran and when findings can appear. */
export function scorecardSummary(c: ModelScorecard): string {
  const first = c.findings[0];
  if (first) return c.findings.length > 1 ? `${first.text} · ${c.findings.length - 1} more` : first.text;
  if (!c.rows.length) return 'no ended work runs';
  const n = c.rows.length;
  return `${n} profile${n === 1 ? '' : 's'} · comparisons need ${c.min_verdicts} verdicts each`;
}

/** One profile as a label and a value line. */
export function scoreRow(r: ModelScore): { label: string; value: string } {
  const share = r.window_share === null ? '' : ` (${(r.window_share * 100).toFixed(1)} % of 5 h)`;
  const verdicts = r.verdicts
    ? `rejected ${pct(r.rejection_rate)} of ${r.verdicts} · reopened ${pct(r.reopen_rate)}`
    : 'no verdicts';
  return {
    label: `${r.mode} · ${r.model} ${r.effort}`,
    value:
      `${r.runs} run${r.runs === 1 ? '' : 's'}${r.failed ? `, ${r.failed} failed` : ''} · ` +
      `median ${usd(r.median_cost_usd)}${share} · ${verdicts}`,
  };
}

export function ModelScorecardCard({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: scorecardKey(projectId),
    queryFn: () => api.ops.getModelScorecard({ params: { id: projectId }, query: { days: SCORECARD_DAYS } as never }),
    staleTime: 5 * 60_000,
  });
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <Card>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2 text-start hover:bg-s2"
        data-testid="model-scorecard"
      >
        <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-[650]">
          <Chevron size={14} aria-hidden="true" className="text-tx3" />
          {`Models · last ${SCORECARD_DAYS} days`}
        </span>
        <span className="min-w-0 text-[12px] text-tx2">
          {q.error ? errorMessage(q.error) : q.data ? scorecardSummary(q.data) : '…'}
        </span>
      </button>
      {open && q.data ? (
        <div className="border-t border-bd px-4 py-3 text-[12px]">
          {q.data.rows.length ? (
            <dl className="grid grid-cols-[minmax(0,16rem)_minmax(0,1fr)] gap-x-4 gap-y-1.5 max-md:grid-cols-1 max-md:gap-y-0">
              {q.data.rows.map((r) => {
                const row = scoreRow(r);
                return (
                  <div key={row.label} className="contents">
                    <dt className="break-words text-tx3 max-md:mt-1.5">{row.label}</dt>
                    <dd className="min-w-0 break-words text-tx">{row.value}</dd>
                  </div>
                );
              })}
            </dl>
          ) : (
            <p className="text-tx3">No work run ended in the window.</p>
          )}
          {q.data.findings.length ? (
            <ul className="mt-2 flex flex-col gap-1" data-testid="model-findings">
              {q.data.findings.map((f) => (
                <li key={`${f.mode}|${f.cheaper.model}|${f.cheaper.effort}`} className="break-words text-tx">
                  {f.text}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
