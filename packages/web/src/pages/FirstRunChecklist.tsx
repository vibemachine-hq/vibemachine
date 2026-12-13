/**
 * First-run checklist (VM-1657, guided first run): on the dashboard until the install's first run succeeded — an AI
 * account → a project → a task → the first run, with a progress line and **Start the first run** once the first three
 * are there. Owner only (the first run comes from `GET /auth/me`); hidden once done, and on installs that had a
 * succeeded run before it existed (recorded by the migration).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, Project, Run, Task } from '@vibem/shared';
import { Check, Play } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMe } from '../auth/AuthGate.js';
import { api, errorMessage } from '../lib/api.js';
import { Card, CardHeader } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';
import { AddAccountDialog, CredentialDialog } from './AccountAdd.js';
import { DeviceLoginDialog, loginConfirmed } from './AccountLogins.js';
import { Button, Dialog } from './controls.js';
import { useNodeList } from './NodesPage.js';
import { NewProjectDialog } from './ProjectsPage.js';

export type ChecklistKey = 'account' | 'project' | 'task' | 'run';

export interface ChecklistStep {
  key: ChecklistKey;
  label: string;
  done: boolean;
  /** What is going on when not done yet (`running…`), else a hint. */
  note: string;
}

export interface ChecklistInput {
  /** Accounts with a confirmed login (VM-1855: {@link loginConfirmed}). */
  accounts: number;
  /** An account whose login is not finished yet (the step offers Log in for it), if any. */
  pending?: string | null;
  /** The newest product project (the one the checklist works on), if any. */
  project: Pick<Project, 'name'> | null;
  tasks: number;
  /** An active run in that project. */
  running: boolean;
  /** The install's first succeeded run is recorded. */
  firstRun: boolean;
}

/** The checklist's four steps, in order (VM-1657). */
export function checklistSteps(i: ChecklistInput): ChecklistStep[] {
  return [
    {
      key: 'account',
      label: 'Add an AI account',
      done: i.accounts > 0,
      note:
        i.accounts === 0 && i.pending
          ? `Login not finished: ${i.pending}`
          : 'A Claude or Codex subscription, or an API key.',
    },
    {
      key: 'project',
      label: 'Create a project',
      done: i.project !== null,
      note: i.project ? i.project.name : 'New, or an existing repository.',
    },
    {
      key: 'task',
      label: 'Add a task',
      done: i.tasks > 0,
      note: i.tasks ? `${i.tasks} in ${i.project?.name ?? 'the project'}` : 'Something small for the first run.',
    },
    {
      key: 'run',
      label: 'Finish the first run',
      done: i.firstRun,
      note: i.running ? 'running…' : 'An agent works on the task and hands it over.',
    },
  ];
}

/** `2 of 4 done`. */
export function progressText(steps: readonly ChecklistStep[]): string {
  return `${steps.filter((s) => s.done).length} of ${steps.length} done`;
}

/** Whether "Start the first run" can be pressed: account, project and task are there and nothing runs yet. */
export function canStartFirstRun(steps: readonly ChecklistStep[], running: boolean): boolean {
  return !running && steps.slice(0, 3).every((s) => s.done) && !steps[3]!.done;
}

export function FirstRunChecklist() {
  const me = useMe();
  const first = me.data?.first_run;
  // Only the owner sees it, and only until the first run succeeded.
  const show = first !== undefined && first.run_at === null;
  return show ? <Checklist /> : null;
}

function Checklist() {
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
  const project =
    (projects.data ?? [])
      .filter((p) => p.kind !== 'workshop' && !p.internal)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null;
  const tasks = useQuery({
    queryKey: ['tasks', 'first-run', project?.id],
    queryFn: async () =>
      (await api.ops.listTasks({ params: { id: project!.id }, query: { limit: 50 } as never })).items as Task[],
    enabled: project !== null,
  });
  const runs = useQuery({
    queryKey: ['runs', 'first-run', project?.id],
    queryFn: async () =>
      (await api.ops.listRuns({ query: { project: project!.id, limit: 5 } as never })).items as Run[],
    enabled: project !== null,
    refetchInterval: 15_000,
  });
  const active = (runs.data ?? []).find((r) => ['queued', 'starting', 'running'].includes(r.status));
  const steps = checklistSteps({
    accounts: confirmed.length,
    pending: pending?.name ?? null,
    project,
    tasks: tasks.data?.length ?? 0,
    running: active !== undefined,
    // `/auth/me` is cached for a minute: a succeeded run in the list already counts.
    firstRun: (runs.data ?? []).some((r) => r.status === 'succeeded'),
  });
  const start = useMutation({
    mutationFn: () => api.ops.startRun({ params: { id: project!.id }, body: {} }) as Promise<Run>,
    onSuccess: (run) => {
      void client.invalidateQueries({ queryKey: ['runs'] });
      void navigate(`/projects/${encodeURIComponent(project!.slug)}/runs/${run.id}`);
    },
  });
  const next = steps.find((s) => !s.done);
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
                  : s === next
                    ? 'bg-ac text-ac-tx'
                    : 'border border-bd text-tx3'
              }`}
            >
              {s.done ? <Check size={13} /> : i + 1}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={s.done ? 'text-tx2' : 'font-semibold'}>
                {s.label}
                {s.done ? <span className="sr-only"> (done)</span> : null}
              </span>
              <span className="truncate text-[12px] text-tx3">{s.note}</span>
            </span>
            {s === next && s.key === 'account' && pending ? (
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
            ) : null}
          </li>
        ))}
      </ol>
      {canStartFirstRun(steps, active !== undefined) ? (
        <div className="flex flex-wrap items-center gap-3 border-t border-bd px-4 py-3">
          <Button kind="primary" disabled={start.isPending} onClick={() => start.mutate()}>
            <Play size={14} aria-hidden /> {start.isPending ? 'Starting…' : 'Start the first run'}
          </Button>
          {start.error ? <span className="text-[13px] text-red">{errorMessage(start.error)}</span> : null}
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
