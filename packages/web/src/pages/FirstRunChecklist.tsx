/**
 * First-run checklist (VM-1657; onboarding v2, VM-1750): on the dashboard until the first run reached review. It mirrors
 * the setup wizard's five steps — code and password (done: the owner is signed in) → an AI account → a project → a task
 * → the ready check, which names what the first run still needs with a fix each and starts it (`ReadyCheck`). Owner
 * only (the first run comes from `GET /auth/me`); hidden once done, and on installs that had a succeeded run before it
 * existed (recorded by the migration).
 */
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, Project, Run, Task } from '@vibem/shared';
import { Check } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ME_KEY, useMe } from '../auth/AuthGate.js';
import { api, errorMessage } from '../lib/api.js';
import { useEventListener } from '../lib/events.js';
import { Card, CardHeader } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';
import { AddAccountDialog, CredentialDialog } from './AccountAdd.js';
import { DeviceLoginDialog, loginConfirmed } from './AccountLogins.js';
import { Button, Dialog } from './controls.js';
import { useNodeList } from './NodesPage.js';
import { NewProjectDialog } from './ProjectsPage.js';
import { ReadyCheck } from './ReadyCheck.js';
import { useKitMode } from '../ui/simple.js';

export type ChecklistKey = 'setup' | 'account' | 'project' | 'task' | 'run';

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

/** `onLoading` hears whether the card still reads what decides if and how it shows (VM-2739: the Dashboard waits for it). */
export function FirstRunChecklist({ onLoading }: { onLoading?: (loading: boolean) => void }) {
  const me = useMe();
  const first = me.data?.first_run;
  // Only the owner sees it, and only until the first run succeeded.
  const show = first !== undefined && first.run_at === null;
  const client = useQueryClient();
  // The first run may end in a project the card does not show (an older one): `/auth/me` says when it did, so ask it
  // again when a run ends instead of waiting for its minute of cache (VM-2049).
  useEventListener((e) => {
    if (show && e.type === 'run.ended') void client.invalidateQueries({ queryKey: ME_KEY });
  });
  return show ? <Checklist onLoading={onLoading} /> : null;
}

