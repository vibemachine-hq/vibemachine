/**
 * The first real reason no run of a project can start (VM-416): no open task, no node, no provider account. The project
 * header shows it with its one next action instead of the scheduler line, and Run now is disabled with it
 * (DESIGN.md §6: say what will appear and offer the one next action).
 */
import { useQuery } from '@tanstack/react-query';
import type { Account, Node, Project, UiMode } from '@vibem/shared';
import { CalendarClock, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api } from '../lib/api.js';
import { addNodeLabel } from '../ui/runRefusal.js';
import { plainTerm, useKitMode } from '../ui/simple.js';
import { Button } from './controls.js';
import { lazyPage } from '../ui/lazyPage.js';

const AddAccountDialog = lazyPage(() => import('./AccountAdd.js').then((m) => m.AddAccountDialog), { fallback: null });
const AddNodeDialog = lazyPage(() => import('./provisions/AddNodeDialog.js').then((m) => m.AddNodeDialog), {
  fallback: null,
});

export type BlockerKind = 'no_task' | 'no_node' | 'no_account';

export interface ProjectBlocker {
  kind: BlockerKind;
  /** "no task yet — add one to run" (after "Waiting:" and as Run now's title). */
  reason: string;
}

/** The first blocker that is known; unknown parts (still loading) count as no blocker. `mode`: its word for node. */
export function projectBlocker(
  openTasks: number | null,
  nodes: readonly unknown[] | undefined,
  accounts: readonly unknown[] | undefined,
  mode: UiMode = 'expert',
): ProjectBlocker | null {
  if (openTasks === 0) return { kind: 'no_task', reason: 'no task yet — a run needs one to work on.' };
  if (nodes && nodes.length === 0)
    return { kind: 'no_node', reason: `no ${plainTerm('node', mode)} has joined yet — runs need one.` };
  if (accounts && accounts.length === 0)
    return { kind: 'no_account', reason: 'no provider account yet — add a Claude or Codex account.' };
  return null;
}

/** Nodes and accounts in the caches the Nodes and Accounts pages use. */
export function useProjectBlocker(openTasks: number | null, enabled: boolean): ProjectBlocker | null {
  const mode = useKitMode();
  const nodes = useQuery({
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    refetchInterval: 30_000,
    enabled,
  });
  const accounts = useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    enabled,
  });
  return enabled ? projectBlocker(openTasks, nodes.data, accounts.data, mode) : null;
}

function actionLabel(kind: BlockerKind, mode: UiMode): string {
  if (kind === 'no_node') return addNodeLabel(mode);
  return kind === 'no_task' ? 'Task' : 'Add account';
}

/** The blocker's next action as the button of an empty page (VM-2742: Runs without runs, where Run now is off). */
export function ProjectBlockerButton({
  project,
  blocker,
}: {
  project: Pick<Project, 'slug'>;
  blocker: ProjectBlocker;
}) {
  const navigate = useNavigate();
  const mode = useKitMode();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        kind="primary"
        onClick={() =>
          blocker.kind === 'no_task'
            ? void navigate(`/projects/${encodeURIComponent(project.slug)}/board?new=1`)
            : setOpen(true)
        }
      >
        <Plus size={14} aria-hidden="true" /> {actionLabel(blocker.kind, mode)}
      </Button>
      <BlockerDialog kind={open ? blocker.kind : null} onClose={() => setOpen(false)} />
    </>
  );
}

function BlockerDialog({ kind, onClose }: { kind: BlockerKind | null; onClose: () => void }) {
  if (kind === 'no_node') return <AddNodeDialog onClose={onClose} />;
  if (kind === 'no_account') return <AddAccountDialog onClose={onClose} />;
  return null;
}

const ACTION_CLASS = 'inline-flex items-center gap-1 font-semibold text-blue hover:underline';

/** "Waiting: no node has joined yet — runs need one. + Add node" under the project header. */
export function ProjectBlockerLine({
  project,
  blocker,
  oneLine = false,
}: {
  project: Pick<Project, 'slug'>;
  blocker: ProjectBlocker;
  /** The desktop header's status line (VM-2756): cut to one line, the whole reason in its title. */
  oneLine?: boolean;
}) {
  const mode = useKitMode();
  const [open, setOpen] = useState(false);
  return (
    <p
      className={`flex min-w-0 items-center gap-x-1.5 gap-y-0.5 text-tx3 ${oneLine ? 'text-[13px] whitespace-nowrap' : 'flex-wrap text-[12px]'}`}
      data-testid="project-blocker-line"
      data-kind={blocker.kind}
    >
      <CalendarClock size={13} className="shrink-0" aria-hidden="true" />
      <span className={`min-w-0 ${oneLine ? 'truncate' : 'break-words'}`} title={oneLine ? blocker.reason : undefined}>
        <span className="font-semibold text-tx2">Waiting:</span> {blocker.reason}
      </span>
      {blocker.kind === 'no_task' ? (
        <Link to={`/projects/${encodeURIComponent(project.slug)}/board?new=1`} className={ACTION_CLASS}>
          <Plus size={12} aria-hidden="true" /> Task
        </Link>
      ) : (
        <button type="button" onClick={() => setOpen(true)} className={ACTION_CLASS}>
          <Plus size={12} aria-hidden="true" /> {actionLabel(blocker.kind, mode)}
        </button>
      )}
      <BlockerDialog kind={open ? blocker.kind : null} onClose={() => setOpen(false)} />
    </p>
  );
}
