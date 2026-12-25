/**
 * Start run on a task (task VM-499, DESIGN §4 `TaskDrawer`): like `vibem run start --task KEY`. Offered for a ready
 * task (dev, or the task's side mode / merge) and a task in review (test); a task a run holds links to that run;
 * done/verified/cancelled tasks and the other states offer nothing. An archived or done project shows why not; a paused
 * one still starts by hand (VM-939).
 *
 * VM-956: the same dialog serves the project header's Run now (every mode, a task picker filtered to the mode, the node
 * with the modes it takes and its memory, the owner's overcommit = `--force`); on a task the mode is preselected from
 * the task (its type, or test for a task in review).
 *
 * Before anything starts, the confirm dialog asks the master for a preview of exactly that start
 * (`POST /projects/:id/runs/preview`): the mode and why, provider/model/effort, the node (auto or an eligible one) and
 * the lane. Refusals are the start's own errors, shown in place; "Start anyway" (owner only) when only the nodes'
 * allocatable resources are taken.
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  isTestNode,
  NODE_RUN_MODES,
  WORK_MODES,
  type Node,
  type Project,
  type Run,
  type RunPreview,
  type RunPreviewRefused,
  type WorkMode,
  type Task,
} from '@vibem/shared';
import { Play } from 'lucide-react';
import { createContext, useState } from 'react';
import { Link } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { refusalText } from '../../ui/runRefusal.js';
import { useKitMode } from '../../ui/simple.js';
import { ModePill, StatusPill } from '../../ui/kit.js';
import { ACTIVE_RUN } from '../../ui/slots.js';
import { forceableOf, overcommitWarning, StartAnyway, type Forceable } from '../../ui/StartAnyway.js';
import { Button, Dialog } from '../controls.js';
import { gb } from '../NodeSystemCard.js';
import { boardKey, drawerExtras, loadBoard } from './model.js';
import { useSimple } from '../../ui/uiMode.js';
import { LaneBadge } from './Lanes.js';
import { INPUT } from '../../ui/fields.js';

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

/** The one name of the way into the start dialog: Run now ▾, the drawer, the card menu (VM-2758). */
export const START_RUN_LABEL = 'Start a run…';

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

/**
 * The modes a run is started in by hand (VM-956): auto (the master chooses) and the work modes. Research and design
 * are task types of dev runs (VM-1727/VM-1841): a dev run on such a task follows the task type's rules.
 */
export const START_MODES = [
  { mode: '', label: 'Auto', hint: 'merge → due test → dev' },
  { mode: 'dev', label: 'Dev', hint: 'work on the next task' },
  { mode: 'test', label: 'Test', hint: 'verify tasks in review' },
  { mode: 'merge', label: 'Merge', hint: 'resolve a merge task' },
] as const satisfies readonly { mode: WorkMode | ''; label: string; hint: string }[];
export type StartMode = (typeof START_MODES)[number]['mode'];

/**
 * The mode a run on this task gets by default (the master's `taskMode`, VM-956: preselected in the dialog); research
 * and design tasks are dev work (VM-1839).
 */
export function taskStartMode(task: Pick<Task, 'type' | 'status'>): WorkMode {
  if (task.type === 'merge') return 'merge';
  if (task.status === 'review') return 'test';
  return 'dev';
}

/**
 * Tasks a run in this mode can take now (VM-956 task picker): review tasks for test, merge tasks for merge, every other
 * ready task for dev (research and design tasks too, VM-1839).
 */
export function tasksForMode(tasks: readonly Task[], mode: StartMode): Task[] {
  const fits = (t: Task) => {
    if (mode === '') return t.status === 'ready' || t.status === 'review';
    if (mode === 'test') return t.status === 'review';
    if (t.status !== 'ready') return false;
    return mode === 'merge' ? t.type === 'merge' : t.type !== 'merge';
  };
  return tasks
    .filter(fits)
    .sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key, 'en', { numeric: true }));
}

/** What a start asks for (VM-956): an explicit mode (none = auto / the task's), a task, a node (none = auto), force. */
export interface StartChoice {
  mode?: WorkMode | '' | undefined;
  task?: string | undefined;
  node?: string | undefined;
  force?: boolean | undefined;
}

