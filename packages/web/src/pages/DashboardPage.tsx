/**
 * Dashboard (task 61, DESIGN §5 `Main` / `DashPhone`): KPI row (runs/slots, open questions, tasks done today, tokens
 * today); left column live run cards and the activity feed; right column "Needs you" (top 3 inbox), node meters and
 * accounts (5 h window); between them the status strip of open health causes (VM-1760). Phones: owner actions first,
 * then runs, nodes, accounts, activity. Until the install's first run the checklist comes first (VM-2817).
 *
 * Live: events invalidate their domain (`runs`, `inbox`, `nodes`, `accounts`, `tasks`, `activity`); node heartbeats
 * and the usage total are also polled, as they change without domain events the UI listens for.
 */
import { ExpertOnly, OnDemand, plainTerm, useKitMode } from '../ui/simple.js';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { inboxNeedsMe, needsMeKindLabel, nodeDockerState, type NeedsMeItem } from '@vibem/shared';
import type { Account, InboxItem, Node, Run, SchedulerStatus, UiMode, UsageReport } from '@vibem/shared';
import { itemHref, needsMeKey } from './needs-me/model.js';
import { useNeedsMe } from './needs-me/query.js';
import {
  CalendarRange,
  ChevronRight,
  CircleArrowUp,
  Cpu,
  GitCommitHorizontal,
  HeartPulse,
  Newspaper,
  Plus,
  Wrench,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { listInboxAll } from '../lib/inbox.js';
import { ActivityFeed } from './ActivityPage.js';
import { edgeTone, typeLabel } from './inbox/ItemCard.js';
import { ago, clock, tokens, usd } from '../ui/format.js';
import {
  Card,
  CardHeader,
  errorWithoutData,
  Kpi,
  ModePill,
  NodeStatePill,
  Note,
  Pill,
  ResourceMeter,
  RunStatusPill,
  StaleMeters,
  StatusPill,
  tempTone,
  type Tone,
  ErrorLine,
  QueryLoadError,
} from '../ui/kit.js';
import { Skeleton } from '../ui/Skeleton.js';
import { PageReads } from '../ui/PageReads.js';
import { PageRefreshError } from '../ui/PageRefreshError.js';
import { nodeDownText, nodeReports, runNodeDown } from '../ui/nodeDown.js';
import { PROJECTS_KEY, runHref, useProjectMap, useProjects } from '../ui/projects.js';
import { addNodeLabel } from '../ui/runRefusal.js';
import { ROW, RowLink, rowProps } from '../ui/rowlink.js';
import { ENTITY_HIT, ENTITY_TRUNCATE, EntityLink } from '../ui/EntityLink.js';
import { monitorPollMs, shortRun, timeLimit } from './runs/model.js';
import {
  ACTIVE_RUN,
  GLOBAL_EFFECTIVE_KEY,
  RUNS_OVERVIEW_KEY,
  runKpi,
  runSlots,
  sessionsNote,
  slotUse,
  useGlobalEffectiveConfig,
  useRunsOverview,
  type EffectiveConfig,
} from '../ui/slots.js';
import { limitedUntil, providerWindow, shownState, useLimitResetNow } from '../ui/limits.js';
import { AccountLabel, accountColor } from '../ui/accountColors.js';
import { PaceLine, accountPaces, useAccountPace } from '../ui/limitPace.js';
import { SCHEDULER_KEY, useSchedulerStatus } from '../ui/scheduler.js';
import { Button } from './controls.js';
import { AddNodeDialog } from './provisions/AddNodeDialog.js';
import { AddAccountDialog } from './AccountAdd.js';
import { FirstRunChecklist, useFirstRunPending, type ChecklistState } from './FirstRunChecklist.js';
import { HealthStrip } from '../ui/HealthStrip.js';
import { nodeState, nodeRunsText, MainProblem } from './nodeModel.js';
import { DrainNotice } from './pause-points/PausePoints.js';
import { NodeDockerLine } from './containers/NodeDockerLine.js';
import { startOfToday } from '../lib/startOfToday.js';

export { runKpi, sessionsNote } from '../ui/slots.js';

export const DASH_KEYS = {
  runs: RUNS_OVERVIEW_KEY,
  inbox: ['inbox', 'dashboard-top'],
  nodes: ['nodes', 'dashboard'],
  accounts: ['accounts', 'dashboard'],
  usage: ['usage', 'today'],
  doneToday: ['tasks', 'done-today'],
  config: GLOBAL_EFFECTIVE_KEY,
} as const;

/** The queries behind the page's one "could not refresh" line (VM-2910); a run's monitor may be refused (409). */
const REFRESHED = [
  ...Object.values(DASH_KEYS),
  needsMeKey,
  PROJECTS_KEY,
  SCHEDULER_KEY,
  ['usage', 'accounts', 'pace'],
  ['activity', 'feed'],
];

/** The page's own reads: when all of them fail, the page says so once (VM-2738). */
const READS = [...Object.values(DASH_KEYS), needsMeKey, ['activity', 'feed']];

/** One page of a project's tasks done since a time (`GET /projects/:id/tasks`, filtered by the master). */
export type DonePage = (
  projectId: string,
  since: string,
  cursor: string | undefined,
) => Promise<{ items: { id: string }[]; next_cursor: string | null }>;

const doneTasksPage: DonePage = async (projectId, since, cursor) =>
  (await api.ops.listTasks({
    params: { id: projectId },
    query: {
      limit: 500,
      filter: { status: 'done', done_at: { gte: since } },
      ...(cursor ? { cursor } : {}),
    } as never,
  })) as { items: { id: string }[]; next_cursor: string | null };

/**
 * Tasks done since `since` across projects (VM-2069): tasks whose status is done and whose `done_at` is since then,
 * whoever moved them (owner, controller, test run). The master writes no `task.done` event (a status change is
 * `task.updated`), so the activity log cannot count them.
 */
export async function countDoneSince(
  projectIds: readonly string[],
  since: string,
  page: DonePage = doneTasksPage,
): Promise<number> {
  const counts = await Promise.all(
    projectIds.map(async (id) => {
      let n = 0;
      let cursor: string | undefined;
      do {
        const p = await page(id, since, cursor);
        n += p.items.length;
        cursor = p.next_cursor ?? undefined;
      } while (cursor);
      return n;
    }),
  );
  return counts.reduce((a, b) => a + b, 0);
}

/**
 * The Live runs empty text (VM-409): the first real reason nothing runs — no node, no provider account, the scheduler
 * off or locked, no project with work to start — so it never promises the scheduler under a "Scheduler is off" banner.
 * Unknown parts (still loading) are skipped.
 */
export function idleText(
  nodes: readonly Node[] | undefined,
  accounts: readonly Account[] | undefined,
  scheduler: SchedulerStatus | undefined,
  mode: UiMode = 'expert',
): string {
  if (nodes && nodes.length === 0) {
    const node = plainTerm('node', mode);
    return `Nothing running: no ${node} has joined yet. Add a ${node} to run tasks on.`;
  }
  if (accounts && accounts.length === 0)
    return 'Nothing running: no provider account yet. Add a Claude or Codex account.';
  if (scheduler?.locked_by) {
    return `Nothing running: the scheduler is locked off by the environment (${scheduler.locked_by}). Start runs with Run now on a project.`;
  }
  if (scheduler?.setting === 'off')
    return 'Nothing running: the scheduler is off. Start runs with Run now on a project.';
  if (scheduler && !scheduler.projects.some((p) => p.state === 'ready' || p.state === 'running')) {
    return 'Nothing running: no project has a ready task. The scheduler starts a run when one does.';
  }
  return 'Nothing running. The scheduler starts runs when projects have ready tasks.';
}

/** The one next action of an empty card (VM-409): a button that opens the add dialog right here. */
function AddAction({ label, dialog }: { label: string; dialog: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="px-4 pb-3">
      <Button kind="primary" onClick={() => setOpen(true)}>
        <Plus size={14} aria-hidden /> {label}
      </Button>
      {open ? dialog(() => setOpen(false)) : null}
    </div>
  );
}

/**
 * The line under the Runs number (VM-2748), which counts every live run: the slots in use ("2 of 3 slots"; no ready node
 * has none, task 416), then what is not in them, each named apart (VM-609): waiting runs, runs on offline or cordoned
 * nodes, sessions. Simple mode says machines and leaves sessions out (VM-2204). `slots` undefined = still loading.
 */
export function runsText(k: ReturnType<typeof runKpi>, slots: number | undefined, simple = false): string {
  const { used } = slotUse(k, slots || null);
  const over = k.running - used;
  const node = simple ? 'machine' : 'node';
  return [
    slots === 0
      ? `no ${node} ${simple ? 'online' : 'ready'}`
      : simple
        ? `at most ${slots ?? '–'} at once`
        : `${used} of ${slots ?? '–'} slots`,
    over ? `${over} over the limit` : '',
    k.waiting ? `${k.waiting} starting or queued` : '',
    k.unreachable ? `${k.unreachable} on an offline ${node}` : '',
    k.cordoned ? `${k.cordoned} on a ${simple ? 'paused' : 'cordoned'} ${node}` : '',
    simple ? '' : sessionsNote(k.sessions).slice(3),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** What an offline node's open cause says about its live runs (VM-2748); null for other causes. */
export function offlineRunsNote(
  item: Pick<InboxItem, 'node_id'>,
  runs: readonly Run[],
  nodes: readonly Node[] | undefined,
): string | null {
  const node = item.node_id ? nodes?.find((n) => n.id === item.node_id) : undefined;
  const n = node ? runs.filter((r) => r.node_id === node.id && runNodeDown(r, node)).length : 0;
  return n ? `its ${n === 1 ? 'live run is' : `${n} live runs are`} lost if it does not come back` : null;
}

/** The link of a card's header to the full list (VM-2748): blue with an arrow on every card. */
function CardLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="inline-flex items-center text-blue hover:underline">
      {children} <ChevronRight size={14} aria-hidden="true" />
    </Link>
  );
}

/** Minutes since the run started and the share of its time limit (null when unknown). */
export function runProgress(run: Pick<Run, 'started_at' | 'created_at'>, limitMin: number | null, now = Date.now()) {
  const start = Date.parse(run.started_at ?? run.created_at);
  const minutes = Math.max(0, Math.round((now - start) / 60_000));
  return { minutes, pct: limitMin ? Math.min(100, (minutes / limitMin) * 100) : null };
}

function useDashboard() {
  const runs = useRunsOverview();
  const inbox = useQuery({
    queryKey: DASH_KEYS.inbox,
    // Every open item (task VM-690): the counts are the real totals and the card ranks all of them.
    queryFn: async () => (await listInboxAll<InboxItem>({ status: 'open' })).items,
  });
  const nodes = useQuery({
    queryKey: DASH_KEYS.nodes,
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 50 } })).items as Node[],
    refetchInterval: 30_000,
  });
  const accounts = useQuery({
    queryKey: DASH_KEYS.accounts,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 50 } })).items as Account[],
    refetchInterval: 60_000,
  });
  const usage = useQuery({
    queryKey: DASH_KEYS.usage,
    queryFn: async () =>
      (await api.ops.getUsage({ query: { since: startOfToday(), by: 'hour' } as never })) as UsageReport,
    refetchInterval: 60_000,
  });
  const doneToday = useQuery({
    queryKey: DASH_KEYS.doneToday,
    queryFn: async () => {
      const projects = (await api.ops.listProjects({ query: { limit: 200 } })).items as { id: string }[];
      return countDoneSince(
        projects.map((p) => p.id),
        startOfToday(),
      );
    },
    refetchInterval: 60_000,
  });
  const config = useGlobalEffectiveConfig();
  return { runs, inbox, nodes, accounts, usage, doneToday, config };
}

