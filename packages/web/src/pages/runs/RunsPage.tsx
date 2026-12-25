/**
 * Runs list of a project (task 66, DESIGN `ProjectTabs` · Runs): read-only, newest first, status-group and mode
 * filters in the URL, cursor paging ("Load more"). Desktop: a table (status, mode, run, node, account, model,
 * started, duration, tokens, cost); below 1024 px: cards. Live through the `runs` event domain.
 */
import { CycleMetricsCard, cycleStatsKey } from './CycleMetrics.js';
import { FailuresCard } from './Failures.js';
import { FlakyTestsCard, flakyKey } from './FlakyTests.js';
import { ModelScorecardCard, scorecardKey } from './ModelScorecard.js';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import type { Account, LaneView, Node, Project, Run } from '@vibem/shared';
import { ChevronDown, ChevronRight, Play, SlidersHorizontal } from 'lucide-react';
import { useLayoutEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime, plural, tokens, usd } from '../../ui/format.js';
import { ROW, RowLink, rowProps } from '../../ui/rowlink.js';
import { DEFAULT_SORT, SortBar, SortTh, statusRank, useTableSort, type Sort, type SortColumns } from '../../ui/sort.js';
import { HeldItems, useLiveList } from '../../ui/liveList.js';
import {
  Card,
  EmptyState,
  ErrorLine,
  Pill,
  RunPlacePills,
  RunStatusPill,
  StatusPill,
  QueryLoadError,
} from '../../ui/kit.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { ACCOUNTS_KEYS } from '../AccountsPage.js';
import { ProjectBlockerButton, useProjectBlocker } from '../ProjectBlocker.js';
import { useSecretNeeds } from '../ProjectSecretNeeds.js';
import { useBoardTasks } from '../board/BoardPage.js';
import { Button, Segmented } from '../controls.js';
import { FailedStep } from './RunLog.js';
import { OomRetryPills } from './OomRetry.js';
import { finishingText } from './RunStop.js';
import { useRunActivity, WaitingChip } from '../../ui/activity.js';
import { useNodeList } from '../NodesPage.js';
import {
  activeTestSessions,
  listModeOptions,
  oomRetries,
  parseRunFilter,
  runDuration,
  peakMemoryText,
  runListQuery,
  runsListKey,
  shortRun,
  STATUS_GROUPS,
  statusGroupLabels,
  type RunFilter,
  type StatusGroup,
  isFailedLike,
  noUsage,
  startFact,
  costText,
  liveTitle,
  runHoverText,
  runListColumns,
  runListParts,
  runTaskRef,
  type RunListColumn,
  type RunListParts,
  LIVE_STATUSES,
} from './model.js';
import { useProjectTaskNames } from './taskNames.js';
import { useSimple } from '../../ui/uiMode.js';
import { refusalText } from '../../ui/runRefusal.js';
import { plainTerm, useKitMode, usePlain } from '../../ui/simple.js';
import { nodeDownText, runNodeDown } from '../../ui/nodeDown.js';
import { useLanesById } from '../board/Lanes.js';
import { AccountDot } from '../../ui/accountColors.js';
import { EntityLink, type EntityRef } from '../../ui/EntityLink.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { PageRefreshError } from '../../ui/PageRefreshError.js';
import { Sheet, SHEET_LABEL, SHEET_ROW, SHEET_ROW_ON } from '../../ui/Sheet.js';

type RunsPageData = { items: Run[]; next_cursor?: string | null };
export type RunsPages = InfiniteData<RunsPageData, string | undefined>;

export function useRunsList(projectId: string, f: RunFilter) {
  return useInfiniteQuery({
    queryKey: runsListKey(projectId, f),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (await api.ops.listRuns({ query: runListQuery(projectId, f, pageParam) as never })) as RunsPageData,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    // Tokens and cost of live runs (VM-2234: transcript entries refetch nothing).
    refetchInterval: (r) =>
      r.state.data?.pages.some((p) => p.items.some((run) => LIVE_STATUSES.has(run.status))) ? 30_000 : false,
  });
}

/** Accounts by id (names for run rows). */
export function useAccountList() {
  return useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    refetchInterval: 60_000,
  });
}

export interface RunNames {
  node: (id: string | null) => string;
  account: (id: string | null) => string;
  /** The account's palette index (task VM-348); null while unknown (no account, loading, deleted). */
  accountColor: (id: string | null) => number | null;
  /** A link to the run's node (VM-2156): null without one; plain text (`exists` false) once it is deleted. */
  nodeLink: (id: string | null) => { to: EntityRef | null; exists: boolean };
  accountLink: (id: string | null) => { to: EntityRef | null; exists: boolean };
  /** The node of an active run when it stopped reporting (VM-683), else null (ended, unplaced, healthy, loading). */
  nodeDown: (run: Pick<Run, 'status' | 'node_id'>) => Node | null;
}

