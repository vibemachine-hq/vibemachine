/**
 * Update packages (task VM-489): on the node's Overview a card with the **Update packages…** button and the latest
 * `packages_update` job — what it did per step (tools updated / failed / up to date, Nix installed / removed / failed)
 * and the OS updates the node reports, which are only listed (they go through an approved plan). On the Nodes list,
 * **Update packages…** for every connected ready node.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Job, Node, PackagesUpdateResult } from '@vibem/shared';
import { useState } from 'react';
import { api } from '../lib/api.js';
import { ago, plural } from '../ui/format.js';
import { Card, CardHeader, Note, Pill, QueryLoadError } from '../ui/kit.js';
import { useCatalogText, useErrorText } from '../ui/simple.js';
import { Button, Dialog } from './controls.js';

export const PACKAGES_UPDATE_JOB = 'packages_update';
const ACTIVE = new Set(['queued', 'running']);

export const packagesJobKey = (nodeId: string) => ['jobs', PACKAGES_UPDATE_JOB, nodeId] as const;

/** The latest packages_update job of a node (any status), followed while it runs. */
function useLatestPackagesJob(nodeId: string) {
  return useQuery({
    queryKey: packagesJobKey(nodeId),
    queryFn: async () =>
      ((
        await api.ops.listJobs({
          query: { filter: { kind: { eq: PACKAGES_UPDATE_JOB }, node_id: { eq: nodeId } }, limit: 1 } as never,
        })
      ).items[0] as Job | undefined) ?? null,
    refetchInterval: (q) => (q.state.data && ACTIVE.has(q.state.data.status) ? 2000 : false),
  });
}

/** One line for a result: `1 tool updated · 2 Nix packages installed · 3 OS updates pending`. */
export function packagesResultLine(r: PackagesUpdateResult): string {
  const parts: string[] = [];
  if (r.tools.ran) {
    if (r.tools.error) parts.push('tools failed');
    else if (r.tools.updated.length || r.tools.failed.length) {
      if (r.tools.updated.length) parts.push(`${plural(r.tools.updated.length, 'tool')} updated`);
      if (r.tools.failed.length) parts.push(`${plural(r.tools.failed.length, 'tool')} failed`);
    } else parts.push('tools up to date');
  }
  if (r.nix.ran) {
    if (r.nix.error) parts.push('Nix failed');
    else if (r.nix.nothing) parts.push('no Nix packages wanted');
    else if (r.nix.installed.length || r.nix.failed.length || r.nix.removed.length) {
      if (r.nix.installed.length) parts.push(`${plural(r.nix.installed.length, 'Nix package')} installed`);
      if (r.nix.removed.length) parts.push(`${r.nix.removed.length} removed`);
      if (r.nix.failed.length) parts.push(`${r.nix.failed.length} failed`);
    } else parts.push('Nix packages up to date');
  }
  if (r.os.pending) parts.push(`${plural(r.os.pending, 'OS update')} pending`);
  return parts.join(' · ') || 'nothing to do';
}

/** Whether a result has anything that failed. */
export function packagesResultFailed(r: PackagesUpdateResult): boolean {
  return Boolean(r.tools.error || r.nix.error || r.tools.failed.length || r.nix.failed.length);
}

/** Which steps to run: tools, Nix or both (at least one). */
function StepsDialog({
  title,
  intro,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  title: string;
  intro: string;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (steps: { tools: boolean; nix: boolean }) => void;
}) {
  const [tools, setTools] = useState(true);
  const [nix, setNix] = useState(true);
  const box = 'mt-0.5 h-4 w-4 accent-[var(--ac)]';
  return (
    <Dialog
      title={title}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={pending || (!tools && !nix)} onClick={() => onSubmit({ tools, nix })}>
            Update
          </Button>
        </>
      }
    >
      <p className="text-[13px] text-tx2">{intro}</p>
      <div className="mt-3 flex flex-col gap-3 text-[13px]">
        <label className="flex items-start gap-2">
          <input type="checkbox" className={box} checked={tools} onChange={(e) => setTools(e.target.checked)} />
          <span>
            Tools
            <span className="block text-[12px] text-tx3">
              Claude, Codex, Playwright and the other catalog tools to their latest versions; each is smoke-tested and
              the previous version kept. Tools set to manual stay.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input type="checkbox" className={box} checked={nix} onChange={(e) => setNix(e.target.checked)} />
          <span>
            Nix packages
            <span className="block text-[12px] text-tx3">
              The shared and project profiles converge to the cluster&apos;s nixpkgs revision.
            </span>
          </span>
        </label>
        <p className="text-[12px] text-tx3">
          Running sessions keep the versions they started with. OS packages are not touched: they are listed afterwards
          and applied only as a plan you approve.
        </p>
        {error ? <Note tone="red">{error}</Note> : null}
      </div>
    </Dialog>
  );
}