/**
 * Simple mode's Nodes card rule (VM-2204): the card shows only when a node has a problem (not ready) or when there is
 * no node yet (its Add node action); while loading it stays out.
 */
export function nodesCardInSimple(nodes: readonly Pick<Node, 'status'>[] | undefined): boolean {
  if (!nodes) return false;
  return nodes.length === 0 || nodes.some((n) => n.status !== 'ready');
}

/**
 * Whether the tiles have nothing to say yet (VM-2817): every read answered 0 or is still on its way. A failed read is
 * not a 0 (VM-2086), its tile says so.
 */
export function nothingToCount(reads: readonly { value: number | undefined; error: unknown }[]): boolean {
  return reads.every((r) => (r.value === undefined ? !r.error : r.value === 0));
}

/** Job kinds the Recent activity leaves out (VM-2817): the system's own backups; a failed one is listed. */
const HIDDEN_JOBS = ['backup'];

/** The longest the cards wait for each other (VM-2739): one read that hangs must not keep the others away. */
export const TOGETHER_MS = 4000;

/** False until `loading` ended once or {@link TOGETHER_MS} passed, then true for good: a later read hides nothing. */
function useTogether(loading: boolean): boolean {
  const [shown, setShown] = useState(!loading);
  if (!loading && !shown) setShown(true);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), TOGETHER_MS);
    return () => clearTimeout(timer);
  }, []);
  return shown || !loading;
}

