/**
 * The fix of a self-test result as a control (task VM-2820): a button that does it (Uncordon, Back up now, Check login),
 * one that opens its dialog (log in again, replace the credential, free disk space, add a node) or a link to the page
 * where it is done. The master names the action (`DoctorCheck.action`), nothing is read out of the fix text. Afterwards
 * the self-test runs again, so the check shows its new state. The command is a second, copyable line in expert mode.
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type {
  Account,
  AccountLoginCheckResult,
  DoctorAction,
  DoctorCheck,
  DoctorState,
  Job,
  Node,
  NodeDiskGcResult,
} from '@vibem/shared';
import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { useCopied } from '../../ui/clipboard.js';
import { ErrorLine } from '../../ui/kit.js';
import { ExpertOnly } from '../../ui/simple.js';
import { CredentialDialog } from '../AccountAdd.js';
import { DeviceLoginDialog, loginCheckOutcome } from '../AccountLogins.js';
import { Button, Dialog, INPUT } from '../controls.js';
import { AddNodeDialog } from '../provisions/AddNodeDialog.js';

export const DOCTOR_KEY = ['doctor'] as const;

type Of<K extends DoctorAction['kind']> = Extract<DoctorAction, { kind: K }>;
type RunAction = Of<'uncordon' | 'backup' | 'check_login'>;
export type DialogAction = Of<'login' | 'replace_credential' | 'add_node' | 'free_disk'>;

const PAGE: Record<Of<'open'>['params']['page'], { label: string; to: (node: string) => string }> = {
  git: { label: 'Open git providers', to: () => '/integrations/git' },
  automations: { label: 'Open automations', to: () => '/settings/automations' },
  preview_dns: { label: 'Open Preview DNS', to: () => '/settings/preview' },
  jobs_queued: { label: 'Open queued jobs', to: () => '/activity/jobs?status=queued' },
  jobs_running: { label: 'Open running jobs', to: () => '/activity/jobs?status=running' },
  node_tools: { label: "Open the node's tools", to: (n) => `/nodes/${n}/tools` },
  node_update: { label: "Open the node's update", to: (n) => `/nodes/${n}/system` },
};

/** How an action is offered: a link to a page, a button that does it at once, or one that opens a dialog. */
export function actionControl(
  a: DoctorAction,
): { as: 'link'; label: string; to: string } | { as: 'run' | 'dialog'; label: string } {
  switch (a.kind) {
    case 'open': {
      const page = PAGE[a.params.page];
      return { as: 'link', label: page.label, to: page.to(encodeURIComponent(a.params.node_id ?? '')) };
    }
    case 'remove_node':
      return {
        as: 'link',
        label: 'Remove node…',
        to: `/nodes/${encodeURIComponent(a.params.node_id)}?remove=1`,
      };
    case 'login':
      // No node named: the matrix of accounts and nodes is where one is picked.
      return a.params.node_id === null
        ? { as: 'link', label: 'Choose a node to log in on', to: '/integrations/ai?view=logins' }
        : { as: 'dialog', label: 'Log in again' };
    case 'replace_credential':
      return { as: 'dialog', label: 'Replace the credential' };
    case 'add_node':
      return { as: 'dialog', label: 'Add node' };
    case 'free_disk':
      return { as: 'dialog', label: 'Free disk space' };
    case 'uncordon':
      return { as: 'run', label: 'Uncordon' };
    case 'backup':
      return { as: 'run', label: 'Back up now' };
    case 'check_login':
      return { as: 'run', label: 'Check login' };
  }
}

/** Runs the self-test again and shows its report; lists the fix may have changed reload too. */
export async function checkAgain(qc: QueryClient): Promise<DoctorState> {
  for (const key of ['accounts', 'nodes', 'backups']) void qc.invalidateQueries({ queryKey: [key] });
  const state = (await api.ops.runDoctor({ body: {} })) as DoctorState;
  qc.setQueryData(DOCTOR_KEY, state);
  return state;
}

const JOB_ENDED = new Set(['succeeded', 'failed', 'cancelled']);
const JOB_POLL_MS = 2_000;