/** The body of the preview and of the start — `vibem run start [--mode] [--task] [--node] [--force]`. */
export function startRunBody(c: StartChoice) {
  return {
    ...(c.mode ? { mode: c.mode } : {}),
    ...(c.task ? { task: c.task } : {}),
    ...(c.node ? { node: c.node } : {}),
    ...(c.force ? { force: true } : {}),
  };
}

/** `POST /projects/:id/runs`: the same call as `vibem run start`. */
export function startRun(project: Pick<Project, 'id'>, c: StartChoice) {
  return api.ops.startRun({ params: { id: project.id }, body: startRunBody(c) }) as Promise<Run>;
}

export const runPreviewKey = (projectId: string, c: StartChoice, version = 0) =>
  ['run-preview', projectId, startRunBody(c), version] as const;

const field = INPUT;

/** Nodes a run can be placed on now: ready ones (placement still checks the rest and says why). */
export function useReadyNodes(enabled: boolean) {
  return useQuery({
    queryKey: ['nodes', 'start-run'],
    queryFn: async () =>
      // A run's test machine joined as a node takes no runs (VM-535/VM-667): not offered.
      ((await api.ops.listNodes({ query: { limit: 100 } })).items as Node[]).filter(
        (n) => n.status === 'ready' && !isTestNode(n),
      ),
    staleTime: 30_000,
    enabled,
  });
}

/** The run modes a node takes (node setting `runtime.allowed_modes`, default all). */
export function nodeModes(n: Pick<Node, 'settings' | 'effective_settings'>): string[] {
  const v = n.effective_settings?.['runtime.allowed_modes'] ?? n.settings?.['runtime.allowed_modes'];
  const modes = Array.isArray(v) ? v.filter((m): m is string => typeof m === 'string') : [...NODE_RUN_MODES];
  // Only the modes a start can ask for; controller/chat/terminal are not started from here, research/design are
  // task types of dev runs (VM-1841).
  return modes.filter((m) => (WORK_MODES as readonly string[]).includes(m));
}

/** Memory for runs (requests against allocatable, what placement checks) and the host's RAM in use. */
export function nodeMemory(n: Pick<Node, 'effective_resources' | 'runs_resources' | 'last_heartbeat'>): {
  free: number | null;
  allocatable: number | null;
  ramUsed: number | null;
  ramTotal: number | null;
} {
  const allocatable = n.effective_resources?.allocatable.memory_mb ?? null;
  const requested = n.runs_resources?.requested.memory_mb ?? 0;
  const ram = n.last_heartbeat?.ram;
  return {
    allocatable,
    free: allocatable === null ? null : Math.max(0, allocatable - requested),
    ramUsed: ram ? ram.total_mb - ram.free_mb : null,
    ramTotal: ram ? ram.total_mb : null,
  };
}

