/**
 * First-run checklist (VM-1657; onboarding v2, VM-1750): on the dashboard until the first run reached review. It mirrors
 * the setup wizard's five steps — code and password (done: the owner is signed in) → an AI account → a project → a task
 * → the ready check, which names what the first run still needs with a fix each and starts it (`ReadyCheck`) — and adds
 * "A machine" while no node is online (VM-2817). The next step has the page's only primary button. Owner
 * only (the first run comes from `GET /auth/me`); hidden once done, and on installs that had a succeeded run before it
 * existed (recorded by the migration).
 */
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { isTestNode, type Account, type Node, type Project, type Run, type Task } from '@vibem/shared';
import { Check } from 'lucide-react';
import { useLayoutEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ME_KEY, useMe } from '../auth/AuthGate.js';
import { api } from '../lib/api.js';
import { useEventListener } from '../lib/events.js';
import { Card, CardHeader } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';
import { addNodeLabel, nodesFix, reasonWords } from '../ui/runRefusal.js';
import { useErrorText, useKitMode } from '../ui/simple.js';
import { AddAccountDialog, CredentialDialog } from './AccountAdd.js';
import { DeviceLoginDialog, loginConfirmed } from './AccountLogins.js';
import { Button, buttonLook, Dialog } from './controls.js';
import { nodeState, useNodeList } from './NodesPage.js';
import { NewProjectDialog } from './ProjectsPage.js';
import { AddNodeDialog } from './provisions/AddNodeDialog.js';
import { ReadyCheck } from './ReadyCheck.js';

export type ChecklistKey = 'setup' | 'machine' | 'account' | 'project' | 'task' | 'run';

export interface ChecklistStep {
  key: ChecklistKey;
  label: string;
  done: boolean;
  /** Its read failed (VM-2086): neither done nor to do, and no action is offered for it. */
  unknown?: boolean;
  /** What is going on when not done yet (`running…`), else a hint. */
  note: string;
}

/** `null` (`undefined` for the project) = the read failed: the step is unknown, never "not done" (VM-2086). */
export interface ChecklistInput {
  /** The machines that joined ({@link checklistMachines}). */
  machines: { online: number; offline: readonly string[] } | null;
  /** Accounts with a confirmed login (VM-1855: {@link loginConfirmed}). */
  accounts: number | null;
  /** An account whose login is not finished yet (the step offers Log in for it), if any. */
  pending?: string | null;
  /** The product project the checklist works on ({@link checklistProject}), if any. */
  project: Pick<Project, 'name'> | null | undefined;
  tasks: number | null;
  /** An active run in that project. */
  running: boolean;
  /** The first run reached review: a succeeded work run, or a task of the project in review or done. */
  firstRun: boolean | null;
  /** Why the last step cannot start although there are tasks ({@link noReadyTask}); null = it can, or runs. */
  notReady?: string | null;
  /** Why a read failed, shown on its unknown step. */
  failed?: string;
}

function unknownStep(key: ChecklistKey, label: string, failed: string | undefined): ChecklistStep {
  return { key, label, done: false, unknown: true, note: `Could not check: ${failed ?? 'the read failed'}` };
}

/** The checklist's steps, in the wizard's order (VM-1750). */
export function checklistSteps(i: ChecklistInput): ChecklistStep[] {
  return [
    { key: 'setup', label: 'Code and password', done: true, note: 'Signed in as the owner.' },
    // Only while none is online: with one there is nothing to do, and the wizard has no such step (VM-2817).
    ...(i.machines === null
      ? [unknownStep('machine', 'A machine', i.failed)]
      : i.machines.online > 0
        ? []
        : [
            {
              key: 'machine' as const,
              label: 'A machine',
              done: false,
              note: i.machines.offline.length
                ? `Offline: ${i.machines.offline.join(', ')}. Agents need a machine that is online.`
                : 'Agents work on a machine you add.',
            },
          ]),
    i.accounts === null
      ? unknownStep('account', 'AI account', i.failed)
      : {
          key: 'account',
          label: 'AI account',
          done: i.accounts > 0,
          note:
            i.accounts === 0 && i.pending
              ? `Login not finished: ${i.pending}`
              : 'A Claude or Codex sign-in, or an API key.',
        },
    i.project === undefined
      ? unknownStep('project', 'First project', i.failed)
      : {
          key: 'project',
          label: 'First project',
          done: i.project !== null,
          note: i.project ? i.project.name : 'From a description, new, or an existing repository.',
        },
    i.tasks === null || i.project === undefined
      ? unknownStep('task', 'First task', i.failed)
      : {
          key: 'task',
          label: 'First task',
          done: i.tasks > 0,
          note: i.tasks ? `${i.tasks} in ${i.project?.name ?? 'the project'}` : 'One line is enough.',
        },
    i.firstRun === null || i.project === undefined
      ? unknownStep('run', 'Ready check and first run', i.failed)
      : {
          key: 'run',
          label: 'Ready check and first run',
          done: i.firstRun,
          note: i.running ? 'running…' : (i.notReady ?? 'An agent works on the task and hands it over for review.'),
        },
  ];
}