export function DashboardPage() {
  const d = useDashboard();
  // The cards appear together (VM-2739): one after the other each pushed those below it away, up to 480 px on a phone.
  // They are mounted from the start, hidden, so what they read themselves loads meanwhile.
  const scheduler = useSchedulerStatus();
  const projectList = useProjects();
  const pace = useAccountPace(!!d.accounts.data?.length);
  // Until the first run the checklist leads (VM-2817): nothing else asks for its steps, no tiles full of zeros.
  const firstRunPending = useFirstRunPending();
  const [checklist, setChecklist] = useState<ChecklistState>('loading');
  const guided = firstRunPending && checklist !== 'hidden';
  // Simple mode (VM-2204, research VM-2180 page A): no token figures, run ids, machine telemetry or system events.
  const simple = useKitMode() === 'simple';
  const projects = useProjectMap();
  const active = (d.runs.data ?? []).filter((r) => ACTIVE_RUN.has(r.status));
  // Runs on unreachable or cordoned nodes are named apart: their slots are not in the total (VM-609).
  const states = new Map((d.nodes.data ?? []).map((n) => [n.id, nodeState(n)]));
  const kpi = runKpi(active, (id) => states.get(id));
  // Same slots as the Nodes summary; before nodes and config load: '–' (task 398).
  const slots =
    d.nodes.data && d.config.data
      ? runSlots(d.nodes.data, (n) => nodeState(n) === 'ready', d.config.data.cluster?.max_parallel_runs)
      : undefined;
  // The first number is the Live runs card's count, so both say the same (VM-2748); the slots, waiting runs, runs on
  // nodes outside the slots and sessions stand under it.
  const kpiText = runsText(kpi, slots, simple);
  // One meaning of 'needs you' (VM-2080): the Needs me queue — its count is the sidebar badge's and the Needs me
  // page's (open owner actions of the inbox and pending chat requests; FYI and stale items left out). Unknown until it
  // loaded: a failed or slow read is '–', never "0 need you" (VM-2086).
  const openItems = (d.inbox.data ?? []).filter((i) => inboxNeedsMe(i));
  const needsMe = useNeedsMe();
  const needsCount = needsMe.data?.count;
  const together = useTogether(
    [d.runs, d.inbox, d.nodes, d.accounts, d.config, needsMe, scheduler, projectList].some((q) => q.isPending) ||
      pace.isLoading ||
      (firstRunPending && (checklist === 'loading' || d.doneToday.isPending || d.usage.isPending)),
  );
  const held = together ? 'contents' : 'hidden';
  const inboxKnown = needsCount !== undefined;
  const runsKnown = d.runs.data !== undefined;
  const questions = inboxKnown ? needsCount : '–';
  const urgent = openItems.filter((i) => i.urgency === 'urgent').length;
  const t = d.usage.data?.totals;
  const tokTotal = t ? t.input + t.output + t.cache_read + t.cache_write : undefined;

  const showTiles =
    !firstRunPending ||
    (together &&
      !(
        guided &&
        nothingToCount([
          { value: runsKnown ? active.length : undefined, error: d.runs.error },
          { value: needsCount, error: needsMe.error },
          { value: d.doneToday.data, error: d.doneToday.error },
          ...(simple ? [] : [{ value: tokTotal, error: d.usage.error }]),
        ])
      ));

  const needs = (
    <NeedsYou
      items={openItems}
      requests={(needsMe.data?.items ?? []).filter((i) => i.source === 'chat_request')}
      count={needsCount ?? openItems.length}
      read={openItems.length || errorWithoutData(d.inbox) || d.inbox.isPending ? d.inbox : needsMe}
      projects={projects}
    />
  );
  // Simple mode: the Nodes card only with a problem or without nodes (VM-2204). The checklist asks for the first node
  // and account itself: no empty card with a second button for it (VM-2817).
  const nodes =
    (guided && d.nodes.data?.length === 0) || (simple && !nodesCardInSimple(d.nodes.data)) ? null : (
      <NodesCard read={d.nodes} simple={simple} />
    );
  const accounts = guided && d.accounts.data?.length === 0 ? null : <AccountsCard read={d.accounts} simple={simple} />;

  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-4">
      <PageRefreshError keys={REFRESHED} />
      <PageReads what="the dashboard" keys={READS}>
        {/* Until the install's first run succeeded (VM-1657): the first thing on the page, over the full width. */}
        <div className={held}>
          <FirstRunChecklist onState={setChecklist} />
        </div>
        {/* Phone (task 384): the KPIs collapse to one line, so the owner-action card is the first card. */}
        <p
          className={`flex-wrap items-baseline gap-x-3 gap-y-1 text-[12px] whitespace-nowrap text-tx2 md:hidden ${together && showTiles ? 'flex' : 'hidden'}`}
          aria-label="Today at a glance"
        >
          <span className="whitespace-normal">
            {!runsKnown ? (
              <>
                <b className="font-mono text-[14px] text-tx">–</b> live
                <Unloaded error={d.runs.error} />
              </>
            ) : (
              <>
                <b className="font-mono text-[14px] text-tx">{active.length}</b>
                {` live · ${kpiText}`}
              </>
            )}
          </span>
          <span>
            <b className="font-mono text-[14px] text-tx">{questions}</b> need you
            {urgent ? <span className="text-red">{` · ${urgent} urgent`}</span> : null}
            {inboxKnown ? null : <Unloaded error={needsMe.error} />}
          </span>
          <span>
            <b className="font-mono text-[14px] text-tx">{d.doneToday.data ?? '–'}</b> done
          </span>
          {simple ? null : (
            <span>
              <b className="font-mono text-[14px] text-tx">{tokens(tokTotal)}</b> tok
            </span>
          )}
        </p>
        <div
          className={`gap-3 max-md:hidden ${showTiles ? 'grid' : 'hidden'} ${simple ? 'grid-cols-3' : 'grid-cols-4'}`}
        >
          <Kpi
            label="Runs"
            wrap
            value={runsKnown ? active.length : '–'}
            sub={
              runsKnown ? (
                <span title={kpi.sessions ? 'Chat and controller sessions take no run slot' : undefined}>
                  {kpiText}
                </span>
              ) : (
                <UnloadedSub error={d.runs.error} />
              )
            }
          />
          <Kpi
            label="Needs you"
            value={questions}
            sub={
              !inboxKnown ? (
                <UnloadedSub error={needsMe.error} />
              ) : urgent ? (
                <span className="text-red">{urgent} urgent</span>
              ) : (
                'owner actions'
              )
            }
          />
          <Kpi label="Tasks done today" value={d.doneToday.data ?? '–'} sub="since midnight" />
          <ExpertOnly>
            <Kpi
              label="Tokens today"
              value={tokens(tokTotal)}
              sub={t ? `${usd(t.cost_usd)}${t.unpriced ? ` · ${t.unpriced} unpriced` : ''}` : ' '}
            />
          </ExpertOnly>
        </div>
        {/* Grey rows in place of the cards while the first screen loads (VM-2739). */}
        {together ? null : <Skeleton cards={[3, 3, 2]} title testId="dashboard-loading" />}
        {/* Projects that take no new tasks until they pause (VM-3195). */}
        {(scheduler.data?.projects ?? []).map((p) => {
          const project = projectList.data?.find((x) => x.id === p.project_id);
          return p.pause?.draining && project?.status === 'active' ? (
            <DrainNotice
              key={p.project_id}
              projectId={p.project_id}
              projectName={project.name}
              waiting={p.pause.draining.waiting}
              compact
              slug={project.slug}
            />
          ) : null;
        })}
        <div className={held}>
          {/* One line per open health cause (VM-1760); nothing while all is well. A failed inbox read says the status is
          unknown instead of looking like "all is well" (VM-2086). */}
          {inboxKnown ? (
            <HealthStrip
              items={openItems}
              projectRef={(id) => projects.get(id)}
              noteOf={(i) => offlineRunsNote(i, active, d.nodes.data)}
            />
          ) : errorWithoutData(d.inbox) ? (
            <HealthUnknown error={d.inbox.error} />
          ) : null}
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
            <div className="flex min-w-0 flex-col gap-4">
              <div className="lg:hidden">{needs}</div>
              <LiveRuns
                runs={active}
                read={d.runs}
                projects={projects}
                nodes={d.nodes.data}
                accounts={d.accounts.data}
                config={d.config.data}
              />
              {nodes || accounts ? (
                <div className="flex flex-col gap-4 lg:hidden">
                  {nodes}
                  {accounts}
                </div>
              ) : null}
              <Card>
                <CardHeader title="Recent activity" right={<CardLink to="/activity">All activity</CardLink>} />
                <ActivityFeed compact simple={simple} withoutJobs={HIDDEN_JOBS} />
              </Card>
            </div>
            <div className="flex min-w-0 flex-col gap-4 max-lg:hidden">
              {needs}
              {nodes}
              {accounts}
            </div>
          </div>
        </div>
      </PageReads>
    </div>
  );
}

