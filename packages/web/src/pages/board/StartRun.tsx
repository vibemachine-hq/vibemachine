/**
 * Start run on a task (task VM-499, DESIGN §4 `TaskDrawer`): like `vibem run start --task KEY`. Offered for a ready
 * task (dev, or the task's side mode / merge) and a task in review (test); a task a run holds links to that run;
 * done/verified/cancelled tasks and the other states offer nothing. An archived or done project shows why not; a paused
 * one still starts by hand (VM-939).
 *
 * Before anything starts, the confirm dialog asks the master for a preview of exactly that start
 * (`POST /projects/:id/runs/preview`): the mode and why, provider/model/effort, the node (auto or an eligible one) and
 * the lane. Refusals are the start's own errors, shown in place; "Start anyway" (owner only) when only the nodes'
 * allocatable resources are taken.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isTestNode, type Node, type Project, type Run, type RunPreview, type Task } from '@vibem/shared';
import { Play } from 'lucide-react';
import { createContext, useState } from 'react';
import { Link } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { ModePill, StatusPill } from '../../ui/kit.js';
import { ACTIVE_RUN } from '../../ui/slots.js';
import { forceableOf, StartAnyway } from '../../ui/StartAnyway.js';
import { Button, Dialog } from '../controls.js';
import { LaneBadge } from './Lanes.js';

/** Statuses a run is started for: ready (its work mode) and review (a test run). */
const STARTABLE = new Set<Task['status']>(['ready', 'review']);
const CLOSED = new Set<Task['status']>(['done', 'verified', 'cancelled']);

export type StartOffer =
  | { kind: 'start' }
  /** A run already holds the task: link to it instead. */
  | { kind: 'held'; run: Run }
  /** Shown disabled with the reason (archived or done project). */
  | { kind: 'refused'; reason: string };

/** The active work run holding the task, if any (controllers and chats do not hold tasks). */
export function heldRun(runs: readonly Run[] | undefined, taskId: string): Run | undefined {
  return (runs ?? []).find(
    (r) => ACTIVE_RUN.has(r.status) && r.mode !== 'controller' && r.mode !== 'chat' && r.task_ids.includes(taskId),
  );
}

/** What the drawer and the card menu offer for this task; null = nothing (closed or not startable now). */
export function startOffer(
  task: Pick<Task, 'status'>,
  project: Pick<Project, 'status'>,
  held: Run | undefined,
): StartOffer | null {
  if (CLOSED.has(task.status)) return null;
  if (held) return { kind: 'held', run: held };
  if (!STARTABLE.has(task.status)) return null;
  // A paused project stops only automatic starts (VM-939): a start by hand works.
  if (project.status !== 'active' && project.status !== 'paused')
    return { kind: 'refused', reason: `The project is ${project.status}: no runs.` };
  return { kind: 'start' };
}

export const runPath = (project: Pick<Project, 'slug'>, runId: string) =>
  `/projects/${encodeURIComponent(project.slug)}/runs/${runId}`;

/** The board's start-run wiring for the card ⋮ menus: who holds what, and opening the confirm dialog. */
export const StartRunContext = createContext<{
  project: Project;
  held: ReadonlyMap<string, Run>;
  start: (task: Task) => void;
} | null>(null);

/** Task id → the active run holding it, from the project's runs. */
export function heldIndex(runs: readonly Run[] | undefined): Map<string, Run> {
  const out = new Map<string, Run>();
  for (const r of runs ?? []) {
    if (!ACTIVE_RUN.has(r.status) || r.mode === 'controller' || r.mode === 'chat') continue;
    for (const id of r.task_ids) if (!out.has(id)) out.set(id, r);
  }
  return out;
}

/** The body of the preview and of the start: the task, the chosen node (none = auto), `force` for Start anyway. */
export function startRunBody(task: Pick<Task, 'key'>, node: string, force = false) {
  return { task: task.key, ...(node ? { node } : {}), ...(force ? { force: true } : {}) };
}

