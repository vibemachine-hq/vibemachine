/**
 * Usage page › where the money goes (task VM-1009, SPEC §17.8.1): the range's cost split between worker runs and
 * controller/chat sessions, grouped by project, model, account, task, mode, lane or milestone as the page's one spending
 * table (VM-2777), and the most expensive runs with links to the run, task, lane and account — all from
 * `GET /usage/breakdown`, which counts the cost spent inside the range (a run's earlier usage is not). Group and kind
 * live in the URL (`by`, `kind`; `spend` in older links).
 */
import { EntityLink, entityHref } from '../../ui/EntityLink.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { UsageBreakdown, UsageGroup } from '@vibem/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { tokens, usd } from '../../ui/format.js';
import { CsvButton, csvName } from '../../ui/csv.js';
import { ModePill, Card, CardHeader, Chip, Note, SCROLL_FADE, StatusPill, QueryLoadError } from '../../ui/kit.js';
import { runHref, useProjectMap } from '../../ui/projects.js';
import { AccountDot } from '../../ui/accountColors.js';
import { useUsageAccounts } from '../../ui/usageAccounts.js';
import { Delta, movingWindow, useComparable, windowQuery, type UsageWindow } from './period.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { useKitMode } from '../../ui/simple.js';

export const SPEND_GROUPS = ['project', 'model', 'account', 'task', 'mode', 'lane', 'milestone'] as const;
export type SpendGroup = (typeof SPEND_GROUPS)[number];
const SPEND_LABEL: Record<SpendGroup, string> = {
  project: 'Projects',
  model: 'Models',
  account: 'Accounts',
  task: 'Tasks',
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

export const spendKey = (group: UsageGroup, kind: SpendKind, win: UsageWindow, project: string | null, limit: number) =>
  ['usage', 'breakdown', group, kind, win.since, win.until, project, limit] as const;

function useSpend(group: UsageGroup, kind: SpendKind, win: UsageWindow, project: string | null, limit: number) {
  const client = useQueryClient();
  return useQuery({
    queryKey: spendKey(group, kind, win, project, limit),
    queryFn: () =>
      api.ops.getUsageBreakdown({
        query: { group_by: group, kind, ...windowQuery(win), limit, ...(project ? { project } : {}) },
      }) as Promise<UsageBreakdown>,
    ...movingWindow<UsageBreakdown>(client, win, group, kind, project, limit),
  });
}

/** Costs in CSV without float noise. */
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** What a section of the page needs to know about the period (VM-1012). */
export interface PeriodProps {
  win: UsageWindow;
  /** The previous period of the same length. */
  prev: UsageWindow;
  /** "the previous 7 days". */
  vs: string;
  /** Days for file names. */
  slug: string;
  project: string | null;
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

/** Where a group's name links to: the project, the account, the lane on the board, the milestone's tasks, the task, the run. */
export function groupHref(group: UsageGroup, row: Pick<Row, 'key' | 'label' | 'context'>, projects: ProjectMap) {
  if (row.key === null) return null;
  if (group === 'project') {
    const p = projects.get(row.key);
    if (!p) return null;
    return p.internal ? '/controller' : `/projects/${encodeURIComponent(p.slug)}`;
  }
  if (group === 'account') return entityHref({ kind: 'account', id: row.key });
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
    return <span className="text-tx3">{group === 'mode' || group === 'model' ? 'Unknown' : `No ${group}`}</span>;
  if (group === 'mode') return <ModePill mode={row.key} />;
  if (group === 'project') {
    const p = projects.get(row.key);
    return p ? (p.internal ? 'Controller' : p.name) : row.label;
  }
  if (group === 'account') return row.label;
  if (group === 'task') return row.context?.title ?? row.label;
  return <span className="font-mono text-[12px]">{row.label}</span>;
}

/**
 * Simple mode (VM-2205) keeps only the most expensive tasks: the page has its own short cost table by project there.
 */
export function SpendSection(props: PeriodProps) {
  const [params, setParams] = useLiveSearchParams();
  const simple = useKitMode() === 'simple';
  const by = params.get('by') ?? params.get('spend') ?? '';
  const group = (SPEND_GROUPS as readonly string[]).includes(by) ? (by as SpendGroup) : 'project';
  const kind = (SPEND_KINDS as readonly string[]).includes(params.get('kind') ?? '')
    ? (params.get('kind') as SpendKind)
    : 'all';
  const set = (k: string, v: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (k === 'by') next.delete('spend');
        if (v === null) next.delete(k);
        else next.set(k, v);
        return next;
      },
      { replace: true },
    );
  };
  if (simple) return <TopTasks {...props} />;
  return (
    <>
      <SpendCard
        {...props}
        group={group}
        kind={kind}
        onGroup={(g) => set('by', g === 'project' ? null : g)}
        onKind={(k) => set('kind', k === 'all' ? null : k)}
      />
      <TopRuns {...props} />
    </>
  );
}