type ProjectMap = ReturnType<typeof useProjectMap>;

/** The phone line's mark beside a '–' whose read failed (VM-2086); nothing while it still loads. */
function Unloaded({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <span className="text-red" title={errorMessage(error)}>
      {' · not loaded'}
    </span>
  );
}

/** A KPI tile's sub line while its read loads or after it failed (VM-2086): '–' above it, never a made-up 0. */
function UnloadedSub({ error }: { error: unknown }) {
  if (!error) return <>loading…</>;
  return (
    <span className="text-red" title={errorMessage(error)}>
      {`not loaded: ${errorMessage(error)}`}
    </span>
  );
}

/** In place of the health strip when the inbox did not load (VM-2086): the status is unknown, not "all well". */
function HealthUnknown({ error }: { error: unknown }) {
  return (
    <section
      aria-label="Open causes"
      className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 rounded-lg border border-bd bg-s1 px-4 py-2 text-[13px]"
    >
      <h2 className="flex shrink-0 items-center gap-1.5 self-center font-[650] whitespace-nowrap">
        <HeartPulse size={14} aria-hidden="true" className="text-tx3" />
        Status unknown
      </h2>
      <span className="min-w-0 break-words text-red">{`· the inbox did not load: ${errorMessage(error)}`}</span>
    </section>
  );
}

/** The read behind a card: what its loading and its failed state need. */
type Read<T = unknown> = Pick<UseQueryResult<T>, 'data' | 'error' | 'isPending' | 'isFetching' | 'refetch'>;