export function useRunNames(): RunNames {
  const nodes = useNodeList();
  const accounts = useAccountList();
  const byId = <T extends { id: string; name: string }>(list: T[] | undefined) =>
    new Map((list ?? []).map((x) => [x.id, x.name]));
  const n = byId<Node>(nodes.data);
  const a = byId<Account>(accounts.data);
  const colors = new Map((accounts.data ?? []).map((x) => [x.id, x.color]));
  const nodeById = new Map((nodes.data ?? []).map((x) => [x.id, x]));
  // While a list loads the name is "…"; an id missing from a loaded list (deleted) shows its tail.
  const name = (map: Map<string, string>, loading: boolean, id: string | null) =>
    id ? (map.get(id) ?? (loading ? '…' : id.slice(-6).toLowerCase())) : '–';
  return {
    node: (id) => name(n, nodes.isPending, id),
    account: (id) => name(a, accounts.isPending, id),
    accountColor: (id) => (id ? (colors.get(id) ?? null) : null),
    // While a list loads the link is assumed (no flicker to plain text); a loaded list without the id = deleted.
    nodeLink: (id) => ({ to: id ? { kind: 'node', id } : null, exists: nodes.isPending || n.has(id ?? '') }),
    accountLink: (id) => ({ to: id ? { kind: 'account', id } : null, exists: accounts.isPending || a.has(id ?? '') }),
    nodeDown: (run) => {
      const node = run.node_id ? nodeById.get(run.node_id) : undefined;
      return node && runNodeDown(run, node) ? node : null;
    },
  };
}

// 44 px on phones (VM-1237, DESIGN §6): a select gets no `hit` area of its own.
const select = 'h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-11';

/**
 * Sortable columns of the runs table (VM-1015): the loaded runs sort in the page; default newest first. Only `shown`
 * columns sort: a `?sort=` by one the interface mode hides falls back to the default (VM-2604).
 */
export function runColumns(
  names: Pick<RunNames, 'node' | 'account'>,
  shown: readonly RunListColumn[] = runListColumns('expert'),
): SortColumns<Run> {
  const all: Record<RunListColumn, SortColumns<Run>[string]> = {
    run: { value: (r) => `${r.mode} ${r.id}` },
    status: { value: (r) => statusRank(r.status) },
    node: { value: (r) => `${names.node(r.node_id)} ${names.account(r.account_id)}` },
    model: { value: (r) => `${r.model} ${r.effort}` },
    time: { value: (r) => r.started_at ?? r.created_at, first: 'desc' },
    tasks: { value: (r) => r.task_ids.length, first: 'desc' },
    duration: {
      value: (r) =>
        r.started_at ? Date.parse(r.ended_at ?? new Date().toISOString()) - Date.parse(r.started_at) : null,
      first: 'desc',
    },
    tokens: { value: (r) => (noUsage(r) ? null : r.usage.input + r.usage.output), first: 'desc' },
    cost: { value: (r) => (r.usage.cost_usd > 0 ? r.usage.cost_usd : null), first: 'desc' },
  };
  return Object.fromEntries(shown.map((k) => [k, all[k]]));
}

/** A run's first task in a cell or card (VM-2200): key and title, as a link to the task, and "+N more". */
type TaskRef = ReturnType<typeof runTaskRef>;

