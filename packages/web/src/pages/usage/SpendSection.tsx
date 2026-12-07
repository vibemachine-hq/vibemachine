/**
 * Usage page › where the money goes (task VM-1009, SPEC §17.8.1): the range's cost split between worker runs and
 * controller/chat sessions, grouped by project, mode, lane or milestone as a bar table, and the most expensive tasks
 * and runs of the range with links to the task, run, lane and account — all from `GET /usage/breakdown`, which counts
 * the cost spent inside the range (a run's earlier usage is not). Group and kind live in the URL (`spend`, `kind`).
 */
import { useQuery } from '@tanstack/react-query';
import type { UsageBreakdown, UsageGroup } from '@vibem/shared';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { tokens, usd } from '../../ui/format.js';
import { Card, CardHeader, Chip, ModePill, Note, SCROLL_FADE, StatusPill } from '../../ui/kit.js';
import { runHref, useProjectMap } from '../../ui/projects.js';

export const SPEND_GROUPS = ['project', 'mode', 'lane', 'milestone'] as const;
export type SpendGroup = (typeof SPEND_GROUPS)[number];
const SPEND_LABEL: Record<SpendGroup, string> = {
  project: 'Projects',
  mode: 'Modes',
  lane: 'Lanes',
  milestone: 'Milestones',
};
export const SPEND_KINDS = ['all', 'work', 'sessions'] as const;
export type SpendKind = (typeof SPEND_KINDS)[number];
const KIND_LABEL: Record<SpendKind, string> = { all: 'All', work: 'Worker runs', sessions: 'Controllers and chats' };
/** Rows of the bar table and of each top list. */
const GROUP_ROWS = 12;
const TOP_ROWS = 10;

type Row = UsageBreakdown['groups'][number];
type ProjectMap = ReturnType<typeof useProjectMap>;
type Counters = UsageBreakdown['totals'];

export const spendKey = (group: UsageGroup, kind: SpendKind, since: string, project: string | null, limit: number) =>
  ['usage', 'breakdown', group, kind, since, project, limit] as const;

function useSpend(group: UsageGroup, kind: SpendKind, since: string, project: string | null, limit: number) {
  return useQuery({
    queryKey: spendKey(group, kind, since, project, limit),
    queryFn: () =>
      api.ops.getUsageBreakdown({
        query: { group_by: group, kind, since, limit, ...(project ? { project } : {}) },
      }) as Promise<UsageBreakdown>,
  });
}

const allTokens = (c: Pick<Counters, 'input' | 'output' | 'cache_read' | 'cache_write'>) =>
  c.input + c.output + c.cache_read + c.cache_write;

/** Share as a whole percent, `<1%` for a small non-zero one. */
export function shareLabel(share: number): string {
  if (share <= 0) return '0%';
  if (share < 0.01) return '<1%';
  return `${Math.round(share * 100)}%`;
}

/** Worker runs vs controller and chat sessions of the range, as shares of their sum. */
export function splitParts(b: Pick<UsageBreakdown, 'work' | 'sessions'>): {
  work: number;
  sessions: number;
  total: number;
} {
  const total = b.work.cost_usd + b.sessions.cost_usd;
  return {
    total,
    work: total > 0 ? b.work.cost_usd / total : 0,
    sessions: total > 0 ? b.sessions.cost_usd / total : 0,
  };
}

/** Where a group's name links to: the project, the lane on the board, the milestone's tasks, the task, the run. */
export function groupHref(group: UsageGroup, row: Pick<Row, 'key' | 'label' | 'context'>, projects: ProjectMap) {
  if (row.key === null) return null;
  if (group === 'project') {
    const p = projects.get(row.key);
    if (!p) return null;
    return p.internal ? '/controller' : `/projects/${encodeURIComponent(p.slug)}`;
  }
  const pid = row.context?.project_id;
  const p = pid ? projects.get(pid) : undefined;
  if (!p) return null;
  const base = `/projects/${encodeURIComponent(p.slug)}`;
  switch (group) {
    case 'lane':
      return `${base}/board?view=lanes&lane=${encodeURIComponent(row.label)}`;
    case 'milestone':
      return `${base}/board?milestone=${encodeURIComponent(row.key)}`;
    case 'task':
      return `${base}/board?task=${encodeURIComponent(row.label)}`;
    case 'run':
      return runHref(p, row.key);
    default:
      return null;
  }
}