/** A card's content once its read answered; before that "Loading…", after a failure what failed and Retry (VM-2738). */
function Loading({ what, read, children }: { what: string; read: Read; children: ReactNode }) {
  if (errorWithoutData(read)) return <QueryLoadError what={what} q={read} />;
  if (read.isPending) return <Note>Loading…</Note>;
  return <>{children}</>;
}

function LiveRuns({
  runs,
  read,
  projects,
  nodes,
  accounts,
  config,
}: {
  runs: Run[];
  read: Read;
  projects: ProjectMap;
  nodes: Node[] | undefined;
  accounts: Account[] | undefined;
  config: EffectiveConfig | undefined;
}) {
  const mode = useKitMode();
  const scheduler = useSchedulerStatus();
  return (
    <Card>
      <CardHeader title="Live runs" right={runs.length ? <span className="font-mono">{runs.length}</span> : null} />
      <Loading what="the live runs" read={read}>
        {runs.length === 0 ? (
          <Note>{idleText(nodes, accounts, scheduler.data, mode)}</Note>
        ) : (
          <ul className="divide-y divide-bd">
            {runs.map((r) => (
              <RunCard
                key={r.id}
                run={r}
                project={projects.get(r.project_id)}
                node={nodes?.find((n) => n.id === r.node_id)}
                account={accounts?.find((a) => a.id === r.account_id)}
                limitMin={timeLimit(r, config?.modes?.[r.mode]?.max_run_minutes)}
              />
            ))}
          </ul>
        )}
      </Loading>
    </Card>
  );
}

/**
 * Phones: a line that starts with a link under another such line keeps 44 px from it, so that their touch areas do not
 * overlap (VM-3009).
 */
const PHONE_LINK_LINE = 'max-md:mt-[26px]';