/** `POST /projects/:id/runs {task, node?, force?}`: the same call as `vibem run start --task KEY`. */
export function startTaskRun(project: Pick<Project, 'id'>, task: Pick<Task, 'key'>, node: string, force = false) {
  return api.ops.startRun({ params: { id: project.id }, body: startRunBody(task, node, force) }) as Promise<Run>;
}

export const runPreviewKey = (projectId: string, taskId: string, version: number, node: string) =>
  ['run-preview', projectId, taskId, version, node] as const;

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx hover:border-tx3 max-md:h-11';

/** Nodes a run can be placed on now: ready ones (placement still checks the rest and says why). */
function useReadyNodes() {
  return useQuery({
    queryKey: ['nodes', 'start-run'],
    queryFn: async () =>
      // A run's test machine joined as a node takes no runs (VM-535/VM-667): not offered.
      ((await api.ops.listNodes({ query: { limit: 100 } })).items as Node[]).filter(
        (n) => n.status === 'ready' && !isTestNode(n),
      ),
    staleTime: 30_000,
  });
}

/** The confirm dialog: the preview of this start, the node select and Start run. */
export function StartRunDialog({
  project,
  task,
  onClose,
  onStarted,
}: {
  project: Project;
  task: Task;
  onClose: () => void;
  onStarted: (run: Run) => void;
}) {
  const client = useQueryClient();
  const owner = useMe().data?.scope === 'owner';
  const [node, setNode] = useState('');
  const nodes = useReadyNodes();
  const preview = useQuery({
    queryKey: runPreviewKey(project.id, task.id, task.version, node),
    queryFn: () =>
      api.ops.previewRun({ params: { id: project.id }, body: startRunBody(task, node) }) as Promise<RunPreview>,
    retry: false,
    staleTime: 0,
  });
  const start = useMutation({
    mutationFn: (force: boolean) => startTaskRun(project, task, node, force),
    onSuccess: (r) => {
      void client.invalidateQueries({ queryKey: ['runs'] });
      onStarted(r);
    },
  });
  const p = preview.data;
  const error = start.error ?? preview.error;
  return (
    <Dialog
      title={`Start a run on ${task.key}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!p || start.isPending} onClick={() => start.mutate(false)}>
            <Play size={13} aria-hidden="true" /> {start.isPending ? 'Starting…' : 'Start run'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2.5" data-testid="start-run">
        <p className="line-clamp-2 break-words text-tx">{task.title}</p>
        <dl className="grid grid-cols-[72px_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
          <dt className="text-tx3">Mode</dt>
          <dd className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="start-run-mode">
            {p ? (
              <>
                <ModePill mode={p.mode} />
                <span className="min-w-0 break-words text-tx2">{p.mode_reason}</span>
              </>
            ) : (
              <span className="text-tx3">{preview.isPending ? 'Checking…' : '—'}</span>
            )}
          </dd>
          <dt className="text-tx3">Model</dt>
          <dd className="min-w-0" data-testid="start-run-model">
            {p ? (
              <>
                <span className="font-mono text-[12px] break-all text-tx">{`${p.provider} · ${p.model} · ${p.effort}`}</span>
                {p.model_reason && p.model_reason !== 'mode profile' ? (
                  <span className="block text-[12px] break-words text-tx3">{p.model_reason}</span>
                ) : null}
              </>
            ) : (
              <span className="text-tx3">{preview.isPending ? 'Checking…' : '—'}</span>
            )}
          </dd>
          <dt className="text-tx3">
            <label htmlFor="start-run-node">Node</label>
          </dt>
          <dd className="min-w-0">
            <select
              id="start-run-node"
              className={field}
              value={node}
              onChange={(e) => {
                setNode(e.target.value);
                start.reset();
              }}
            >
              <option value="">{!node && p ? `Auto (${p.node.name})` : 'Auto'}</option>
              {(nodes.data ?? []).map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
          </dd>
          <dt className="text-tx3">Lane</dt>
          <dd className="flex min-w-0 items-center gap-1.5" data-testid="start-run-lane">
            {p ? (
              p.lane ? (
                <>
                  <LaneBadge lane={p.lane} />
                  <span className="min-w-0 truncate text-tx2">{p.lane.name}</span>
                </>
              ) : (
                <>
                  <LaneBadge lane={null} />
                  <span className="text-tx2">{p.mode === 'dev' ? 'main stream' : `none (${p.mode} run)`}</span>
                </>
              )
            ) : (
              <span className="text-tx3">—</span>
            )}
          </dd>
        </dl>
        <StartError error={error} owner={owner} pending={start.isPending} onForce={() => start.mutate(true)} />
      </div>
    </Dialog>
  );
}

/**
 * A refused preview or start, in place; Start anyway only for the owner and only when the refusal says the nodes'
 * allocatable requests are all that is short (the API refuses `force` to everyone else).
 */
export function StartError({
  error,
  owner,
  pending,
  onForce,
}: {
  error: unknown;
  owner: boolean;
  pending: boolean;
  onForce: () => void;
}) {
  if (!error) return null;
  const forceable = owner ? forceableOf(error) : null;
  return (
    <>
      <p role="alert" className="text-[13px] break-words text-red">
        {errorMessage(error)}
      </p>
      {forceable ? <StartAnyway forceable={forceable} pending={pending} onForce={onForce} /> : null}
    </>
  );
}

/** The success note in place of a toast: the run started, with its link. */
export function StartedNote({ project, run }: { project: Project; run: Run }) {
  return (
    <p role="status" className="flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] text-green">
      <span>{`${run.mode[0]!.toUpperCase()}${run.mode.slice(1)} run started.`}</span>
      <Link to={runPath(project, run.id)} className="text-blue hover:underline">
        Open the run
      </Link>
    </p>
  );
}

/** The drawer's row: Start run…, the run holding the task, or why not. */
export function StartRunAction({
  task,
  project,
  runs,
  onStarted,
}: {
  task: Task;
  project: Project;
  runs: readonly Run[] | undefined;
  onStarted?: (run: Run) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [started, setStarted] = useState<Run | null>(null);
  const offer = startOffer(task, project, heldRun(runs, task.id));
  if (!offer && !started) return null;
  return (
    <div className="flex flex-col gap-2 px-4 pb-3" data-testid="task-start-run">
      {offer?.kind === 'start' ? (
        <div>
          <Button kind="primary" onClick={() => setConfirm(true)}>
            <Play size={13} aria-hidden="true" /> Start run…
          </Button>
        </div>
      ) : offer?.kind === 'refused' ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button kind="primary" disabled title={offer.reason}>
            <Play size={13} aria-hidden="true" /> Start run…
          </Button>
          <span className="min-w-0 text-[12px] text-tx3">{offer.reason}</span>
        </div>
      ) : offer?.kind === 'held' ? (
        <Link
          to={runPath(project, offer.run.id)}
          className="flex min-w-0 items-center gap-2 rounded-md border border-bd px-2.5 py-1.5 text-[13px] hover:bg-s2"
        >
          <Play size={13} aria-hidden="true" className="shrink-0 text-blue" />
          <span className="shrink-0">Run on it</span>
          <ModePill mode={offer.run.mode} />
          <StatusPill status={offer.run.status} />
          <span className="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-tx3">{offer.run.model}</span>
        </Link>
      ) : null}
      {started ? <StartedNote project={project} run={started} /> : null}
      {confirm ? (
        <StartRunDialog
          project={project}
          task={task}
          onClose={() => setConfirm(false)}
          onStarted={(r) => {
            setConfirm(false);
            setStarted(r);
            onStarted?.(r);
          }}
        />
      ) : null}
    </div>
  );
}