/** The joined nodes by whether they answer; a run's test machine takes no runs and does not count. */
export function checklistMachines(
  nodes: readonly Pick<Node, 'name' | 'status' | 'last_heartbeat' | 'labels'>[],
): NonNullable<ChecklistInput['machines']> {
  const own = nodes.filter((n) => !isTestNode(n));
  const offline = own.filter((n) => nodeState(n) === 'unreachable').map((n) => n.name);
  return { online: own.length - offline.length, offline };
}

/** The step to do now: the first one that is neither done nor unknown. */
export function nextStep(steps: readonly ChecklistStep[]): ChecklistStep | undefined {
  return steps.find((s) => !s.done && !s.unknown);
}

/** `2 of 5 done` (`· 1 unknown` when a read failed, VM-2086). */
export function progressText(steps: readonly ChecklistStep[]): string {
  const unknown = steps.filter((s) => s.unknown).length;
  return `${steps.filter((s) => s.done).length} of ${steps.length} done${unknown ? ` · ${unknown} unknown` : ''}`;
}

const HELD: Partial<Record<Task['status'], string>> = {
  backlog: 'is in the backlog. Reopen it (⋯) to make it ready.',
  blocked: 'is blocked. Its page says why.',
  waiting: 'is waiting. Its page says for what.',
  in_progress: 'is in progress, but no run works on it. Reopen it (⋯) to make it ready.',
};

/**
 * There are tasks but none is ready (VM-2691): what holds the one closest to a run, and that task to open. Without one
 * that can still run (all cancelled) the board is the place to add one. null = a task is ready, or there is none at all.
 */
export function noReadyTask<T extends Pick<Task, 'key' | 'status'>>(
  tasks: readonly T[],
): { note: string; task: T | null } | null {
  if (tasks.length === 0 || tasks.some((t) => t.status === 'ready')) return null;
  const order: Task['status'][] = ['in_progress', 'backlog', 'blocked', 'waiting'];
  const task = order.map((s) => tasks.find((t) => t.status === s)).find((t) => t !== undefined) ?? null;
  return {
    note: `No task is ready: ${task ? `${task.key} ${HELD[task.status]}` : 'add one on the board.'}`,
    task,
  };
}

/** How many product projects the checklist reads tasks of (the newest ones): onboarding masters have a handful. */
export const CHECKLIST_PROJECTS = 20;

/**
 * The project the checklist works on (VM-2071): the newest product project with a task, else the newest one. A new
 * empty project never turns done steps undone; `tasks` holds the task lists that answered, by project id.
 */
export function checklistProject<P extends Pick<Project, 'id' | 'created_at'>>(
  projects: readonly P[],
  tasks: Readonly<Record<string, readonly unknown[] | undefined>>,
): P | null {
  const newest = [...projects].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return newest.find((p) => (tasks[p.id] ?? []).length > 0) ?? newest[0] ?? null;
}

/** What the card tells the page around it: it still reads, it shows, or there is nothing to show. */
export type ChecklistState = 'loading' | 'shown' | 'hidden';

/** Whether the install still waits for its first run; only the owner gets the answer, others see no checklist. */
export function useFirstRunPending(): boolean {
  const first = useMe().data?.first_run;
  return first !== undefined && first.run_at === null;
}

/** `onState` hears whether the card reads, shows or is not needed (VM-2739, VM-2817: the Dashboard follows it). */
export function FirstRunChecklist({ onState }: { onState?: (state: ChecklistState) => void }) {
  const show = useFirstRunPending();
  const client = useQueryClient();
  // The first run may end in a project the card does not show (an older one): `/auth/me` says when it did, so ask it
  // again when a run ends instead of waiting for its minute of cache (VM-2049).
  useEventListener((e) => {
    if (show && e.type === 'run.ended') void client.invalidateQueries({ queryKey: ME_KEY });
  });
  return show ? <Checklist onState={onState} /> : null;
}