export function RunsPage({ project }: { project: Project }) {
  const [params, setParams] = useLiveSearchParams();
  const filter = parseRunFilter(params);
  const q = useRunsList(project.id, filter);
  const names = useRunNames();
  // Simple mode (VM-2200): no analytics panels, no mode filter (unless a link set one), four columns.
  const mode = useSimple() ? 'simple' : 'expert';
  const parts = runListParts(mode);
  const allColumns = runListColumns(mode);
  const modeFilter = parts.modeFilter || filter.mode !== null;
  const set = (key: string, value: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null || value === '' || value === 'all') next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  };
  // A run starting while the pointer is over the list waits behind "n new" and fades in (VM-691).
  const live = useLiveList(
    q.data?.pages.flatMap((p) => p.items),
    (r) => r.id,
    `${filter.group}|${filter.mode ?? ''}`,
  );
  const table = useTableSort(runColumns(names, allColumns));
  const runs = table.sorted(live.items);
  const sortProps = { sort: table.sort, onSort: table.toggle };
  const fit = useTableFit(`${q.dataUpdatedAt}|${live.held}|${mode}`);
  const cardSort = cardSortKeys(table.sort).map((k) => ({ k, label: RUN_TH[k].label }));
  const columns = fit.narrow ? narrowColumns(allColumns, table.sort.key) : allColumns;
  const retries = oomRetries(runs);
  const base = `/projects/${encodeURIComponent(project.slug)}/runs`;
  const filtered = filter.group !== 'all' || filter.mode !== null;
  // Parallel test sessions (task VM-333) read as one group above the list.
  const tests = activeTestSessions(runs);
  // Lane runs carry their lane's badge beside the mode (DESIGN §4 `LaneBadge`, VM-393).
  const lanes = useLanesById(
    project.id,
    runs.some((r) => r.lane_id),
  );
  const laneOf = (r: Run) => (parts.lane && r.lane_id ? lanes.get(r.lane_id) : undefined);
  const taskNames = useProjectTaskNames(
    project.id,
    runs.some((r) => r.task_ids.length > 0),
  );
  const taskOf = (r: Run) => runTaskRef(r, taskNames);
  const phone = useMediaQuery(PHONE_QUERY);
  const [sheet, setSheet] = useState(false);
  const countText = q.data
    ? `${runs.length}${q.hasNextPage ? '+' : ''} run${runs.length === 1 && !q.hasNextPage ? '' : 's'}`
    : '';
  // No run yet (VM-2742): nothing to filter, count or measure; the message and its button are the page.
  const blank = q.data !== undefined && runs.length === 0 && live.held === 0 && !filtered;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {phone && !blank ? (
        <RunsPhoneBar
          group={filter.group}
          mode={filter.mode}
          set={set}
          onFilters={() => setSheet(true)}
          filters={modeFilter}
        />
      ) : null}
      {phone && sheet ? (
        <Sheet
          title="Filters"
          label="Run filters"
          aside={<span className="font-mono text-tx3">{countText}</span>}
          onClose={() => setSheet(false)}
        >
          <p className={SHEET_LABEL}>Status</p>
          {STATUS_GROUPS.map((g) => (
            <button
              key={g.key}
              type="button"
              aria-pressed={filter.group === g.key}
              onClick={() => set('status', g.key)}
              className={`${SHEET_ROW} ${filter.group === g.key ? SHEET_ROW_ON : ''}`}
            >
              {statusGroupLabels(mode)[g.key]}
            </button>
          ))}
          {modeFilter ? <p className={SHEET_LABEL}>Mode</p> : null}
          {(modeFilter ? [null, ...listModeOptions(filter.mode)] : []).map((m) => (
            <button
              key={m ?? 'all'}
              type="button"
              aria-pressed={filter.mode === m}
              onClick={() => set('mode', m)}
              className={`${SHEET_ROW} ${filter.mode === m ? SHEET_ROW_ON : ''}`}
            >
              {m ? plainTerm(m, mode) : 'All modes'}
            </button>
          ))}
        </Sheet>
      ) : null}
      {blank ? null : (
        <div className="flex flex-wrap items-center gap-2 max-md:hidden">
          <div className="max-w-full overflow-x-auto max-md:w-full">
            <Segmented<StatusGroup>
              fill
              label="Status"
              value={filter.group}
              options={STATUS_GROUPS.map((s) => s.key)}
              labels={statusGroupLabels(mode)}
              onChange={(v) => set('status', v)}
            />
          </div>
          {modeFilter ? (
            <select
              aria-label="Mode"
              value={filter.mode ?? ''}
              onChange={(e) => set('mode', e.target.value)}
              className={select}
            >
              <option value="">All modes</option>
              {listModeOptions(filter.mode).map((m) => (
                <option key={m} value={m}>
                  {plainTerm(m, mode)}
                </option>
              ))}
            </select>
          ) : null}
          <span className="ml-auto font-mono text-[12px] text-tx3">{countText}</span>
        </div>
      )}

      {tests > 1 && !(filter.group === 'active' && filter.mode === 'test') ? (
        <p className="mb-3 text-[13px] text-tx2" data-testid="test-sessions">
          {tests} test sessions are verifying the review queue in parallel.{' '}
          <Link to={`${base}?status=active&mode=test`} className="text-blue hover:underline">
            Show them
          </Link>
        </p>
      ) : null}

      {/* Once for the list and the cards below it (VM-2910). */}
      <PageRefreshError
        keys={[['runs', 'list', project.id], cycleStatsKey(project.id), scorecardKey(project.id), flakyKey(project.id)]}
      />
      {q.error && !q.data ? (
        <QueryLoadError what="the runs" q={q} />
      ) : q.isPending ? (
        <Skeleton cards={[6]} />
      ) : blank ? (
        <NoRunsYet project={project} />
      ) : runs.length === 0 && live.held === 0 ? (
        <EmptyState title="No runs match">Try another status or mode.</EmptyState>
      ) : (
        <div className="relative flex min-w-0 flex-col gap-3" {...live.hoverProps}>
          <HeldItems count={live.held} onShow={live.release} noun={live.held === 1 ? 'new run' : 'new runs'} />
          <Card className="max-lg:hidden">
            <div ref={fit.ref} className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead className="text-[12px] text-tx3">
                  <tr className="border-b border-bd">
                    {columns.map((k) => (
                      <SortTh key={k} {...RUN_TH[k]} k={k} {...sortProps} />
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-bd">
                  {runs.map((r) => (
                    <RunRow
                      key={r.id}
                      run={r}
                      href={`${base}/${r.id}`}
                      names={names}
                      retry={retries.get(r.id)}
                      lane={laneOf(r)}
                      fresh={live.fresh(r.id)}
                      columns={columns}
                      parts={parts}
                      task={taskOf(r)}
                      slug={project.slug}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          {cardSort.length ? <SortBar className="px-1 lg:hidden" fields={cardSort} {...sortProps} /> : null}
          <ul className="flex flex-col gap-2 lg:hidden">
            {runs.map((r) => (
              <RunCard
                key={r.id}
                run={r}
                href={`${base}/${r.id}`}
                names={names}
                retry={retries.get(r.id)}
                lane={laneOf(r)}
                fresh={live.fresh(r.id)}
                parts={parts}
                task={taskOf(r)}
                slug={project.slug}
              />
            ))}
          </ul>
          {q.hasNextPage ? (
            <div className="flex justify-center">
              <Button onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
                {q.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          ) : null}
        </div>
      )}
      {/* Work cycle, models, flaky tests (VM-1649) and failures (VM-2828) stand below the list at every width (VM-2757): the runs come
          first. A workshop has no work cycle. */}
      {project.kind === 'workshop' || blank ? null : (
        <div className="flex min-w-0 flex-col gap-3 empty:hidden">
          {parts.cycle ? <CycleMetricsCard projectId={project.id} /> : null}
          {parts.models ? <ModelScorecardCard projectId={project.id} /> : null}
          {parts.flaky ? <FlakyTestsCard projectId={project.id} /> : null}
          {parts.failures ? <FailuresCard project={project} /> : null}
        </div>
      )}
    </div>
  );
}

/**
 * A project without runs (VM-2742): Run now, or — while nothing can start (VM-416) — the first thing it needs. The
 * desktop header has its own orange Run now, so this one is grey there; a phone has it in the menu only.
 */
function NoRunsYet({ project }: { project: Project }) {
  const mode = useKitMode();
  const workshop = project.kind === 'workshop';
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  const navigate = useNavigate();
  const client = useQueryClient();
  const phone = useMediaQuery(PHONE_QUERY);
  const tasks = useBoardTasks(project.id);
  const openTasks = tasks.data
    ? tasks.data.filter((t) => t.status !== 'done' && t.status !== 'cancelled').length
    : null;
  const blocker = useProjectBlocker(openTasks, !workshop && project.status === 'active');
  const held = useSecretNeeds(project.id, !workshop).data?.hold ?? null;
  const run = useMutation({
    mutationFn: () => api.ops.startRun({ params: { id: project.id }, body: {} }),
    onSuccess: (r) => {
      void client.invalidateQueries({ queryKey: ['runs'] });
      void navigate(`${base}/runs/${r.id}`);
    },
  });
  if (workshop) {
    // A workshop has no scheduler and no Run now (DESIGN §5 Workshop: chat + runbooks, VM-394).
    return (
      <EmptyState
        title="No runs yet"
        action={
          <Button kind="primary" onClick={() => void navigate(`${base}/chats`)}>
            Open the chat
          </Button>
        }
      >
        Chat sessions and runbook runs of this workshop appear here.
      </EmptyState>
    );
  }
  // Paused stops only automatic starts (VM-939); a finished, archived or deleted project starts nothing.
  const startable = project.status === 'active' || project.status === 'paused';
  return (
    <EmptyState
      title="No runs yet"
      action={
        blocker ? (
          <ProjectBlockerButton project={project} blocker={blocker} />
        ) : startable ? (
          <Button
            kind={phone ? 'primary' : 'secondary'}
            disabled={run.isPending || held !== null}
            {...(held ? { title: held } : {})}
            onClick={() => run.mutate()}
          >
            <Play size={14} aria-hidden="true" /> {run.isPending ? 'Starting…' : 'Run now'}
          </Button>
        ) : null
      }
    >
      {blocker
        ? `Nothing can start yet: ${blocker.reason}`
        : startable
          ? 'Runs appear here when the scheduler or “Run now” starts one for this project.'
          : 'This project has had no runs.'}
      {run.error ? (
        <ErrorLine className="mt-2 text-[13px]">{refusalText(errorMessage(run.error), mode)}</ErrorLine>
      ) : null}
    </EmptyState>
  );
}

/** Model, Tasks and Tokens leave the table before it gets wider than its card (VM-2757); the run page has them. */
const WIDE_ONLY: ReadonlySet<RunListColumn> = new Set(['model', 'tasks', 'tokens']);

/**
 * The sort fields over the cards (VM-3033): the one they are sorted by, and Started as the way back to newest first. The
 * cards have no header, so nothing else says it; newest first (no `?sort=`) needs no words.
 */
export function cardSortKeys(sort: Sort): RunListColumn[] {
  if (sort.key === DEFAULT_SORT.key) return sort.dir === DEFAULT_SORT.dir ? [] : ['time'];
  return [sort.key as RunListColumn, 'time'];
}

/** The columns of a table too narrow for all: the one it is sorted by stays, its header says so (VM-2987). */
export const narrowColumns = (all: readonly RunListColumn[], sortedBy: string): RunListColumn[] =>
  all.filter((c) => !WIDE_ONLY.has(c) || c === sortedBy);

/** Room beyond the need before the columns come back: a page scrollbar that comes and goes must not toggle them. */
const FIT_SLACK = 20;

/**
 * One look at the table: `need` is the width the full table (all columns) last asked for when it did not fit. Too wide
 * → narrow; narrow → full again only once the card has that width and some slack.
 */
export function tableFit(
  prev: { narrow: boolean; need: number },
  card: number,
  table: number,
): { narrow: boolean; need: number } {
  if (prev.narrow) return card >= prev.need + FIT_SLACK ? { narrow: false, need: 0 } : prev;
  return table > card ? { narrow: true, need: table } : prev;
}

/**
 * Whether the table must leave out the WIDE_ONLY columns. Measured, not a fixed breakpoint: a run's pills (waiting,
 * retried after OOM), long names and large numbers change what the table needs. New data (`version`) is measured
 * afresh; layout effects do it before the browser paints.
 */
function useTableFit(version: unknown): { ref: (el: HTMLDivElement | null) => void; narrow: boolean } {
  const [el, ref] = useState<HTMLDivElement | null>(null);
  const [fit, setFit] = useState({ narrow: false, need: 0 });
  useLayoutEffect(() => setFit({ narrow: false, need: 0 }), [version]);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setFit((f) => (f === fit ? tableFit(f, el.clientWidth, el.scrollWidth) : f));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // The table grows by itself when a chip loads (RunWaiting).
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [el, fit]);
  return { ref, narrow: fit.narrow };
}

/** The header cell of each runs table column (VM-2200: the columns come from `runListColumns(mode)`). */
const RUN_TH: Record<RunListColumn, { className: string; label: string; title?: string; right?: boolean }> = {
  run: { className: 'px-4 py-2 font-normal', label: 'Run' },
  status: { className: 'px-2 py-2 font-normal', label: 'Status' },
  node: { className: 'px-2 py-2 font-normal', label: 'Node · account' },
  model: { className: 'px-2 py-2 font-normal', label: 'Model' },
  time: { className: 'px-2 py-2 font-normal', label: 'Started' },
  tasks: {
    className: 'px-2 py-2 text-right font-normal',
    label: 'Tasks',
    title: 'Tasks the run worked on',
    right: true,
  },
  duration: { className: 'px-2 py-2 text-right font-normal', label: 'Duration', right: true },
  tokens: { className: 'px-2 py-2 text-right font-normal', label: 'Tokens', right: true },
  cost: { className: 'px-4 py-2 text-right font-normal', label: 'Cost', right: true },
};

/**
 * The run's first task as a link to it (VM-2200), with "+N more"; nothing without one. In the table (`wrap`) a long
 * title wraps onto at most two lines instead of widening the Run column past the card (VM-330: Cost stays visible).
 */
function RunTaskLine({
  task,
  slug,
  className = '',
  wrap = false,
}: {
  task: TaskRef;
  slug: string;
  className?: string;
  wrap?: boolean;
}) {
  if (!task) return null;
  return (
    <span className={`flex min-w-0 items-baseline gap-1.5 text-[13px] text-tx ${className}`} data-testid="run-task">
      <EntityLink
        to={{ kind: 'task', project: slug, key: task.key }}
        className={wrap ? 'min-w-0' : 'min-w-0 truncate'}
        title={task.title}
      >
        {/* Clamped inside the link: a clamp on the link itself cuts its 44 px hit area (VM-2708). */}
        <span className={wrap ? 'line-clamp-2 [overflow-wrap:anywhere]' : undefined}>
          <span className="font-mono text-[11px] text-tx3">{task.key}</span> {task.title}
        </span>
      </EntityLink>
      {task.more > 0 ? <span className="shrink-0 text-[11px] text-tx3">{`+${task.more} more`}</span> : null}
    </span>
  );
}

/**
 * What a run is, in grey under its task's title (VM-2757): mode, lane and run id as the link to the run; the first line
 * of a run without a task.
 */
function RunIdLink({
  run,
  href,
  lane,
  title,
  commits = false,
}: {
  run: Run;
  href: string;
  lane: LaneView | undefined;
  title: string;
  /** Adds the commit count ("3c"). */
  commits?: boolean;
}) {
  const plain = usePlain();
  const dot = <span aria-hidden="true">·</span>;
  return (
    <RowLink
      to={href}
      className="flex min-w-0 items-center gap-1 text-[12px] whitespace-nowrap text-tx3 hover:underline"
      title={title}
    >
      <span>{plain(run.mode)}</span>
      {dot}
      {lane ? (
        <>
          <span>{`lane ${lane.key}`}</span>
          {dot}
        </>
      ) : null}
      <span className="font-mono">{shortRun(run.id)}</span>
      {commits && run.commits.length ? (
        <>
          {dot}
          <span className="font-mono text-[11px]">{`${run.commits.length}c`}</span>
        </>
      ) : null}
    </RowLink>
  );
}

/** The status groups beside Filters on phones (VM-1633); a group picked in the sheet joins them while it is on. */
export function phoneStatusGroups(group: StatusGroup): StatusGroup[] {
  const base: StatusGroup[] = ['all', 'active', 'failed'];
  return base.includes(group) ? base : [...base, group];
}

/** Phones (VM-1633, design VM-1598 `06-other-screens`): All · Live · Failed and Filters (status, mode) in one row. */
function RunsPhoneBar({
  group,
  mode,
  set,
  onFilters,
  filters = true,
}: {
  group: StatusGroup;
  mode: string | null;
  set: (key: string, value: string | null) => void;
  onFilters: () => void;
  /** The mode filter is offered (expert mode, or a mode set by a link). */
  filters?: boolean;
}) {
  const options = phoneStatusGroups(group);
  const active = (filters && mode ? 1 : 0) + (options.length > 3 ? 1 : 0);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div className="min-w-0 flex-1">
        <Segmented<StatusGroup>
          fill
          label="Status"
          value={group}
          options={options}
          labels={statusGroupLabels(useKitMode())}
          onChange={(v) => set('status', v)}
        />
      </div>
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={onFilters}
        className={`inline-flex h-11 shrink-0 items-center gap-1.5 rounded-md border bg-s1 px-3 text-[13px] ${
          active ? 'border-ac text-tx' : 'border-bd text-tx2'
        }`}
      >
        <SlidersHorizontal size={16} aria-hidden="true" />
        Filters
        {active ? <span className="font-mono text-[12px] text-tx3">{active}</span> : null}
      </button>
    </div>
  );
}

function RunRow({
  run,
  href,
  names,
  retry,
  lane,
  fresh = false,
  columns = runListColumns('expert'),
  parts = runListParts('expert'),
  task = null,
  slug = '',
}: {
  run: Run;
  href: string;
  names: RunNames;
  retry?: Run | undefined;
  lane?: LaneView | undefined;
  /** Arrived live: fades in (VM-691). */
  fresh?: boolean;
  /** The columns of this interface mode (VM-2200). */
  columns?: readonly RunListColumn[];
  parts?: RunListParts;
  /** The run's first task (VM-2200). */
  task?: TaskRef;
  slug?: string;
}) {
  const [why, setWhy] = useState(false);
  const has = (c: RunListColumn) => columns.includes(c);
  const start = startFact(run);
  // Without the Node · account and Cost columns (simple mode) the run link's tooltip says where it ran and the cost.
  const linkTitle = has('node') ? run.id : runHoverText(run, names.node(run.node_id), names.account(run.account_id));
  return (
    <>
      <tr {...rowProps()} className={`${ROW} ${fresh ? 'vm-fade-in' : ''}`} data-run-id={run.id}>
        <td className="px-4 py-2">
          <RunTaskLine task={task} slug={slug} className="mb-0.5 max-w-[420px]" wrap />
          <RunIdLink run={run} href={href} lane={lane} title={linkTitle} commits={parts.commits} />
        </td>
        <td className="px-2 py-2">
          {/* The waiting chip (VM-242) goes under the status when the table is tight, never over the next column. */}
          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            {/* The status pill and the 'Why it failed' chevron stay on one line (VM-623). */}
            <span className="flex shrink-0 items-center gap-1">
              <RunStatusPill status={run.status} />
              {isFailedLike(run.status) ? (
                <button
                  type="button"
                  data-row-stop=""
                  aria-expanded={why}
                  aria-label={why ? 'Hide why the run failed' : 'Why the run failed'}
                  title={run.reason ?? 'Why the run failed'}
                  onClick={() => setWhy((w) => !w)}
                  className="flex size-6 items-center justify-center rounded-md text-tx3 hover:bg-s3 hover:text-tx"
                >
                  <ChevronDown size={14} className={why ? 'rotate-180' : ''} aria-hidden="true" />
                </button>
              ) : null}
            </span>
            {run.takeover ? <StatusPill status="takeover" /> : null}
            <NodeDownPill node={names.nodeDown(run)} />
            <FinishingPill run={run} />
            <RunPlacePills run={run} />
            <OomRetryPills run={run} retry={retry} />
            <RunWaiting run={run} short />
          </span>
        </td>
        {/* Node over account and model over effort, each cut with a tooltip: every column fits 1280 px (VM-330). */}
        {has('node') ? (
          <td
            className="max-w-[150px] px-2 py-2 text-tx2"
            title={`${names.node(run.node_id)} · ${names.account(run.account_id)}`}
          >
            <span className="block truncate">
              <EntityLink {...names.nodeLink(run.node_id)}>{names.node(run.node_id)}</EntityLink>
            </span>
            <span className="flex min-w-0 items-center gap-1 text-[12px] text-tx3">
              {names.accountColor(run.account_id) !== null ? (
                <AccountDot color={names.accountColor(run.account_id)} />
              ) : null}
              <EntityLink {...names.accountLink(run.account_id)} className="min-w-0 truncate">
                {names.account(run.account_id)}
              </EntityLink>
            </span>
          </td>
        ) : null}
        {has('model') ? (
          <td className="max-w-[170px] px-2 py-2 font-mono text-[12px] text-tx2" title={`${run.model} · ${run.effort}`}>
            <span className="block truncate">{run.model}</span>
            <span className="block truncate text-[11px] text-tx3">{run.effort}</span>
          </td>
        ) : null}
        <td className="px-2 py-2 text-tx2" title={fullTime(run.started_at ?? run.created_at)}>
          {/* "created" and "queued" may stand over the time; the time itself never breaks. */}
          {start.k === 'started' ? null : `${start.k} `}
          <span className="whitespace-nowrap">{ago(start.at)}</span>
        </td>
        {has('tasks') ? (
          <td className="px-2 py-2 text-right font-mono text-[12px] text-tx2" title={taskCountLabel(run)}>
            {run.task_ids.length || '–'}
          </td>
        ) : null}
        <td className="px-2 py-2 text-right font-mono text-[12px] text-tx2" title={peakMemoryText(run) ?? undefined}>
          {runDuration(run) ?? '–'}
        </td>
        {has('tokens') ? (
          <td className="px-2 py-2 text-right font-mono text-[12px] whitespace-nowrap text-tx2">
            {noUsage(run) ? '–' : `${tokens(run.usage.input)} / ${tokens(run.usage.output)}`}
          </td>
        ) : null}
        {has('cost') ? (
          <td className="px-4 py-2 text-right font-mono text-[12px] text-tx2">
            {run.usage.cost_usd > 0 ? usd(run.usage.cost_usd) : '–'}
          </td>
        ) : null}
      </tr>
      {why ? (
        <tr className="border-b border-bd bg-s1">
          <td colSpan={columns.length} className="px-4 py-2.5">
            <div className="flex max-w-[900px] flex-col gap-1.5">
              <FailedStep run={run} href={href} />
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}

/** "node offline" beside the status of a live run whose node stopped reporting (VM-683); the tooltip says since when. */
export function NodeDownPill({ node }: { node: Node | null }) {
  const simple = useKitMode() === 'simple';
  if (!node) return null;
  return (
    <span data-testid="run-node-down" className="inline-flex">
      <Pill tone="red" title={nodeDownText(node, simple ? 'simple' : 'expert')}>
        {plainTerm('node offline', simple ? 'simple' : 'expert')}
      </Pill>
    </span>
  );
}

/** "finishing" beside the status of a run asked to "Finish and stop" (VM-1713); the tooltip says which task and who. */
export function FinishingPill({ run }: { run: Run }) {
  const text = finishingText(run);
  if (!text) return null;
  return (
    <span data-testid="run-finishing-pill" className="inline-flex">
      <Pill tone="yellow" title={text}>
        finishing
      </Pill>
    </span>
  );
}

/** The Started cell: "2 h ago", "queued 3 min ago", or "created 4 min ago" for a run that ended before it started (VM-391). */
function startText(run: Run): string {
  const f = startFact(run);
  return f.k === 'started' ? ago(f.at) : `${f.k} ${ago(f.at)}`;
}

/** "3 tasks" — the tasks a run worked on (task 532: fewer, fuller runs). */
function taskCountLabel(run: Run): string {
  const n = run.task_ids.length;
  return n === 1 ? '1 task' : `${n} tasks`;
}

/** A live run waiting for its wake-up or a background task (task VM-242): "wakes 18:05", the reason as tooltip. */
function RunWaiting({ run, short = false }: { run: Run; short?: boolean }) {
  const activity = useRunActivity(run.id, run.status).data;
  return <WaitingChip activity={activity} short={short} />;
}

function RunCard({
  run,
  href,
  names,
  retry,
  lane,
  fresh = false,
  parts = runListParts('expert'),
  task = null,
  slug = '',
}: {
  run: Run;
  href: string;
  names: RunNames;
  retry?: Run | undefined;
  lane?: LaneView | undefined;
  /** Arrived live: fades in (VM-691). */
  fresh?: boolean;
  /** What this interface mode shows (VM-2200). */
  parts?: RunListParts;
  task?: TaskRef;
  slug?: string;
}) {
  const dur = runDuration(run);
  const idLink = (
    <RunIdLink
      run={run}
      href={href}
      lane={lane}
      title={parts.machineLine ? run.id : runHoverText(run, names.node(run.node_id), names.account(run.account_id))}
    />
  );
  const pills = (
    <>
      <RunStatusPill status={run.status} />
      <NodeDownPill node={names.nodeDown(run)} />
      <FinishingPill run={run} />
      <RunPlacePills run={run} />
      <OomRetryPills run={run} retry={retry} />
      <RunWaiting run={run} />
    </>
  );
  const started = <span className="ml-auto shrink-0 text-[12px] text-tx3">{startText(run)}</span>;
  return (
    <li className={`overflow-hidden rounded-lg border border-bd bg-s1 ${fresh ? 'vm-fade-in' : ''}`}>
      {/* The whole card opens the run (task 534's row pattern), so the node and account inside can be links (VM-2156). */}
      <div {...rowProps()} className={`${ROW} flex flex-col gap-1 px-3 py-2 max-md:py-[13px]`}>
        {task ? (
          <>
            <span className="flex min-w-0 items-baseline gap-2">
              <RunTaskLine task={task} slug={slug} className="flex-1" wrap />
              {started}
            </span>
            <span className="flex flex-wrap items-center gap-2">
              {idLink}
              {pills}
            </span>
          </>
        ) : (
          <span className="flex flex-wrap items-center gap-2">
            {idLink}
            {pills}
            {started}
          </span>
        )}
        {parts.machineLine ? (
          <span className="flex min-w-0 items-center gap-1 font-mono text-[11px] text-tx3">
            <span className="min-w-0 shrink truncate">
              {`${run.model} · `}
              <EntityLink {...names.nodeLink(run.node_id)}>{names.node(run.node_id)}</EntityLink>
              {' ·'}
            </span>
            <RunAccount run={run} names={names} />
          </span>
        ) : null}
        {/* Whole items wrap to the next line, never the words inside one (VM-2081: '1 / task', 'of 3 / GB'). */}
        <span className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-tx3 *:whitespace-nowrap empty:hidden">
          {dur ? <span>{dur}</span> : null}
          {parts.taskCount && run.task_ids.length ? <span>{taskCountLabel(run)}</span> : null}
          {parts.peak && peakMemoryText(run) ? <span>{peakMemoryText(run)}</span> : null}
          {!parts.tokens || noUsage(run) ? null : (
            <span>{`${tokens(run.usage.input)} in · ${tokens(run.usage.output)} out`}</span>
          )}
          {parts.cost && run.usage.cost_usd > 0 ? <span title={liveTitle(run)}>{costText(run)}</span> : null}
          {parts.commits && run.commits.length ? <span>{plural(run.commits.length, 'commit')}</span> : null}
        </span>
      </div>
      {isFailedLike(run.status) ? (
        // Inside the card, its last line (VM-623): a full-width 44 px row, not loose between two cards.
        <details className="group border-t border-bd">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 px-3 text-[12px] text-tx2 select-none [&::-webkit-details-marker]:hidden">
            <ChevronRight size={14} className="shrink-0 text-tx3 group-open:rotate-90" aria-hidden="true" />
            Why it failed
          </summary>
          <div className="flex flex-col gap-1.5 px-3 pb-2.5">
            <FailedStep run={run} href={href} />
          </div>
        </details>
      ) : null}
    </li>
  );
}

/** The run's account with its colour dot (task VM-348); "–" without one. */
export function RunAccount({ run, names }: { run: Pick<Run, 'account_id'>; names: RunNames }) {
  const color = names.accountColor(run.account_id);
  const link = names.accountLink(run.account_id);
  if (color === null) {
    return (
      <EntityLink {...link} className="min-w-0 truncate">
        {names.account(run.account_id)}
      </EntityLink>
    );
  }
  const name = names.account(run.account_id);
  // AccountLabel's layout with the name as the link (VM-2156).
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <AccountDot color={color} />
      <EntityLink {...link} className="min-w-0 truncate" title={name}>
        {name}
      </EntityLink>
    </span>
  );
}