/** One line of the node picker: `steamdeck · 3.1 GB free of 12 GB` (and `design not allowed`). */
export function nodeOption(n: Node, mode: StartMode): string {
  const m = nodeMemory(n);
  return [
    n.name,
    m.free !== null && m.allocatable !== null ? `${gb(m.free)} free of ${gb(m.allocatable)}` : null,
    mode && !nodeModes(n).includes(mode) ? `${mode} not allowed` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Per node: the modes it takes (the chosen one marked) and its memory — what the picker's choice is based on. */
function NodeFacts({ nodes, mode, chosen }: { nodes: readonly Node[]; mode: StartMode; chosen: string }) {
  if (nodes.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 text-[12px]" data-testid="start-run-nodes">
      {nodes.map((n) => {
        const modes = nodeModes(n);
        const m = nodeMemory(n);
        const refused = mode !== '' && !modes.includes(mode);
        return (
          <li
            key={n.id}
            data-node={n.name}
            className={`flex min-w-0 flex-wrap items-baseline gap-x-2 rounded px-1.5 py-0.5 ${chosen === n.id ? 'bg-s2' : ''}`}
          >
            <span className="font-mono text-tx">{n.name}</span>
            <span className={`min-w-0 break-words ${refused ? 'text-red' : 'text-tx2'}`}>
              {`${refused ? `${mode} not allowed · ` : ''}modes: ${modes.length ? modes.join(', ') : 'none'}`}
            </span>
            <span className="min-w-0 break-words text-tx3">
              {[
                m.free !== null && m.allocatable !== null
                  ? `${gb(m.free)} free of ${gb(m.allocatable)} for runs`
                  : 'memory not reported yet',
                m.ramUsed !== null && m.ramTotal !== null ? `RAM ${gb(m.ramUsed)} / ${gb(m.ramTotal)} used` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** The project's tasks for the task picker (the board's query: one fetch for both). */
function useProjectTasks(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: boardKey(projectId),
    queryFn: ({ signal }) => loadBoard(projectId, undefined, signal),
    enabled,
  });
}

/** Simple mode's one line in place of the choices: what the usual run on this task does (VM-2510). */
function plainStart(mode: RunPreview['mode']): string {
  if (mode === 'test') return 'An agent starts checking this task now.';
  if (mode === 'merge') return 'An agent starts merging this work now.';
  return 'An agent starts working on this task now.';
}

/**
 * The start dialog (VM-499, VM-956): mode (preselected from the task, or the Run now item), the task (a picker
 * filtered to the mode when the dialog is not opened on a task), the node with its modes and memory, the owner's
 * overcommit (only once the master said that room is short, VM-2758), and the master's preview of exactly that start. On a task in simple mode it is a plain confirmation of
 * the usual run (VM-2510): no modes, model, node, lane or overcommit; a refusal still shows.
 */
export function StartRunDialog({
  project,
  task,
  mode: initialMode,
  onClose,
  onStarted,
}: {
  project: Project;
  /** Opened on a task (drawer, card menu): fixed. Else the dialog offers a task picker. */
  task?: Task | undefined;
  /** The Run now item it was opened from. */
  mode?: StartMode | undefined;
  onClose: () => void;
  onStarted: (run: Run) => void;
}) {
  const client = useQueryClient();
  const owner = useMe().data?.scope === 'owner';
  const taskMode = task ? taskStartMode(task) : null;
  const [mode, setMode] = useState<StartMode>(initialMode ?? taskMode ?? '');
  const [picked, setPicked] = useState('');
  const [node, setNode] = useState('');
  const [force, setForce] = useState(false);
  /** What was short when the overcommit was ticked: its reason stays beside the tick while the preview asks again. */
  const [short, setShort] = useState<Forceable | null>(null);
  const plain = useSimple() && !!task;
  const nodes = useReadyNodes(!plain);
  const tasks = useProjectTasks(project.id, !task);
  const offered = task ? [] : tasksForMode(tasks.data ?? [], mode);
  const choice: StartChoice = plain
    ? { mode: '', task: task.key, node: '', force: false }
    : {
        // On a task, its own mode is left to the master (same choice, its reason); another one is forced.
        mode: task && mode === taskMode ? '' : mode,
        task: task?.key ?? picked,
        node,
        force: owner && force,
      };
  const preview = useQuery({
    queryKey: runPreviewKey(project.id, choice, task?.version ?? 0),
    queryFn: async () =>
      previewOrRefusal(
        (await api.ops.previewRun({ params: { id: project.id }, body: startRunBody(choice) })) as
          RunPreview | RunPreviewRefused,
      ),
    retry: false,
    staleTime: 0,
    // Model and Lane stay in place while the next choice is checked; nothing starts on them (`p` below).
    placeholderData: keepPreviousData,
  });
  const start = useMutation({
    mutationFn: (forced: boolean) => startRun(project, { ...choice, force: choice.force || forced }),
    onSuccess: (r) => {
      void client.invalidateQueries({ queryKey: ['runs'] });
      onStarted(r);
    },
  });
  const shown = preview.data;
  const p = preview.isPlaceholderData ? undefined : shown;
  const checking = !p && !preview.error;
  const error = start.error ?? preview.error;
  // Overcommit is offered only for a shortage the master reported (VM-2758), and agreed to for that choice only.
  const room = forceableOf(error) ?? (force || checking ? short : null);
  const changed = () => {
    start.reset();
    setForce(false);
    setShort(null);
  };
  return (
    <Dialog
      size="form"
      title={task ? `Start a run on ${task.key}` : 'Start a run'}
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
        {task ? <p className="line-clamp-2 break-words text-tx">{task.title}</p> : null}
        {plain && !error ? <p className="text-tx2">{plainStart(p?.mode ?? taskStartMode(task))}</p> : null}
        {plain ? null : (
          <dl className="grid grid-cols-[72px_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2">
            <dt className="text-tx3">
              <label htmlFor="start-run-mode-select">Mode</label>
            </dt>
            <dd className="flex min-w-0 flex-col gap-1">
              <select
                id="start-run-mode-select"
                className={field}
                value={mode}
                onChange={(e) => {
                  const m = e.target.value as StartMode;
                  setMode(m);
                  // A picked task the new mode does not take is dropped.
                  if (picked && !tasksForMode(tasks.data ?? [], m).some((t) => t.key === picked)) setPicked('');
                  changed();
                }}
              >
                {START_MODES.map((m) => (
                  <option key={m.label} value={m.mode}>
                    {m.mode && m.mode === taskMode ? `${m.label} (from the task)` : m.label}
                  </option>
                ))}
              </select>
              {p || checking ? (
                <span className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="start-run-mode">
                  {p ? (
                    <>
                      <ModePill mode={p.mode} />
                      <span className="min-w-0 break-words text-tx2">{p.mode_reason}</span>
                    </>
                  ) : (
                    <span className="text-tx3">Checking…</span>
                  )}
                </span>
              ) : null}
            </dd>
            {task ? null : (
              <>
                <dt className="text-tx3">
                  <label htmlFor="start-run-task">Task</label>
                </dt>
                <dd className="min-w-0">
                  <select
                    id="start-run-task"
                    className={field}
                    value={picked}
                    onChange={(e) => {
                      setPicked(e.target.value);
                      changed();
                    }}
                  >
                    <option value="">
                      {tasks.isPending
                        ? 'Loading tasks…'
                        : offered.length
                          ? 'Any (the agent picks the next one)'
                          : `None ${mode ? `for ${mode}` : 'ready'} (the agent picks)`}
                    </option>
                    {offered.map((t) => (
                      <option key={t.id} value={t.key}>
                        {`${t.key} · ${t.title}`}
                      </option>
                    ))}
                  </select>
                </dd>
              </>
            )}
            {shown ? (
              <>
                <dt className="text-tx3">Model</dt>
                <dd className="min-w-0" data-testid="start-run-model">
                  <span className="font-mono text-[12px] break-all text-tx">{`${shown.provider} · ${shown.model} · ${shown.effort}`}</span>
                  {/* The plain cell of the model table (VM-1675; `mode profile` before it) needs no line. */}
                  {shown.model_reason &&
                  shown.model_reason !== 'mode profile' &&
                  !shown.model_reason.startsWith('model table (') ? (
                    <span className="block text-[12px] break-words text-tx3">{shown.model_reason}</span>
                  ) : null}
                </dd>
              </>
            ) : null}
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
                  changed();
                }}
              >
                <option value="">{!node && p ? `Auto (${p.node.name})` : 'Auto'}</option>
                {(nodes.data ?? []).map((n) => (
                  <option key={n.id} value={n.id}>
                    {nodeOption(n, mode)}
                  </option>
                ))}
              </select>
            </dd>
            {nodes.data?.length ? (
              <dd className="col-span-2 min-w-0">
                <NodeFacts nodes={nodes.data} mode={mode} chosen={node || (p?.node.id ?? '')} />
              </dd>
            ) : null}
            {shown ? (
              <>
                <dt className="text-tx3">Lane</dt>
                <dd className="flex min-w-0 items-baseline gap-1.5" data-testid="start-run-lane">
                  <LaneBadge lane={shown.lane} />
                  {shown.lane ? (
                    <span className="min-w-0 truncate text-tx2">{shown.lane.name}</span>
                  ) : (
                    <span className="text-tx2">
                      {shown.mode === 'dev' ? 'main stream' : `none (${shown.mode} run)`}
                    </span>
                  )}
                </dd>
              </>
            ) : null}
          </dl>
        )}
        <StartError
          error={error}
          // The dialog's own tick below stands for the Start anyway button.
          owner={owner && plain}
          pending={start.isPending}
          onForce={() => start.mutate(true)}
        />
        {owner && !plain && room ? (
          // `--force` (task VM-177): placement skips only the allocatable requests sum; the API refuses it to others.
          <div className="flex flex-col gap-1" data-testid="start-run-force">
            <label className="flex min-w-0 items-start gap-2 text-[13px] text-tx">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={force}
                onChange={(e) => {
                  start.reset();
                  setShort(room);
                  setForce(e.target.checked);
                }}
              />
              <span className="min-w-0 break-words">Start anyway (overcommit)</span>
            </label>
            <p role="note" className="text-[12px] break-words text-yellow">
              {force && p?.overcommit
                ? `Overcommits ${p.node.name}: ${p.overcommit}. Runs on it may be OOM-killed.`
                : overcommitWarning(room)}
            </p>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

/**
 * The preview, or its refusal as the start's own error (VM-1256): the master answers a refusal with 200 `{refused}`
 * so the browser logs no failed request, and the dialog shows it (with Start anyway when forceable) as before.
 */
export function previewOrRefusal(r: RunPreview | RunPreviewRefused): RunPreview {
  if ('refused' in r) throw new ApiError(409, r.refused.code, r.refused.message, r.refused.details, 'previewRun');
  return r;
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
  const mode = useKitMode();
  if (!error) return null;
  const forceable = owner ? forceableOf(error) : null;
  return (
    <>
      <p role="alert" className="text-[13px] break-words text-red">
        {refusalText(errorMessage(error), mode)}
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

/** The drawer's row: Start a run… (VM-2758), the run holding the task, or why not. */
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
  // Simple mode (VM-2214): the run mode and the model id are expert detail (the run page shows them).
  const detail = drawerExtras(useSimple() ? 'simple' : 'expert').runDetail;
  if (!offer && !started) return null;
  // Items of the caller's wrapping action row (VM-2755): the button first, notes on a line of their own below.
  return (
    <div className="contents" data-testid="task-start-run">
      {offer?.kind === 'start' ? (
        <Button kind="primary" onClick={() => setConfirm(true)}>
          <Play size={13} aria-hidden="true" /> {START_RUN_LABEL}
        </Button>
      ) : offer?.kind === 'refused' ? (
        <>
          <Button kind="primary" disabled title={offer.reason}>
            <Play size={13} aria-hidden="true" /> {START_RUN_LABEL}
          </Button>
          <span className="order-last min-w-0 basis-full text-[12px] text-tx3">{offer.reason}</span>
        </>
      ) : offer?.kind === 'held' ? (
        <Link
          to={runPath(project, offer.run.id)}
          aria-label={detail ? `Run on it: ${offer.run.mode}, ${offer.run.status}` : undefined}
          className="@container flex h-8 max-w-md min-w-0 flex-[1_1_180px] items-center gap-2 rounded-md border border-bd px-2.5 text-[13px] hover:bg-s2 max-md:h-11"
        >
          <Play size={13} aria-hidden="true" className="shrink-0 text-blue" />
          {detail ? (
            <>
              {/* Beside Mark done on a phone the pills need the room (VM-3011). */}
              <span className="shrink-0">
                Run<span className="hidden @[240px]:inline"> on it</span>
              </span>
              <ModePill mode={offer.run.mode} />
              <StatusPill status={offer.run.status} />
              <span className="hidden min-w-0 flex-1 truncate text-right font-mono text-[11px] text-tx3 @[290px]:block">
                {offer.run.model}
              </span>
            </>
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate">
                Working on it<span className="hidden @[240px]:inline"> — open</span>
              </span>
              <StatusPill status={offer.run.status} />
            </>
          )}
        </Link>
      ) : null}
      {started ? (
        <div className="order-last basis-full">
          <StartedNote project={project} run={started} />
        </div>
      ) : null}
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
