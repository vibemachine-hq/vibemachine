/**
 * Nodes (task 71, DESIGN §5 `Nodes` / `NodeResources`): the list at `/nodes` (table on desktop, cards on phones and tablets) and a
 * node's detail at `/nodes/:id` — Cordon/Uncordon/Drain, resource stacks (total, allocatable, requested, used,
 * per-run max), active runs, the node settings (every resource, runtime, scheduling and maintenance knob with default
 * and effective value, task VM-134; PATCH with If-Match), disk usage and the devices (discovered on the node;
 * label/expose/exclusive/protect in a dialog, task 518).
 *
 * A node whose last heartbeat is older than 2 min shows as `unreachable` (the master marks it after 60 s, but only
 * on its own sweep). Queries are keyed `['nodes', …]`, so `node.*` live events refresh them; heartbeats are polled.
 */
import { useNodesQuery } from '../ui/nodeDown.js';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Device, Node, NodeGpuUsage, Run } from '@vibem/shared';
import { clearNodeRemoving, markNodeRemoving, nodeQueryEnabled } from './node-removal.js';
import {
  isTestNode,
  MAX_SHARED_RUNS_LIMIT,
  nodeDockerState,
  nodeOfferedRuntimes,
  nodeSettingIssue,
  reserveExplanation,
  TEST_NODE_LABEL,
  TEST_NODE_RUN_LABEL,
} from '@vibem/shared';
import { AlertTriangle, ArrowLeft, Plus } from 'lucide-react';
import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useActiveInView } from '../ui/scroll.js';
import { Link, Route, Routes, useNavigate, useParams } from 'react-router';
import { ApiError, api, errorMessage, isNotFound } from '../lib/api.js';
import { ROUTE_MANIFEST } from '@vibem/shared/light';
import { ago, fullTime, plural } from '../ui/format.js';
import { ContainersPanel } from './containers/ContainersPanel.js';
import { TestMachinesCard } from './TestMachinesList.js';
import { JoinTokensCard } from './JoinTokensCard.js';
import { AddNodeDialog } from './provisions/AddNodeDialog.js';
import { ProvisionDetail, ProvisionsCard } from './provisions/ProvisionPages.js';
import {
  allowsFullAccess,
  Card,
  CardHeader,
  EmptyState,
  ErrorLine,
  FullAccessPill,
  ModePill,
  NodeStatePill,
  Note,
  Pill,
  RefreshError,
  ResourceMeter,
  RunStatusPill,
  SCROLL_FADE,
  STALE_VALUES,
  StaleMeters,
  tempTone,
  toneVar,
  QueryLoadError,
} from '../ui/kit.js';
import { runHref, useProjectMap, useProjects } from '../ui/projects.js';
import { ROW, RowLink, rowProps } from '../ui/rowlink.js';
import {
  ACTIVE_RUN,
  nodesRunSummary,
  runKpi,
  runSlots,
  useGlobalEffectiveConfig,
  useRunsOverview,
} from '../ui/slots.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { RowMenu } from './automations/AutomationRow.js';
import { DiagnoseButton } from './settings/DiagnoseButton.js';
import { NodeStatusDialog } from './settings/DatabaseMaintenanceCard.js';
import { NodeChecksCard, useDoctor } from './settings/DiagnosticsSettings.js';
import { deviceForm, type DeviceForm, devicePatch, rebaseDeviceForm } from './deviceForm.js';
import { NodeDeployTargetsCard } from './NodeDeployTargetsCard.js';
import { NodeSystemCard } from './NodeSystemCard.js';
import { NodeLogsCard } from './NodeLogsCard.js';
import { NodeHistoryCard } from './NodeHistoryCard.js';
import { FREE_DISK_PARAM, FreeDiskDialog, freeDiskBlocked, freeDiskHref } from './NodeFreeDisk.js';
import { draftsOf, useNodeDrafts } from './node-drafts.js';
import { NodeSettingsCard } from './NodeSettingsCard.js';
import { NodePackagesCard, UpdateAllPackagesButton } from './NodePackagesCard.js';
import { NodeToolsTab } from './tools/NodeToolsTab.js';
import { NodeUpdateBanner, NodeUpdateCard, UpdatePill } from './NodeUpdateCard.js';
import { Button, Dialog, Segmented, Tag, Toggle } from './controls.js';
import { shortRun } from './runs/model.js';
import { EntityLink } from '../ui/EntityLink.js';
import { useSimple } from '../ui/uiMode.js';
import { DeleteLoginsDialog } from './NodeLoginsDialog.js';
import { BAR_INPUT } from '../ui/fields.js';

export const NODES_KEYS = {
  list: ['nodes', 'list'] as const,
  detail: (id: string) => ['nodes', 'detail', id] as const,
};

/** A heartbeat older than this shows the node as unreachable. */
export const HEARTBEAT_STALE_MS = 120_000;

// ── Pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Displayed state: the stored status, or `unreachable` when the last heartbeat is missing or older than 2 min. */
export function nodeState(node: Pick<Node, 'status' | 'last_heartbeat'>, now = Date.now()): string {
  const at = node.last_heartbeat?.at;
  if (!at || now - Date.parse(at) > HEARTBEAT_STALE_MS) return 'unreachable';
  return node.status;
}

/**
 * A cordon or drain that waits for the node (VM-2786): the master keeps an offline node `unreachable` and holds the
 * cordon as its reason until it is back (VM-557); `status` alone would not show it.
 */
export function heldCordon(
  n: Pick<Node, 'status' | 'last_heartbeat'> & Partial<Pick<Node, 'cordon_reason'>>,
  now = Date.now(),
): boolean {
  return (
    nodeState(n, now) === 'unreachable' && (n.status === 'cordoned' || n.status === 'draining' || !!n.cordon_reason)
  );
}

/** The lost connection is all that is wrong: the banner says it, with what to do (VM-2786). */
export function onlyOffline(n: Pick<Node, 'status' | 'last_heartbeat'> & Partial<Pick<Node, 'problems'>>): boolean {
  return nodeState(n) === 'unreachable' && (n.problems ?? []).every((p) => p.code === 'unreachable');
}

/** `0x0` (or nothing) = fine; anything else means the board throttled or hit an under-voltage. */
export function isThrottled(throttling: string | null | undefined): boolean {
  return !!throttling && throttling !== '0x0' && throttling !== '0';
}

/** Labels map ⇄ `key=value` strings. */
export function labelsToList(labels: Record<string, string>): string[] {
  return Object.entries(labels).map(([k, v]) => `${k}=${v}`);
}
export function listToLabels(list: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of list) {
    const i = s.indexOf('=');
    if (i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
  return out;
}

export function validateLabel(v: string, items: string[]): string | null {
  if (!/^[^=\s]+=\S*$/.test(v)) return 'Use key=value (no spaces).';
  const key = v.slice(0, v.indexOf('='));
  if (items.some((x) => x.startsWith(`${key}=`))) return `Label ${key} already exists — remove it first.`;
  return null;
}

export function validateTaint(v: string, items: string[]): string | null {
  if (!/^[^=:\s]+(=[^:\s]*)?:\S+$/.test(v)) return 'Use key=value:effect (e.g. gpu=true:NoSchedule).';
  return items.includes(v) ? 'Already there.' : null;
}

export function validateWindow(v: string, items: string[]): string | null {
  if (!/\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}/.test(v)) return 'Use e.g. "Mon-Fri 09:00-18:00".';
  return items.includes(v) ? 'Already there.' : null;
}

export type StackRow = {
  key: 'cpus' | 'memory' | 'disk' | 'pids';
  label: string;
  total: number | null;
  reserve: number | null;
  allocatable: number | null;
  requested: number | null;
  used: number | null;
  perRunMax: number | null;
};

/**
 * How placement counts the node's run memory (VM-1311), under the Memory row: `Placement counts 2048 MB of 12288 MB
 * reserved · used mode: peak 864 MB + 30 %`; null without active runs or from older masters.
 */
export function memoryCountedText(node: Pick<Node, 'runs_resources'>): string | null {
  const m = node.runs_resources?.memory;
  if (!m || node.runs_resources?.active_runs === 0) return null;
  const mb = (v: number) => `${Math.round(v)} MB`;
  const how =
    m.mode === 'used'
      ? `used mode${m.used_mb !== null ? `: peak ${mb(m.used_mb)} + ${m.headroom_pct ?? 0} %` : ''}`
      : m.fallback
        ? `reserved mode for now: ${m.fallback}`
        : 'reserved mode';
  return `Placement counts ${mb(m.counted_mb)} of ${mb(m.reserved_mb)} reserved · ${how}`;
}

/**
 * Resource rows of a node (DESIGN `ResourceStack`): memory in MB, disk in GB. Used CPU = heartbeat CPU % of the
 * detected cores; used memory = total − free; used disk = what VibeMachine uses on the node (heartbeat `disk_usage`).
 */
export function resourceRows(
  node: Pick<Node, 'effective_resources' | 'runs_resources' | 'last_heartbeat'>,
): StackRow[] {
  const e = node.effective_resources;
  const req = node.runs_resources?.requested;
  const hb = node.last_heartbeat;
  const cpuUsed = hb?.cpu !== undefined && e.totals.cpus !== null ? (hb.cpu / 100) * e.totals.cpus : null;
  return [
    {
      key: 'cpus',
      label: 'CPU',
      total: e.totals.cpus,
      reserve: e.reserve.cpus,
      allocatable: e.allocatable.cpus,
      requested: req?.cpus ?? null,
      used: cpuUsed,
      perRunMax: e.limits_per_run_max.cpus,
    },
    {
      key: 'memory',
      label: 'Memory',
      total: e.totals.memory_mb,
      reserve: e.reserve.memory_mb,
      allocatable: e.allocatable.memory_mb,
      requested: req?.memory_mb ?? null,
      used: hb?.ram ? hb.ram.total_mb - hb.ram.free_mb : null,
      perRunMax: e.limits_per_run_max.memory_mb,
    },
    {
      key: 'disk',
      label: 'Disk',
      total: e.totals.disk_gb,
      reserve: e.reserve.disk_gb,
      allocatable: e.allocatable.disk_gb,
      requested: req?.disk_gb ?? null,
      used: e.disk.used_mb !== null ? e.disk.used_mb / 1024 : null,
      perRunMax: e.limits_per_run_max.disk_gb,
    },
    {
      key: 'pids',
      label: 'PIDs',
      total: e.totals.pids,
      reserve: null,
      allocatable: e.allocatable.pids,
      requested: req?.pids ?? null,
      used: null,
      perRunMax: null,
    },
  ];
}

/**
 * `2.5` cores, `5.0 GB` (from MB), `120 GB`, `8192`. Memory and disk share one style (task 349): zero is `0 GB`, from
 * 10 GB on whole gigabytes (a 448.8 GB budget and 449 GB allocatable read the same).
 */
export function amount(key: StackRow['key'], v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  switch (key) {
    case 'cpus':
      return `${Number(v.toFixed(1))}`;
    case 'memory':
      if (v === 0) return '0 GB';
      if (v < 1024) return `${Math.round(v)} MB`;
      return v >= 10 * 1024 ? `${Math.round(v / 1024)} GB` : `${(v / 1024).toFixed(1)} GB`;
    case 'disk':
      return `${Number(v.toFixed(v >= 10 ? 0 : 1))} GB`;
    default:
      return String(Math.round(v));
  }
}

/** MB → `1.2 GB` / `350 MB`. */
export function mb(v: number | null | undefined): string {
  return amount('memory', v);
}

/** A node that joined from a run's test machine (task VM-535): it takes no runs and goes with the machine. */
export function TestMachinePill({ node: n }: { node: Node }) {
  if (!isTestNode(n)) return null;
  const run = n.labels[TEST_NODE_RUN_LABEL];
  return (
    <Pill
      tone="yellow"
      mono
      title={`Test machine ${n.labels[TEST_NODE_LABEL]}${run ? ` of run ${run}` : ''}: takes no runs and is removed with the machine`}
    >
      test machine
    </Pill>
  );
}

/** POST /nodes/:id/{cordon,uncordon,drain} (API.md): a plain fetch. */
/** Cordon/uncordon (task VM-450) and drain (VM-5): each offered once the route manifest has it. */
export const NODE_ACTIONS_OFFERED = Object.values(ROUTE_MANIFEST).some((r) => r.path === '/nodes/:id/cordon');
export const NODE_DRAIN_OFFERED = Object.values(ROUTE_MANIFEST).some((r) => r.path === '/nodes/:id/drain');

/** Why a node is cordoned, in words (task VM-450). */
export function cordonReasonText(reason: Node['cordon_reason']): string | null {
  switch (reason) {
    case 'protocol_mismatch':
      return 'Its protocol does not match this master: update the node — it is uncordoned once it reconnects with a compatible one.';
    case 'owner':
      return 'Cordoned by the owner: it stays cordoned until uncordoned.';
    case 'drain':
      return 'Cordoned after a drain: it stays cordoned until uncordoned.';
    case 'auto_update':
      return 'Cordoned for an automatic update: lifted when the node is back on the new build.';
    case 'update_plan':
      return 'Cordoned for an update plan: lifted when the plan ends.';
    case 'image_update':
      return 'Cordoned for a node update: lifted when the update ends.';
    default:
      return null;
  }
}