/** Readable name of a group: the project's name, the mode, `(none)` as what it means. */
function groupName(group: SpendGroup, row: Row, projects: ProjectMap): ReactNode {
  if (row.key === null)
    return (
      <span className="text-tx3">
        {group === 'project' ? 'No project' : group === 'mode' ? 'Unknown' : `No ${group}`}
      </span>
    );
  if (group === 'mode') return <ModePill mode={row.key} />;
  if (group === 'project') {
    const p = projects.get(row.key);
    return p ? (p.internal ? 'Global controller' : p.name) : row.label;
  }
  return <span className="font-mono text-[12px]">{row.label}</span>;
}

export function SpendSection({ since, project }: { since: string; project: string | null }) {
  const [params, setParams] = useSearchParams();
  const group = (SPEND_GROUPS as readonly string[]).includes(params.get('spend') ?? '')
    ? (params.get('spend') as SpendGroup)
    : 'project';
  const kind = (SPEND_KINDS as readonly string[]).includes(params.get('kind') ?? '')
    ? (params.get('kind') as SpendKind)
    : 'all';
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v === null) next.delete(k);
    else next.set(k, v);
    setParams(next, { replace: true });
  };
  return (
    <>
      <SpendCard
        group={group}
        kind={kind}
        since={since}
        project={project}
        onGroup={(g) => set('spend', g === 'project' ? null : g)}
        onKind={(k) => set('kind', k === 'all' ? null : k)}
      />
      <div className="grid min-w-0 items-start gap-3 min-[1100px]:grid-cols-2">
        <TopTasks since={since} project={project} />
        <TopRuns since={since} project={project} />
      </div>
    </>
  );
}