function Checklist({ onLoading }: { onLoading: ((loading: boolean) => void) | undefined }) {
  const simple = useKitMode() === 'simple';
  const [showDone, setShowDone] = useState(false);
  const client = useQueryClient();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<'account' | 'login' | 'project' | null>(null);
  const accounts = useQuery({
    queryKey: ['accounts', 'first-run'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    // A device login finishes on the node: the step ticks once the node reported it.
    refetchInterval: (q) => ((q.state.data ?? []).some((a) => !loginConfirmed(a)) ? 10_000 : false),
  });
  const confirmed = (accounts.data ?? []).filter(loginConfirmed);
  const pending = confirmed.length ? undefined : (accounts.data ?? []).find((a) => !loginConfirmed(a));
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
  const reads = project === null ? [accounts, projects] : [accounts, projects, ...taskReads, runs];
  const loading = reads.some((q) => q.data === undefined && !q.isError);
  useEffect(() => {
    onLoading?.(loading);
    return () => onLoading?.(false);
  }, [loading, onLoading]);
  if (loading) return null;
  const failed = reads.find((q) => q.data === undefined && q.isError)?.error;
  const firstRunSeen =
    (runs.data ?? []).some((r) => r.status === 'succeeded' && r.mode !== 'controller' && r.mode !== 'chat') ||
    taskList.some((t) => t.status === 'review' || t.status === 'done');
  const notReady = active ? null : noReadyTask(taskList);
  const steps = checklistSteps({
    accounts: accounts.data ? confirmed.length : null,
    pending: pending?.name ?? null,
    project: projects.data ? project : undefined,
    tasks: project === null || tasks.data ? taskList.length : null,
    running: active !== undefined,
    notReady: notReady?.note ?? null,
    // `/auth/me` is cached for a minute: a succeeded run or a task in review already counts. Either read alone can
    // say yes; "no" needs both.
    firstRun: firstRunSeen ? true : project === null || (tasks.data && runs.data) ? false : null,
    ...(failed ? { failed: errorMessage(failed) } : {}),
  });
  const readyTask = taskList.find((t) => t.status === 'ready') ?? null;
  const next = steps.find((s) => !s.done);
  // Reached review: the card goes (the owner's `first_run` follows with the next `/auth/me`).
  if (!next) return null;
  // Simple mode (VM-2204): the done steps fold under "n of 5 done"; the open ones keep their room.
  const shown = simple && !showDone ? steps.filter((s) => !s.done) : steps;
  return (
    <Card>
      <CardHeader
        title="Get to the first run"
        right={
          simple && steps.some((s) => s.done) ? (
            <button
              type="button"
              data-testid="first-run-progress"
              aria-expanded={showDone}
              title={showDone ? 'Hide the done steps' : 'Show the done steps'}
              onClick={() => setShowDone((v) => !v)}
              className="inline-flex items-center gap-1 hover:text-tx max-md:min-h-11"
            >
              {progressText(steps)}
              <span aria-hidden className={`inline-block transition-transform ${showDone ? 'rotate-90' : ''}`}>
                ›
              </span>
            </button>
          ) : (
            <span data-testid="first-run-progress">{progressText(steps)}</span>
          )
        }
      />
      <ol className="flex flex-col divide-y divide-bd" aria-label="First run checklist">
        {shown
          .map((s) => ({ s, i: steps.indexOf(s) }))
          .map(({ s, i }) => (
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
                {/* What holds the first run back is read in full, also on a phone. */}
                <span
                  className={`text-[12px] ${s.key === 'run' && notReady ? '[overflow-wrap:anywhere]' : 'truncate'} ${s.unknown ? 'text-red' : 'text-tx3'}`}
                  title={s.note}
                >
                  {s.note}
                </span>
              </span>
              {s.unknown ? null : s === next && s.key === 'account' && pending ? (
                <Button onClick={() => setDialog('login')}>Log in</Button>
              ) : s === next && s.key === 'account' ? (
                <Button onClick={() => setDialog('account')}>Add account</Button>
              ) : s === next && s.key === 'project' ? (
                <Button onClick={() => setDialog('project')}>New project</Button>
              ) : s === next && s.key === 'task' && project ? (
                <Link
                  to={`/projects/${encodeURIComponent(project.slug)}/board`}
                  className="inline-flex h-8 items-center rounded-md border border-bd px-3 text-[13px] hover:bg-s2"
                >
                  Open the board
                </Link>
              ) : s.key === 'run' && active && project ? (
                <Link
                  to={`/projects/${encodeURIComponent(project.slug)}/runs/${active.id}`}
                  className="inline-flex h-8 items-center rounded-md border border-bd px-3 text-[13px] hover:bg-s2"
                >
                  Open the run
                </Link>
              ) : s === next && s.key === 'run' && notReady && project ? (
                <Link
                  to={`/projects/${encodeURIComponent(project.slug)}/board${notReady.task ? `?task=${encodeURIComponent(notReady.task.key)}` : ''}`}
                  className="inline-flex h-8 shrink-0 items-center rounded-md border border-bd px-3 text-[13px] hover:bg-s2 max-md:h-11"
                >
                  {notReady.task ? 'Open the task' : 'Open the board'}
                </Link>
              ) : null}
            </li>
          ))}
      </ol>
      {project && readyTask && !active ? (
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
      {dialog === 'account' ? (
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
  const nodes = useNodeList();
  if (account.secret) return <CredentialDialog account={account} onClose={onClose} />;
  const node = (nodes.data ?? []).find((n) => n.status === 'ready');
  if (node) return <DeviceLoginDialog account={account} node={node} onClose={onClose} />;
  return (
    <Dialog title={`Log in ${account.name}`} onClose={onClose} actions={<Button onClick={onClose}>Close</Button>}>
      <p className="text-[13px] text-tx2">
        {nodes.isPending ? 'Loading nodes…' : 'No node is ready: a node runs the login. Add or start a node first.'}
      </p>
    </Dialog>
  );
}