function ResultDetails({ job, result: r }: { job: Job; result: PackagesUpdateResult }) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3 text-[13px]" data-testid="packages-result">
      <div className="flex flex-wrap items-center gap-2">
        <Pill tone={packagesResultFailed(r) ? 'yellow' : 'green'}>
          {packagesResultFailed(r) ? 'done with failures' : 'done'}
        </Pill>
        <span className="min-w-0 text-tx2">{packagesResultLine(r)}</span>
        <span className="ml-auto text-[12px] text-tx3" title={job.ended_at ?? undefined}>
          {job.ended_at ? ago(job.ended_at) : null}
        </span>
      </div>
      {r.tools.error ? <p className="text-[12px] break-words text-red">Tools: {r.tools.error}</p> : null}
      {r.nix.error ? <p className="text-[12px] break-words text-red">Nix: {r.nix.error}</p> : null}
      {r.tools.updated.length || r.tools.failed.length || r.nix.installed.length || r.nix.failed.length ? (
        <ul className="flex flex-col gap-1 font-mono text-[12px]">
          {r.tools.updated.map((t) => (
            <li key={`u-${t.name}`} className="break-words text-tx2">
              <span className="text-green">✓</span> {`${t.name} ${t.from ?? 'none'} → ${t.to}`}
            </li>
          ))}
          {r.nix.installed.map((a) => (
            <li key={`n-${a}`} className="break-words text-tx2">
              <span className="text-green">✓</span> {`nix ${a}`}
            </li>
          ))}
          {r.tools.failed.map((t) => (
            <li key={`f-${t.name}`} className="break-words text-red">
              {`✗ ${t.name}${t.latest ? ` ${t.latest}` : ''}: ${t.error}`}
            </li>
          ))}
          {r.nix.failed.map((f) => (
            <li key={`nf-${f.attr}`} className="break-words text-red">
              {`✗ nix ${f.attr}: ${f.error}`}
            </li>
          ))}
        </ul>
      ) : null}
      {r.tools.up_to_date.length ? (
        <p className="text-[12px] break-words text-tx3">{`Up to date: ${r.tools.up_to_date.join(', ')}`}</p>
      ) : null}
      {r.os.pending ? (
        <p className="text-[12px] text-tx3">
          {`${plural(r.os.pending, 'OS update')} pending${r.os.security ? ` (${r.os.security} security)` : ''}${
            r.os.reboot_required ? ', reboot required' : ''
          }: ask the Controller to apply them — you approve the exact commands.`}
        </p>
      ) : null}
    </div>
  );
}

/** Overview card of one node: the button and the latest run of it. */
export function NodePackagesCard({ node: n }: { node: Pick<Node, 'id' | 'name' | 'status'> }) {
  const errorText = useErrorText();
  const words = useCatalogText();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const latest = useLatestPackagesJob(n.id);
  const start = useMutation({
    mutationFn: (steps: { tools: boolean; nix: boolean }) =>
      api.ops.updateNodePackages({ params: { id: n.id }, body: steps }) as Promise<{ job: Job }>,
    onSuccess: (res) => {
      qc.setQueryData(packagesJobKey(n.id), res.job);
      void qc.invalidateQueries({ queryKey: packagesJobKey(n.id) });
      setOpen(false);
    },
  });
  const job = latest.data ?? null;
  const running = job !== null && ACTIVE.has(job.status);
  const result = job?.status === 'succeeded' ? (job.result as PackagesUpdateResult | null) : null;
  return (
    <Card>
      <CardHeader
        title="Packages"
        right={
          <Button
            onClick={() => {
              start.reset();
              setOpen(true);
            }}
            disabled={running || n.status !== 'ready'}
          >
            Update packages…
          </Button>
        }
      />
      {latest.error ? (
        <QueryLoadError what="the last package update" q={latest} />
      ) : !job ? (
        <p className="px-4 py-3 text-[12px] text-tx3">
          {words('Brings the tools and Nix packages of this node up to date in one go and lists what it did.')}
        </p>
      ) : running ? (
        <p className="px-4 py-3 text-[13px] text-tx2" data-testid="packages-running">
          {`Updating… ${Math.round(job.progress.percent)}%`}
          {job.progress.message ? (
            <span className="block truncate text-[12px] text-tx3">{job.progress.message}</span>
          ) : null}
        </p>
      ) : result ? (
        <ResultDetails job={job} result={result} />
      ) : (
        <Note tone="red">{`The last update ${job.status}${job.error ? `: ${job.error}` : ''}`}</Note>
      )}
      {open ? (
        <StepsDialog
          title={`Update packages on ${n.name}`}
          intro={words("One action that brings this node's software up to date and shows what it did.")}
          pending={start.isPending}
          error={start.error ? errorText(start.error) : null}
          onClose={() => setOpen(false)}
          onSubmit={(steps) => start.mutate(steps)}
        />
      ) : null}
    </Card>
  );
}

/** Nodes list: update every connected ready node; each node's card shows its result. */
export function UpdateAllPackagesButton({ disabled = false }: { disabled?: boolean }) {
  const errorText = useErrorText();
  const words = useCatalogText();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [queued, setQueued] = useState<number | null>(null);
  const start = useMutation({
    mutationFn: (steps: { tools: boolean; nix: boolean }) =>
      api.ops.updateAllNodePackages({ body: steps }) as Promise<{ jobs: Job[] }>,
    onSuccess: (res) => {
      setQueued(res.jobs.length);
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      setOpen(false);
    },
  });
  return (
    <>
      {queued !== null ? (
        <span className="text-[12px] text-tx2" role="status">
          {words(`Updating packages on ${plural(queued, 'node')} — each node's Tools tab shows the result.`)}
        </span>
      ) : null}
      <Button
        onClick={() => {
          start.reset();
          setOpen(true);
        }}
        disabled={disabled}
      >
        Update packages…
      </Button>
      {open ? (
        <StepsDialog
          title={words('Update packages on all nodes')}
          intro={words(
            "Every connected ready node brings its software up to date; each node's Tools tab shows what it did.",
          )}
          pending={start.isPending}
          error={start.error ? errorText(start.error) : null}
          onClose={() => setOpen(false)}
          onSubmit={(steps) => start.mutate(steps)}
        />
      ) : null}
    </>
  );
}
