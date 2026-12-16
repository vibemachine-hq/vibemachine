/**
 * Run tab "Live" (task 185, SPEC §17.29, DESIGN `RunLive` / `RunLivePhone`): a control bar (Pause / Resume, time
 * limit ±30 min, live CPU/RAM limits) above the transcript with the Steer input, and a monitor column — resource meters
 * vs limits, the process tree with Kill per row, background jobs, listening ports with Open preview, child containers
 * with Stop (link to Containers) and "Now" (last tool call, subagent calls). Data: `GET /runs/:id/monitor` every 5 s,
 * actions `POST /runs/:id/control` (audited `run.control`).
 *
 * Task 394: the meters mark the run's resource request (used / request / limit); background jobs, ports, child
 * containers and the project's browser session are four small cards (2×2 where there is room); the agent's latest todo
 * list (TodoWrite / Codex plan) sits in the monitor column; phones pin the last steer message under the control bar.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BrowserSession, Node, Project, Run, RunActivityView, RunControlAction, RunMonitor } from '@vibem/shared';
import { Check, Circle, CircleDot, ExternalLink, Pause, Play, Square, Trash2, X } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { useRunActivity } from '../../ui/activity.js';
import { buildBlocks, withCompactionState, type Block, type Todo } from '../../transcript/model.js';
import { TranscriptView, useRunTranscript } from '../../transcript/Transcript.js';
import { mergeByTime, ownerBlocks, useOwnerInputs, useRunDelivery } from '../../transcript/owner.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill, ResourceMeter } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import {
  elapsed,
  LIVE_STATUSES,
  nextTimeLimit,
  processTree,
  runLimits,
  canShorten,
  limitSource,
  runDuration,
  timeLimit,
  type MonitorProcess,
} from './model.js';

export const monitorKey = (id: string) => ['runs', 'monitor', id] as const;

/** The agent's latest todo list: Claude `TodoWrite` input or a Codex plan block (newest wins). */
export function latestTodos(blocks: readonly Block[]): Todo[] | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.type === 'todos') return b.todos;
    if (b.type === 'tool' && b.name === 'TodoWrite') {
      const raw = (b.input as { todos?: unknown } | null)?.todos;
      if (!Array.isArray(raw)) continue;
      return raw.flatMap((t: { content?: unknown; status?: unknown }) =>
        typeof t?.content === 'string'
          ? [
              {
                text: t.content,
                status:
                  t.status === 'completed' || t.status === 'in_progress' ? (t.status as Todo['status']) : 'pending',
              },
            ]
          : [],
      );
    }
  }
  return null;
}

/** The newest steer message in the transcript (owner event `steer`). */
export function lastSteer(blocks: readonly Block[]): Extract<Block, { type: 'owner' }> | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.type === 'owner' && b.action === 'steer') return b;
  }
  return null;
}

/** Run control (`POST /runs/:id/control`): updates the run in the cache and refreshes the monitor. */
function useControl(run: Run) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: RunControlAction) => api.ops.controlRun({ params: { id: run.id }, body }) as Promise<Run>,
    onSuccess: (updated) => {
      qc.setQueryData(['runs', 'one', run.id], updated);
      void qc.invalidateQueries({ queryKey: monitorKey(run.id) });
      void qc.invalidateQueries({ queryKey: ['runs', 'list'] });
    },
  });
}

export function RunLive({
  run,
  project,
  steer,
  stop = null,
  offline = false,
}: {
  run: Run;
  project: Project;
  /** The Steer input (owned by the run page). */
  steer: React.ReactNode;
  /** Stop gracefully · Kill (owned by the run page; task 382). */
  stop?: React.ReactNode;
  /** The run's node is not connected (VM-1346): the transcript shows "node offline", not the pulsing live dot. */
  offline?: boolean;
}) {
  if (!LIVE_STATUSES.has(run.status)) {
    return (
      <Note>
        {`The run has ended (${run.status}). The Live view shows active runs only — see the `}
        <Link to="?tab=transcript" className="text-blue hover:underline">
          transcript
        </Link>
        .
      </Note>
    );
  }
  return <LiveBody key={run.id} run={run} project={project} steer={steer} stop={stop} offline={offline} />;
}

