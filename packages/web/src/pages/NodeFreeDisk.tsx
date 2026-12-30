/**
 * Free disk space (task VM-2822): a dialog on the disk row of the node's Resources tab over `POST /nodes/:id/gc`. It opens with the
 * node's dry run — every item that would go, by step, with its size — and deletes only after that list was shown, down
 * to the same target. The disk problem of a node links to it ({@link freeDiskHref}), the self-test's disk check opens it.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Node, NodeDiskGcResult } from '@vibem/shared';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../lib/api.js';
import { plural } from '../ui/format.js';
import { ErrorLine } from '../ui/kit.js';
import { plainTerm, useKitMode, useErrorText } from '../ui/simple.js';
import { useSimple } from '../ui/uiMode.js';
import { Button, Dialog, INPUT } from './controls.js';
import { DockerLeftovers } from './NodeDockerLeftovers.js';

/** `?free=disk` on the node's Resources tab opens the dialog. */
export const FREE_DISK_PARAM = 'free';
export const freeDiskHref = (nodeId: string) =>
  `/nodes/${encodeURIComponent(nodeId)}/resources?${FREE_DISK_PARAM}=disk`;

type GcItem = NodeDiskGcResult['items'][number];
type GcStep = GcItem['step'];
type DiskUsage = NonNullable<NonNullable<Node['last_heartbeat']>['disk_usage']>;

const STEPS: { step: GcStep; title: string; note: string }[] = [
  { step: 'nix_store', title: 'Unused Nix packages', note: 'No tool or project profile uses them any more.' },
  { step: 'dangling_image', title: 'Leftover images', note: 'Images without a name, left behind by newer builds.' },
  {
    step: 'old_run_image',
    title: 'Old images',
    note: 'Of projects and of earlier VibeMachine releases. The newest of each stays.',
  },
  {
    step: 'inactive_cache',
    title: 'Caches of inactive projects',
    note: 'Package caches of projects without a recent run; the next run downloads them again.',
  },
  {
    step: 'archived_workspace',
    title: 'Workspaces of archived projects',
    note: 'Also of deleted projects. Work in them that was never pushed is lost.',
  },
];

/** `350 MB`, `1.2 GB`, `24 GB`. */
export function size(mb: number): string {
  if (mb > 0 && mb < 1) return '< 1 MB';
  if (mb < 1024) return `${Math.round(mb)} MB`;
  return mb >= 10 * 1024 ? `${Math.round(mb / 1024)} GB` : `${(mb / 1024).toFixed(1)} GB`;
}

const sum = (items: readonly GcItem[]) => items.reduce((s, i) => s + i.freed_mb, 0);

/** The items by step in the order the node works through them; steps without items are left out. */
export function byStep(items: readonly GcItem[]) {
  return STEPS.map((s) => {
    const own = items.filter((i) => i.step === s.step);
    return { ...s, items: own, mb: sum(own) };
  }).filter((s) => s.items.length > 0);
}

/**
 * What holds the space that is left after `result` (planned or done), largest first: the node's last measurement
 * `usage` minus what goes; the rest of the total is the containers' own files.
 */
export function stillUsed(usage: DiskUsage | undefined, result: NodeDiskGcResult): { label: string; mb: number }[] {
  if (!usage) return [];
  const gone = (...steps: GcStep[]) => sum(result.items.filter((i) => steps.includes(i.step)));
  const parts = [
    {
      label: 'Images in use, or the newest of their kind',
      mb: usage.images_mb - gone('dangling_image', 'old_run_image'),
    },
    {
      label: 'Caches and files of active projects, shared caches',
      mb: usage.caches_mb + (usage.project_files_mb ?? 0) - gone('inactive_cache'),
    },
    { label: 'Workspaces of projects that are not archived', mb: usage.workspaces_mb - gone('archived_workspace') },
    { label: 'Nix packages', mb: (usage.nix_mb ?? 0) - gone('nix_store') },
  ];
  const known = parts.reduce((s, p) => s + Math.max(0, p.mb), 0);
  parts.push({ label: 'Files in containers', mb: result.after_mb - known });
  return parts.filter((p) => p.mb >= 1).sort((a, b) => b.mb - a.mb);
}

/** Why the node cannot be asked now, or null. `state` is the page's node state (`unreachable` without heartbeats). */
export function freeDiskBlocked(node: Pick<Node, 'name'>, state: string): string | null {
  return state === 'unreachable'
    ? `${node.name} is not connected: its disk can be cleaned up once it is back online.`
    : null;
}