export async function nodeAction(
  id: string,
  action: 'cordon' | 'uncordon' | 'drain',
  /** Drain with "Finish and stop" (VM-1713): the running task runs finish their current task, then end. */
  opts: { finish?: boolean } = {},
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`/api/v1/nodes/${encodeURIComponent(id)}/${action}${opts.finish ? '?finish=1' : ''}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: '{}',
    });
  } catch (err) {
    throw new ApiError(0, 'network_error', err instanceof Error ? err.message : String(err));
  }
  const text = await res.text();
  const data = text ? (JSON.parse(text) as { error?: { code: string; message: string } }) : undefined;
  if (res.ok) return data;
  if (res.status === 404 || res.status === 405) {
    throw new ApiError(res.status, 'not_supported', `This master does not offer ${action} yet.`);
  }
  throw new ApiError(res.status, data?.error?.code ?? `http_${res.status}`, data?.error?.message ?? res.statusText);
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export function useNodeList() {
  return useNodesQuery();
}

/** The node as the last loaded list has it: shown until its own request answers. */
function listedNode(qc: QueryClient, id: string): Node | undefined {
  return qc.getQueryData<Node[]>(NODES_KEYS.list)?.find((n) => n.id === id || n.name === id);
}

function useNode(id: string) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: NODES_KEYS.detail(id),
    queryFn: () => api.ops.getNode({ params: { id } }) as Promise<Node>,
    placeholderData: () => listedNode(qc, id),
    refetchInterval: 15_000,
    enabled: nodeQueryEnabled(id),
  });
}

// ── Page ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export function NodesPage() {
  return (
    <Routes>
      <Route index element={<NodeList />} />
      <Route path="provisions/:id" element={<ProvisionDetail />} />
      <Route path=":id/:tab?" element={<NodeDetail />} />
    </Routes>
  );
}

/** "+ Add node" and its dialog (task 422). */
function AddNodeButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button kind="primary" onClick={() => setOpen(true)}>
        <Plus size={16} aria-hidden /> Add node
      </Button>
      {open ? <AddNodeDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** Nodes the list shows (VM-667): test machines joined as nodes only on request (`?test=1`). */
export function listedNodes(all: readonly Node[], showTest: boolean): { nodes: Node[]; hidden: number } {
  const sorted = [...all].sort((a, b) => a.name.localeCompare(b.name));
  const nodes = showTest ? sorted : sorted.filter((n) => !isTestNode(n));
  return { nodes, hidden: sorted.length - nodes.length };
}

function NodeList() {
  const q = useNodeList();
  const config = useGlobalEffectiveConfig();
  const runs = useRunsOverview();
  // Live: a toggle right after another URL change keeps it (VM-1449).
  const [params, setParams] = useLiveSearchParams();
  const showTest = params.get('test') === '1';
  // A failed refresh keeps the last list, with its open dialogs (VM-2568).
  if (q.isPending) return <Note>Loading…</Note>;
  if (!q.data) return <QueryLoadError what="the nodes" q={q} />;
  const stale = (
    <RefreshError what="the nodes" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
  );
  const { nodes, hidden } = listedNodes(q.data, showTest);
  const testCount = q.data.filter((n) => isTestNode(n)).length;
  const toggleTest =
    testCount > 0 ? (
      <button
        type="button"
        className="text-[12px] text-blue hover:underline max-md:min-h-11"
        aria-pressed={showTest}
        onClick={() =>
          setParams(
            (p) => {
              const next = new URLSearchParams(p);
              if (showTest) next.delete('test');
              else next.set('test', '1');
              return next;
            },
            { replace: true },
          )
        }
      >
        {showTest ? 'Hide test machines' : `Show test machines (${hidden})`}
      </button>
    ) : null;
  if (q.data.length === 0) {
    return (
      <div className="mx-auto flex max-w-[1240px] flex-col gap-4">
        {stale}
        {/* The one next action sits inside the empty state, full width like the cards below (VM-703). */}
        <EmptyState title="No node has joined yet" wide>
          <span className="flex flex-col items-center gap-3">
            <span>
              Paste a one-line bootstrap on the machine and let an agent set it up, or join a machine you set up
              yourself with a token (also <span className="font-mono text-[12px]">vibem node provision</span> /{' '}
              <span className="font-mono text-[12px]">vibem node token create</span>).
            </span>
            <AddNodeButton />
          </span>
        </EmptyState>
        {/* Machines being added autonomously (task 512) show even before any node joined. */}
        <ProvisionsCard />
        <JoinTokensCard />
      </div>
    );
  }
  const ready = nodes.filter((n) => nodeState(n) === 'ready').length;
  const slots = config.data
    ? runSlots(nodes, (n) => nodeState(n) === 'ready', config.data.cluster?.max_parallel_runs)
    : null;
  // Work runs against work slots, sessions apart: the Dashboard's Runs KPI from the same query (VM-358).
  const states = new Map(nodes.map((n) => [n.id, nodeState(n)]));
  const runLine = runs.data
    ? nodesRunSummary(
        runKpi(runs.data, (id) => states.get(id)),
        ready === 0 ? 0 : slots,
      )
    : null;
  const versions = [...new Set(nodes.map((n) => n.build ?? n.vibem_version))];
  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-4">
      {stale}
      {/* Cluster summary (task 383): ready nodes, run slots in use, versions. */}
      {/* On phones the summary takes its own full-width row, the buttons the next one (VM-703). */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p
          className="flex min-w-0 flex-1 flex-wrap max-md:basis-full gap-x-4 gap-y-1 text-[13px] text-tx2"
          aria-label="Cluster summary"
        >
          <span>
            <b className="font-mono text-tx">{`${ready}/${nodes.length}`}</b> ready
          </span>
          {runLine ? (
            // No ready node = no capacity right now; "2/0 slots" read like a bug (task 410).
            <span data-testid="nodes-run-summary">
              <b className="font-mono text-tx">{runLine.value}</b>
              {runLine.text}
            </span>
          ) : null}
          {versions.length > 0 ? (
            <span>
              {versions.length === 1 ? 'vibem ' : 'versions '}
              <b className="font-mono text-tx">{versions.join(', ')}</b>
            </span>
          ) : null}
        </p>
        <UpdateAllPackagesButton disabled={ready === 0} />
        <AddNodeButton />
      </div>
      {/* The table from a 1100 px window on, where the open sidebar leaves it 900 px; else the cards, two side by side
          from 768 px on (VM-2788). */}
      <div className="@container flex flex-col gap-4">
        <Card className="max-[1100px]:hidden @max-[900px]:hidden">
          <CardHeader
            title="Nodes"
            right={
              <span className="flex items-center gap-3">
                {toggleTest}
                <span className="font-mono">{nodes.length}</span>
              </span>
            }
          />
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead className="text-[12px] text-tx3">
                <tr className="border-b border-bd">
                  <th className="px-4 py-2 font-normal">Node</th>
                  <th className="px-2 py-2 font-normal">State</th>
                  <th className="px-2 py-2 font-normal">CPU</th>
                  <th className="px-2 py-2 font-normal">RAM</th>
                  <th className="px-2 py-2 text-right font-normal">Runs</th>
                  <th className="px-2 py-2 font-normal">Labels · taints</th>
                  <th className="px-4 py-2 font-normal">Version</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-bd">
                {nodes.map((n) => (
                  <NodeRow key={n.id} node={n} />
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        {toggleTest ? <div className="flex justify-end min-[1100px]:@min-[900px]:hidden">{toggleTest}</div> : null}
        <ul className="grid gap-3 md:grid-cols-2 min-[1100px]:@min-[900px]:hidden">
          {nodes.map((n) => (
            <NodeCard key={n.id} node={n} />
          ))}
        </ul>
      </div>
      <ProvisionsCard />
      <JoinTokensCard />
    </div>
  );
}

/** The line under the node's name: its architecture, cores and memory from the last heartbeat. */
function hardware(n: Node): string {
  const hb = n.last_heartbeat;
  const cpus = hb?.cpus;
  const ram = hb?.ram?.total_mb;
  return [n.arch, cpus ? `${cpus}c` : null, ram ? mb(ram) : null].filter(Boolean).join(' · ');
}

/** Marks the machine the master runs on (VM-2788): every other row would only say "node". */
function MasterPill({ node: n }: { node: Node }) {
  if (!n.role?.includes('master')) return null;
  return (
    <Pill tone="gray" title={`Role: ${n.role}`}>
      master
    </Pill>
  );
}

function activeRuns(n: Node): number {
  return n.runs_resources?.active_runs ?? n.last_heartbeat?.running_runs?.length ?? 0;
}

/**
 * Work runs against `capacity.max_runs` and the sessions beside them (task VM-490: controller and chat sessions do not
 * take a run slot). An older master without `work_runs` counts every run as work.
 */
export function nodeRunCounts(n: Pick<Node, 'runs_resources' | 'last_heartbeat'>): { work: number; sessions: number } {
  const total = n.runs_resources?.active_runs ?? n.last_heartbeat?.running_runs?.length ?? 0;
  const work = n.runs_resources?.work_runs ?? total;
  return { work, sessions: Math.max(0, total - work) };
}

/** `3` or `3 runs`, plus `· 1 session` when sessions run beside them. */
export function nodeRunsText(n: Pick<Node, 'runs_resources' | 'last_heartbeat'>, unit = false): string {
  const { work, sessions } = nodeRunCounts(n);
  return `${unit ? plural(work, 'run') : work}${sessions ? ` · ${plural(sessions, 'session')}` : ''}`;
}

function MiniMeter({ pct, value, tone }: { pct: number | null; value: string; tone: 'blue' | 'teal' }) {
  const p = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  return (
    <div className="flex items-center gap-2">
      <span className="h-1.5 w-11 overflow-hidden rounded-full bg-s3" aria-hidden="true">
        <span className="block h-full rounded-full" style={{ width: `${p}%`, background: toneVar(tone) }} />
      </span>
      <span className="font-mono text-[12px] whitespace-nowrap text-tx2">{value}</span>
    </div>
  );
}

function ramOf(n: Node) {
  const ram = n.last_heartbeat?.ram;
  if (!ram || ram.total_mb <= 0) return { pct: null, value: '–' };
  const used = ram.total_mb - ram.free_mb;
  return {
    pct: (used / ram.total_mb) * 100,
    // The total rounded like the header's RAM chip (VM-704): 4.5/7.9 GB, not 4.5/8 GB beside a 7.9 GB chip.
    value: `${(used / 1024).toFixed(1)}/${mb(ram.total_mb)}`,
  };
}

function Temp({ node }: { node: Node }) {
  const hb = node.last_heartbeat;
  const t = hb?.temperature;
  return (
    <span className="inline-flex items-center gap-1 font-mono text-[12px] whitespace-nowrap">
      <span style={{ color: toneVar(tempTone(t)) }}>{t !== undefined && t !== null ? `${Math.round(t)}°C` : '–'}</span>
      {isThrottled(hb?.throttling) && (
        <span title={`throttled: ${hb?.throttling}`} className="inline-flex text-yellow">
          <AlertTriangle size={12} aria-label={`throttled ${hb?.throttling}`} />
        </span>
      )}
    </span>
  );
}

function Tags({ node }: { node: Node }) {
  const labels = labelsToList(node.labels);
  if (!labels.length && !node.taints.length) return null;
  return (
    <div className="flex min-w-0 flex-wrap gap-1">
      {labels.map((l) => (
        <Tag key={l}>{l}</Tag>
      ))}
      {node.taints.map((t) => (
        <Tag key={t} taint>
          {t}
        </Tag>
      ))}
    </div>
  );
}

/** The cells' largest widths add up to less than the table's 900 px, so no node makes it scroll (VM-2788). */
function NodeRow({ node: n }: { node: Node }) {
  const hb = n.last_heartbeat;
  const ram = ramOf(n);
  const runs = nodeRunCounts(n);
  // An unreachable node's last values are greyed (task 327); the title says when they were reported.
  const stale = nodeState(n) === 'unreachable';
  const dim = stale ? STALE_VALUES : '';
  const dimTitle = stale ? (hb?.at ? `last seen ${ago(hb.at)}` : 'no heartbeat yet') : undefined;
  return (
    <tr {...rowProps()} className={`${ROW} align-middle`}>
      <td className="px-4 py-2.5">
        <div className="flex w-max max-w-[160px] min-w-[160px] @min-[1120px]:max-w-[240px] items-center gap-2">
          <RowLink to={`/nodes/${n.id}`} title={n.name} className="min-w-0 truncate font-[650] hover:underline">
            {n.name}
          </RowLink>
          <MasterPill node={n} />
        </div>
        <div className="font-mono text-[11px] whitespace-nowrap text-tx3">{hardware(n)}</div>
      </td>
      <td className="px-2 py-2.5">
        <span className="flex flex-wrap items-center gap-1">
          <NodeStatePill state={nodeState(n)} />
          {allowsFullAccess(n) ? <FullAccessPill what="node" /> : null}
          <TestMachinePill node={n} />
          <UpdatePill node={n} />
          <MainProblemFix node={n} />
        </span>
        <MainProblem
          node={n}
          className="@max-[1120px]:max-w-[150px] @max-[1120px]:whitespace-normal @min-[1120px]:max-w-[220px]"
        />
      </td>
      <td className={`px-2 py-2.5 ${dim}`} title={dimTitle}>
        <MiniMeter tone="blue" pct={hb?.cpu ?? null} value={hb?.cpu !== undefined ? `${Math.round(hb.cpu)}%` : '–'} />
        {typeof hb?.temperature === 'number' || isThrottled(hb?.throttling) ? <Temp node={n} /> : null}
      </td>
      <td className={`px-2 py-2.5 ${dim}`} title={dimTitle}>
        <MiniMeter tone="teal" pct={ram.pct} value={ram.value} />
      </td>
      <td className="px-2 py-2.5 text-right font-mono whitespace-nowrap">
        {runs.work}
        {runs.sessions ? <div className="text-[11px] text-tx3">{plural(runs.sessions, 'session')}</div> : null}
      </td>
      <td className="px-2 py-2.5">
        <div
          className="max-w-[100px] @min-[960px]:max-w-[160px]"
          title={[...labelsToList(n.labels), ...n.taints].join('\n') || undefined}
        >
          <Tags node={n} />
        </div>
      </td>
      <td className="px-4 py-2.5 font-mono text-[12px] whitespace-nowrap text-tx2">
        <div className="max-w-[120px] truncate" title={n.build ?? n.vibem_version}>
          {n.build ?? (n.vibem_version || '—')}
        </div>
      </td>
    </tr>
  );
}

function NodeCard({ node: n }: { node: Node }) {
  const hb = n.last_heartbeat;
  const ram = ramOf(n);
  return (
    <li {...rowProps()} className="min-w-0">
      <Card className={`${ROW} h-full px-4 py-3`}>
        {/* Wraps: in a half-width card the pills go below a long name instead of squeezing it away. */}
        <div className="mb-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <RowLink to={`/nodes/${n.id}`} title={n.name} className="max-w-full truncate font-[650] hover:underline">
            {n.name}
          </RowLink>
          <MasterPill node={n} />
          <NodeStatePill state={nodeState(n)} />
          {allowsFullAccess(n) ? <FullAccessPill what="node" /> : null}
          <TestMachinePill node={n} />
          <UpdatePill node={n} />
          <span className="ml-auto shrink-0 font-mono text-[11px] text-tx3">{nodeRunsText(n, true)}</span>
        </div>
        <div className="-mt-1 mb-2 flex flex-wrap items-center gap-2">
          <MainProblem node={n} className="mt-0" />
          <MainProblemFix node={n} />
        </div>
        <StaleMeters stale={nodeState(n) === 'unreachable'} lastSeen={hb?.at}>
          <ResourceMeter
            label="CPU"
            pct={hb?.cpu ?? null}
            value={hb?.cpu !== undefined ? `${Math.round(hb.cpu)}%` : '–'}
          />
          <ResourceMeter label="RAM" tone="teal" pct={ram.pct} value={ram.value} />
          <ResourceMeter
            label="Temp"
            tone={tempTone(hb?.temperature)}
            pct={hb?.temperature ?? null}
            value={<Temp node={n} />}
          />
        </StaleMeters>
        <div className="mt-2 flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <Tags node={n} />
          </div>
          <span className="shrink-0 font-mono text-[11px] text-tx3">{n.build ?? n.vibem_version}</span>
        </div>
      </Card>
    </li>
  );
}

// ── Detail ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The node detail tabs (VM-221, design VM-220): deep-linkable as `/nodes/:id/<tab>`; Overview at `/nodes/:id`. */
export const NODE_TABS = [
  { path: 'overview', label: 'Overview' },
  { path: 'resources', label: 'Resources' },
  { path: 'runs', label: 'Runs' },
  { path: 'devices', label: 'Devices & GPUs' },
  // Tools (VM-875, design VM-877): the node's tools and Nix profiles; the Packages card moved here from Overview.
  { path: 'tools', label: 'Tools' },
  { path: 'settings', label: 'Settings' },
  { path: 'system', label: 'System' },
  { path: 'logs', label: 'Logs' },
] as const;
export type NodeTab = (typeof NODE_TABS)[number]['path'];

/** The tab of a URL segment; unknown or none = Overview. */
export function nodeTab(segment: string | undefined): NodeTab {
  return NODE_TABS.find((t) => t.path === segment)?.path ?? 'overview';
}

function NodeDetail() {
  const { id = '', tab: segment } = useParams();
  const tab = nodeTab(segment);
  const qc = useQueryClient();
  const q = useNode(id);
  // A failed refresh keeps the page, with its unsaved settings and open dialogs (VM-2568); the placeholder from the
  // list goes away with the error, so it is read again here. Only a node that is gone (404) replaces it.
  const n = q.data ?? listedNode(qc, id);
  const back = (
    <Link to="/nodes" className="mb-2 inline-flex h-8 items-center gap-1.5 text-[13px] text-tx2 hover:text-tx">
      <ArrowLeft size={15} aria-hidden="true" /> Nodes
    </Link>
  );
  if (q.error && (!n || isNotFound(q.error))) {
    // A 404 is an empty state with a way back, not red error text (VM-413).
    return (
      <EmptyState title={isNotFound(q.error) ? 'Node not found' : 'Node not loaded'}>
        {isNotFound(q.error) ? (
          <>
            There is no node “<span className="break-all">{id}</span>”.
          </>
        ) : (
          <QueryLoadError what="the node" q={q} />
        )}{' '}
        <Link className="text-blue hover:underline" to="/nodes">
          All nodes
        </Link>
      </EmptyState>
    );
  }
  if (!n) {
    return (
      <div className="mx-auto max-w-[1240px]">
        {back}
        <Note>Loading…</Note>
      </div>
    );
  }
  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-4">
      <RefreshError what="this node" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
      <div>
        {back}
        <NodeHeader node={n} nav={<NodeTabs node={n} tab={tab} />} />
      </div>
      <StateBanner node={n} />
      <NodeUpdateBanner node={n} />
      {tab === 'overview' ? (
        <OverviewTab node={n} />
      ) : tab === 'resources' ? (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="flex min-w-0 flex-col gap-4">
            <Warnings node={n} />
            <ResourcesCard key={n.id} node={n} />
            <NodeHistoryCard node={n} />
            <GpusCard node={n} />
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            <DiskCard node={n} />
          </div>
        </div>
      ) : tab === 'runs' ? (
        <RunsCard node={n} />
      ) : tab === 'devices' ? (
        <DevicesCard node={n} />
      ) : tab === 'tools' ? (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <NodeToolsTab node={n} />
          <div className="flex min-w-0 flex-col gap-4">
            <NodePackagesCard node={n} />
          </div>
        </div>
      ) : tab === 'settings' ? (
        <NodeSettingsCard key={n.id} node={n} actions={{ cordon: NODE_ACTIONS_OFFERED, drain: NODE_DRAIN_OFFERED }} />
      ) : tab === 'logs' ? (
        <NodeLogsCard node={n} />
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="flex min-w-0 flex-col gap-4">
            <NodeSystemCard node={n} />
            {/* A card like System (VM-705), not a bare heading over a dashed box. */}
            <section aria-label="Docker" className="min-w-0">
              <ContainersPanel nodeId={n.id} card="Docker" />
            </section>
            <NodeTestMachines node={n} />
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            <NodeUpdateCard node={n} />
            <NodeDeployTargetsCard node={n} />
          </div>
        </div>
      )}
    </div>
  );
}

/** The tab row under the header: counts on Runs and Devices, a dot on Overview while OS updates are pending. */
function NodeTabs({ node: n, tab }: { node: Node; tab: NodeTab }) {
  const updates = n.last_heartbeat?.system?.updates?.count ?? 0;
  const count = (path: NodeTab): number | null =>
    path === 'runs' ? (n.runs_resources?.runs.length ?? 0) : path === 'devices' ? n.devices.length : null;
  // On a phone the strip scrolls: keep the open tab (System, Logs) in view, also when a count widens it.
  const row = useActiveInView<HTMLElement>(tab);
  return (
    <nav
      ref={row}
      aria-label="Node sections"
      className={`-mx-4 mt-2 -mb-3 flex gap-1 overflow-x-auto border-t border-bd px-4 ${SCROLL_FADE}`}
    >
      {NODE_TABS.map((t) => {
        const on = t.path === tab;
        const c = count(t.path);
        return (
          <Link
            key={t.path}
            to={`/nodes/${encodeURIComponent(n.id)}${t.path === 'overview' ? '' : `/${t.path}`}`}
            aria-current={on ? 'page' : undefined}
            // Phones: a full 44 px tab (VM-1822): the scrolling row clips the VM-367 hit area of a 39 px one.
            className={`relative flex shrink-0 items-center px-3 py-2.5 text-[13px] whitespace-nowrap max-md:min-h-11 ${
              on ? 'font-semibold text-tx' : 'text-tx2 hover:text-tx'
            }`}
          >
            {t.label}
            {c ? <span className="ml-1.5 font-mono text-[11px] text-tx3">{c}</span> : null}
            {t.path === 'overview' && updates > 0 ? (
              <span
                className="ml-1.5 inline-block h-[7px] w-[7px] rounded-full bg-yellow align-[1px]"
                title={`${plural(updates, 'OS update')} pending`}
              />
            ) : null}
            {on && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded bg-ac" aria-hidden="true" />}
          </Link>
        );
      })}
    </nav>
  );
}

/** Unreachable / cordoned / draining as a banner over every tab (VM-220): what it means for runs. */
function StateBanner({ node: n }: { node: Node }) {
  const state = nodeState(n);
  if (state !== 'unreachable' && state !== 'cordoned' && state !== 'draining') return null;
  const red = state === 'unreachable';
  const hb = n.last_heartbeat?.at;
  return (
    <div
      role="status"
      className="flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5"
      style={{
        borderColor: `color-mix(in srgb, ${toneVar(red ? 'red' : 'yellow')} 45%, transparent)`,
        background: `color-mix(in srgb, ${toneVar(red ? 'red' : 'yellow')} 9%, transparent)`,
      }}
    >
      <AlertTriangle size={15} className={`mt-0.5 shrink-0 ${red ? 'text-red' : 'text-yellow'}`} aria-hidden="true" />
      <div className="min-w-0 text-[13px]">
        <p className="font-semibold">
          {red
            ? `Unreachable${hb ? ` — last heartbeat ${ago(hb)}` : ' — no heartbeat yet'}`
            : state === 'cordoned'
              ? 'Cordoned — no new runs'
              : 'Draining — no new runs; active runs finish, then it stays cordoned'}
        </p>
        {state === 'cordoned' && cordonReasonText(n.cordon_reason) ? (
          <p className="mt-0.5 text-[12px] text-tx2">{cordonReasonText(n.cordon_reason)}</p>
        ) : null}
        {heldCordon(n) ? (
          <p className="mt-0.5 text-[12px] text-tx2">Cordoned: it takes no new runs when it is back either.</p>
        ) : null}
        <p className="mt-0.5 text-[12px] text-tx2">
          {red
            ? `${hb ? 'Check that the machine is on and its node service runs; it reconnects by itself.' : 'Start the node on the machine (vibem-node).'} Until then new runs go to other nodes, and runs that were on it are marked lost after the grace period.${hb ? ' Values below are the last known ones.' : ''}`
            : `${plural(activeRuns(n), 'active run')} on it ${activeRuns(n) === 1 ? 'finishes' : 'finish'} normally.`}
        </p>
      </div>
    </div>
  );
}

function Warnings({ node: n }: { node: Node }) {
  if (!n.effective_resources.warnings.length) return null;
  return (
    <Card className="border-[color-mix(in_srgb,var(--yellow)_45%,var(--bd))] px-4 py-2.5">
      <ul className="text-[13px] text-yellow">
        {n.effective_resources.warnings.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
    </Card>
  );
}

/** Overview (VM-220): the glance — health, load, runs, updates — then live meters, runs, pending updates, self-test. */
const PROBLEM_TONE = { error: 'red', warning: 'yellow', info: 'blue' } as const;

/**
 * The node's most serious problem as one short line (Nodes list, task VM-469; Dashboard Nodes card, VM-608); its message
 * as the tooltip.
 */
export function MainProblem({ node: n, className = '' }: { node: Node; className?: string }) {
  const p = n.problems?.[0];
  if (!p) return null;
  return (
    <div
      className={`mt-1 max-w-[260px] truncate text-[11.5px] font-medium ${className}`}
      style={{ color: toneVar(PROBLEM_TONE[p.severity]) }}
      title={p.message}
    >
      {p.title}
      {n.problems!.length > 1 ? <span className="text-tx3">{` · +${n.problems!.length - 1} more`}</span> : null}
    </div>
  );
}

/**
 * The fix of the node's problems on the Nodes list (VM-5): Uncordon for a cordoned or draining node, the disk clean-up
 * for a nearly full disk. Cordon and Drain stay on the node page (DESIGN.md: the list has no per-row actions besides this fix).
 */
function MainProblemFix({ node: n }: { node: Node }) {
  return (
    <>
      <UncordonFix node={n} />
      <FreeDiskLink node={n} />
    </>
  );
}

/** A nearly full disk leads to its clean-up (VM-2822). */
function FreeDiskLink({ node: n }: { node: Node }) {
  if (!n.problems?.some((p) => p.code === 'disk_low') || freeDiskBlocked(n, nodeState(n))) return null;
  return (
    <span data-row-stop="">
      <Link
        to={freeDiskHref(n.id)}
        aria-label={`Free disk space on ${n.name}`}
        className="inline-flex items-center text-[12px] text-blue hover:underline max-md:min-h-11"
      >
        Free disk space…
      </Link>
    </span>
  );
}

function UncordonFix({ node: n }: { node: Node }) {
  const qc = useQueryClient();
  const fix = useMutation({
    mutationFn: (action: 'uncordon') => nodeAction(n.id, action),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nodes'] }),
  });
  const p = n.problems?.find((x) => x.fix);
  if (!p?.fix || !NODE_ACTIONS_OFFERED) return null;
  return (
    <span className="inline-flex items-center gap-2" data-row-stop="">
      <Button disabled={fix.isPending} label={`${p.fix.label} ${n.name}`} onClick={() => fix.mutate(p.fix!.action)}>
        {p.fix.label}
      </Button>
      {fix.error ? (
        <span role="alert" className="text-[11.5px] text-red">
          {errorMessage(fix.error)}
        </span>
      ) : null}
    </span>
  );
}

/** Every problem of the node with what it means, since when and its fix (task VM-469). */
function ProblemsCard({ node: n }: { node: Node }) {
  const qc = useQueryClient();
  const fix = useMutation({
    mutationFn: (action: 'uncordon') => nodeAction(n.id, action),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['nodes'] }),
  });
  const problems = n.problems ?? [];
  if (!problems.length || onlyOffline(n)) return null;
  return (
    <Card>
      <CardHeader title="Problems" right={<span className="font-mono text-[12px] text-tx3">{problems.length}</span>} />
      <ul aria-label="Problems" className="divide-y divide-bd">
        {problems.map((p) => (
          <li key={p.code} className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3">
            <div className="min-w-0 flex-1 basis-[260px]">
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone={PROBLEM_TONE[p.severity]}>{p.severity}</Pill>
                <span className="font-[650] break-words">{p.title}</span>
                {p.since ? (
                  <span className="text-[12px] text-tx3" title={fullTime(p.since)}>
                    since {ago(p.since)}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-[13px] break-words text-tx2">{p.message}</p>
            </div>
            {p.fix && NODE_ACTIONS_OFFERED ? (
              <Button disabled={fix.isPending} onClick={() => fix.mutate(p.fix!.action)}>
                {p.fix.label}
              </Button>
            ) : null}
            {p.code === 'disk_low' ? <FreeDiskLink node={n} /> : null}
          </li>
        ))}
      </ul>
      {fix.error ? <ErrorLine className="px-4 pb-3 text-[12px]">{errorMessage(fix.error)}</ErrorLine> : null}
    </Card>
  );
}

function OverviewTab({ node: n }: { node: Node }) {
  return (
    <div className="flex flex-col gap-4">
      <ProblemsCard node={n} />
      <Warnings node={n} />
      <StatTiles node={n} />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-4">
          <LiveCard node={n} />
          <RunsCard node={n} />
          <PendingUpdatesCard node={n} />
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <NodeChecksCard nodeId={n.id} hide={onlyOffline(n) ? 'node.connection' : undefined} />
          <PlacementSummary node={n} />
        </div>
      </div>
    </div>
  );
}

/**
 * Health (the self-test's checks of this node and its live problems), load per core, runs against the run limit,
 * pending OS updates. A node with an error problem is never a green Health tile, whatever the self-test last saw
 * (task VM-605, DESIGN.md §6: no contradictory states).
 */
export function nodeTiles(
  n: Pick<Node, 'last_heartbeat' | 'capacity' | 'effective_resources' | 'runs_resources' | 'status'> &
    Partial<Pick<Node, 'problems'>>,
  checks: readonly { status: string }[] | null,
): { label: string; value: string; sub: string; title?: string; tone: 'green' | 'yellow' | 'red' | null }[] {
  const hb = n.last_heartbeat;
  const fails = checks?.filter((c) => c.status === 'fail').length ?? 0;
  const warns = checks?.filter((c) => c.status === 'warn').length ?? 0;
  const offline = nodeState(n) === 'unreachable';
  const errors = (n.problems ?? []).filter((p) => p.severity === 'error');
  const warnings = (n.problems ?? []).filter((p) => p.severity === 'warning');
  // Live problems the checks do not show (yet): they outrank a passing self-test.
  const problem = !fails && errors.length ? errors : !fails && !warns && warnings.length ? warnings : null;
  const problemSub = problem
    ? `${problem[0]!.title}${problem.length > 1 ? ` · +${problem.length - 1} more` : ''}`
    : null;
  const cores = hb?.cpus ?? n.effective_resources.totals.cpus;
  const load = hb?.load?.[0];
  const { work: runs, sessions } = nodeRunCounts(n);
  const u = hb?.system?.updates;
  return [
    {
      label: 'Health',
      // The StatusPill's word for it (VM-704): one name per state across the node pages.
      value: offline
        ? 'unreachable'
        : fails || errors.length
          ? 'failing'
          : warns || warnings.length
            ? 'warnings'
            : !checks
              ? '–'
              : 'ok',
      sub: offline
        ? `no heartbeat ${hb?.at ? `since ${ago(hb.at)}` : 'yet'}`
        : problemSub
          ? problemSub
          : !checks
            ? 'no self-test yet'
            : checks.length
              ? `${plural(checks.length, 'check')}${fails ? ` · ${fails} failing` : warns ? ` · ${plural(warns, 'warning')}` : ''}`
              : 'no checks for this node yet',
      tone: offline || fails || errors.length ? 'red' : warns || warnings.length ? 'yellow' : checks ? 'green' : null,
    },
    {
      label: 'Load',
      value: typeof load === 'number' ? `${load.toFixed(1)}${cores ? ` / ${cores}` : ''}` : '–',
      sub: [
        typeof hb?.cpu === 'number' ? `${Math.round(hb.cpu)}% CPU` : null,
        typeof hb?.temperature === 'number' ? `${Math.round(hb.temperature)} °C` : null,
      ]
        .filter(Boolean)
        .join(' · '),
      tone: null,
    },
    {
      label: 'Runs',
      value: `${runs} / ${n.capacity.max_runs}`,
      sub: `${runs >= n.capacity.max_runs ? 'full: the next run goes elsewhere' : plural(runs, 'active run')}${
        sessions ? ` · ${plural(sessions, 'session')}` : ''
      }`,
      tone: runs >= n.capacity.max_runs ? 'yellow' : null,
    },
    // A failed check is not "0 pending" (VM-607): the count of an unavailable source means nothing was read.
    u?.source === 'unavailable'
      ? {
          label: 'Updates',
          value: '–',
          sub: `check failed ${ago(u.checked_at)}`,
          title: `Not checked: ${u.error ?? 'unavailable'}`,
          tone: 'yellow',
        }
      : {
          label: 'Updates',
          value: u ? String(u.count) : '–',
          sub: !u
            ? 'not checked yet'
            : u.count
              ? `${u.security} security${u.reboot_required ? ' · reboot required' : ''}`
              : `checked ${ago(u.checked_at)}`,
          tone: u && (u.count > 0 || u.reboot_required) ? 'yellow' : null,
        },
  ];
}

function StatTiles({ node: n }: { node: Node }) {
  const doctor = useDoctor();
  const report = doctor.data?.report;
  const checks = report ? report.checks.filter((c) => c.node_id === n.id) : null;
  return (
    <div className="grid grid-cols-4 gap-3 max-md:grid-cols-2 max-md:gap-2" data-testid="node-tiles">
      {nodeTiles(n, checks).map((t) => (
        <div
          key={t.label}
          className="flex min-w-0 flex-col gap-1 rounded-lg border border-bd bg-s1 px-3.5 py-3"
          style={{
            borderColor:
              t.tone && t.tone !== 'green' ? `color-mix(in srgb, ${toneVar(t.tone)} 50%, var(--bd))` : undefined,
          }}
        >
          <span className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">{t.label}</span>
          <span
            className="font-mono text-[20px] leading-tight font-semibold max-md:text-[18px]"
            style={{ color: t.tone ? toneVar(t.tone) : undefined }}
          >
            {t.value}
          </span>
          {/* Two lines before it is cut (VM-704): '1 security · reboot required' must stay readable. */}
          <span className="line-clamp-2 text-[12px] break-words text-tx2" title={t.title ?? t.sub}>
            {t.sub}
          </span>
        </div>
      ))}
    </div>
  );
}

/** The node's pending OS updates (task VM-37) on the Overview; applying them goes through the Controller. */
function PendingUpdatesCard({ node: n }: { node: Node }) {
  const u = n.last_heartbeat?.system?.updates;
  if (!u || u.source === 'unavailable' || (u.count === 0 && !u.reboot_required)) return null;
  const shown = u.packages.slice(0, 8);
  return (
    <Card>
      <CardHeader title="Pending updates" right={u.manager ? <Tag>{u.manager}</Tag> : null} />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
        Checked {ago(u.checked_at)} (read-only, every 6 h). Ask the Controller to apply them: you approve the exact
        commands.
      </p>
      <ul className="divide-y divide-bd">
        {shown.map((p) => (
          <li key={p.name} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-2 text-[13px]">
            <span className="min-w-0 truncate font-[600]">{p.name}</span>
            {/* Versions wrap at the arrow, never inside a version (VM-704); one too long alone breaks anywhere. */}
            <span className="ml-auto flex min-w-0 flex-wrap justify-end gap-x-1 text-right font-mono text-[12px] text-tx2">
              {p.from ? <span className="min-w-0 [overflow-wrap:anywhere]">{p.from}</span> : null}
              {p.from ? <span aria-hidden="true">→</span> : null}
              <span className="min-w-0 [overflow-wrap:anywhere]">{p.to}</span>
            </span>
          </li>
        ))}
        {u.count > shown.length ? (
          <li className="px-4 py-2 text-[12px] text-tx3">… and {u.count - shown.length} more (System tab)</li>
        ) : null}
        {u.reboot_required ? <li className="px-4 py-2 text-[12px] text-yellow">The host asks for a reboot.</li> : null}
      </ul>
    </Card>
  );
}

/** The labels, taints and work windows that are set, at a glance (no card without any); edited in the Settings tab. */
function PlacementSummary({ node: n }: { node: Node }) {
  const rows = [
    [
      'labels',
      Object.entries(n.labels)
        .map(([k, v]) => `${k}=${v}`)
        .join(' · '),
    ],
    ['taints', n.taints.join(' · ')],
    ['work windows', n.work_windows.join(', ')],
  ].filter(([, v]) => v);
  if (!rows.length) return null;
  return (
    <Card>
      <CardHeader
        title="Placement"
        right={
          <Link to={`/nodes/${encodeURIComponent(n.id)}/settings`} className="text-blue hover:underline">
            Settings →
          </Link>
        }
      />
      <dl className="grid grid-cols-[104px_minmax(0,1fr)] gap-x-3 gap-y-1.5 px-4 py-3 text-[12px]">
        {rows.map(([k, v]) => (
          <Fragment key={k}>
            <dt className="text-tx3">{k}</dt>
            <dd className="min-w-0 font-mono break-words text-tx">{v}</dd>
          </Fragment>
        ))}
      </dl>
    </Card>
  );
}

function NodeHeader({ node: n, nav }: { node: Node; nav?: ReactNode }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [deletingLogins, setDeletingLogins] = useState(false);
  const [settingStatus, setSettingStatus] = useState(false);
  const simple = useSimple();
  const held = heldCordon(n);
  const action = useMutation({
    mutationFn: (a: 'cordon' | 'uncordon' | 'drain' | 'finish') =>
      a === 'finish' ? nodeAction(n.id, 'drain', { finish: true }) : nodeAction(n.id, a),
    onSuccess: () => {
      setConfirm(false);
      void qc.invalidateQueries({ queryKey: ['nodes'] });
    },
  });
  const cores = n.effective_resources.totals.cpus;
  const ram = n.effective_resources.totals.memory_mb;
  return (
    <Card className="px-4 py-3">
      {/* Narrow (VM-704): name, pills and chips, then the facts line, then the actions — never actions inside the facts. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
          <h2 className="min-w-0 text-[18px] font-[650] [overflow-wrap:anywhere] md:truncate" title={n.name}>
            {n.name}
          </h2>
          <NodeStatePill state={nodeState(n)} />
          {held ? <NodeStatePill state="cordoned" /> : null}
          {allowsFullAccess(n) ? <FullAccessPill what="node" /> : null}
          <TestMachinePill node={n} />
          <div className="flex flex-wrap gap-1">
            <Tag>{n.arch}</Tag>
            {cores !== null && <Tag>{cores} cores</Tag>}
            {ram !== null && <Tag>{mb(ram)}</Tag>}
            {nodeDockerState(n) === 'down' && <Pill tone="red">docker down</Pill>}
          </div>
        </div>
        {/* Below 1024 px a row of their own: beside them pills and chips wrapped to four short lines (VM-2786). */}
        <div className="ml-auto flex flex-wrap items-center gap-2 max-lg:order-2 max-lg:ml-0 max-lg:w-full">
          <DiagnoseButton subject={{ kind: 'node', id: n.id }} />
          {/* Cordon acts at once, Uncordon undoes it (owner, 2026-12-23); Drain asks first. */}
          {!NODE_ACTIONS_OFFERED ? null : n.status === 'cordoned' || n.status === 'draining' || held ? (
            <Button disabled={action.isPending} onClick={() => action.mutate('uncordon')}>
              Uncordon
            </Button>
          ) : (
            <Button disabled={action.isPending} onClick={() => action.mutate('cordon')}>
              Cordon
            </Button>
          )}
          {NODE_ACTIONS_OFFERED && NODE_DRAIN_OFFERED ? (
            <Button
              disabled={
                action.isPending ||
                n.status === 'draining' ||
                ((n.status === 'cordoned' || held) && n.cordon_reason === 'drain')
              }
              onClick={() => setConfirm(true)}
            >
              Drain…
            </Button>
          ) : null}
          {/* At the right end of its row: the menu opens to the left. */}
          <div className="max-lg:ml-auto">
            <RowMenu
              label={`More for ${n.name}: rename, ${simple ? '' : 'set status, delete logins, '}remove`}
              items={[
                { label: 'Rename…', onSelect: () => setRenaming(true) },
                ...(simple
                  ? []
                  : [
                      { label: 'Set status…', onSelect: () => setSettingStatus(true) },
                      {
                        label: 'Delete account logins on this machine…',
                        danger: true,
                        onSelect: () => setDeletingLogins(true),
                      },
                    ]),
                { label: 'Remove node…', danger: true, onSelect: () => setRemoving(true) },
              ]}
            />
          </div>
          {settingStatus ? <NodeStatusDialog node={n} onClose={() => setSettingStatus(false)} /> : null}
          {renaming ? <RenameNode node={n} onClose={() => setRenaming(false)} /> : null}
          <RemoveNode
            node={n}
            asked={removing}
            setAsked={setRemoving}
            {...(simple ? {} : { onDeleteLogins: () => setDeletingLogins(true) })}
          />
          {deletingLogins ? (
            <DeleteLoginsDialog
              node={n}
              connected={nodeState(n) !== 'unreachable'}
              onClose={() => setDeletingLogins(false)}
            />
          ) : null}
        </div>
        <NodeFacts node={n} />
      </div>
      {action.error && !confirm ? (
        <ErrorLine className="mt-2 text-[12px]">{errorMessage(action.error)}</ErrorLine>
      ) : null}
      {nav}
      {confirm && (
        <Dialog
          title={`Drain ${n.name}?`}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button disabled={action.isPending} onClick={() => action.mutate('drain')}>
                Drain node
              </Button>
              {activeRuns(n) > 0 ? (
                <Button kind="primary" disabled={action.isPending} onClick={() => action.mutate('finish')}>
                  Finish tasks and drain
                </Button>
              ) : null}
            </>
          }
        >
          The node takes no new runs; its {plural(activeRuns(n), 'active run')}{' '}
          {activeRuns(n) === 1 ? 'finishes' : 'finish'} first. Then it stays cordoned until you uncordon it.
          {activeRuns(n) > 0 ? (
            <p className="mt-2">
              Finish tasks and drain also asks each running task run to finish the task it is working on, take no new
              one and end, instead of working until its time limit.
            </p>
          ) : null}
          {action.error ? <ErrorLine className="mt-2">{errorMessage(action.error)}</ErrorLine> : null}
        </Dialog>
      )}
    </Card>
  );
}

/** The facts line of the header (VM-220): GPU, runtimes, the agent's version and the heartbeat. */
function NodeFacts({ node: n }: { node: Node }) {
  const hb = n.last_heartbeat;
  const gpus = n.devices.filter((d) => d.kind === 'gpu');
  const runtimes = nodeOfferedRuntimes(n);
  return (
    <div
      className="flex basis-full flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-tx2 max-lg:order-1 md:-mt-0.5"
      data-testid="node-facts"
    >
      <span className="min-w-0 break-words">
        {gpus.length ? (
          <span className="font-mono text-tx">
            {gpus
              .map((g) =>
                g.gpu ? `${g.gpu.model}${g.gpu.vram_mb ? ` · ${Math.round(g.gpu.vram_mb / 1024)} GB` : ''}` : g.name,
              )
              .join(', ')}
          </span>
        ) : (
          <span className="text-tx3">no GPU</span>
        )}
      </span>
      <span className="inline-flex items-center gap-1">
        runtimes
        {runtimes.map((r) => (
          <Tag key={r}>{r}</Tag>
        ))}
      </span>
      <span>
        vibem <span className="font-mono text-tx">{n.build ?? (n.vibem_version || '?')}</span>
      </span>
      {n.auto_update && n.auto_update.channel !== 'off' ? (
        <span title={n.auto_update.reason} data-testid="auto-update">
          {n.auto_update.channel === 'follow_master' ? (
            'updates with the master'
          ) : (
            <>
              auto-update <span className="font-mono text-tx">{n.auto_update.channel}</span>
            </>
          )}
          {n.auto_update.channel === 'follow_master' && !n.auto_update.target && !n.auto_update.in_progress ? null : (
            <> · {autoUpdateText(n.auto_update)}</>
          )}
        </span>
      ) : null}
      <span className="text-tx3" title={fullTime(hb?.at) || undefined}>
        heartbeat {ago(hb?.at)}
      </span>
    </div>
  );
}

/** The auto-update state in a few words (task VM-440); the full reason is the tooltip. */
export function autoUpdateText(a: NonNullable<Node['auto_update']>): ReactNode {
  const build = (t: { version: string; commit: string }) => `${t.version} (${t.commit.slice(0, 8)})`;
  if (a.in_progress) return <span className="text-blue">{`updating to ${build(a.in_progress)}`}</span>;
  if (a.update_available && a.target) return <span className="text-yellow">{`${build(a.target)} available`}</span>;
  if (a.target) return a.reason === 'up to date' ? 'up to date' : a.reason;
  return <span className="text-tx3">no target yet</span>;
}

/**
 * Why Remove would be refused right now (task VM-610): an online node with active runs — the master's 409 `node_busy`.
 * Named in the dialog with the way out, and the Remove button stays disabled; null when removing would go through.
 */
export function removeBlocked(
  n: Pick<Node, 'name' | 'status' | 'last_heartbeat' | 'runs_resources'>,
  drainOffered = NODE_DRAIN_OFFERED,
  now = Date.now(),
): string | null {
  if (nodeState(n, now) === 'unreachable') return null;
  const total = n.runs_resources?.active_runs ?? 0;
  if (total === 0) return null;
  const { work, sessions } = nodeRunCounts(n);
  const what = [work ? plural(work, 'run') : '', sessions ? plural(sessions, 'session') : '']
    .filter(Boolean)
    .join(' and ');
  const how = drainOffered
    ? n.status === 'draining'
      ? 'It is draining: remove it once they have ended, or stop them.'
      : 'Drain it (it takes no new runs and is cordoned once they end) or stop them, then remove it.'
    : 'Cordon it and let them finish, or drain it with vibem node drain, then remove it.';
  return `${n.name} has ${what} active: the master refuses to remove an online node with active runs. ${how}`;
}

/**
 * What ends with a removed node (VM-2887; the master's onNodeRemoved): its active runs and sessions, and the runs kept
 * there on a usage limit. Sleeping controller and chat sessions stay: they wake elsewhere. Null when nothing ends.
 */
export function removalEnds(runs: readonly Pick<Run, 'mode' | 'status' | 'takeover'>[]): string | null {
  const session = (r: (typeof runs)[number]) => r.mode === 'controller' || r.mode === 'chat';
  const ends = runs.filter((r) => ACTIVE_RUN.has(r.status) || (r.status === 'idle' && !session(r) && !r.takeover));
  const work = ends.filter((r) => !session(r));
  const kept = work.filter((r) => r.status === 'idle').length;
  const sessions = ends.length - work.length;
  const text: string[] = [];
  if (work.length) {
    const one = work.length === 1;
    text.push(
      `${plural(work.length, 'run')} on it${kept ? ` (${kept} waiting for a usage limit)` : ''} ${one ? 'ends' : 'end'} ` +
        `as lost; ${one ? 'its' : 'their'} unfinished tasks go back to ready.`,
    );
  }
  if (sessions) {
    const one = sessions === 1;
    text.push(
      `${plural(sessions, 'active session')} (controller or chat) ${one ? 'ends' : 'end'} too; ` +
        `the next message starts a fresh one.`,
    );
  }
  return text.length ? text.join(' ') : null;
}

/**
 * "Remove node…" (task VM-274): confirmed by typing the node's name. The master revokes its token and deletes the
 * record. Keep data (default): the machine keeps its data and the node process until the owner stops it there. Wipe
 * (task VM-275): an online node kills its runs, deletes its data dir, config and own container; what stays (an offline
 * or older node keeps everything) is shown before the dialog closes.
 */
function RemoveNode({
  node: n,
  asked,
  setAsked: setOpen,
  onDeleteLogins,
}: {
  node: Node;
  /** Chosen in the header's ⋮ menu. */
  asked: boolean;
  setAsked: (open: boolean) => void;
  /** Opens "Delete account logins" (VM-2830); absent in simple mode. */
  onDeleteLogins?: () => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  // `?remove=1` (a self-test fix, VM-2820) opens the dialog; removing still needs the typed name.
  const [params, setParams] = useLiveSearchParams();
  const open = asked || params.get('remove') === '1';
  const [typed, setTyped] = useState('');
  const [mode, setMode] = useState<'keep' | 'wipe'>('keep');
  // The node's queries stay off once removal starts (task VM-281); this page going away clears that.
  const { id: nodeId, name: nodeName } = n;
  useEffect(() => () => clearNodeRemoving({ id: nodeId, name: nodeName }), [nodeId, nodeName]);
  const leave = () => {
    void navigate('/nodes');
    qc.removeQueries({
      predicate: (q) => q.queryKey[0] === 'nodes' && q.queryKey.some((k) => k === n.id || k === n.name),
    });
  };
  const remove = useMutation({
    mutationFn: () =>
      api.ops.deleteNode({ params: { id: n.id }, ...(mode === 'wipe' ? { query: { wipe: true } } : {}) }),
    onMutate: async () => {
      markNodeRemoving(n);
      await qc.cancelQueries({
        predicate: (q) => q.queryKey[0] === 'nodes' && q.queryKey.some((k) => k === n.id || k === n.name),
      });
    },
    onError: () => clearNodeRemoving(n),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: NODES_KEYS.list });
      // Notes (what stays on the machine) are shown first; otherwise straight back to the list.
      if (res.notes.length === 0) {
        setOpen(false);
        leave();
      }
    },
  });
  const close = () => {
    if (remove.data) {
      leave();
      return;
    }
    setOpen(false);
    if (params.has('remove'))
      setParams(
        (p) => {
          const next = new URLSearchParams(p);
          next.delete('remove');
          return next;
        },
        { replace: true },
      );
    setTyped('');
    setMode('keep');
    remove.reset();
  };
  const done = remove.data;
  const blocked = removeBlocked(n);
  // Not while it is removed: the runs lose their node then and the line would vanish.
  const onNode = useQuery({
    queryKey: ['runs', 'node-removal', n.id],
    queryFn: async () =>
      (
        await api.ops.listRuns({
          query: { filter: { node_id: n.id, status: [...ACTIVE_RUN, 'idle'].join(',') }, limit: 500 } as never,
        })
      ).items as Run[],
    enabled: open && !blocked && !remove.isPending && !done,
  });
  const ends = onNode.data
    ? removalEnds(onNode.data)
    : onNode.error
      ? `Its runs could not be read (${errorMessage(onNode.error)}). Any still active or waiting for a usage limit end as lost; their unfinished tasks go back to ready.`
      : null;
  return (
    <>
      {open ? (
        <Dialog
          title={done ? `${n.name} removed` : `Remove ${n.name}?`}
          onClose={close}
          actions={
            done ? (
              <Button kind="primary" onClick={close}>
                Done
              </Button>
            ) : (
              <>
                <Button onClick={close}>Cancel</Button>
                <Button
                  kind="danger"
                  disabled={remove.isPending || typed.trim() !== n.name || !!blocked}
                  title={blocked ?? undefined}
                  onClick={() => remove.mutate()}
                >
                  {mode === 'wipe' ? 'Remove and wipe' : 'Remove node'}
                </Button>
              </>
            )
          }
        >
          {done ? (
            <div className="flex flex-col gap-2" data-testid="node-removed">
              <p>
                {done.wiped
                  ? `The machine is wiping ${done.wipe?.data_dir ?? 'its node data'}${done.wipe?.container ? ` and removing container ${done.wipe.container}` : ''}.`
                  : 'Its data stays on the machine.'}
              </p>
              <ul className="flex list-disc flex-col gap-1 pl-5 text-[13px] text-tx2" aria-label="What stays">
                {done.notes.map((note) => (
                  <li key={note} className="break-words">
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <p>
                Its token is revoked and it leaves the cluster. Runs keep their history; its devices, mounts and
                settings go.
              </p>
              {blocked ? (
                <p
                  role="alert"
                  className="rounded-md border-l-[3px] bg-s2 px-3 py-2 text-[13px] break-words"
                  style={{ borderColor: toneVar('yellow') }}
                >
                  {blocked}
                </p>
              ) : ends ? (
                <p
                  role="status"
                  data-testid="removal-ends"
                  className="rounded-md border-l-[3px] bg-s2 px-3 py-2 text-[13px] break-words"
                  style={{ borderColor: toneVar('yellow') }}
                >
                  {ends}
                </p>
              ) : null}
              <div className="flex flex-col gap-1.5">
                <span className="text-[12px] text-tx2">On the machine</span>
                <div>
                  <Segmented
                    label="On the machine"
                    value={mode}
                    options={['keep', 'wipe'] as const}
                    labels={{ keep: 'Keep data', wipe: 'Wipe the machine' }}
                    onChange={setMode}
                  />
                </div>
              </div>
              {mode === 'keep' ? (
                <p>
                  The machine keeps its data and the node process: stop it there (for example{' '}
                  <span className="whitespace-nowrap font-mono text-[12px]">docker compose -p vibem-node down</span>).
                  Joining again creates a new node.
                </p>
              ) : (
                <p className="text-red">
                  The node kills its runs and deletes everything it keeps on the machine — workspaces with unpushed
                  work, logins, caches, tools, its config — then removes its own container and its vibem- volumes. An
                  offline or older node keeps its data. Docker images stay.
                </p>
              )}
              {mode === 'keep' && onDeleteLogins ? (
                <p className="flex flex-wrap items-center gap-x-1.5">
                  Its account logins stay on the machine too:
                  <button
                    type="button"
                    onClick={onDeleteLogins}
                    className="text-start text-blue hover:underline max-md:min-h-11"
                  >
                    delete them first…
                  </button>
                </p>
              ) : null}
              <label className="flex flex-col gap-1">
                <span>
                  Type <b className="break-all font-mono">{n.name}</b> to confirm
                </span>
                <input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  data-discard-ok
                  aria-label="Node name to confirm"
                  autoComplete="off"
                  className={`${BAR_INPUT} font-mono`}
                />
              </label>
              {remove.error ? <ErrorLine>{errorMessage(remove.error)}</ErrorLine> : null}
            </div>
          )}
        </Dialog>
      ) : null}
    </>
  );
}

function ResourceStack({ row }: { row: StackRow }) {
  const scale = Math.max(row.total ?? 0, row.allocatable ?? 0, row.requested ?? 0, row.used ?? 0);
  const at = (v: number | null) => (v === null || scale <= 0 ? null : Math.min(100, (v / scale) * 100));
  const alloc = at(row.allocatable);
  const req = at(row.requested);
  const used = at(row.used);
  return (
    <div
      className="relative h-3 overflow-hidden rounded bg-s3"
      role="img"
      aria-label={`${row.label}: requested ${amount(row.key, row.requested)} of ${amount(row.key, row.allocatable)} allocatable`}
    >
      {req !== null && (
        <span
          className="absolute inset-y-0 left-0"
          style={{ width: `${req}%`, background: 'color-mix(in srgb, var(--ac) 45%, transparent)' }}
        />
      )}
      {used !== null && (
        <span className="absolute bottom-0 left-0 h-1.5" style={{ width: `${used}%`, background: 'var(--teal)' }} />
      )}
      {alloc !== null && (
        <span
          className="absolute inset-y-0 border-r-2 border-dashed border-tx2"
          style={{ left: 0, width: `${alloc}%` }}
        />
      )}
    </div>
  );
}

/** Columns of the Resources table whose cells are node settings (DESIGN `NodeResources`: editable cells). */
export type EditableColumn = 'reserve' | 'allocatable' | 'per_run_max';

const ROW_SETTING: Record<StackRow['key'], string> = {
  cpus: 'cpus',
  memory: 'memory_mb',
  disk: 'disk_gb',
  pids: 'pids',
};

/** The node setting behind a Resources cell (`allocatable.memory_mb`), or null when it is not editable. */
export function resourceCellKey(col: EditableColumn, row: StackRow['key']): string | null {
  if (row === 'pids' && col !== 'allocatable') return null;
  return `${col}.${ROW_SETTING[row]}`;
}

/** The unit a cell is edited in (the catalog's: memory in MB, disk in GB). */
export function resourceCellUnit(row: StackRow['key']): string {
  return row === 'cpus' ? 'CPU' : row === 'memory' ? 'MB' : row === 'disk' ? 'GB' : '';
}

/** What the owner stored for a cell (undefined = the default/detected value applies). */
export function storedResourceValue(resources: Node['resources'], key: string): number | undefined {
  const [col, k] = key.split('.') as [EditableColumn, string];
  const section = col === 'per_run_max' ? resources.limits_per_run_max : resources[col];
  return (section as Record<string, number | undefined> | undefined)?.[k];
}

/** A cell's text → the setting value (empty = back to the default), or the problem. */
export function parseResourceCell(key: string, text: string): { value: number | null } | { error: string } {
  const t = text.trim();
  if (t === '') return { value: null };
  const v = Number(t);
  if (!Number.isFinite(v)) return { error: `${t} is not a number` };
  const problem = nodeSettingIssue(key, v);
  return problem ? { error: problem } : { value: v };
}

function ResourcesCard({ node }: { node: Node }) {
  const qc = useQueryClient();
  const rows = resourceRows(node);
  // The live "used" share of an unreachable node is an old heartbeat: greyed like the meters (task 342).
  const stale = nodeState(node) === 'unreachable';
  /** Staged cell edits: setting key → text. */
  const [drafts, setDrafts, savedDrafts] = useNodeDrafts('resources', node.id);
  const save = useMutation({
    mutationFn: (settings: Record<string, number | null>) =>
      api.ops.patchNode({ params: { id: node.id }, body: { settings } }, { ifVersion: node.version }) as Promise<Node>,
    onMutate: (settings) => draftsOf(drafts, Object.keys(settings)),
    onSuccess: (updated, _settings, sent) => {
      savedDrafts(sent);
      qc.setQueryData(NODES_KEYS.detail(node.id), updated);
      void qc.invalidateQueries({ queryKey: ['nodes'] });
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['nodes'] }),
  });
  const cols: [string, (r: StackRow) => number | null, EditableColumn?][] = [
    ['Total', (r) => r.total],
    ['Reserve', (r) => r.reserve, 'reserve'],
    ['Allocatable', (r) => r.allocatable, 'allocatable'],
    ['Requested', (r) => r.requested],
    ['Used', (r) => r.used],
    ['Per-run max', (r) => r.perRunMax, 'per_run_max'],
  ];
  const parsed = Object.entries(drafts).map(([k, t]) => [k, parseResourceCell(k, t ?? '')] as const);
  const invalid = parsed.some(([, p]) => 'error' in p);
  const saveAll = () => {
    if (invalid || parsed.length === 0) return;
    save.mutate(Object.fromEntries(parsed.map(([k, p]) => [k, (p as { value: number | null }).value])));
  };
  const setDraft = (key: string, text: string, initial: string) =>
    setDrafts((d) => {
      const next = { ...d };
      if (text === initial) delete next[key];
      else next[key] = text;
      return next;
    });
  const saveError =
    save.error instanceof ApiError && save.error.code === 'version_conflict'
      ? 'The node changed meanwhile — reloaded, try again.'
      : save.error
        ? errorMessage(save.error)
        : null;
  return (
    <Card>
      <CardHeader
        title="Resources"
        right={
          <span className="flex flex-wrap gap-x-2 max-md:hidden">
            <span style={{ color: 'var(--ac)' }}>■ requested</span>
            <span style={{ color: 'var(--teal)' }}>■ used</span>
            <span>┊ allocatable</span>
          </span>
        }
      />
      <ul className="divide-y divide-bd">
        {rows.map((r) => (
          <li key={r.key} className="px-4 py-2.5">
            <div className="mb-1.5 flex items-center gap-2 text-[13px]">
              <span className="font-[650]">{r.label}</span>
              {r.key === 'disk' && !node.effective_resources.disk.accepting_runs && <Pill tone="red">no new runs</Pill>}
            </div>
            <div className={stale ? 'opacity-60 grayscale' : undefined} title={stale ? 'last heartbeat' : undefined}>
              <ResourceStack row={r} />
            </div>
            <dl className="mt-1.5 grid grid-cols-6 gap-2 text-[12px] max-md:grid-cols-3">
              {cols.map(([label, get, col]) => {
                const key = col ? resourceCellKey(col, r.key) : null;
                if (!key) {
                  return (
                    <div key={label} className="min-w-0">
                      <dt className="truncate text-tx3">{label}</dt>
                      <dd className="truncate font-mono text-tx2">{amount(r.key, get(r))}</dd>
                    </div>
                  );
                }
                const stored = storedResourceValue(node.resources, key);
                const initial = stored === undefined ? '' : String(stored);
                const text = drafts[key] ?? initial;
                const changed = drafts[key] !== undefined;
                const p = changed ? parseResourceCell(key, text) : null;
                const error = p && 'error' in p ? p.error : null;
                const unit = resourceCellUnit(r.key);
                const effective = get(r);
                const id = `res-${key}`;
                return (
                  <div key={label} className="min-w-0">
                    <dt className="truncate text-tx3">
                      <label htmlFor={id}>{label}</label>
                    </dt>
                    <dd className="flex min-w-0 items-center gap-1">
                      <input
                        id={id}
                        inputMode="decimal"
                        value={text}
                        onChange={(e) => setDraft(key, e.target.value, initial)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') saveAll();
                        }}
                        placeholder={effective === null ? '—' : String(Number(effective.toFixed(1)))}
                        aria-label={`${r.label} ${label.toLowerCase()}${unit ? ` (${unit})` : ''}`}
                        aria-invalid={error ? true : undefined}
                        title={
                          error ??
                          (stored === undefined
                            ? 'default — type a value to set it'
                            : 'set on this node — empty = default')
                        }
                        className={`h-7 w-full min-w-0 rounded border bg-s1 px-1.5 font-mono text-[12px] text-tx placeholder:text-tx3 max-md:h-11 max-md:text-[16px] ${
                          error ? 'border-red' : changed ? 'border-ac' : 'border-bd'
                        }`}
                      />
                      {unit ? <span className="shrink-0 font-mono text-[11px] text-tx3">{unit}</span> : null}
                    </dd>
                  </div>
                );
              })}
            </dl>
            {r.key === 'memory' && memoryCountedText(node) ? (
              <p className="mt-1.5 text-[12px] break-words text-tx2" data-testid="memory-counted">
                {memoryCountedText(node)}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      {parsed.length > 0 || saveError ? (
        <div
          className="flex flex-wrap items-center gap-2 border-t border-bd px-4 py-2.5 text-[12px]"
          data-testid="resources-save-bar"
        >
          <span className="min-w-0 flex-1 text-tx2">
            {invalid
              ? (parsed.find(([, p]) => 'error' in p)![1] as { error: string }).error
              : parsed.length
                ? `${plural(parsed.length, 'change')} — applies to placement and new runs. Empty = default.`
                : null}
            {saveError ? <span className="block text-red">{saveError}</span> : null}
          </span>
          {parsed.length ? (
            <>
              <Button onClick={() => setDrafts({})}>Discard</Button>
              <Button kind="primary" disabled={invalid || save.isPending} onClick={saveAll}>
                {`Save ${parsed.length}`}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      <p className="border-t border-bd px-4 py-2.5 text-[12px] text-tx3" data-testid="reserve-explanation">
        Reserve: {reserveExplanation(node.resources)}
      </p>
    </Card>
  );
}

/**
 * Why runs cannot get a GPU now (the master's pick, `nodes/devices.ts`), or null when it is schedulable. Only the
 * node-side reasons: the project filter and the run's VRAM/vendor ask are per run.
 */
export function gpuBlocker(d: Device, gpusOn: boolean): string | null {
  if (!gpusOn) return 'GPUs off in node settings';
  if (!d.expose) return 'not exposed';
  if (!d.connected || !d.dev_path) return 'not plugged in';
  if (d.gpu?.unavailable) return 'unusable here';
  if (!d.all_projects && d.allowed_projects.length === 0) return 'no project allowed';
  return null;
}

/** Runs holding a GPU: the exclusive lock or the shared holders. */
function gpuHolders(d: Device): string[] {
  return d.share === 'shared' ? d.shared_run_ids : d.lock_run_id ? [d.lock_run_id] : [];
}

/** GPUs on the Resources tab (DESIGN `GpuRow`): expose and share in the row, VRAM in use, who holds it. */
function GpusCard({ node }: { node: Node }) {
  const qc = useQueryClient();
  const cfg = useGlobalEffectiveConfig();
  const gpus = node.devices.filter((d) => d.kind === 'gpu');
  const gpusOn = node.effective_settings?.['runtime.gpus'] !== false;
  const patch = useMutation({
    mutationFn: ({ d, body }: { d: Device; body: { expose?: boolean; share?: Device['share'] } }) =>
      api.ops.patchNodeDevice({ params: { id: node.id, dev: d.id }, body }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: NODES_KEYS.list });
      return qc.invalidateQueries({ queryKey: NODES_KEYS.detail(node.id) });
    },
  });
  const schedulable = gpus.filter((d) => !gpuBlocker(d, gpusOn)).length;
  const enforce = (cfg.data as { gpu?: { enforce_vram?: string } } | undefined)?.gpu?.enforce_vram;
  return (
    <Card>
      <CardHeader
        title="GPUs"
        right={gpus.length ? <span className="font-mono">{`${schedulable}/${gpus.length} schedulable`}</span> : null}
      />
      {gpus.length === 0 ? (
        <Note>No GPU found on this node. GPUs show up here once the node reports them.</Note>
      ) : (
        <ul className="divide-y divide-bd" aria-label="GPUs">
          {gpus.map((d) => {
            const use = gpuUsageOf(node, d);
            const vramTotal = use?.vram_total_mb ?? d.gpu?.vram_mb ?? null;
            const vramPct =
              use?.vram_used_mb != null && vramTotal ? Math.min(100, (use.vram_used_mb / vramTotal) * 100) : null;
            const blocker = gpuBlocker(d, gpusOn);
            const holders = gpuHolders(d);
            const title = deviceTitle(d);
            return (
              // Two stable lines at every width (VM-705): the GPU (name never cut) and its facts, then one controls row —
              // expose, share, VRAM, assigned run — as columns on wide screens.
              <li key={d.id} className="flex flex-col gap-2 px-4 py-2.5 text-[13px]">
                <div className="min-w-0">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-0 font-[600] break-words">{title}</span>
                    {blocker ? (
                      <Pill tone={d.expose ? 'yellow' : 'gray'}>{blocker}</Pill>
                    ) : (
                      <Pill tone="green">schedulable</Pill>
                    )}
                  </div>
                  {d.gpu ? (
                    <div className="font-mono text-[11px] break-words text-tx3" data-testid="gpu-facts">
                      {gpuFacts(d.gpu)}
                    </div>
                  ) : null}
                  {d.gpu?.unavailable ? <div className="text-[12px] text-yellow">{d.gpu.unavailable}</div> : null}
                </div>
                <div
                  className="flex flex-wrap items-center gap-x-4 gap-y-2 md:grid md:grid-cols-[auto_auto_minmax(10rem,1fr)_minmax(7rem,auto)]"
                  data-testid="gpu-controls"
                >
                  <div className="flex items-center gap-1.5 text-[12px] text-tx2">
                    <Toggle
                      on={d.expose}
                      label={`Expose ${title}`}
                      disabled={patch.isPending}
                      onChange={(on) => patch.mutate({ d, body: { expose: on } })}
                    />
                    <span>expose</span>
                  </div>
                  <Segmented
                    label={`${title} share`}
                    value={d.share}
                    options={['exclusive', 'shared'] as const}
                    labels={{ shared: `shared · max ${d.max_shared_runs ?? 1}` }}
                    saving={patch.isPending}
                    onChange={(share) => patch.mutate({ d, body: { share } })}
                  />
                  <div className="min-w-0 max-md:w-full" title="VRAM in use (last heartbeat)">
                    <div className="relative h-2 overflow-hidden rounded bg-s3">
                      {vramPct !== null ? (
                        <span
                          className="absolute inset-y-0 left-0"
                          style={{ width: `${vramPct}%`, background: 'var(--teal)' }}
                        />
                      ) : null}
                    </div>
                    <span className="block truncate font-mono text-[11px] text-tx2">
                      {gpuUsageText(use)?.replace(/^in use /, '') ??
                        (vramTotal ? `— / ${mb(vramTotal)} VRAM` : 'no usage reported')}
                    </span>
                  </div>
                  <div className="min-w-0 font-mono text-[12px] text-tx2 max-md:w-full md:text-right">
                    {holders.length ? (
                      holders.map((id) => (
                        <span key={id} className="block truncate">
                          {shortRun(id)}
                        </span>
                      ))
                    ) : (
                      <span className="text-tx3">{blocker ? 'no run' : 'free'}</span>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {patch.error ? <Note tone="red">{errorMessage(patch.error)}</Note> : null}
      <p className="border-t border-bd px-4 py-2.5 text-[12px] text-tx3" data-testid="vram-note">
        {`VRAM can't be hard-limited: a run above its GPU request's vram_mb ${
          enforce === 'stop' ? 'gets a warning, then is stopped' : 'gets a warning in its log and the inbox'
        } (gpu.enforce_vram: ${enforce ?? 'warn'}). Max shared runs and projects: Devices & GPUs.`}
      </p>
    </Card>
  );
}

/** The test machines on the node, of every run (VM-2829): expert mode. */
function NodeTestMachines({ node }: { node: Node }) {
  const projects = useProjectMap();
  const simple = useSimple();
  if (simple) return null;
  const projectOf = (run: string) => node.runs_resources?.runs?.find((r) => r.run_id === run)?.project_id;
  return (
    <TestMachinesCard
      scope={{ node: node.id }}
      runLink={(run) => runHref(projects.get(projectOf(run) ?? ''), run) ?? null}
    />
  );
}

function RunsCard({ node }: { node: Node }) {
  const projects = useProjectMap();
  const runs = node.runs_resources?.runs ?? [];
  return (
    <Card>
      <CardHeader title="Active runs" right={runs.length ? <span className="font-mono">{runs.length}</span> : null} />
      {runs.length === 0 ? (
        <Note>No run on this node right now.</Note>
      ) : (
        <ul className="divide-y divide-bd">
          {runs.map((r) => {
            const p = projects.get(r.project_id);
            const href = runHref(p, r.run_id) ?? undefined;
            const name = p?.name ?? 'Project';
            return (
              <li key={r.run_id} {...(href ? rowProps() : {})} className={`${href ? ROW : ''} px-4 py-2.5 text-[13px]`}>
                {/* The run id opens the run (the row's target); the project and task are links of their own (VM-2159). */}
                <div className="flex min-w-0 items-center gap-2">
                  <EntityLink
                    to={p ? { kind: 'project', slug: p.slug, internal: p.internal } : null}
                    className="min-w-0 truncate font-[650]"
                  >
                    {name}
                  </EntityLink>
                  {r.mode ? <ModePill mode={r.mode} /> : null}
                  {r.task_key ? (
                    <EntityLink
                      to={p && !p.internal ? { kind: 'task', project: p.slug, key: r.task_key } : null}
                      className="shrink-0 font-mono text-[12px] text-tx2"
                    >
                      {r.task_key}
                    </EntityLink>
                  ) : null}
                  <RunStatusPill status={r.status} />
                  {/* The runs list's short id (VM-704): "run 1a2b3c4d", not the uppercase tail. */}
                  {href ? (
                    <RowLink
                      to={href}
                      className="ml-auto shrink-0 font-mono text-[11px] text-tx3 hover:underline"
                      title={r.run_id}
                    >
                      {shortRun(r.run_id)}
                    </RowLink>
                  ) : (
                    <span className="ml-auto shrink-0 font-mono text-[11px] text-tx3" title={r.run_id}>
                      {shortRun(r.run_id)}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3 font-mono text-[11px] text-tx3">
                  <span>
                    cpu{' '}
                    {r.usage?.cpu_pct !== null && r.usage?.cpu_pct !== undefined
                      ? `${Math.round(r.usage.cpu_pct)}%`
                      : '–'}
                    {r.requests ? ` / req ${r.requests.cpus}` : ''}
                    {r.limits ? ` / lim ${r.limits.cpus}` : ''}
                  </span>
                  <span>
                    mem {r.usage?.memory_mb != null ? mb(r.usage.memory_mb) : '–'}
                    {r.requests ? ` / req ${mb(r.requests.memory_mb)}` : ''}
                    {r.limits ? ` / lim ${mb(r.limits.memory_mb)}` : ''}
                  </span>
                  <span>
                    disk {r.usage?.disk_mb != null ? mb(r.usage.disk_mb) : '–'}
                    {r.limits ? ` / lim ${r.limits.disk_gb} GB` : ''}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function LiveCard({ node: n }: { node: Node }) {
  const hb = n.last_heartbeat;
  const ram = ramOf(n);
  return (
    <Card>
      <CardHeader title="Live" right={<span>{ago(hb?.at)}</span>} />
      <div className="flex flex-col gap-1.5 px-4 py-3">
        <StaleMeters stale={nodeState(n) === 'unreachable'} lastSeen={hb?.at}>
          <ResourceMeter
            label="CPU"
            pct={hb?.cpu ?? null}
            value={hb?.cpu !== undefined ? `${Math.round(hb.cpu)}%` : '–'}
          />
          <ResourceMeter label="RAM" tone="teal" pct={ram.pct} value={ram.value} />
          <ResourceMeter
            label="Temp"
            tone={tempTone(hb?.temperature)}
            pct={hb?.temperature ?? null}
            value={<Temp node={n} />}
          />
        </StaleMeters>
        {hb?.load && (
          <div className="font-mono text-[12px] text-tx3">load {hb.load.map((l) => l.toFixed(2)).join(' ')}</div>
        )}
        {isThrottled(hb?.throttling) && (
          <div className="text-[12px] text-yellow">Throttling reported: {hb?.throttling}</div>
        )}
      </div>
    </Card>
  );
}

function DiskCard({ node: n }: { node: Node }) {
  const d = n.effective_resources.disk;
  const u = n.last_heartbeat?.disk_usage;
  const parts: [string, number | undefined][] = u
    ? [
        ['Images', u.images_mb],
        ['Caches', u.caches_mb],
        ['Workspaces', u.workspaces_mb],
        ['Nix store', u.nix_mb],
      ]
    : [];
  // In the URL (VM-2822): the disk problem and the self-test link straight to the dialog.
  const [params, setParams] = useLiveSearchParams();
  const setOpen = (open: boolean) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (open) next.set(FREE_DISK_PARAM, 'disk');
        else next.delete(FREE_DISK_PARAM);
        return next;
      },
      { replace: true },
    );
  const blocked = freeDiskBlocked(n, nodeState(n));
  // Open stays open: a heartbeat that comes late must not take the result away.
  const [opened, setOpened] = useState(false);
  const wanted = params.get(FREE_DISK_PARAM) === 'disk';
  const open = wanted && (opened || !blocked);
  if (open !== opened) setOpened(open);
  return (
    <Card>
      <CardHeader
        title="Disk"
        right={
          d.pressure ? (
            <Pill tone="yellow">GC pressure</Pill>
          ) : d.below_floor ? (
            <Pill tone="red">host disk low</Pill>
          ) : null
        }
      />
      <div className="flex flex-col gap-1.5 px-4 py-3">
        <ResourceMeter
          label="Budget"
          tone={d.pressure ? 'ac' : 'teal'}
          pct={d.used_pct}
          value={`${mb(d.used_mb)} / ${mb(d.budget_mb)}`}
        />
        <div className="text-[12px] text-tx3">
          Host free: <span className="font-mono">{d.host_free_pct !== null ? `${d.host_free_pct}%` : '–'}</span>
          {u ? ` · measured ${ago(u.measured_at)}` : ''}
        </div>
        {parts.length > 0 && (
          <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
            {parts
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => (
                <div key={k} className="flex justify-between gap-2">
                  <dt className="text-tx3">{k}</dt>
                  <dd className="font-mono text-tx2">{mb(v)}</dd>
                </div>
              ))}
          </dl>
        )}
        <div className="mt-2 flex flex-col items-start gap-1">
          <Button disabled={blocked !== null} onClick={() => setOpen(true)}>
            Free disk space…
          </Button>
          {blocked ? <p className="text-[12px] text-tx3">{blocked}</p> : null}
        </div>
      </div>
      {open ? <FreeDiskDialog node={n} onClose={() => setOpen(false)} /> : null}
    </Card>
  );
}

function DevicesCard({ node }: { node: Node }) {
  const devices = node.devices;
  const [editing, setEditing] = useState<Device | null>(null);
  const current = devices.find((d) => d.id === editing?.id);
  return (
    <Card>
      <CardHeader title="Devices" right={devices.length ? <span className="font-mono">{devices.length}</span> : null} />
      {devices.length === 0 ? (
        <Note>
          No devices reported. USB devices, USB disks, serial adapters, KVM and GPUs show up here when plugged in.
        </Note>
      ) : (
        // A wrapping list, not a table: names stay readable and Edit stays in the card at every width.
        <ul className="divide-y divide-bd" aria-label="Devices">
          {devices.map((d) => (
            // One layout per row (VM-705): name and facts (full width on a phone, never cut), then the state pills and
            // Edit… on their own line; on wide screens pills and Edit sit on the right.
            <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 text-[13px]">
              <div className="min-w-0 basis-full md:basis-0 md:flex-1">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <span className="min-w-0 font-[600] break-words">{deviceTitle(d)}</span>
                  <span className="shrink-0 font-mono text-[12px] text-tx3">{d.kind}</span>
                </div>
                <div className="font-mono text-[11px] [overflow-wrap:anywhere] text-tx3">
                  {[d.label ? d.name : '', d.dev_path, deviceIdentity(d)].filter(Boolean).join(' · ')}
                </div>
                {d.gpu ? (
                  <div className="font-mono text-[11px] break-words text-tx2" data-testid="gpu-facts">
                    {gpuFacts(d.gpu)}
                  </div>
                ) : null}
                {(() => {
                  const use = d.kind === 'gpu' && d.connected ? gpuUsageText(gpuUsageOf(node, d)) : null;
                  return use ? (
                    <div className="font-mono text-[11px] break-words text-tx2" data-testid="gpu-usage">
                      {use}
                    </div>
                  ) : null;
                })()}
                {d.gpu?.unavailable ? <div className="text-[12px] text-yellow">{d.gpu.unavailable}</div> : null}
              </div>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 md:flex-none md:justify-end">
                {!d.connected && <Pill tone="tx3">unplugged</Pill>}
                <Pill tone={d.expose ? 'green' : 'gray'}>{d.expose ? 'exposed' : 'not exposed'}</Pill>
                {d.kind === 'gpu' && d.share === 'shared' ? (
                  <Pill tone="blue">{`shared · up to ${d.max_shared_runs ?? 1} runs`}</Pill>
                ) : d.exclusive ? (
                  <Pill tone="blue">exclusive</Pill>
                ) : null}
                {d.protect !== 'none' ? <Pill tone="yellow">{d.protect}</Pill> : null}
                {d.expose ? (
                  <Pill tone={d.all_projects || d.allowed_projects.length ? 'gray' : 'yellow'}>
                    {deviceProjectsText(d)}
                  </Pill>
                ) : null}
                {d.gpu?.unavailable ? <Pill tone="yellow">unavailable</Pill> : null}
                {d.lock_run_id ? <Pill tone="teal">{`locked · ${shortRun(d.lock_run_id).slice(4)}`}</Pill> : null}
              </div>
              <Button onClick={() => setEditing(d)} label={`Edit ${deviceTitle(d)}`}>
                Edit…
              </Button>
            </li>
          ))}
        </ul>
      )}
      {editing ? <DeviceDialog node={node} device={current ?? editing} onClose={() => setEditing(null)} /> : null}
    </Card>
  );
}

/** The owner's label, else the GPU model (task VM-189), else what discovery called it. */
export function deviceTitle(d: Pick<Device, 'label' | 'name' | 'match' | 'id'> & Partial<Pick<Device, 'gpu'>>): string {
  return d.label || d.gpu?.model || d.name || d.match.product || d.id;
}

/**
 * `0781:5567:4C530001` or `0403:6001 @1-2` (vendor:product:serial, else the USB port); empty when it is just the
 * device path shown next to it (`/dev/kvm`, task 522).
 */
/** One line of GPU facts (task VM-189; the model is the device title): `16 GB VRAM · nvidia 550.54.14 · #0`. */
export function gpuFacts(g: NonNullable<Device['gpu']>): string {
  const vram =
    g.vram_mb === null ? null : g.vram_mb >= 1024 ? `${Math.round(g.vram_mb / 102.4) / 10} GB` : `${g.vram_mb} MB`;
  return [vram ? `${vram} VRAM` : null, g.driver, g.index !== null ? `#${g.index}` : null].filter(Boolean).join(' · ');
}

/** The GPU's live use from the node's last heartbeat (task VM-191), matched by PCI address. */
export function gpuUsageOf(node: Pick<Node, 'last_heartbeat'>, d: Pick<Device, 'match'>): NodeGpuUsage | undefined {
  const usage = node.last_heartbeat?.gpu_usage;
  return d.match.path ? usage?.find((u) => u.pci === d.match.path) : undefined;
}

/** `in use 64% · 6.0 / 8.0 GB VRAM` (task VM-191); null when the tools tell nothing. */
export function gpuUsageText(u: NodeGpuUsage | undefined): string | null {
  if (!u) return null;
  const size = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.round(n)} MB`);
  const vram =
    u.vram_used_mb === null
      ? null
      : u.vram_total_mb
        ? `${size(u.vram_used_mb)} / ${size(u.vram_total_mb)} VRAM`
        : `${size(u.vram_used_mb)} VRAM used`;
  const parts = [u.utilization_pct === null ? null : `${Math.round(u.utilization_pct)}%`, vram].filter(Boolean);
  return parts.length ? `in use ${parts.join(' · ')}` : null;
}

export function deviceIdentity(d: Pick<Device, 'match'> & Partial<Pick<Device, 'dev_path'>>): string {
  const m = d.match;
  const vp = [m.vendor, m.product].filter(Boolean).join(':');
  if (m.serial) return `${vp}:${m.serial}`;
  const id = vp ? `${vp}${m.path ? ` @${m.path}` : ''}` : (m.path ?? '');
  return id === d.dev_path ? '' : id;
}

/** Who may use it (task 521): `all projects`, `no project yet`, `1 project`, `3 projects`. */
export function deviceProjectsText(d: Pick<Device, 'all_projects' | 'allowed_projects'>): string {
  if (d.all_projects) return 'all projects';
  const n = d.allowed_projects.length;
  return n === 0 ? 'no project yet' : `${n} project${n === 1 ? '' : 's'}`;
}

const PROTECT_HELP: Record<Device['protect'], string> = {
  none: 'runs may read and write it',
  readonly: 'runs get it read-only',
  'no-format': 'runs may write; the agent is told not to format or partition it',
};

/** Device settings (task 518): label, expose, exclusive, protect, the projects that may use it (task 521) — owner only. */
function DeviceDialog({ node, device: d, onClose }: { node: Node; device: Device; onClose: () => void }) {
  const qc = useQueryClient();
  // GPUs (task VM-273): how runs get it — one at a time, or up to `max_shared_runs` at once.
  const isGpu = d.kind === 'gpu';
  // The device follows live updates; a change made elsewhere fills every field the owner is not editing (VM-2633).
  const [state, setState] = useState(() => ({ base: d, form: deviceForm(d), newer: {} as Partial<DeviceForm> }));
  const rebase = (now: Device) => {
    const next = rebaseDeviceForm(state.form, state.base, now);
    setState({ base: now, form: next.form, newer: { ...state.newer, ...next.newer } });
    return next;
  };
  if (state.base.version < d.version) rebase(d);
  const { form, newer } = state;
  const { label, expose, exclusive, share, protect, max_shared_runs: maxShared } = form;
  const { all_projects: allProjects, allowed_projects: allowed } = form;
  const set = (patch: Partial<DeviceForm>) => setState((s) => ({ ...s, form: { ...s.form, ...patch } }));
  const newerNote = (k: 'label' | 'protect' | 'share' | 'max_shared_runs') =>
    newer[k] !== undefined && newer[k] !== form[k] ? (
      <span role="status" className="text-[12px] [overflow-wrap:anywhere] text-yellow">
        {`Changed elsewhere to: ${newer[k] || '(empty)'}`}
      </span>
    ) : null;
  const maxSharedNum = maxShared.trim() === '' ? null : Number(maxShared);
  const maxSharedBad =
    isGpu &&
    share === 'shared' &&
    maxSharedNum !== null &&
    (!Number.isInteger(maxSharedNum) || maxSharedNum < 1 || maxSharedNum > MAX_SHARED_RUNS_LIMIT);
  const projects = useProjects();
  const save = useMutation({
    // Compared with the device as it is now, not as this page last heard of it; false = check the form again.
    mutationFn: async () => {
      const { items } = await api.ops.getNodeDevices({ params: { id: node.id } });
      const now = (items as Device[]).find((x) => x.id === d.id);
      if (!now) throw new Error('The device is not on this node any more.');
      const next = rebase(now);
      if (Object.keys(next.newer).length) return false;
      const body = devicePatch(now, next.form);
      if (body) await api.ops.patchNodeDevice({ params: { id: node.id, dev: d.id }, body });
      return true;
    },
    onSuccess: (saved) => {
      void qc.invalidateQueries({ queryKey: NODES_KEYS.detail(node.id) });
      void qc.invalidateQueries({ queryKey: NODES_KEYS.list });
      if (saved) onClose();
    },
  });
  const box = 'h-4 w-4 accent-[var(--ac)]';
  return (
    <Dialog
      size="form"
      // The name the list shows (VM-705): the label or GPU model, not the raw PCI name.
      title={`Device: ${deviceTitle(d)}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending || maxSharedBad} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <p className="break-words font-mono text-[12px] text-tx3">
        {[d.kind, d.dev_path ?? 'unplugged', deviceIdentity(d)].filter(Boolean).join(' · ')}
      </p>
      <div className="mt-3 flex flex-col gap-3 text-[13px]">
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx2">Label — the name projects request it by</span>
          <input
            value={label}
            onChange={(e) => set({ label: e.target.value })}
            maxLength={100}
            placeholder={d.gpu?.model || d.name}
            className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[13px] placeholder:text-tx3 max-md:h-11 max-md:text-[16px]"
          />
          {newerNote('label')}
        </label>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className={`${box} mt-0.5`}
            checked={expose}
            onChange={(e) => set({ expose: e.target.checked })}
          />
          <span>
            Expose — runs may use it
            <span className="block text-[12px] text-tx3">New devices are never exposed until you say so.</span>
          </span>
        </label>
        {isGpu ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-[12px] text-tx2">Share — how runs get this GPU</span>
            <div>
              <Segmented
                label="GPU share"
                value={share}
                options={['exclusive', 'shared'] as const}
                onChange={(v) => set({ share: v })}
              />
            </div>
            {newerNote('share')}
            <span className="text-[12px] text-tx3">
              {share === 'exclusive'
                ? 'One run at a time: the run holding it locks it until it ends.'
                : 'Several runs at once, time-shared: they split its compute and VRAM, so set a VRAM limit on GPU tasks.'}
            </span>
            {share === 'shared' ? (
              <label className="flex flex-col gap-1">
                <span className="text-[12px] text-tx2">{`Max shared runs (1–${MAX_SHARED_RUNS_LIMIT}, empty = 1)`}</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={MAX_SHARED_RUNS_LIMIT}
                  value={maxShared}
                  onChange={(e) => set({ max_shared_runs: e.target.value })}
                  placeholder="1"
                  aria-invalid={maxSharedBad || undefined}
                  className="h-8 w-28 rounded-md border border-bd bg-s1 px-2 font-mono text-[13px] placeholder:text-tx3 max-md:h-11 max-md:text-[16px]"
                />
                {newerNote('max_shared_runs')}
                {maxSharedBad ? (
                  <span className="text-[12px] text-red">{`A whole number from 1 to ${MAX_SHARED_RUNS_LIMIT}.`}</span>
                ) : null}
              </label>
            ) : null}
          </div>
        ) : (
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className={`${box} mt-0.5`}
              checked={exclusive}
              onChange={(e) => set({ exclusive: e.target.checked })}
            />
            <span>
              Exclusive — one run at a time
              <span className="block text-[12px] text-tx3">The run holding it locks it until it ends.</span>
            </span>
          </label>
        )}
        <fieldset className="flex min-w-0 flex-col gap-1.5" aria-label="Projects">
          <legend className="mb-1 text-[12px] text-tx2">Projects — whose runs may use it</legend>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className={`${box} mt-0.5`}
              checked={allProjects}
              onChange={(e) => set({ all_projects: e.target.checked })}
            />
            <span>All projects</span>
          </label>
          {!allProjects ? (
            <div className="flex max-h-40 min-w-0 flex-col gap-1.5 overflow-y-auto overflow-x-hidden pl-6">
              {(projects.data ?? []).map((p) => (
                <label key={p.id} className="flex min-w-0 items-center gap-2">
                  <input
                    type="checkbox"
                    className={`${box} shrink-0`}
                    checked={allowed.includes(p.id)}
                    onChange={(e) =>
                      set({
                        allowed_projects: e.target.checked ? [...allowed, p.id] : allowed.filter((id) => id !== p.id),
                      })
                    }
                  />
                  <span className="min-w-0 truncate">{p.name}</span>
                  <span className="min-w-0 max-w-[40%] shrink-0 truncate font-mono text-[11px] text-tx3">{p.slug}</span>
                </label>
              ))}
              {projects.data && projects.data.length === 0 ? (
                <span className="text-[12px] text-tx3">No projects yet.</span>
              ) : null}
            </div>
          ) : null}
          {!allProjects && allowed.length === 0 ? (
            <span className="text-[12px] text-tx3">No run gets it until you pick a project.</span>
          ) : null}
        </fieldset>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx2">Protect</span>
          <select
            value={protect}
            onChange={(e) => set({ protect: e.target.value as Device['protect'] })}
            className="h-8 rounded-md border border-bd bg-s1 px-2 text-[13px] max-md:h-11"
          >
            {(['none', 'readonly', 'no-format'] as const).map((p) => (
              <option key={p} value={p}>{`${p} — ${PROTECT_HELP[p]}`}</option>
            ))}
          </select>
          {newerNote('protect')}
        </label>
      </div>
      {save.error ? <Note tone="red">{errorMessage(save.error)}</Note> : null}
      {save.data === false ? (
        <p role="alert" className="mt-3 text-[13px] text-red">
          Not saved: the device was changed elsewhere. Check the values and save again.
        </p>
      ) : null}
    </Dialog>
  );
}