function LiveBody({
  run,
  project,
  steer,
  stop,
  offline,
}: {
  run: Run;
  project: Project;
  steer: React.ReactNode;
  stop: React.ReactNode;
  offline: boolean;
}) {
  const running = run.status === 'running';
  const monitor = useQuery({
    queryKey: monitorKey(run.id),
    queryFn: () => api.ops.getRunMonitor({ params: { id: run.id } }) as Promise<RunMonitor>,
    enabled: running,
    refetchInterval: (q) => (q.state.error ? false : 5000),
    retry: false,
  });
  const snap = useRunTranscript(run.id, true);
  // `facts` is mutated in place; the snapshot object changes with every update.
  const inputs = useOwnerInputs(run.id);
  const delivery = useRunDelivery(run.id);
  const blocks = useMemo(
    () =>
      withCompactionState(
        mergeByTime(buildBlocks(snap.items, snap.facts), ownerBlocks(inputs.data ?? [], delivery.data?.items)),
        true,
      ),
    [snap, inputs.data, delivery.data],
  );
  const todos = latestTodos(blocks);
  const steered = lastSteer(blocks);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ControlBar run={run} project={project} stop={stop} />
      {steered ? (
        <Card className="px-3 py-2 md:hidden">
          <p className="font-mono text-[11px] text-tx3">{`${steered.by ?? 'owner'} · steer · ${ago(steered.at)}`}</p>
          <p className="line-clamp-3 text-[13px] break-words">{steered.text}</p>
        </Card>
      ) : null}
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-3 max-lg:order-2">
          <TranscriptView
            blocks={blocks}
            live
            offline={offline}
            boxed
            loading={snap.loading}
            error={snap.error ? errorMessage(snap.error) : null}
            onRetry={() => void snap.retry()}
          />
          {steer}
        </div>
        <div className="flex min-w-0 flex-col gap-3 max-lg:order-1" aria-label="Run monitor">
          {!running ? (
            <Note>{`The run is ${run.status}; the monitor starts when it runs.`}</Note>
          ) : monitor.error ? (
            // VM-617: a failed request keeps the cards (limits from the run, '–' for live values) under a notice.
            <MonitorFailed run={run} project={project} error={monitor.error} stale={monitor.data ?? null} />
          ) : !monitor.data ? (
            <Note>Loading…</Note>
          ) : (
            <MonitorColumn run={run} project={project} m={monitor.data} />
          )}
          {todos && todos.length ? <TodoCard todos={todos} /> : null}
        </div>
      </div>
    </div>
  );
}

/**
 * What a failed `GET /runs/:id/monitor` means, in plain words (task VM-617): the node's raw error is kept as the detail.
 * `node` is the run's node name when known.
 */
export function monitorProblem(err: unknown, node: string | null): { text: string; detail: string | null } {
  const who = node ?? "The run's node";
  if (err instanceof ApiError && err.status === 0) {
    return { text: 'The master is not reachable; live resources unavailable.', detail: null };
  }
  const raw = errorMessage(err);
  if (/docker|\.sock\b/i.test(raw))
    return { text: `${who} cannot reach Docker; live resources unavailable.`, detail: raw };
  return { text: `${who} did not report the run's live resources.`, detail: raw };
}

/** A monitor without live values (task VM-617): the cards keep their places, the agent's activity from the master. */
export function unavailableMonitor(
  run: Run,
  node: string | null,
  error: string,
  agent: RunActivityView | null | undefined,
): RunMonitor {
  return {
    run_id: run.id,
    collected_at: new Date().toISOString(),
    container: null,
    processes: [],
    ports: [],
    children: [],
    error,
    node_id: run.node_id ?? '',
    node_name: node ?? '–',
    status: run.status,
    agent: agent ?? {
      last_tool: null,
      subagent_calls: 0,
      last_event_at: null,
      background: [],
      wake: null,
      waiting: false,
    },
    previews: [],
  };
}