function SpendCard({
  group,
  kind,
  since,
  project,
  onGroup,
  onKind,
}: {
  group: SpendGroup;
  kind: SpendKind;
  since: string;
  project: string | null;
  onGroup: (g: SpendGroup) => void;
  onKind: (k: SpendKind) => void;
}) {
  const q = useSpend(group, kind, since, project, GROUP_ROWS);
  const projects = useProjectMap();
  const b = q.data;
  const max = b ? Math.max(0, ...b.groups.map((g) => g.cost_usd), b.rest?.cost_usd ?? 0) : 0;
  return (
    <Card>
      <CardHeader title="Where the money goes" right={<span className="text-tx3">cost spent in the range</span>} wrap />
      {b ? <Split b={b} /> : null}
      <div
        className={`flex min-w-0 items-center gap-1.5 overflow-x-auto px-4 pt-3 ${SCROLL_FADE}`}
        aria-label="Group by"
      >
        {SPEND_GROUPS.map((g) => (
          <Chip key={g} active={group === g} onClick={() => onGroup(g)}>
            {SPEND_LABEL[g]}
          </Chip>
        ))}
        <span className="mx-1 h-4 w-px shrink-0 bg-bd" aria-hidden="true" />
        {SPEND_KINDS.map((k) => (
          <Chip key={k} active={kind === k} onClick={() => onKind(k)}>
            {KIND_LABEL[k]}
          </Chip>
        ))}
      </div>
      {q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !b ? (
        <Note>Loading…</Note>
      ) : b.groups.length === 0 ? (
        <Note>No usage in this range.</Note>
      ) : (
        <div className="overflow-x-auto px-1 pb-2">
          <table
            className="w-full min-w-0 table-fixed border-collapse text-[13px]"
            aria-label={`Cost by ${group}, ${KIND_LABEL[kind].toLowerCase()}`}
            data-testid="usage-spend"
          >
            <thead>
              <tr className="border-b border-bd">
                <th className={`${TH} w-[34%] max-md:w-[46%]`}>{SPEND_LABEL[group].slice(0, -1)}</th>
                <th className={`${TH} w-auto max-md:hidden`}>
                  <span className="sr-only">Share of the cost</span>
                </th>
                <th className={`${TH} w-[56px] text-right`}>Runs</th>
                <th className={`${TH} w-[76px] text-right max-md:hidden`}>Tokens</th>
                <th className={`${TH} w-[80px] text-right`}>Cost</th>
                <th className={`${TH} w-[52px] text-right`}>Share</th>
              </tr>
            </thead>
            <tbody>
              {b.groups.map((g) => {
                const href = groupHref(group, g, projects);
                const name = groupName(group, g, projects);
                return (
                  <tr key={g.key ?? '(none)'} className="border-b border-bd last:border-b-0" data-spend-group="">
                    <td className={`${TD} min-w-0`}>
                      <div className="flex min-w-0 items-center gap-1.5 truncate" title={g.label}>
                        {href ? (
                          <Link to={href} className="min-w-0 truncate hover:underline">
                            {name}
                          </Link>
                        ) : (
                          <span className="min-w-0 truncate">{name}</span>
                        )}
                      </div>
                    </td>
                    <td className={`${TD} max-md:hidden`}>
                      <Bar value={g.cost_usd} max={max} />
                    </td>
                    <td className={`${TD} ${NUM}`}>{g.runs}</td>
                    <td className={`${TD} ${NUM} max-md:hidden`}>{tokens(allTokens(g))}</td>
                    <td className={`${TD} ${NUM}`}>{usd(g.cost_usd)}</td>
                    <td className={`${TD} ${NUM} text-tx2`}>{shareLabel(g.share)}</td>
                  </tr>
                );
              })}
              {b.rest ? (
                <tr className="border-b border-bd last:border-b-0">
                  <td className={`${TD} text-tx3`}>
                    {b.rest.groups} more {b.rest.groups === 1 ? 'group' : 'groups'}
                  </td>
                  <td className={`${TD} max-md:hidden`}>
                    <Bar value={b.rest.cost_usd} max={max} muted />
                  </td>
                  <td className={`${TD} ${NUM}`} />
                  <td className={`${TD} ${NUM} max-md:hidden`}>{tokens(allTokens(b.rest))}</td>
                  <td className={`${TD} ${NUM}`}>{usd(b.rest.cost_usd)}</td>
                  <td className={`${TD} ${NUM} text-tx2`}>
                    {shareLabel(b.totals.cost_usd > 0 ? b.rest.cost_usd / b.totals.cost_usd : 0)}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** Worker runs vs controllers and chats: one stacked bar with both amounts named beside it. */
function Split({ b }: { b: UsageBreakdown }) {
  const s = splitParts(b);
  const parts = [
    { key: 'work', label: 'Worker runs', share: s.work, cost: b.work.cost_usd, color: 'var(--blue)' },
    {
      key: 'sessions',
      label: 'Controllers and chats',
      share: s.sessions,
      cost: b.sessions.cost_usd,
      color: 'var(--ac)',
    },
  ] as const;
  return (
    <div className="flex flex-col gap-2 px-4 pt-3" data-testid="usage-split">
      <div
        className="flex h-3 w-full gap-[2px] overflow-hidden rounded-full bg-s2"
        role="img"
        aria-label={`Worker runs ${usd(b.work.cost_usd)} (${shareLabel(s.work)}), controllers and chats ${usd(b.sessions.cost_usd)} (${shareLabel(s.sessions)})`}
      >
        {s.total > 0
          ? parts.map((p) =>
              p.share > 0 ? (
                <span
                  key={p.key}
                  className="h-full"
                  style={{ width: `${p.share * 100}%`, background: p.color, minWidth: 3 }}
                  title={`${p.label}: ${usd(p.cost)}`}
                />
              ) : null,
            )
          : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-tx2">
        {parts.map((p) => (
          <span key={p.key} className="flex items-center gap-1.5 whitespace-nowrap">
            {/* Shape as well as colour: the sessions swatch is hollow. */}
            <span
              className="size-2.5 shrink-0 rounded-sm"
              style={
                p.key === 'work'
                  ? { background: p.color }
                  : { border: `2px solid ${p.color}`, background: 'transparent' }
              }
              aria-hidden="true"
            />
            {p.label}
            <span className="font-mono text-tx tabular-nums">{usd(p.cost)}</span>
            <span className="text-tx3">{shareLabel(p.share)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function Bar({ value, max, muted = false }: { value: number; max: number; muted?: boolean }) {
  const w = max > 0 ? Math.max(value > 0 ? 1.5 : 0, (value / max) * 100) : 0;
  return (
    <div className="h-2 w-full" aria-hidden="true">
      <div
        className="h-full rounded-r-[4px]"
        style={{ width: `${w}%`, background: muted ? 'var(--tx3)' : 'var(--blue)', opacity: muted ? 0.5 : 1 }}
      />
    </div>
  );
}

/** The tasks the range's cost went to, a run on several tasks split equally among them. */
function TopTasks({ since, project }: { since: string; project: string | null }) {
  const q = useSpend('task', 'work', since, project, TOP_ROWS + 1);
  const projects = useProjectMap();
  const rows = (q.data?.groups ?? []).filter((g) => g.key !== null).slice(0, TOP_ROWS);
  return (
    <Card>
      <CardHeader
        title="Most expensive tasks"
        right={<span className="text-tx3">worker runs in the range</span>}
        wrap
      />
      {q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : rows.length === 0 ? (
        <Note>No task usage in this range.</Note>
      ) : (
        <ul className="divide-y divide-bd" data-testid="usage-top-tasks">
          {rows.map((g) => {
            const href = groupHref('task', g, projects);
            const p = g.context?.project_id ? projects.get(g.context.project_id) : undefined;
            return (
              <li key={g.key} className="flex min-h-11 items-center justify-between gap-3 px-4 py-2 text-[13px]">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 font-mono text-[12px] text-tx2">{g.label}</span>
                    {href ? (
                      <Link to={href} className="min-w-0 truncate hover:underline">
                        {g.context?.title ?? g.label}
                      </Link>
                    ) : (
                      <span className="min-w-0 truncate">{g.context?.title ?? g.label}</span>
                    )}
                  </span>
                  <span className="truncate text-[12px] text-tx3">
                    {[p && !project ? p.name : null, `${g.runs} ${g.runs === 1 ? 'run' : 'runs'}`]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-3 font-mono text-[12px] tabular-nums">
                  <span className="w-[52px] text-right text-tx2 max-md:hidden">{tokens(allTokens(g))}</span>
                  <span className="w-[64px] text-right">{usd(g.cost_usd)}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/** The runs the range's cost went to, with their task, lane and account. */
function TopRuns({ since, project }: { since: string; project: string | null }) {
  const q = useSpend('run', 'all', since, project, TOP_ROWS + 1);
  const projects = useProjectMap();
  const rows = (q.data?.groups ?? []).filter((g) => g.key !== null).slice(0, TOP_ROWS);
  return (
    <Card>
      <CardHeader title="Top runs by cost in the range" right={<span className="text-tx3">sessions too</span>} wrap />
      {q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : rows.length === 0 ? (
        <Note>No runs with usage in this range.</Note>
      ) : (
        <ul className="divide-y divide-bd" data-testid="usage-top-runs">
          {rows.map((g) => {
            const c = g.context;
            const p = c?.project_id ? projects.get(c.project_id) : undefined;
            const href = groupHref('run', g, projects);
            const base = p ? `/projects/${encodeURIComponent(p.slug)}` : null;
            const name = p ? (p.internal ? 'Global controller' : p.name) : 'Deleted run';
            return (
              <li key={g.key} className="flex min-h-11 items-center justify-between gap-3 px-4 py-2 text-[13px]">
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 items-center gap-2">
                    {c?.mode ? <ModePill mode={c.mode} /> : null}
                    {href ? (
                      <Link to={href} className="min-w-0 truncate hover:underline">
                        {name}
                        <span className="ml-1.5 font-mono text-[12px] text-tx3">…{g.key!.slice(-6).toLowerCase()}</span>
                      </Link>
                    ) : (
                      <span className="min-w-0 truncate">{name}</span>
                    )}
                  </span>
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px] text-tx3">
                    {c?.task && base ? (
                      <Link
                        to={`${base}/board?task=${encodeURIComponent(c.task.key)}`}
                        className="font-mono hover:underline"
                      >
                        {c.task.key}
                        {c.tasks && c.tasks > 1 ? ` +${c.tasks - 1}` : ''}
                      </Link>
                    ) : null}
                    {c?.lane && base ? (
                      <Link
                        to={`${base}/board?view=lanes&lane=${encodeURIComponent(c.lane.key)}`}
                        className="hover:underline"
                      >
                        lane {c.lane.key}
                      </Link>
                    ) : null}
                    {c?.account ? (
                      <Link to="/integrations/ai" className="hover:underline">
                        {c.account.name}
                      </Link>
                    ) : null}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-3 font-mono text-[12px] tabular-nums">
                  <span className="w-[52px] text-right text-tx2 max-md:hidden">{tokens(allTokens(g))}</span>
                  <span className="w-[64px] text-right">{usd(g.cost_usd)}</span>
                  {c?.status ? (
                    <span className="w-[84px] max-md:hidden">
                      <StatusPill status={c.status} />
                    </span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

const TH = 'px-3 py-2 text-left text-[12px] font-medium text-tx3';
const TD = 'px-3 py-2 align-middle';
const NUM = 'text-right font-mono tabular-nums';