function ItemList({ result }: { result: NodeDiskGcResult }) {
  return (
    <div className="flex flex-col gap-3" data-testid="free-disk-items">
      {byStep(result.items).map((s) => (
        <section key={s.step} aria-label={s.title}>
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="font-[650] text-tx">
              {s.title} <span className="font-mono text-[12px] font-normal text-tx3">{s.items.length}</span>
            </h3>
            <span className="shrink-0 font-mono text-[12px] text-tx">{size(s.mb)}</span>
          </div>
          <p className="text-[12px] text-tx3">{s.note}</p>
          <ul className="mt-1 divide-y divide-bd rounded-md border border-bd">
            {s.items.map((i) => (
              <li key={i.target} className="px-2.5 py-1.5">
                <div className="flex items-baseline justify-between gap-3 font-mono text-[12px]">
                  <span className="min-w-0 [overflow-wrap:anywhere]" title={i.target}>
                    {i.label}
                  </span>
                  <span className={`shrink-0 ${i.error ? 'text-red' : ''}`}>
                    {i.error ? 'not deleted' : size(i.freed_mb)}
                  </span>
                </div>
                {i.error ? <p className="text-[12px] text-red [overflow-wrap:anywhere]">{i.error}</p> : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function StillUsed({ usage, result: r }: { usage: DiskUsage | undefined; result: NodeDiskGcResult }) {
  const node = plainTerm('node', useKitMode());
  const parts = stillUsed(usage, r);
  return (
    <div className="rounded-md border-l-[3px] border-yellow bg-s2 px-3 py-2" data-testid="free-disk-still-used">
      <p className="text-tx">
        {r.target_mb > 0
          ? `The target of ${size(r.target_mb)} cannot be reached: ${size(r.after_mb)} ${r.dry_run ? 'would stay' : 'is still'} in use.`
          : `${size(r.after_mb)} ${r.dry_run ? 'would stay' : 'is still'} in use.`}
      </p>
      {parts.length ? (
        <dl className="mt-1.5 flex flex-col gap-1 text-[12px]">
          {parts.map((p) => (
            <div key={p.label} className="flex justify-between gap-3">
              <dt>{p.label}</dt>
              <dd className="shrink-0 font-mono">{size(p.mb)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <p className="mt-1.5 text-[12px]">
        To free more, archive finished projects, or give the {node} a larger disk budget.
      </p>
    </div>
  );
}

export interface FreeDiskViewProps {
  node: Pick<Node, 'name'>;
  /** The node's last measurement when the dialog opened. */
  usage: DiskUsage | undefined;
  plan: NodeDiskGcResult | undefined;
  planError?: unknown;
  result?: NodeDiskGcResult | undefined;
  deleteError?: unknown;
  deleting?: boolean;
  /** Expert mode: the target size can be set. */
  expert: boolean;
  onTarget: (mb: number) => void;
  onRetry: () => void;
  onDelete: () => void;
  onClose: () => void;
  /** Below the list: Docker leftovers, chosen and removed on their own (VM-3077). */
  leftovers?: ReactNode;
}

/** The dialog in one of its states: measuring, refused, nothing to delete, the list, deleting, done. */
export function FreeDiskView(p: FreeDiskViewProps) {
  const errorText = useErrorText();
  const node = plainTerm('node', useKitMode());
  const { plan, result } = p;
  const count = plan?.items.length ?? 0;
  // How much of the Nix store is unused is known only while collecting: a dry run does not list it.
  const nix = plan !== undefined && plan.before_mb > plan.target_mb && (p.usage?.nix_mb ?? 0) > 0;
  const failed = result?.items.filter((i) => i.error).length ?? 0;
  const deleted = result ? result.items.filter((i) => !i.error && i.freed_mb > 0).length : 0;
  return (
    <Dialog
      size="wide"
      anchor="top"
      title={`Free disk space on ${p.node.name}`}
      onClose={p.onClose}
      actions={
        result ? (
          <Button kind="primary" onClick={p.onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={p.onClose}>{p.deleting ? 'Close' : 'Cancel'}</Button>
            {plan && (count > 0 || nix) ? (
              <Button kind="danger" disabled={p.deleting === true} onClick={p.onDelete}>
                {p.deleting
                  ? 'Deleting…'
                  : count > 0
                    ? `Delete ${plural(count, 'item')}, about ${size(sum(plan.items))}`
                    : 'Delete unused Nix packages'}
              </Button>
            ) : null}
          </>
        )
      }
    >
      <div className="flex flex-col gap-3">
        {result ? (
          <>
            <p role="status" className="text-[14px] font-[650] text-tx">
              {`Freed ${size(Math.max(0, result.before_mb - result.after_mb))}: ${plural(deleted, 'item')} deleted${
                failed ? `, ${failed} failed` : ''
              }.`}
            </p>
            <p>{`VibeMachine used ${size(result.before_mb)} on this ${node}, now ${size(result.after_mb)}.`}</p>
            {result.over_target ? <StillUsed usage={p.usage} result={result} /> : null}
            <ItemList result={result} />
          </>
        ) : p.planError ? (
          <div className="flex flex-wrap items-center gap-3">
            <ErrorLine className="min-w-0 [overflow-wrap:anywhere]">
              {`Could not list what can go: ${errorText(p.planError)}`}
            </ErrorLine>
            <Button onClick={p.onRetry}>Retry</Button>
          </div>
        ) : !plan ? (
          <p role="status">
            Measuring the disk and listing what can go… This can take a few minutes. Nothing is deleted.
          </p>
        ) : (
          <>
            {count > 0 ? (
              <p className="text-tx">
                {`VibeMachine uses ${size(plan.before_mb)} on this ${node}. Deleting the items below leaves about ${size(plan.after_mb)}.`}
              </p>
            ) : plan.over_target ? (
              <p className="text-tx">{`VibeMachine uses ${size(plan.before_mb)} on this ${node}, and nothing of it can be deleted.`}</p>
            ) : (
              <p className="text-tx">
                {`Nothing needs to go: VibeMachine uses ${size(plan.before_mb)} on this ${node}, within its target of ${size(plan.target_mb)}.`}
              </p>
            )}
            {p.deleting ? <p role="status">Deleting… It goes on when you close this window.</p> : null}
            {p.deleteError ? (
              <ErrorLine className="[overflow-wrap:anywhere]">{errorText(p.deleteError)}</ErrorLine>
            ) : null}
            {!p.deleting && plan.target_mb > 0 && !plan.over_target ? (
              <div>
                <Button onClick={() => p.onTarget(0)}>Show everything that can go</Button>
              </div>
            ) : null}
            {p.expert && !p.deleting ? (
              <TargetForm key={plan.target_mb} mb={plan.target_mb} onTarget={p.onTarget} />
            ) : null}
            {plan.over_target ? <StillUsed usage={p.usage} result={plan} /> : null}
            <ItemList result={plan} />
            {nix ? (
              <p className="text-[12px]">
                Unused Nix packages are deleted first. Their size is known only afterwards, so fewer of the items above
                may have to go.
              </p>
            ) : null}
          </>
        )}
        {p.leftovers}
      </div>
    </Dialog>
  );
}

function TargetForm({ mb, onTarget }: { mb: number; onTarget: (mb: number) => void }) {
  const [text, setText] = useState(String(Math.round((mb / 1024) * 10) / 10));
  const gb = Number(text.replace(',', '.'));
  const ok = text.trim() !== '' && Number.isFinite(gb) && gb >= 0;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ok) onTarget(Math.round(gb * 1024));
  };
  return (
    <form onSubmit={submit} className="flex items-end gap-2">
      <label className="flex min-w-0 flex-col gap-1 text-[12px]">
        Free down to (GB)
        <input
          inputMode="decimal"
          className={`${INPUT} max-w-[160px] font-mono`}
          value={text}
          aria-invalid={ok ? undefined : true}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <Button type="submit" disabled={!ok} className="h-9">
        Update list
      </Button>
    </form>
  );
}

/** The dialog with its requests: the dry run when it opens and per target, the deletion on the button. */
export function FreeDiskDialog({ node: n, onClose }: { node: Node; onClose: () => void }) {
  const qc = useQueryClient();
  const expert = !useSimple();
  const [target, setTarget] = useState<number | undefined>(undefined);
  const [usage] = useState(n.last_heartbeat?.disk_usage);
  const gc = (body: { dry_run: boolean; target_mb?: number }) =>
    api.ops.nodeDiskGc({ params: { id: n.id }, body }) as Promise<NodeDiskGcResult>;
  const run = useMutation({
    mutationFn: (plan: NodeDiskGcResult) => gc({ dry_run: false, target_mb: plan.target_mb }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['nodes'] }),
  });
  // Not under `nodes`: every heartbeat refreshes those, and a dry run measures the whole disk.
  const plan = useQuery({
    queryKey: ['node-gc-plan', n.id, target ?? 'default'],
    queryFn: () => gc({ dry_run: true, ...(target === undefined ? {} : { target_mb: target }) }),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  return (
    <FreeDiskView
      node={n}
      usage={usage}
      plan={plan.isFetching ? undefined : plan.data}
      planError={plan.isFetching ? undefined : plan.error}
      result={run.data}
      deleteError={run.error}
      deleting={run.isPending}
      expert={expert}
      onTarget={(mb) => {
        run.reset();
        setTarget(mb);
      }}
      onRetry={() => void plan.refetch()}
      onDelete={() => plan.data && run.mutate(plan.data)}
      onClose={onClose}
      leftovers={<DockerLeftovers node={n} />}
    />
  );
}