function MonitorFailed({
  run,
  project,
  error,
  stale,
}: {
  run: Run;
  project: Project;
  error: unknown;
  /** The last snapshot that arrived, if any: shown (with its age) rather than blanks. */
  stale: RunMonitor | null;
}) {
  const qc = useQueryClient();
  const node = useQuery({
    queryKey: ['nodes', 'detail', run.node_id ?? ''],
    queryFn: () => api.ops.getNode({ params: { id: run.node_id! } }) as Promise<Node>,
    enabled: Boolean(run.node_id) && !stale,
    staleTime: 60_000,
  });
  const activity = useRunActivity(run.id, run.status).data;
  const name = stale?.node_name ?? node.data?.name ?? null;
  const problem = monitorProblem(error, name);
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    setRetrying(true);
    void qc.refetchQueries({ queryKey: monitorKey(run.id) }).finally(() => setRetrying(false));
  };
  return (
    <>
      <MonitorNotice
        role="alert"
        text={problem.text}
        detail={problem.detail}
        action={
          <Button label="Retry the monitor" disabled={retrying} onClick={retry}>
            {retrying ? 'Retrying…' : 'Retry'}
          </Button>
        }
      />
      <MonitorColumn
        run={run}
        project={project}
        m={stale ? { ...stale, error: null } : unavailableMonitor(run, name, problem.text, activity)}
        notice={false}
      />
    </>
  );
}

/**
 * A framed notice at the top of the monitor column (VM-617, VM-373): red-bordered card in line with the cards below,
 * the plain-words text, an optional mono detail and an optional action. `role` is `alert` for a failed request and
 * `status` for a known state the monitor reports itself (the node is not connected).
 */
function MonitorNotice({
  role,
  text,
  detail = null,
  action = null,
}: {
  role: 'alert' | 'status';
  text: string;
  detail?: string | null;
  action?: React.ReactNode;
}) {
  return (
    <div role={role} className="flex min-w-0 items-start gap-3 rounded-lg border border-red/40 bg-s1 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold text-red">{text}</p>
        {detail ? (
          <p className="mt-0.5 truncate font-mono text-[11px] text-tx3" title={detail}>
            {detail}
          </p>
        ) : null}
      </div>
      {action}
    </div>
  );
}

/** The run's time limit: its own control override, else the project's effective `modes.<mode>.max_run_minutes`. */
export function useModeTimeLimit(run: Run, project: Project): number | null {
  return useRunLimit(run, project).limit;
}

/** The run's limit, its source (task VM-171) and the mode's limit in today's config. */
export function useRunLimit(run: Run, project: Project): { limit: number | null; source: string } {
  const config = useQuery({
    queryKey: ['config', 'project', project.id, 'effective'],
    queryFn: async () =>
      (
        (await api.ops.getProjectConfig({ params: { id: project.id }, query: { effective: true } as never })) as {
          effective?: { modes?: Record<string, { max_run_minutes?: number }> };
        }
      ).effective ?? null,
    staleTime: 60_000,
  });
  const now = config.data?.modes?.[run.mode]?.max_run_minutes;
  return { limit: timeLimit(run, now), source: limitSource(run, now) };
}

