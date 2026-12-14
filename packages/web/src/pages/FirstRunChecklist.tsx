/**
 * First-run checklist (VM-1657; onboarding v2, VM-1750): on the dashboard until the first run reached review. It mirrors
 * the setup wizard's five steps — code and password (done: the owner is signed in) → an AI account → a project → a task
 * → the ready check, which names what the first run still needs with a fix each and starts it (`ReadyCheck`). Owner
 * only (the first run comes from `GET /auth/me`); hidden once done, and on installs that had a succeeded run before it
 * existed (recorded by the migration).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, Project, Run, Task } from '@vibem/shared';
import { Check } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMe } from '../auth/AuthGate.js';
import { api } from '../lib/api.js';
import { Card, CardHeader } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';
import { AddAccountDialog, CredentialDialog } from './AccountAdd.js';
import { DeviceLoginDialog, loginConfirmed } from './AccountLogins.js';
import { Button, Dialog } from './controls.js';
import { useNodeList } from './NodesPage.js';
import { NewProjectDialog } from './ProjectsPage.js';
import { ReadyCheck } from './ReadyCheck.js';

export type ChecklistKey = 'setup' | 'account' | 'project' | 'task' | 'run';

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
  /** The first run reached review: a succeeded work run, or a task of the project in review or done. */
  firstRun: boolean;
}

/** The checklist's steps, in the wizard's order (VM-1750). */
export function checklistSteps(i: ChecklistInput): ChecklistStep[] {
  return [
    { key: 'setup', label: 'Code and password', done: true, note: 'Signed in as the owner.' },
    {
      key: 'account',
      label: 'AI account',
      done: i.accounts > 0,
      note:
        i.accounts === 0 && i.pending
          ? `Login not finished: ${i.pending}`
          : 'A Claude or Codex sign-in, or an API key.',
    },
    {
      key: 'project',
      label: 'First project',
      done: i.project !== null,
      note: i.project ? i.project.name : 'From a description, new, or an existing repository.',
    },
    {
      key: 'task',
      label: 'First task',
      done: i.tasks > 0,
      note: i.tasks ? `${i.tasks} in ${i.project?.name ?? 'the project'}` : 'One line is enough.',
    },
    {
      key: 'run',
      label: 'Ready check and first run',
      done: i.firstRun,
      note: i.running ? 'running…' : 'An agent works on the task and hands it over for review.',
    },
  ];
}

/** `2 of 5 done`. */
export function progressText(steps: readonly ChecklistStep[]): string {
  return `${steps.filter((s) => s.done).length} of ${steps.length} done`;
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
    refetchInterval: 15_000,
  });
  const runs = useQuery({
    queryKey: ['runs', 'first-run', project?.id],
    queryFn: async () =>
      (await api.ops.listRuns({ query: { project: project!.id, limit: 5 } as never })).items as Run[],
    enabled: project !== null,
    refetchInterval: 15_000,
  });
  const active = (runs.data ?? []).find((r) => ['queued', 'starting', 'running'].includes(r.status));
  const taskList = tasks.data ?? [];
  const steps = checklistSteps({
    accounts: confirmed.length,
    pending: pending?.name ?? null,
    project,
    tasks: taskList.length,
    running: active !== undefined,
    // `/auth/me` is cached for a minute: a succeeded run or a task in review already counts.
    firstRun:
      (runs.data ?? []).some((r) => r.status === 'succeeded' && r.mode !== 'controller' && r.mode !== 'chat') ||
      taskList.some((t) => t.status === 'review' || t.status === 'done'),
  });
  const readyTask = taskList.find((t) => t.status === 'ready') ?? null;
  const next = steps.find((s) => !s.done);
  // Reached review: the card goes (the owner's `first_run` follows with the next `/auth/me`).
  if (!next) return null;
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