/**
 * Rename (task VM-102): runs, logins, devices and placement use the node's id, so they keep working; the old name
 * still finds the node (API, CLI with a hint) and a re-join under the name in the machine's own config re-registers it.
 */
function RenameNode({ node, onClose }: { node: Node; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(node.name);
  const save = useMutation({
    mutationFn: () =>
      api.ops.patchNode(
        { params: { id: node.id }, body: { name: name.trim() } },
        { ifVersion: node.version },
      ) as Promise<Node>,
    onSuccess: (updated) => {
      qc.setQueryData(NODES_KEYS.detail(node.id), updated);
      void qc.invalidateQueries({ queryKey: ['nodes'] });
      onClose();
    },
  });
  const next = name.trim();
  const ok = next.length > 0 && next !== node.name;
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ok && !save.isPending) save.mutate();
  };
  return (
    <Dialog
      title={`Rename ${node.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || save.isPending} onClick={() => submit()}>
            Rename
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          New name
          <input
            className="h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 font-mono text-[13px] text-tx hover:border-tx3 max-md:h-11"
            value={name}
            autoFocus
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <p className="text-[12px] text-tx2">
          Runs, logins, devices and placement keep the node. The machine may keep its old name in its own config: a
          re-join under it re-registers this node.
        </p>
        {save.error ? <ErrorLine className="text-[13px]">{errorMessage(save.error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