function ControlBar({ run, project, stop }: { run: Run; project: Project; stop: React.ReactNode }) {
  const control = useControl(run);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const paused = run.control?.paused_at ?? null;
  const ran = run.started_at ? (Date.now() - Date.parse(run.started_at)) / 60_000 : 0;
  const limit = useModeTimeLimit(run, project);
  const lim = runLimits(run);
  const running = run.status === 'running';
  const setTime = (delta: number) =>
    control.mutate({ action: 'time_limit', max_run_minutes: nextTimeLimit(limit, delta, ran) });
  return (
    <Card className="px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2" role="toolbar" aria-label="Run control">
        {paused ? (
          <Button
            kind="primary"
            label="Resume run"
            disabled={!running || control.isPending}
            onClick={() => control.mutate({ action: 'resume' })}
          >
            <Play size={14} aria-hidden="true" /> Resume run
          </Button>
        ) : (
          <Button
            label="Pause run"
            disabled={!running || control.isPending}
            onClick={() => control.mutate({ action: 'pause' })}
          >
            <Pause size={14} aria-hidden="true" /> Pause run
          </Button>
        )}
        {paused ? (
          <Pill tone="yellow" title={fullTime(paused)}>
            {`paused ${ago(paused)}`}
          </Pill>
        ) : null}
        <span className="mx-1 h-6 w-px bg-bd max-md:hidden" aria-hidden="true" />
        {/* Phone (task 398): Pause and "ran" share the first line, then one full line per group. */}
        <span className="flex items-center gap-1 text-[12px] text-tx2 max-md:order-1 max-md:w-full">
          <span className="max-md:flex-1">Time limit</span>
          <Button
            label="Time limit minus 30 minutes"
            disabled={!running || control.isPending || !canShorten(limit, ran)}
            onClick={() => setTime(-30)}
          >
            −30
          </Button>
          <span className="min-w-[64px] text-center font-mono text-tx" aria-label="Time limit">
            {limit ? `${limit} min` : 'none'}
          </span>
          <Button
            label="Time limit plus 30 minutes"
            disabled={!running || control.isPending}
            onClick={() => setTime(30)}
          >
            +30
          </Button>
        </span>
        <span className="mx-1 h-6 w-px bg-bd max-md:hidden" aria-hidden="true" />
        <span className="flex items-center gap-2 text-[12px] text-tx2 max-md:order-1 max-md:w-full">
          <span className="font-mono whitespace-nowrap max-md:flex-1">
            {lim.cpus || lim.memory_mb
              ? `${lim.cpus ?? '–'} CPU · ${lim.memory_mb ? `${lim.memory_mb} MB` : '–'}`
              : 'node default limits'}
          </span>
          <Button disabled={!running} onClick={() => setLimitsOpen(true)}>
            Limits…
          </Button>
        </span>
        {/* The run header's duration format (VM-1238): `1h 48m`, not `ran 108 min`. */}
        <span className="ml-auto text-[12px] text-tx3">{`ran ${runDuration(run) ?? '0s'}`}</span>
        {stop ? <span className="flex items-center gap-2 max-md:order-1 max-md:w-full">{stop}</span> : null}
      </div>
      {control.error ? <ErrorLine className="mt-1 text-[12px]">{errorMessage(control.error)}</ErrorLine> : null}
      {limitsOpen ? <LimitsDialog run={run} onClose={() => setLimitsOpen(false)} /> : null}
    </Card>
  );
}