function Checklist({ onState }: { onState: ((state: ChecklistState) => void) | undefined }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const mode = useKitMode();
  const errorText = useErrorText();
  const [dialog, setDialog] = useState<'machine' | 'account' | 'login' | 'project' | null>(null);
  const accounts = useQuery({
    queryKey: ['accounts', 'first-run'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    // A device login finishes on the node: the step ticks once the node reported it.
    refetchInterval: (q) => ((q.state.data ?? []).some((a) => !loginConfirmed(a)) ? 10_000 : false),
  });
  const confirmed = (accounts.data ?? []).filter(loginConfirmed);
  const pending = confirmed.length ? undefined : (accounts.data ?? []).find((a) => !loginConfirmed(a));
  const nodes = useNodeList();
  const projects = useProjects();
  const candidates = (projects.data ?? [])
    .filter((p) => p.kind !== 'workshop' && !p.internal)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, CHECKLIST_PROJECTS);
  // Every product project's tasks (VM-2071): the steps done in one project stay done when another one is created.
  const taskReads = useQueries({
    queries: candidates.map((p) => ({
      queryKey: ['tasks', 'first-run', p.id],
      queryFn: async () =>
        (await api.ops.listTasks({ params: { id: p.id }, query: { limit: 50 } as never })).items as Task[],
      refetchInterval: 15_000,
    })),
  });
  const tasksBy: Record<string, Task[] | undefined> = {};
  candidates.forEach((p, i) => (tasksBy[p.id] = taskReads[i]?.data));
  const project = checklistProject(candidates, tasksBy);
  const tasks = taskReads[candidates.findIndex((p) => p.id === project?.id)] ?? {
    data: undefined,
    isError: false,
    error: null,
  };
  const runs = useQuery({
    queryKey: ['runs', 'first-run', project?.id],
    queryFn: async () =>
      (await api.ops.listRuns({ query: { project: project!.id, limit: 5 } as never })).items as Run[],
    enabled: project !== null,
    refetchInterval: 15_000,
  });
  const active = (runs.data ?? []).find((r) => ['queued', 'starting', 'running'].includes(r.status));
  const taskList = tasks.data ?? [];
  // Nothing until every read answered (VM-2086: a slow network showed "1 of 5 done" and "Add account" on an install
  // that has all of them); a failed read makes its steps unknown, never undone.
  const reads = [nodes, accounts, projects, ...(project === null ? [] : [...taskReads, runs])];
  const loading = reads.some((q) => q.data === undefined && !q.isError);
  const failed = reads.find((q) => q.data === undefined && q.isError)?.error;
  const firstRunSeen =
    (runs.data ?? []).some((r) => r.status === 'succeeded' && r.mode !== 'controller' && r.mode !== 'chat') ||
    taskList.some((t) => t.status === 'review' || t.status === 'done');
  const notReady = active ? null : noReadyTask(taskList);
  const machines = nodes.data ? checklistMachines(nodes.data) : null;
  const steps = checklistSteps({
    machines,
    accounts: accounts.data ? confirmed.length : null,
    pending: pending?.name ?? null,
    project: projects.data ? project : undefined,
    tasks: project === null || tasks.data ? taskList.length : null,
    running: active !== undefined,
    notReady: notReady?.note ?? null,
    // `/auth/me` is cached for a minute: a succeeded run or a task in review already counts. Either read alone can
    // say yes; "no" needs both.
    firstRun: firstRunSeen ? true : project === null || (tasks.data && runs.data) ? false : null,
    ...(failed ? { failed: errorText(failed) } : {}),
  });
  const readyTask = taskList.find((t) => t.status === 'ready') ?? null;
  const next = nextStep(steps);
  // Reached review: the card goes (the owner's `first_run` follows with the next `/auth/me`).
  const state: ChecklistState = loading ? 'loading' : steps.every((s) => s.done) || firstRunSeen ? 'hidden' : 'shown';
  // Before the paint: the page's cards and this one change together.
  useLayoutEffect(() => onState?.(state), [state, onState]);
  if (state !== 'shown') return null;
  const board = project ? `/projects/${encodeURIComponent(project.slug)}/board` : '';
  const action = (s: ChecklistStep) => {
    if (s.key === 'run' && active && project)
      return (
        <Link
          to={`/projects/${encodeURIComponent(project.slug)}/runs/${active.id}`}
          className={buttonLook(s === next ? 'primary' : 'secondary')}
        >
          Open the run
        </Link>
      );
    if (s !== next) return null;
    const open = (label: string, what: NonNullable<typeof dialog>) => (
      <Button kind="primary" onClick={() => setDialog(what)}>
        {label}
      </Button>
    );
    const link = (label: string, to: string) => (
      <Link to={to} className={buttonLook('primary')}>
        {label}
      </Link>
    );
    if (s.key === 'machine') {
      const nodesPage = nodesFix(mode);
      return machines?.offline.length ? link(nodesPage.label, nodesPage.href) : open(addNodeLabel(mode), 'machine');
    }
    if (s.key === 'account') return pending ? open('Log in', 'login') : open('Add account', 'account');
    if (s.key === 'project') return open('New project', 'project');
    if (s.key === 'task' && project) return link('Open the board', board);
    if (s.key === 'run' && notReady && project)
      return notReady.task
        ? link('Open the task', `${board}?task=${encodeURIComponent(notReady.task.key)}`)
        : link('Open the board', board);
    return null;
  };
  return (
    <Card>
      <CardHeader
        title="Get to the first run"
        right={<span data-testid="first-run-progress">{progressText(steps)}</span>}
      />
      <ol className="flex flex-col divide-y divide-bd" aria-label="First run checklist">
        {steps.map((s, i) => (
          <li key={s.key} className="flex min-w-0 items-center gap-3 px-4 py-2.5" data-done={s.done}>
            <span
              aria-hidden="true"
              className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full font-mono text-[12px] ${
                s.done
                  ? 'bg-[color-mix(in_srgb,var(--green)_18%,transparent)] text-green'
                  : s.unknown
                    ? 'border border-dashed border-bd text-tx3'
                    : s === next
                      ? 'bg-ac text-ac-tx'
                      : 'border border-bd text-tx3'
              }`}
            >
              {s.done ? <Check size={13} /> : s.unknown ? '?' : i + 1}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={s.done ? 'text-tx2' : 'font-semibold'}>
                {s.label}
                {s.done ? <span className="sr-only"> (done)</span> : null}
                {s.unknown ? <span className="sr-only"> (unknown)</span> : null}
              </span>
              {/* Read in full, also on a phone. */}
              <span className={`text-[12px] [overflow-wrap:anywhere] ${s.unknown ? 'text-red' : 'text-tx3'}`}>
                {s.note}
              </span>
            </span>
            {action(s)}
          </li>
        ))}
      </ol>
      {/* Its Start is the last step's primary button: only once nothing before it is open. */}
      {project && readyTask && !active && next?.key === 'run' ? (
        <div className="border-t border-bd px-4 py-3">
          <ReadyCheck
            project={project}
            task={readyTask}
            hide={['account', 'project', 'task']}
            onLink={(href) => void navigate(href)}
            onStarted={(run, p) => void navigate(`/projects/${encodeURIComponent(p.slug)}/runs/${run.id}`)}
          />
        </div>
      ) : null}
      {dialog === 'machine' ? (
        <AddNodeDialog onClose={() => setDialog(null)} />
      ) : dialog === 'account' ? (
        <AddAccountDialog
          onClose={() => setDialog(null)}
          onCreated={() => void client.invalidateQueries({ queryKey: ['accounts'] })}
        />
      ) : dialog === 'login' && pending ? (
        <FinishLoginDialog account={pending} onClose={() => setDialog(null)} />
      ) : dialog === 'project' ? (
        <NewProjectDialog onClose={() => setDialog(null)} />
      ) : null}
    </Card>
  );
}

/**
 * Log in for an account whose login is not finished (VM-1855): a vault account gets the credential dialog, a node
 * login the device login on a ready node (the first one; Accounts › Logins per node picks another).
 */
export function FinishLoginDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const mode = useKitMode();
  const nodes = useNodeList();
  if (account.secret) return <CredentialDialog account={account} onClose={onClose} />;
  const node = (nodes.data ?? []).find((n) => n.status === 'ready');
  if (node) return <DeviceLoginDialog account={account} node={node} onClose={onClose} />;
  return (
    <Dialog title={`Log in ${account.name}`} onClose={onClose} actions={<Button onClick={onClose}>Close</Button>}>
      <p className="text-[13px] text-tx2">
        {nodes.isPending
          ? 'Loading nodes…'
          : reasonWords('No node is ready: a node runs the login. Add or start a node first.', mode)}
      </p>
    </Dialog>
  );
}