function SpendCard({
  group,
  kind,
  win,
  prev,
  vs,
  slug,
  project,
  onGroup,
  onKind,
}: PeriodProps & {
  group: SpendGroup;
  kind: SpendKind;
  onGroup: (g: SpendGroup) => void;
  onKind: (k: SpendKind) => void;
}) {
  const q = useSpend(group, kind, win, project, GROUP_ROWS);
  // The previous period's groups (all of them, to compare each shown one) and split (VM-1012).
  const p = useSpend(group, kind, prev, project, 500);
  const projects = useProjectMap();
  const accounts = useUsageAccounts().data ?? [];
  const comparable = useComparable();
  const b = q.data;
  const prevCost = p.data ? new Map(p.data.groups.map((g) => [g.key ?? '', g.cost_usd])) : null;
  const max = b ? Math.max(0, ...b.groups.map((g) => g.cost_usd), b.rest?.cost_usd ?? 0) : 0;
  // The CSV has every group, not only the shown ones.
  const all = useSpend(group, kind, win, project, 500);
  return (
    <Card>
      <CardHeader
        title="Where the money goes"
        right={
          <>
            <span className="text-tx3 max-md:hidden">cost spent in the range</span>
            <CsvButton
              what={`the cost by ${group}`}
              name={csvName('usage', 'spend', group, kind, slug)}
              rows={
                all.data
                  ? () => [
                      [group, 'id', 'runs', 'tokens', 'cost_usd', 'share', 'previous_cost_usd'],
                      ...all.data.groups.map((g) => [
                        g.context?.title ? `${g.label} ${g.context.title}` : g.label,
                        g.key,
                        g.runs,
                        allTokens(g),
                        r6(g.cost_usd),
                        Math.round(g.share * 10000) / 10000,
                        prevCost ? r6(prevCost.get(g.key ?? '') ?? 0) : null,
                      ]),
                    ]
                  : null
              }
            />
          </>
        }
        wrap
      />
      {b ? <Split b={b} prev={p.data} vs={vs} /> : null}
      {/* One row on a desktop; phones scroll each group of chips in a row of its own. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-1.5 px-4 pt-3">
        <div className={`flex min-w-0 items-center gap-1.5 overflow-x-auto ${SCROLL_FADE}`} aria-label="Group by">
          {SPEND_GROUPS.map((g) => (
            <Chip key={g} active={group === g} onClick={() => onGroup(g)}>
              {SPEND_LABEL[g]}
            </Chip>
          ))}
        </div>
        <div className={`flex min-w-0 items-center gap-1.5 overflow-x-auto ${SCROLL_FADE}`} aria-label="Count">
          {SPEND_KINDS.map((k) => (
            <Chip key={k} active={kind === k} onClick={() => onKind(k)}>
              {KIND_LABEL[k]}
            </Chip>
          ))}
        </div>
      </div>
      {q.error && !q.data ? (
        <QueryLoadError what="the spending" q={q} />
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
                <th className={`${TH} w-[34%] ${comparable ? 'max-md:w-[46%]' : 'max-md:w-auto'}`}>
                  {SPEND_LABEL[group].slice(0, -1)}
                </th>
                <th className={`${TH} w-auto max-md:hidden`}>
                  <span className="sr-only">Share of the cost</span>
                </th>
                <th className={`${TH} w-[56px] text-right max-md:hidden`}>Runs</th>
                <th className={`${TH} w-[76px] text-right max-md:hidden`}>Tokens</th>
                <th className={`${TH} w-[80px] text-right`}>Cost</th>
                <th className={`${TH} w-[52px] text-right`}>Share</th>
                {comparable ? (
                  <th className={`${TH} w-[68px] text-right`} title={`Cost vs ${vs}`}>
                    Change
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {b.groups.map((g) => {
                const href = groupHref(group, g, projects);
                const name = groupName(group, g, projects);
                const task = group === 'task' && g.key !== null;
                const pid = g.context?.project_id;
                const of = task && !project && pid ? projects.get(pid)?.name : null;
                const color = group === 'account' ? accounts.find((a) => a.id === g.key)?.color : undefined;
                return (
                  <tr key={g.key ?? '(none)'} className="border-b border-bd last:border-b-0" data-spend-group="">
                    <td className={`${TD} min-w-0`}>
                      <div
                        className="flex min-w-0 items-center gap-1.5 max-md:flex-wrap max-md:gap-y-0"
                        title={task ? `${g.label} ${g.context?.title ?? ''}`.trim() : g.label}
                      >
                        {color !== undefined ? <AccountDot color={color} /> : null}
                        {task ? <span className="shrink-0 font-mono text-[12px] text-tx2">{g.label}</span> : null}
                        {href ? (
                          <Link to={href} className={`min-w-0 hover:underline ${NAME}`}>
                            {name}
                          </Link>
                        ) : (
                          <span className={`min-w-0 ${NAME}`}>{name}</span>
                        )}
                      </div>
                      {of ? <div className="truncate text-[12px] text-tx3">{of}</div> : null}
                    </td>
                    <td className={`${TD} max-md:hidden`}>
                      <Bar value={g.cost_usd} max={max} />
                    </td>
                    <td className={`${TD} ${NUM} max-md:hidden`}>{g.runs}</td>
                    <td className={`${TD} ${NUM} max-md:hidden`}>{tokens(allTokens(g))}</td>
                    <td className={`${TD} ${NUM}`}>{usd(g.cost_usd)}</td>
                    <td className={`${TD} ${NUM} text-tx2`}>{shareLabel(g.share)}</td>
                    {comparable ? (
                      <td className={`${TD} ${NUM}`}>
                        <Delta
                          cur={g.cost_usd}
                          prev={prevCost ? (prevCost.get(g.key ?? '') ?? 0) : null}
                          format={usd}
                          good="down"
                          vs={vs}
                        />
                      </td>
                    ) : null}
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
                  <td className={`${TD} ${NUM} max-md:hidden`} />
                  <td className={`${TD} ${NUM} max-md:hidden`}>{tokens(allTokens(b.rest))}</td>
                  <td className={`${TD} ${NUM}`}>{usd(b.rest.cost_usd)}</td>
                  <td className={`${TD} ${NUM} text-tx2`}>
                    {shareLabel(b.totals.cost_usd > 0 ? b.rest.cost_usd / b.totals.cost_usd : 0)}
                  </td>
                  {comparable ? <td className={`${TD} ${NUM}`} /> : null}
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
function Split({ b, prev, vs }: { b: UsageBreakdown; prev: UsageBreakdown | undefined; vs: string }) {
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
  const before = { work: prev?.work.cost_usd, sessions: prev?.sessions.cost_usd };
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
            <Delta cur={p.cost} prev={before[p.key]} format={usd} good="down" vs={vs} />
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

/** Simple mode: the tasks the range's cost went to, a run on several tasks split equally among them. */
function TopTasks({ win, project }: PeriodProps) {
  const q = useSpend('task', 'work', win, project, TOP_ROWS + 1);
  const projects = useProjectMap();
  const rows = (q.data?.groups ?? []).filter((g) => g.key !== null).slice(0, TOP_ROWS);
  return (
    <Card>
      <CardHeader
        title="Most expensive tasks"
        right={<span className="text-tx3 max-md:hidden">worker runs in the range</span>}
        wrap
      />
      {q.error && !q.data ? (
        <QueryLoadError what="the most expensive tasks" q={q} />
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
function TopRuns({ win, slug, project }: PeriodProps) {
  const q = useSpend('run', 'all', win, project, TOP_ROWS + 1);
  const projects = useProjectMap();
  const rows = (q.data?.groups ?? []).filter((g) => g.key !== null).slice(0, TOP_ROWS);
  return (
    <Card>
      <CardHeader
        title="Most expensive runs"
        right={
          <>
            <span className="text-tx3 max-md:hidden">cost spent in the range, sessions too</span>
            <CsvButton
              what="the most expensive runs"
              name={csvName('usage', 'most-expensive-runs', slug)}
              rows={
                q.data
                  ? () => [
                      ['run_id', 'project', 'mode', 'status', 'task', 'lane', 'account', 'tokens', 'cost_usd'],
                      ...rows.map((g) => {
                        const c = g.context;
                        const p = c?.project_id ? projects.get(c.project_id) : undefined;
                        return [
                          g.key,
                          p ? (p.internal ? 'Controller' : p.name) : null,
                          c?.mode ?? null,
                          c?.status ?? null,
                          c?.task?.key ?? null,
                          c?.lane?.key ?? null,
                          c?.account?.name ?? null,
                          allTokens(g),
                          r6(g.cost_usd),
                        ];
                      }),
                    ]
                  : null
              }
            />
          </>
        }
        wrap
      />
      {q.error && !q.data ? (
        <QueryLoadError what="the most expensive runs" q={q} />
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
            const name = p ? (p.internal ? 'Controller' : p.name) : 'Deleted run';
            return (
              <li
                key={g.key}
                className="flex min-h-11 items-center justify-between gap-3 px-4 py-2 text-[13px] max-md:py-0"
              >
                {/* Phones: each line is 44 px tall, so the run link and the task, lane and account links under it keep
                    their whole hit areas instead of covering each other (VM-1872). */}
                <span className="flex min-w-0 flex-1 flex-col gap-0.5 max-md:gap-0 min-[1100px]:flex-row min-[1100px]:items-center min-[1100px]:gap-3">
                  <span className="flex min-w-0 items-center gap-2 max-md:min-h-11 min-[1100px]:w-[45%] min-[1100px]:shrink-0">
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
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px] text-tx3 max-md:min-h-11 max-md:gap-x-4">
                    {c?.task && base ? (
                      <EntityLink
                        to={p && !p.internal ? { kind: 'task', project: p.slug, key: c.task.key } : null}
                        className={`font-mono ${META_LINK}`}
                      >
                        {c.task.key}
                        {c.tasks && c.tasks > 1 ? ` +${c.tasks - 1}` : ''}
                      </EntityLink>
                    ) : null}
                    {c?.lane && base ? (
                      <Link
                        to={`${base}/board?view=lanes&lane=${encodeURIComponent(c.lane.key)}`}
                        className={META_LINK}
                      >
                        lane {c.lane.key}
                      </Link>
                    ) : null}
                    {c?.account ? (
                      <EntityLink to={{ kind: 'account', id: c.account.id }} className={META_LINK}>
                        {c.account.name}
                      </EntityLink>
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

const TH = 'px-3 py-2 text-[12px] font-medium text-tx3';
// Phones: 44 px rows, so each row's link keeps its whole VM-367 hit area (VM-1872).
const TD = 'px-3 py-2 align-middle max-md:py-3.5';
const NUM = 'text-right font-mono tabular-nums';
/** A name: one line with a hover title on desktop, wrapped whole on phones (no hover, VM-2063). */
const NAME = 'truncate max-md:whitespace-normal max-md:[overflow-wrap:anywhere]';
/** The task, lane and account links under a top run: a whole 44 px line each on phones, also once the line wraps. */
const META_LINK = 'hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center';