function LimitsDialog({ run, onClose }: { run: Run; onClose: () => void }) {
  const control = useControl(run);
  const lim = runLimits(run);
  const [cpus, setCpus] = useState(lim.cpus?.toString() ?? '');
  const [mem, setMem] = useState(lim.memory_mb?.toString() ?? '');
  const c = Number(cpus);
  const m = Number(mem);
  // Apply needs a change (task 355): an empty dialog (no per-run limits yet) cannot be applied as is.
  const changed = cpus !== (lim.cpus?.toString() ?? '') || mem !== (lim.memory_mb?.toString() ?? '');
  const valid =
    (cpus !== '' || mem !== '') &&
    changed &&
    (cpus === '' || (c > 0 && c <= 256)) &&
    (mem === '' || (Number.isInteger(m) && m >= 64));
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!valid) return;
    control.mutate(
      { action: 'limits', ...(cpus ? { cpus: c } : {}), ...(mem ? { memory_mb: m } : {}) },
      { onSuccess: onClose },
    );
  };
  const field = 'h-9 w-full rounded-md border border-bd bg-bg px-2.5 font-mono text-[13px] text-tx max-md:h-11';
  return (
    <Dialog
      title="Live limits"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!valid || control.isPending} onClick={() => submit()}>
            Apply
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p>Changes the running container at once, within the node&apos;s per-run maximum.</p>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">CPUs</span>
          <input
            aria-label="CPUs"
            inputMode="decimal"
            value={cpus}
            placeholder={lim.cpus ? undefined : 'node default'}
            onChange={(e) => setCpus(e.target.value)}
            className={field}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Memory (MB, at least 64)</span>
          <input
            aria-label="Memory MB"
            inputMode="numeric"
            value={mem}
            placeholder={lim.memory_mb ? undefined : 'node default'}
            onChange={(e) => setMem(e.target.value)}
            className={field}
          />
        </label>
        {control.error ? <ErrorLine>{errorMessage(control.error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** Empty monitor cards are left out on phones (VM-623, DESIGN 'Run monitor panel' phone). */
const PHONE_HIDDEN = 'max-md:hidden';

function MonitorColumn({
  run,
  project,
  m,
  notice = true,
}: {
  run: Run;
  project: Project;
  m: RunMonitor;
  /** Show `m.error` as a framed notice above the cards (off when the caller frames it itself, VM-617). */
  notice?: boolean;
}) {
  const lim = runLimits(run);
  // No per-run CPU limit: scale against the node's cores (task 354), so the bar is never empty beside "150%".
  const memLimit = m.container?.memory_limit_mb ?? lim.memory_mb;
  const node = useQuery({
    queryKey: ['nodes', 'detail', m.node_id],
    queryFn: () => api.ops.getNode({ params: { id: m.node_id } }) as Promise<Node>,
    enabled: !lim.cpus || !memLimit,
    staleTime: 60_000,
  });
  const nodeCpus = node.data?.last_heartbeat?.cpus ?? null;
  const cpus = lim.cpus ?? nodeCpus;
  const cpu = m.processes.reduce((s, p) => s + p.cpu_pct, 0);
  const cpuMax = (cpus ?? 0) * 100;
  // No memory limit either: scale RAM against the node's memory like CPU (task 365).
  const nodeRam = memLimit ? null : (node.data?.last_heartbeat?.ram?.total_mb ?? null);
  const memMax = memLimit ?? (nodeRam ? Math.round(nodeRam) : null);
  const background = m.processes.filter((p) => p.background);
  // The placement request (task 394): a tick between used and limit, only when it is below the bar's maximum.
  const req = run.resources?.requests;
  const cpuTick = req && cpuMax && req.cpus * 100 < cpuMax ? ((req.cpus * 100) / cpuMax) * 100 : null;
  const memTick = req && memMax && req.memory_mb < memMax ? (req.memory_mb / memMax) * 100 : null;
  return (
    <>
      {/* VM-373: a framed notice in the column, not bare red text above the cards. */}
      {m.error && notice ? <MonitorNotice role="status" text={m.error} /> : null}
      <Card>
        <CardHeader
          title="Resources"
          // A disconnected node sends no samples: no "just now" beside the error (task 398).
          right={m.error ? null : <span title={fullTime(m.collected_at)}>{ago(m.collected_at)}</span>}
        />
        <div className="flex flex-col gap-1.5 px-4 py-3">
          <ResourceMeter
            label="CPU"
            pct={cpuMax && !m.error ? (cpu / cpuMax) * 100 : null}
            value={`${m.error ? '–' : `${Math.round(cpu)}%`}${lim.cpus ? ` / ${lim.cpus} CPU` : nodeCpus ? ` / ${nodeCpus} CPU (node)` : ''}`}
            tick={cpuTick}
            tickTitle={req ? `request ${req.cpus} CPU` : undefined}
          />
          <ResourceMeter
            label="RAM"
            tone="teal"
            pct={m.container?.memory_mb != null && memMax ? (m.container.memory_mb / memMax) * 100 : null}
            value={`${m.container?.memory_mb != null ? Math.round(m.container.memory_mb) : '–'} / ${memMax ?? '–'} MB${memLimit ? '' : memMax ? ' (node)' : ''}`}
            tick={memTick}
            tickTitle={req ? `request ${req.memory_mb} MB` : undefined}
          />
          <p className="text-[12px] text-tx3">
            {m.error
              ? m.node_name
              : `${plural(m.processes.length, 'process', 'processes')}${m.container?.pids != null ? ` · ${m.container.pids} pids` : ''} · ${m.node_name}`}
          </p>
        </div>
      </Card>
      <ProcessCard run={run} list={m.processes} unavailable={Boolean(m.error)} />
      {/* Four small cards (task 394): 2×2 when the column is wide (phones, tablets, very wide screens). Phones leave
          empty ones out (VM-623), so the transcript and the steer box are not under a stack of 'None' cards. */}
      <div className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-1 2xl:grid-cols-2">
        <Card className={background.length === 0 && !m.error ? PHONE_HIDDEN : ''}>
          <CardHeader
            title="Background jobs"
            right={<span className="font-mono">{m.error ? '–' : background.length}</span>}
          />
          {background.length === 0 ? (
            <p className="px-4 py-2.5 text-[12px] text-tx3">{m.error ? NO_LIVE_DATA : 'None left running.'}</p>
          ) : (
            <ul className="divide-y divide-bd">
              {background.map((p) => (
                <li key={p.pid} className="flex min-w-0 items-center gap-2 px-4 py-1.5 text-[12px]">
                  <span className="w-12 shrink-0 font-mono text-tx3">{p.pid}</span>
                  <span className="min-w-0 flex-1 truncate font-mono" title={p.cmd}>
                    {p.cmd}
                  </span>
                  <span className="shrink-0 text-tx3">{elapsed(p.elapsed_s)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card className={m.ports.length === 0 && !m.error ? PHONE_HIDDEN : ''}>
          <CardHeader title="Ports" right={<span className="font-mono">{m.error ? '–' : m.ports.length}</span>} />
          {m.ports.length === 0 ? (
            <p className="px-4 py-2.5 text-[12px] text-tx3">{m.error ? NO_LIVE_DATA : 'Nothing listening.'}</p>
          ) : (
            <ul className="divide-y divide-bd">
              {m.ports.map((p) => {
                const preview = m.previews.find((x) => x.port === p.port);
                return (
                  <li
                    key={`${p.address}:${p.port}`}
                    className="flex min-w-0 items-center gap-2 px-4 py-1.5 text-[12px]"
                  >
                    <span className="font-mono text-tx">{p.port}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-tx3">{`${p.address}${p.pid ? ` · pid ${p.pid}` : ''}`}</span>
                    {preview ? (
                      <a
                        href={preview.path}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex shrink-0 items-center gap-1 font-semibold text-blue hover:underline max-md:h-11"
                      >
                        Open preview <ExternalLink size={12} aria-hidden="true" />
                      </a>
                    ) : (
                      <span className="shrink-0 text-tx3" title="Not in the project's preview.ports">
                        no preview
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
        <ChildrenCard run={run} project={project} m={m} />
        <BrowserCard project={project} />
      </div>
      <Card>
        <CardHeader title="Now" />
        <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 px-4 py-2.5 text-[12px]">
          {/* One format for both times (VM-623): relative, the absolute time on hover; the tool name in mono. */}
          <dt className="text-tx3">Last tool call</dt>
          <dd className="min-w-0 truncate">
            {m.agent.last_tool ? (
              <>
                <span className="font-mono">{m.agent.last_tool.name}</span>
                {' · '}
                <span title={fullTime(m.agent.last_tool.at)}>{ago(m.agent.last_tool.at)}</span>
              </>
            ) : (
              '—'
            )}
          </dd>
          <dt className="text-tx3">Subagent calls</dt>
          {/* No measured-looking zero without live data (VM-373, VM-1238). */}
          <dd className="font-mono">{m.error ? '—' : m.agent.subagent_calls}</dd>
          <dt className="text-tx3">Last event</dt>
          <dd title={m.agent.last_event_at ? fullTime(m.agent.last_event_at) : undefined}>
            {m.agent.last_event_at ? ago(m.agent.last_event_at) : '—'}
          </dd>
        </dl>
      </Card>
    </>
  );
}

/** Empty-card text while the node sends no live data (disconnected, or the monitor request failed: VM-617). */
const NO_LIVE_DATA = 'Not available: no live data from the node.';

function ProcessCard({ run, list, unavailable }: { run: Run; list: MonitorProcess[]; unavailable: boolean }) {
  const control = useControl(run);
  const [killing, setKilling] = useState<MonitorProcess | null>(null);
  const tree = processTree(list);
  return (
    <Card>
      <CardHeader title="Processes" right={<span className="font-mono">{unavailable ? '–' : list.length}</span>} />
      {control.error ? <ErrorLine className="px-4 pt-2 text-[12px]">{errorMessage(control.error)}</ErrorLine> : null}
      {list.length === 0 ? (
        <p className="px-4 py-2.5 text-[12px] text-tx3">{unavailable ? NO_LIVE_DATA : 'No processes reported yet.'}</p>
      ) : null}
      <ul aria-label="Process tree" className="max-h-[360px] divide-y divide-bd overflow-y-auto">
        {tree.map(({ p, depth }) => (
          <li key={p.pid} className="flex min-w-0 items-center gap-2 px-3 py-1 text-[12px]">
            <span className="w-11 shrink-0 text-right font-mono text-tx3">{p.pid}</span>
            <span
              className="line-clamp-2 min-w-0 flex-1 font-mono [overflow-wrap:anywhere]"
              style={{ paddingLeft: Math.min(depth, 6) * 12 }}
              title={p.cmd}
            >
              {depth ? <span className="text-tx3">└ </span> : null}
              {p.cmd}
            </span>
            {p.background ? <Pill tone="yellow">bg</Pill> : null}
            <span className="w-10 shrink-0 text-right font-mono text-tx2">{`${Math.round(p.cpu_pct)}%`}</span>
            <span className="w-14 shrink-0 text-right font-mono text-tx2">{`${Math.round(p.rss_mb)} MB`}</span>
            {p.pid > 1 ? (
              <button
                type="button"
                aria-label={`Kill process ${p.pid}`}
                title="Kill"
                onClick={() => setKilling(p)}
                className="flex size-7 shrink-0 items-center justify-center rounded text-tx3 hover:bg-s2 hover:text-red max-md:size-10"
              >
                <X size={14} aria-hidden="true" />
              </button>
            ) : (
              <span className="size-7 shrink-0 max-md:size-10" aria-hidden="true" />
            )}
          </li>
        ))}
      </ul>
      {killing ? (
        <Dialog
          title={`Kill process ${killing.pid}?`}
          onClose={() => setKilling(null)}
          actions={
            <>
              <Button onClick={() => setKilling(null)}>Cancel</Button>
              <Button
                kind="danger"
                disabled={control.isPending}
                onClick={() =>
                  control.mutate(
                    { action: 'kill', pid: killing.pid, group: true },
                    { onSettled: () => setKilling(null) },
                  )
                }
              >
                Kill group
              </Button>
              <Button
                kind="danger"
                disabled={control.isPending}
                onClick={() =>
                  control.mutate({ action: 'kill', pid: killing.pid }, { onSettled: () => setKilling(null) })
                }
              >
                Kill process
              </Button>
            </>
          }
        >
          <p className="mb-1 font-mono text-[12px] break-all text-tx">{killing.cmd}</p>
          SIGTERM, then SIGKILL after 5 s. The agent sees the process end; the action is audited.
        </Dialog>
      ) : null}
    </Card>
  );
}

function ChildrenCard({ run, project, m }: { run: Run; project: Project; m: RunMonitor }) {
  const control = useControl(run);
  const [removing, setRemoving] = useState<RunMonitor['children'][number] | null>(null);
  const removingRunning = removing?.state === 'running';
  return (
    <Card className={m.children.length === 0 && !m.error && !control.error ? PHONE_HIDDEN : ''}>
      <CardHeader
        title="Child containers"
        right={
          // A count like the other cards; the Containers tab link moves under the list (task 401).
          <span className="font-mono">{m.error ? '–' : m.children.length}</span>
        }
      />
      {control.error ? <ErrorLine className="px-4 pt-2 text-[12px]">{errorMessage(control.error)}</ErrorLine> : null}
      {m.children.length === 0 ? (
        <p className="px-4 py-2.5 text-[12px] text-tx3">{m.error ? NO_LIVE_DATA : 'None started by this run.'}</p>
      ) : null}
      <ul className="divide-y divide-bd">
        {m.children.map((c) => {
          const running = c.state === 'running';
          return (
            <li key={c.id} className="flex min-w-0 items-center gap-2 px-4 py-1.5 text-[12px]">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-mono" title={c.name}>
                  {c.name}
                </span>
                <span className="truncate font-mono text-[11px] text-tx3">{c.image}</span>
              </span>
              <Pill tone={running ? 'green' : 'gray'}>{c.state}</Pill>
              <Button
                kind="danger"
                label={running ? `Stop and remove ${c.name}` : `Remove ${c.name}`}
                title={running ? 'Stop and remove' : 'Remove'}
                disabled={control.isPending}
                onClick={() => setRemoving(c)}
              >
                {running ? <Square size={14} aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
              </Button>
            </li>
          );
        })}
      </ul>
      <p className="border-t border-bd px-4 py-1.5 text-[12px]">
        <Link
          to={`/projects/${encodeURIComponent(project.slug)}/workbench/containers`}
          className="text-blue hover:underline"
        >
          All containers of {project.name}
        </Link>
      </p>
      {removing ? (
        <Dialog
          title={removingRunning ? `Stop and remove ${removing.name}?` : `Remove ${removing.name}?`}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <Button onClick={() => setRemoving(null)}>Cancel</Button>
              <Button
                kind="danger"
                disabled={control.isPending}
                onClick={() =>
                  control.mutate(
                    { action: 'stop_container', container: removing.id },
                    { onSettled: () => setRemoving(null) },
                  )
                }
              >
                {removingRunning ? 'Stop and remove' : 'Remove'}
              </Button>
            </>
          }
        >
          {removingRunning
            ? 'The child container is stopped and removed; the agent sees it disappear. The action is audited.'
            : 'The exited child container and its logs are removed. The action is audited.'}
        </Dialog>
      ) : null}
    </Card>
  );
}

/** The project's built-in browser sessions (SPEC §14.1, task 165): view in the Workbench, close. */
function BrowserCard({ project }: { project: Project }) {
  const qc = useQueryClient();
  const sessions = useQuery({
    queryKey: ['browsers', 'project', project.id],
    queryFn: async () =>
      (await api.ops.listBrowsers({ query: { filter: { project_id: project.id }, limit: 20 } }))
        .items as BrowserSession[],
    refetchInterval: 30_000,
    retry: false,
  });
  const close = useMutation({
    mutationFn: (id: string) => api.ops.closeBrowser({ params: { id } }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['browsers'] }),
  });
  const list = sessions.data ?? [];
  return (
    <Card className={list.length === 0 && !sessions.error ? PHONE_HIDDEN : ''}>
      <CardHeader title="Browser session" right={<span className="font-mono">{list.length}</span>} />
      {sessions.error ? (
        <p className="px-4 py-2.5 text-[12px] text-tx3">{`Unavailable: ${errorMessage(sessions.error)}`}</p>
      ) : list.length === 0 ? (
        <p className="px-4 py-2.5 text-[12px] text-tx3">{sessions.data ? 'No browser open.' : 'Loading…'}</p>
      ) : (
        <ul className="divide-y divide-bd">
          {list.map((b) => (
            <li key={b.id} className="flex min-w-0 items-center gap-2 px-4 py-1.5 text-[12px]">
              <span className="min-w-0 flex-1 truncate font-mono" title={b.browser ?? undefined}>
                {`${b.node_name} · ${b.memory_mb} MB${b.idle_minutes ? ` · idle ${b.idle_minutes} min` : ''}`}
              </span>
              <Link
                to={`/projects/${encodeURIComponent(project.slug)}/workbench/browser`}
                className="shrink-0 font-semibold text-blue hover:underline max-md:inline-flex max-md:h-11 max-md:items-center"
              >
                view
              </Link>
              <Button
                square
                label={`Close the browser on ${b.node_name}`}
                title="Close"
                disabled={close.isPending}
                onClick={() => close.mutate(b.id)}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {close.error ? <ErrorLine className="px-4 pb-2 text-[12px]">{errorMessage(close.error)}</ErrorLine> : null}
    </Card>
  );
}

const TODO_ICON = {
  completed: <Check size={13} className="text-green" aria-hidden="true" />,
  in_progress: <CircleDot size={13} className="text-blue" aria-hidden="true" />,
  pending: <Circle size={13} className="text-tx3" aria-hidden="true" />,
} as const;

/** The agent's latest todo list (TodoWrite / Codex plan). */
export function TodoCard({ todos }: { todos: readonly Todo[] }) {
  const done = todos.filter((t) => t.status === 'completed').length;
  return (
    <Card>
      {/* The transcript's name and count for the same list (VM-1238): its rows are the history, this is the latest. */}
      <CardHeader title="Todos" right={<span className="font-mono">{`${done}/${todos.length} done`}</span>} />
      <ul aria-label="Agent todo list" className="flex flex-col gap-1 px-4 py-2.5 text-[12px]">
        {todos.map((t, i) => (
          <li key={`${i}-${t.text}`} className="flex min-w-0 items-start gap-2">
            <span className="mt-0.5 shrink-0">{TODO_ICON[t.status]}</span>
            <span className="sr-only">{`(${t.status.replace('_', ' ')})`}</span>
            <span
              className={`min-w-0 break-words ${t.status === 'completed' ? 'text-tx3 line-through' : t.status === 'in_progress' ? 'font-semibold' : 'text-tx2'}`}
            >
              {t.text}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
