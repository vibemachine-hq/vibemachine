/**
 * Run tab "Live" (task 185, SPEC §17.29, DESIGN `RunLive` / `RunLivePhone`): a control bar (Pause / Resume, time
 * limit ±30 min, live CPU/RAM limits) above the transcript with the Steer input, and a monitor column — resource meters
 * vs limits, the process tree with Kill per row, background jobs, listening ports with Open preview, child containers
 * with Stop (link to Containers) and "Now" (last tool call, subagent calls). Data: `GET /runs/:id/monitor` every 5 s,
 * actions `POST /runs/:id/control` (audited `run.control`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Node, Project, Run, RunControlAction, RunMonitor } from '@vibem/shared';
import { ExternalLink, Pause, Play, Square, Trash2, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { RunTranscript } from '../../transcript/Transcript.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill, ResourceMeter } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import {
  elapsed,
  LIVE_STATUSES,
  nextTimeLimit,
  processTree,
  runLimits,
  timeLimit,
  type MonitorProcess,
} from './model.js';

export const monitorKey = (id: string) => ['runs', 'monitor', id] as const;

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
}: {
  run: Run;
  project: Project;
  /** The Steer input (owned by the run page). */
  steer: React.ReactNode;
  /** Stop gracefully · Kill (owned by the run page; task 382). */
  stop?: React.ReactNode;
}) {
  const running = run.status === 'running';
  const monitor = useQuery({
    queryKey: monitorKey(run.id),
    queryFn: () => api.ops.getRunMonitor({ params: { id: run.id } }) as Promise<RunMonitor>,
    enabled: running,
    refetchInterval: (q) => (q.state.error ? false : 5000),
    retry: false,
  });
  if (!LIVE_STATUSES.has(run.status)) {
    return (
      <Note>{`The run has ended (${run.status}). The Live view shows active runs only — see the transcript.`}</Note>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ControlBar run={run} project={project} stop={stop} />
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-3 max-lg:order-2">
          <RunTranscript key={run.id} runId={run.id} live boxed />
          {steer}
        </div>
        <div className="flex min-w-0 flex-col gap-3 max-lg:order-1" aria-label="Run monitor">
          {!running ? (
            <Note>{`The run is ${run.status}; the monitor starts when it runs.`}</Note>
          ) : monitor.error ? (
            <Note tone="red">{`Monitor unavailable: ${errorMessage(monitor.error)}`}</Note>
          ) : !monitor.data ? (
            <Note>Loading…</Note>
          ) : (
            <MonitorColumn run={run} project={project} m={monitor.data} />
          )}
        </div>
      </div>
    </div>
  );
}

/** The run's time limit: its own control override, else the project's effective `modes.<mode>.max_run_minutes`. */
export function useModeTimeLimit(run: Run, project: Project): number | null {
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
  return timeLimit(run, config.data?.modes?.[run.mode]?.max_run_minutes);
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
            <Play size={14} aria-hidden="true" /> Resume
          </Button>
        ) : (
          <Button
            label="Pause run"
            disabled={!running || control.isPending}
            onClick={() => control.mutate({ action: 'pause' })}
          >
            <Pause size={14} aria-hidden="true" /> Pause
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
            disabled={!running || control.isPending}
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
        <span className="ml-auto text-[12px] text-tx3">{`ran ${Math.floor(ran)} min`}</span>
        {stop ? <span className="flex items-center gap-2 max-md:order-1 max-md:w-full">{stop}</span> : null}
      </div>
      {control.error ? <p className="mt-1 text-[12px] text-red">{errorMessage(control.error)}</p> : null}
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
        {control.error ? <p className="text-red">{errorMessage(control.error)}</p> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function MonitorColumn({ run, project, m }: { run: Run; project: Project; m: RunMonitor }) {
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
  return (
    <>
      {m.error ? <Note tone="red">{m.error}</Note> : null}
      <Card>
        <CardHeader
          title="Resources"
          // A disconnected node sends no samples: no "just now" beside the error (task 398).
          right={m.error ? null : <span title={fullTime(m.collected_at)}>{ago(m.collected_at)}</span>}
        />
        <div className="flex flex-col gap-1.5 px-4 py-3">
          <ResourceMeter
            label="CPU"
            pct={cpuMax ? (cpu / cpuMax) * 100 : null}
            value={`${Math.round(cpu)}%${lim.cpus ? ` / ${lim.cpus} CPU` : nodeCpus ? ` / ${nodeCpus} CPU (node)` : ''}`}
          />
          <ResourceMeter
            label="RAM"
            tone="teal"
            pct={m.container?.memory_mb != null && memMax ? (m.container.memory_mb / memMax) * 100 : null}
            value={`${m.container?.memory_mb != null ? Math.round(m.container.memory_mb) : '–'} / ${memMax ?? '–'} MB${memLimit ? '' : memMax ? ' (node)' : ''}`}
          />
          <p className="text-[12px] text-tx3">
            {`${plural(m.processes.length, 'process', 'processes')}${m.container?.pids != null ? ` · ${m.container.pids} pids` : ''} · ${m.node_name}`}
          </p>
        </div>
      </Card>
      <ProcessCard run={run} list={m.processes} unavailable={Boolean(m.error)} />
      {background.length ? (
        <Card>
          <CardHeader title="Background jobs" right={<span className="font-mono">{background.length}</span>} />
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
        </Card>
      ) : null}
      <Card>
        <CardHeader title="Ports" right={<span className="font-mono">{m.ports.length}</span>} />
        {m.ports.length === 0 ? (
          <p className="px-4 py-2.5 text-[12px] text-tx3">Nothing listening.</p>
        ) : (
          <ul className="divide-y divide-bd">
            {m.ports.map((p) => {
              const preview = m.previews.find((x) => x.port === p.port);
              return (
                <li key={`${p.address}:${p.port}`} className="flex min-w-0 items-center gap-2 px-4 py-1.5 text-[12px]">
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
      {m.children.length ? <ChildrenCard run={run} project={project} m={m} /> : null}
      <Card>
        <CardHeader title="Now" />
        <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1 px-4 py-2.5 text-[12px]">
          <dt className="text-tx3">Last tool call</dt>
          <dd className="min-w-0 truncate font-mono">
            {m.agent.last_tool ? `${m.agent.last_tool.name} · ${ago(m.agent.last_tool.at)}` : '—'}
          </dd>
          <dt className="text-tx3">Subagent calls</dt>
          <dd className="font-mono">{m.agent.subagent_calls}</dd>
          <dt className="text-tx3">Last event</dt>
          <dd title={m.agent.last_event_at ? fullTime(m.agent.last_event_at) : undefined}>
            {ago(m.agent.last_event_at)}
          </dd>
        </dl>
      </Card>
    </>
  );
}

function ProcessCard({ run, list, unavailable }: { run: Run; list: MonitorProcess[]; unavailable: boolean }) {
  const control = useControl(run);
  const [killing, setKilling] = useState<MonitorProcess | null>(null);
  const tree = processTree(list);
  return (
    <Card>
      <CardHeader title="Processes" right={<span className="font-mono">{list.length}</span>} />
      {control.error ? <p className="px-4 pt-2 text-[12px] text-red">{errorMessage(control.error)}</p> : null}
      {list.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">
          {unavailable ? 'Not available while the node is disconnected.' : 'No processes reported yet.'}
        </p>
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
    <Card>
      <CardHeader
        title="Child containers"
        right={
          <Link to={`/projects/${encodeURIComponent(project.slug)}/containers`} className="hover:underline">
            Containers
          </Link>
        }
      />
      {control.error ? <p className="px-4 pt-2 text-[12px] text-red">{errorMessage(control.error)}</p> : null}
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