function RunCard({
  run,
  project,
  node,
  account,
  limitMin,
}: {
  run: Run;
  project: { slug: string; name: string; internal?: boolean } | undefined;
  node: Node | undefined;
  account: Account | undefined;
  limitMin: number | null;
}) {
  const task = useQuery({
    queryKey: ['tasks', 'by-id', run.task_ids[0]],
    queryFn: () => api.ops.getTask({ params: { id: run.task_ids[0]! } }),
    enabled: run.task_ids.length > 0,
    staleTime: 60_000,
  });
  const monitor = useQuery({
    queryKey: ['runs', 'monitor', run.id],
    queryFn: () => api.ops.getRunMonitor({ params: { id: run.id } }),
    // Only for running runs on a node that reports (task 327); while the node is not connected (409) the card asks
    // seldom instead of logging a failed request every 15 s, other failures are tried again (VM-2722).
    enabled: run.status === 'running' && nodeReports(node),
    refetchInterval: (q) => monitorPollMs(q.state.error, 15_000),
    retry: false,
  });
  const prog = runProgress(run, limitMin);
  // A run on a node that stopped reporting (VM-608): a red pill and a grey bar instead of a healthy-looking card.
  const nodeDown = runNodeDown(run, node);
  const tok = run.usage.input + run.usage.output;
  const lastTool = monitor.data?.agent?.last_tool;
  const href = runHref(project, run.id) ?? '/activity';
  const simple = useKitMode() === 'simple';
  const taskLink =
    task.data && project && !project.internal
      ? ({ kind: 'task', project: project.slug, key: task.data.key } as const)
      : null;
  return (
    // The run is the card's target; its project, task, node and account are links of their own (VM-2163).
    <li {...rowProps()} className={`${ROW} min-w-0 px-4 py-3`}>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <EntityLink
            to={project ? { kind: 'project', slug: project.slug, internal: project.internal } : null}
            className={`font-[650] ${ENTITY_TRUNCATE} ${ENTITY_HIT}`}
            title={project?.name}
          >
            {project?.name ?? 'Project'}
          </EntityLink>
          <RowLink
            to={href}
            className={`flex shrink-0 items-center gap-1.5 hover:underline ${ENTITY_HIT}`}
            title={run.id}
            aria-label={`Open the ${run.mode} run ${shortRun(run.id)}`}
          >
            <ModePill mode={run.mode} />
            {/* Phones: the mode pill alone opens the run, the project name keeps the room. Simple mode: no raw id. */}
            {simple ? null : <span className="font-mono text-[12px] text-tx3 max-md:hidden">{shortRun(run.id)}</span>}
          </RowLink>
          {run.status !== 'running' && <RunStatusPill status={run.status} />}
          {/* Short here; what it means for the run stands once, in the Status card (VM-2748). */}
          {nodeDown ? (
            <Pill tone="red" title={nodeDownText(node!, simple ? 'simple' : 'expert')}>
              {plainTerm('node offline', simple ? 'simple' : 'expert')}
            </Pill>
          ) : null}
          <span className="ml-auto shrink-0 font-mono text-[12px] text-tx3">{prog.minutes} min</span>
        </div>
        <div className={`mt-1 text-[13px] text-tx2 ${taskLink ? PHONE_LINK_LINE : ''} ${ENTITY_TRUNCATE}`}>
          {task.data ? (
            <>
              <EntityLink to={taskLink} className={`font-mono text-tx3 ${ENTITY_HIT}`}>
                {task.data.key}
              </EntityLink>{' '}
              {task.data.title}
            </>
          ) : run.task_ids.length ? (
            '…'
          ) : run.mode === 'controller' ? (
            // Sessions work without a task (task 437).
            project?.internal ? (
              'Controller session'
            ) : (
              'controller session'
            )
          ) : run.mode === 'chat' ? (
            'manual chat'
          ) : (
            'no task picked yet'
          )}
        </div>
        {/* Simple mode: no node · account · model · tokens row (the run page has it). */}
        {simple ? null : (
          <div
            data-testid="live-run-meta"
            className={`mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx3 ${taskLink ? PHONE_LINK_LINE : ''}`}
          >
            <span className="inline-flex items-center gap-1">
              <Cpu size={12} aria-hidden="true" />
              {node ? (
                <EntityLink to={{ kind: 'node', id: node.id }} className={ENTITY_HIT}>
                  {node.name}
                </EntityLink>
              ) : (
                'unplaced'
              )}
            </span>
            <span className="inline-flex min-w-0 items-center gap-1">
              {account ? (
                <>
                  <EntityLink to={{ kind: 'account', id: account.id }} className={`inline-flex min-w-0 ${ENTITY_HIT}`}>
                    <AccountLabel name={account.name} color={account.color} />
                  </EntityLink>
                  <span aria-hidden="true">·</span>
                </>
              ) : null}
              <span className="truncate">{run.model}</span>
            </span>
            {/* Tokens and commits wrap as one item (VM-383): never a lone "⊸ 0" on its own line. */}
            <span className="inline-flex items-center gap-3 font-mono whitespace-nowrap">
              <span>{tokens(tok)} tok</span>
              <span className="inline-flex items-center gap-1" title="commits">
                <GitCommitHorizontal size={12} aria-hidden="true" />
                {run.commits.length}
              </span>
            </span>
          </div>
        )}
        {prog.pct !== null && (
          <div
            className="mt-2 h-1 overflow-hidden rounded-full bg-s3"
            role="progressbar"
            aria-label={`time used: ${prog.minutes} of ${limitMin} min`}
            aria-valuenow={Math.round(prog.pct)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span
              className="block h-full rounded-full"
              style={{
                width: `${prog.pct}%`,
                background: nodeDown ? 'var(--tx3)' : prog.pct >= 90 ? 'var(--ac)' : 'var(--blue)',
              }}
            />
          </div>
        )}
        {/* The line has its place while the monitor is asked: it must not push the cards below (VM-2739). */}
        {(lastTool || monitor.isLoading) && !simple && (
          <div className="mt-1.5 flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-tx3">
            <Wrench size={11} aria-hidden="true" className="shrink-0" />
            <span className="truncate">{lastTool ? `${lastTool.name} · ${ago(lastTool.at)}` : '…'}</span>
          </div>
        )}
      </div>
    </li>
  );
}

/** Inbox type colours (DESIGN §4 InboxCard): the inbox's own, urgent items red (VM-383: health is red too). */
export function inboxTone(item: Pick<InboxItem, 'type' | 'urgency'>): Tone {
  return edgeTone(item.type, item.urgency);
}

/** Most pressing first: urgent, then blocking, then approvals, then oldest. */
export function topItems<T extends Pick<InboxItem, 'urgency' | 'blocking' | 'created_at'> & { type: string }>(
  items: readonly T[],
  n = 3,
): T[] {
  const rank = (i: T) => (i.urgency === 'urgent' ? 0 : 4) + (i.blocking ? 0 : 2) + (i.type === 'approval' ? 0 : 1);
  return [...items].sort((a, b) => rank(a) - rank(b) || a.created_at.localeCompare(b.created_at)).slice(0, n);
}

function NeedsYou({
  items,
  requests,
  count,
  read,
  projects,
}: {
  /** The inbox's owner actions (the card shows the top 3 of these and the requests). */
  items: InboxItem[];
  /** What waits in a chat (VM-2732): plans, questions, sign-ins …, from the Needs me queue. */
  requests: NeedsMeItem[];
  /** The Needs me count (VM-2080: chat requests too), linked to the queue. */
  count: number;
  /** The inbox; without inbox items the queue, which alone can tell that nothing waits (VM-2732). */
  read: Read;
  projects: ProjectMap;
}) {
  const top = topItems([...items, ...requests.map((request) => ({ ...request, type: request.kind, request }))]);
  return (
    <Card className={count ? 'border-[color-mix(in_srgb,var(--ac)_45%,var(--bd))]' : ''}>
      <CardHeader title="Needs you" right={count > 0 ? <CardLink to="/needs-me">{`${count} open`}</CardLink> : null} />
      <Loading what="what needs you" read={read}>
        {top.length === 0 ? (
          <Note>Nothing waits for you.</Note>
        ) : (
          <ul className="divide-y divide-bd">
            {top.map((i) =>
              'request' in i ? (
                <ChatRequestRow key={i.id} item={i.request} projects={projects} />
              ) : (
                <InboxRow key={i.id} item={i} projects={projects} />
              ),
            )}
          </ul>
        )}
      </Loading>
    </Card>
  );
}

/** An inbox item of the card: it opens in the Inbox; its project is a link of its own under it (VM-2163). */
function InboxRow({ item: i, projects }: { item: InboxItem; projects: ProjectMap }) {
  const qc = useQueryClient();
  const ack = useMutation({
    mutationFn: () => api.ops.acknowledgeInboxItem({ params: { id: i.id } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['inbox'] }),
  });
  return (
    <li {...rowProps()} className={`${ROW} relative`}>
      {i.type === 'health' ? <GotItButton ack={ack} /> : null}
      <RowLink
        to={`/inbox?item=${i.id}`}
        className={`block px-4 pt-2.5 pb-1 ${i.type === 'health' ? 'pr-20 max-md:pr-24' : ''}`}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <Pill tone={inboxTone(i)}>
            {i.type === 'health' ? <HeartPulse size={12} aria-hidden="true" /> : null}
            {i.type === 'update' ? <CircleArrowUp size={12} aria-hidden="true" /> : null}
            {i.type === 'digest' ? <Newspaper size={12} aria-hidden="true" /> : null}
            {i.type === 'report' ? <CalendarRange size={12} aria-hidden="true" /> : null}
            {i.urgency === 'urgent' ? `urgent ${typeLabel(i.type)}` : typeLabel(i.type)}
          </Pill>
          {i.blocking && <Pill tone="ac">blocking</Pill>}
        </div>
        <div className="mt-1 line-clamp-2 text-[13px] break-words">{i.title}</div>
      </RowLink>
      <div className="flex min-w-0 items-center gap-x-1 px-4 pb-2.5 max-md:pb-[14px] text-[12px] text-tx3">
        <ProjectOf id={i.project_id} projects={projects} />
        <span aria-hidden="true">·</span>
        <span className="shrink-0">{ago(i.created_at)}</span>
      </div>
      {ack.isError ? (
        <ErrorLine className="px-4 pb-2.5 text-[12px] [overflow-wrap:anywhere]">{errorMessage(ack.error)}</ErrorLine>
      ) : null}
    </li>
  );
}

/** A request that waits in a chat, as a row of the Needs you card: it opens the chat it is answered in. */
function ChatRequestRow({ item, projects }: { item: NeedsMeItem; projects: ProjectMap }) {
  return (
    <li {...rowProps()} className={`${ROW} relative`}>
      <RowLink to={itemHref(item)} className="block px-4 pt-2.5 pb-1">
        <Pill tone="blue">{needsMeKindLabel(item.kind)}</Pill>
        <div className="mt-1 line-clamp-2 text-[13px] break-words">{item.title}</div>
      </RowLink>
      <div className="flex min-w-0 items-center gap-x-1 px-4 pb-2.5 max-md:pb-[14px] text-[12px] text-tx3">
        <ProjectOf id={item.project?.id ?? null} projects={projects} />
        <span aria-hidden="true">·</span>
        <span className="shrink-0">{ago(item.created_at)}</span>
      </div>
    </li>
  );
}

/** An item's project as a link; a deleted one as its last known name, a global item as 'global' (VM-2163). */
function ProjectOf({ id, projects }: { id: string | null; projects: ProjectMap }) {
  if (!id) return <span className="shrink-0">global</span>;
  const p = projects.get(id);
  return (
    <EntityLink
      to={p ? { kind: 'project', slug: p.slug, internal: p.internal } : null}
      className={`${ENTITY_TRUNCATE} ${ENTITY_HIT}`}
      title={p?.name}
    >
      {p?.name ?? 'deleted project'}
    </EntityLink>
  );
}

/** "Got it" on a health item from the Dashboard (task VM-447): resolves it as acknowledged. */
function GotItButton({ ack }: { ack: { isPending: boolean; mutate: () => void } }) {
  return (
    <button
      type="button"
      disabled={ack.isPending}
      onClick={() => ack.mutate()}
      title="Resolve as acknowledged"
      className="absolute top-2 right-3 z-[1] h-7 rounded-md border border-bd bg-s1 px-2.5 text-[12px] font-semibold hover:bg-s2 disabled:opacity-50 max-md:h-9"
    >
      {ack.isPending ? '…' : 'Got it'}
    </button>
  );
}

function pct(part: number, total: number): number | null {
  return total > 0 ? (part / total) * 100 : null;
}

/**
 * Nodes with their state, main problem, runs and meters. Simple mode (VM-2204) shows only the name, the state and the
 * main problem — no run count, meters or Docker line, and no link to the Nodes pages, which simple mode hides.
 */
function NodesCard({ read, simple = false }: { read: Read<Node[]>; simple?: boolean }) {
  const nodes = read.data;
  return (
    <Card>
      <CardHeader
        title={simple ? 'Machines' : 'Nodes'}
        right={simple ? null : <CardLink to="/nodes">All nodes</CardLink>}
      />
      <Loading what={simple ? 'the machines' : 'the nodes'} read={read}>
        {!nodes?.length ? (
          <>
            <Note>
              {simple
                ? 'No machine has joined yet. Agents work on a machine you add.'
                : 'No node has joined yet. Its meters and runs show here.'}
            </Note>
            <AddAction
              label={addNodeLabel(simple ? 'simple' : 'expert')}
              dialog={(close) => <AddNodeDialog onClose={close} />}
            />
          </>
        ) : (
          <ul className="divide-y divide-bd">
            {nodes.map((n) => {
              const hb = n.last_heartbeat;
              const ram = hb?.ram;
              const usedMb = ram ? ram.total_mb - ram.free_mb : 0;
              const stale = !nodeReports(n); // also a node the master marked unreachable (task 342)
              return (
                <li key={n.id} {...(simple ? {} : rowProps())} className={`${simple ? '' : ROW} px-4 py-3`}>
                  <div className="mb-2 flex min-w-0 items-center gap-2">
                    {simple ? (
                      <span className="truncate font-[650]" data-testid="node-name">
                        {n.name}
                      </span>
                    ) : (
                      <RowLink to={`/nodes/${n.id}`} className="truncate font-[650] hover:underline">
                        {n.name}
                      </RowLink>
                    )}
                    <NodeStatePill state={stale && n.status === 'ready' ? 'unreachable' : n.status} />
                    {simple ? null : (
                      <span className="ml-auto shrink-0 font-mono text-[11px] text-tx3">{nodeRunsText(n, true)}</span>
                    )}
                  </div>
                  {/* Its main problem as on the Nodes list (VM-608, VM-469): Docker unavailable, disk full, … */}
                  <MainProblem node={n} className={`-mt-1 max-w-full ${simple ? '' : 'mb-2'}`} />
                  {simple ? null : (
                    <StaleMeters stale={stale} lastSeen={hb?.at}>
                      <ResourceMeter
                        label="CPU"
                        pct={hb?.cpu ?? null}
                        value={hb?.cpu !== undefined ? `${Math.round(hb.cpu)}%` : '–'}
                      />
                      <ResourceMeter
                        label="RAM"
                        tone="teal"
                        pct={ram ? pct(usedMb, ram.total_mb) : null}
                        value={ram ? `${(usedMb / 1024).toFixed(1)}/${(ram.total_mb / 1024).toFixed(0)} GB` : '–'}
                      />
                      <ResourceMeter
                        label="Temp"
                        tone={tempTone(hb?.temperature)}
                        pct={hb?.temperature ?? null}
                        value={
                          hb?.temperature !== undefined && hb.temperature !== null
                            ? `${Math.round(hb.temperature)}°C${hb.throttling && hb.throttling !== '0x0' ? ' ⚠' : ''}`
                            : '–'
                        }
                      />
                    </StaleMeters>
                  )}
                  {stale || simple ? null : (
                    <NodeDockerLine
                      nodeId={n.id}
                      showError={
                        nodeDockerState(n) !== 'host_only' && !n.problems?.some((p) => p.code === 'docker_unavailable')
                      }
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Loading>
    </Card>
  );
}

const FIVE_HOURS = 5 * 3_600_000;
const EMPTY_WINDOW = { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, runs: 0 };

/** The account's 5 h window; one that started more than 5 h ago is over (counters are only reset by new usage). */
export function liveWindow(a: Pick<Account, 'usage_windows'>, now = Date.now()) {
  const w = a.usage_windows.five_hour;
  if (!w.window_start || now - Date.parse(w.window_start) >= FIVE_HOURS) return { ...EMPTY_WINDOW, window_start: null };
  return w;
}

/**
 * Accounts with their 5 h share. Simple mode (VM-2204): no provider slug and no tokens · cost row (a plain bar
 * instead), the first pace line shown and the others (the weekly one) on demand.
 */
function AccountsCard({ read, simple = false }: { read: Read<Account[]>; simple?: boolean }) {
  const accounts = read.data;
  const now = useLimitResetNow(accounts);
  // How long each subscription window lasts at this pace (VM-1810).
  const pace = useAccountPace(!!accounts?.length);
  const paceOf = (id: string) => {
    const u = pace.data?.accounts.find((x) => x.id === id);
    return u && u.kind === 'subscription' ? accountPaces(u, now) : [];
  };
  const used = (a: Account) => {
    const w = liveWindow(a);
    return w.input + w.output + w.cache_read + w.cache_write;
  };
  return (
    <Card>
      <CardHeader
        title={simple ? 'AI accounts · usage limit' : 'Accounts · 5 h window'}
        right={<CardLink to="/integrations/ai">All accounts</CardLink>}
      />
      <Loading what="the accounts" read={read}>
        {!accounts?.length ? (
          <>
            <Note>No provider account yet. Its 5-hour usage window shows here.</Note>
            <AddAction label="Add account" dialog={(close) => <AddAccountDialog onClose={close} />} />
          </>
        ) : (
          <ul className="flex flex-col gap-2.5 px-4 py-3">
            {[...accounts]
              .sort((a, b) => a.priority - b.priority)
              .map((a) => ({ a, state: shownState(a, now), five: providerWindow(a, 'five', now) }))
              .map(({ a, state, five }) => (
                <li key={a.id} className="min-w-0">
                  <div className="mb-1 flex min-w-0 items-center gap-2 text-[13px]">
                    <EntityLink to={{ kind: 'account', id: a.id }} className={`inline-flex min-w-0 ${ENTITY_HIT}`}>
                      <AccountLabel name={a.name} color={a.color} />
                    </EntityLink>
                    {simple ? null : <span className="shrink-0 font-mono text-[11px] text-tx3">{a.provider}</span>}
                    {state !== 'ok' && <StatusPill status={state} />}
                    <span className="ml-auto shrink-0 font-mono text-[12px] text-tx2">
                      {/* Past its reported reset the share is unknown until the next report (VM-1984). */}
                      {five && !five.stale ? `${five.pct}%` : 'unknown'}
                    </span>
                  </div>
                  {/* Task 528: the provider-reported, account-wide share; VibeMachine's tokens and cost as the value. */}
                  {simple ? (
                    <SimpleShare
                      name={a.name}
                      color={accountColor(a.color)}
                      pct={five?.pct ?? 0}
                      until={state === 'limited' ? limitedUntil(a, now) : null}
                    />
                  ) : (
                    <ResourceMeter
                      label="5 h"
                      color={accountColor(a.color)}
                      pct={five?.pct ?? 0}
                      value={
                        // VM-383: VibeMachine's tokens in the value, so the label column keeps a one-line "5 h".
                        `${tokens(used(a))} tok · ${
                          state === 'limited' && limitedUntil(a, now)
                            ? `until ${clock(limitedUntil(a, now)!)}`
                            : usd(liveWindow(a).cost_usd)
                        }`
                      }
                    />
                  )}
                  {paceOf(a.id).length ? (
                    <p
                      className="mt-1 flex min-w-0 flex-wrap gap-x-2 text-[11px]"
                      data-testid="account-pace"
                      aria-label={`${a.name} pace`}
                    >
                      {(simple ? paceOf(a.id).slice(0, 1) : paceOf(a.id)).map((p) => (
                        <PaceLine key={p.key} label={p.label} pace={p} />
                      ))}
                    </p>
                  ) : null}
                  {simple && paceOf(a.id).length > 1 ? (
                    <OnDemand label="Weekly limit" className="text-[11px]">
                      <p className="flex min-w-0 flex-wrap gap-x-2 text-[11px]" data-testid="account-pace-more">
                        {paceOf(a.id)
                          .slice(1)
                          .map((p) => (
                            <PaceLine key={p.key} label={p.label} pace={p} />
                          ))}
                      </p>
                    </OnDemand>
                  ) : null}
                </li>
              ))}
          </ul>
        )}
      </Loading>
    </Card>
  );
}

/** Simple mode's share bar of an account (VM-2204): the bar alone, "limited until 16:36" when it is. */
function SimpleShare({ name, color, pct, until }: { name: string; color: string; pct: number; until: string | null }) {
  const p = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  return (
    <div className="flex min-w-0 items-center gap-2 text-[12px]">
      <span
        className="relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-s3"
        role="meter"
        aria-label={`${name} usage limit`}
        aria-valuenow={Math.round(p)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className="block h-full rounded-full" style={{ width: `${p}%`, background: color }} />
      </span>
      {until ? <span className="shrink-0 text-tx2">{`limited until ${clock(until)}`}</span> : null}
    </div>
  );
}