/** Waits for the backup job: the check looks for a finished backup, not a started one. */
async function backUp(): Promise<void> {
  let { job } = (await api.ops.runBackup({ body: {} })) as { job: Job };
  while (!JOB_ENDED.has(job.status)) {
    await new Promise((r) => setTimeout(r, JOB_POLL_MS));
    job = (await api.ops.getJob({ params: { id: job.id } })) as Job;
  }
  if (job.status !== 'succeeded') throw new Error(`Backup ${job.status}${job.error ? `: ${job.error}` : ''}`);
}

/** Does an action; the text is what it answered beyond "done". */
async function perform(a: RunAction): Promise<string | null> {
  switch (a.kind) {
    case 'uncordon':
      await api.ops.uncordonNode({ params: { id: a.params.node_id } });
      return null;
    case 'backup':
      await backUp();
      return null;
    case 'check_login':
      return loginCheckOutcome(
        (await api.ops.checkAccountLogin({ params: { id: a.params.account_id } })) as AccountLoginCheckResult,
      ).text;
  }
}

export const NOT_ALLOWED = 'Only the owner can do this.';

/** The view of an action: `refused` = why the reader may not use it (disabled, with the reason in sight). */
export function CheckActionView({
  action,
  busy = false,
  refused = null,
  error = null,
  result = null,
  onAct,
}: {
  action: DoctorAction;
  busy?: boolean;
  refused?: string | null;
  error?: string | null;
  result?: string | null;
  onAct: () => void;
}) {
  const control = actionControl(action);
  return (
    <div className="mt-1.5 flex min-w-0 flex-col items-start gap-1.5" data-testid="check-action">
      {control.as === 'link' ? (
        <Link
          to={control.to}
          className="inline-flex h-8 items-center rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
        >
          {control.label}
        </Link>
      ) : (
        <Button disabled={busy || refused !== null} title={refused ?? undefined} onClick={onAct}>
          {busy ? 'Working…' : control.label}
        </Button>
      )}
      {refused && control.as !== 'link' ? <p className="text-[12px] text-tx3">{refused}</p> : null}
      {error ? <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{error}</ErrorLine> : null}
      {result ? (
        <p role="status" className="text-[12px] text-tx2 [overflow-wrap:anywhere]">
          {result}
        </p>
      ) : null}
      {action.command ? (
        <ExpertOnly>
          <CommandLine command={action.command} />
        </ExpertOnly>
      ) : null}
    </div>
  );
}

function CommandLine({ command }: { command: string }) {
  const [copied, copy] = useCopied();
  return (
    <div className="flex max-w-full min-w-0 items-center gap-1.5">
      <code className="min-w-0 rounded-sm bg-s2 px-1.5 py-0.5 font-mono text-[12px] text-tx2 [overflow-wrap:anywhere]">
        {command}
      </code>
      <Button square label={copied ? 'Copied' : `Copy ${command}`} onClick={() => copy(command)}>
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </Button>
    </div>
  );
}

/** `onDialog`: the list opens the dialog, so it stays open when a newer report no longer has this check failing. */
export function CheckAction({ check, onDialog }: { check: DoctorCheck; onDialog: (a: DialogAction) => void }) {
  const qc = useQueryClient();
  const me = useMe().data;
  const action = check.action;
  const run = useMutation({
    mutationFn: async (a: RunAction) => {
      const answer = await perform(a);
      await checkAgain(qc);
      return answer;
    },
  });
  if (!action) return null;
  return (
    <CheckActionView
      action={action}
      busy={run.isPending}
      refused={me && me.scope !== 'owner' ? NOT_ALLOWED : null}
      error={run.error ? errorMessage(run.error) : null}
      // Still here after the fix: the check ran again and did not pass.
      result={run.isSuccess ? (run.data ?? 'Done. The check ran again; this is its new result.') : null}
      onAct={() =>
        actionControl(action).as === 'dialog' ? onDialog(action as DialogAction) : run.mutate(action as RunAction)
      }
    />
  );
}

/** The dialog of an action; closing it runs the self-test again. */
export function CheckActionDialog({ action, onClose }: { action: DialogAction; onClose: () => void }) {
  switch (action.kind) {
    case 'login':
    case 'replace_credential':
      return (
        <AccountActionDialog
          accountId={action.params.account_id}
          nodeId={action.kind === 'login' ? action.params.node_id : null}
          onClose={onClose}
        />
      );
    case 'add_node':
      return <AddNodeDialog onClose={onClose} />;
    case 'free_disk':
      return <FreeDiskDialog onClose={onClose} />;
  }
}

function AccountActionDialog({
  accountId,
  nodeId,
  onClose,
}: {
  accountId: string;
  /** Log in on this node; null replaces the vault credential. */
  nodeId: string | null;
  onClose: () => void;
}) {
  // Read once when the dialog opens: a refetch while it is open must not swap what the owner works on.
  const q = useQuery({
    queryKey: ['doctor-action', accountId, nodeId],
    queryFn: async () => ({
      account: (await api.ops.getAccount({ params: { id: accountId } })) as Account,
      node: nodeId === null ? null : ((await api.ops.getNode({ params: { id: nodeId } })) as Node),
    }),
    staleTime: Infinity,
    gcTime: 0,
  });
  if (!q.data)
    return (
      <Dialog title="Log in again" onClose={onClose} actions={<Button onClick={onClose}>Close</Button>}>
        {q.error ? <ErrorLine>{errorMessage(q.error)}</ErrorLine> : <p>Loading…</p>}
      </Dialog>
    );
  const { account, node } = q.data;
  return node ? (
    <DeviceLoginDialog account={account} node={node} onClose={onClose} />
  ) : (
    <CredentialDialog account={account} onClose={onClose} />
  );
}

const size = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/** What a clean-up would free or freed. */
export function gcSummary(r: Pick<NodeDiskGcResult, 'dry_run' | 'items' | 'node_name'>): string {
  const done = r.items.filter((i) => !i.error);
  if (r.items.length === 0) return `Nothing to remove on ${r.node_name}: it is within its disk budget.`;
  const freed = size(done.reduce((sum, i) => sum + i.freed_mb, 0));
  const failed = r.items.length - done.length;
  return (
    `${r.dry_run ? 'Would free' : 'Freed'} ${freed} on ${r.node_name}` +
    (failed ? `; ${failed} could not be removed` : '')
  );
}

/** `vibem node gc` in the UI: pick the node on the master's machine, see what would go, remove it. */
function FreeDiskDialog({ onClose }: { onClose: () => void }) {
  const nodes = useQuery({
    queryKey: ['nodes', 'free-disk'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
  });
  const ready = (nodes.data ?? []).filter((n) => n.status === 'ready' || n.status === 'cordoned');
  const [picked, setPicked] = useState<string | null>(null);
  const id = picked ?? (ready.length === 1 ? ready[0]!.id : '');
  const gc = useMutation({
    mutationFn: (dry_run: boolean) =>
      api.ops.nodeDiskGc({ params: { id }, body: { dry_run } }) as Promise<NodeDiskGcResult>,
  });
  const preview = gc.data?.dry_run ? gc.data : null;
  const error = nodes.error ?? gc.error;
  return (
    <Dialog
      title="Free disk space"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>{gc.data && !preview ? 'Done' : 'Cancel'}</Button>
          {preview?.items.length ? (
            <Button kind="danger" disabled={gc.isPending} onClick={() => gc.mutate(false)}>
              {gc.isPending ? 'Removing…' : 'Remove'}
            </Button>
          ) : (
            <Button kind="primary" disabled={!id || gc.isPending} onClick={() => gc.mutate(true)}>
              {gc.isPending ? 'Looking…' : 'Show what can go'}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p>
          Removes old images, unused caches and archived workspaces of a node. Pick the node on the master’s machine.
        </p>
        <select
          aria-label="Node"
          value={id}
          disabled={gc.isPending}
          onChange={(e) => {
            setPicked(e.target.value);
            gc.reset();
          }}
          className={INPUT}
        >
          <option value="">
            {nodes.isPending ? 'Loading…' : ready.length ? 'Choose a node' : 'No connected node'}
          </option>
          {ready.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name}
            </option>
          ))}
        </select>
        {error ? <ErrorLine>{errorMessage(error)}</ErrorLine> : null}
        {gc.data ? (
          <>
            <p role="status" className="font-semibold text-tx">
              {gcSummary(gc.data)}
            </p>
            <ul className="flex flex-col gap-1 text-[12px]">
              {gc.data.items.map((i) => (
                <li key={`${i.step}:${i.target}`} className="[overflow-wrap:anywhere]">
                  {`${i.label} · ${size(i.freed_mb)}`}
                  {i.error ? <span className="text-red">{` · ${i.error}`}</span> : null}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
