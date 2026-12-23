/**
 * Manual node update in the UI (task VM-464, part B of VM-448; SPEC §4.7.0): `Node.update` says whether the node runs
 * something else than the master — its build, its protocol (a node cordoned for a protocol mismatch) or the master's
 * run image — and "Update node" starts the `node.update` job (`POST /nodes/:id/image-update`). The Nodes list shows
 * an "update available" pill; the node page a banner on every tab and, on System, the latest update job with its log.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { updatesItself, type Job, type JobLogLine, type Node, type NodeUpdateRequest } from '@vibem/shared';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { readJobLog } from '../lib/jobLog.js';
import { ago } from '../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, StatusPill, toneVar } from '../ui/kit.js';
import { useFollowEnd } from '../ui/useFollowEnd.js';
import { Button, Dialog } from './controls.js';

type UpdateState = NonNullable<Node['update']>;

const ACTIVE = new Set(['queued', 'running']);

/** `node 0.4.0 (aaaa, protocol 30) → 0.4.0 (bbbb, protocol 33), run image prod-a → prod-b`; null = nothing to show. */
export function updateSummary(u: UpdateState): string | null {
  const parts = [
    u.node ? `node ${u.node.from} → ${u.node.to}` : null,
    u.run_image ? `run image ${u.run_image.from ?? 'none'} → ${u.run_image.to}` : null,
  ].filter((p): p is string => p !== null);
  return parts.length ? parts.join(', ') : null;
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const jobActive = (u: UpdateState | undefined) => !!u?.job && ACTIVE.has(u.job.status);

/** The Nodes list pill: an update is available or running. */
export function UpdatePill({ node: n }: { node: Node }) {
  const u = n.update;
  if (!u || (!u.available && !jobActive(u))) return null;
  const running = jobActive(u);
  // A follow_master node about to update itself (VM-1593) needs nothing from the owner.
  if (!running && updatesItself(n.auto_update, Date.now())) return null;
  return (
    <span
      className="inline-flex h-5 shrink-0 items-center rounded-full border px-2 text-[11px] font-[550] text-blue"
      style={{ borderColor: `color-mix(in srgb, ${toneVar('blue')} 45%, transparent)` }}
      title={running ? 'updating' : `${updateSummary(u) ?? u.reason} (${u.reason})`}
      data-testid="update-pill"
    >
      {running ? 'updating' : 'update available'}
    </span>
  );
}

/** Active runs the update ends or waits for, and those the restarted node re-adopts (VM-1661), which go on. */
export function updateRuns(n: Node): { stopped: number; kept: number } {
  const adoptable = new Set(n.last_heartbeat?.adoptable_runs ?? []);
  const kept = (n.runs_resources?.runs ?? []).filter((r) => adoptable.has(r.run_id)).length;
  return { stopped: Math.max(0, (n.runs_resources?.active_runs ?? 0) - kept), kept };
}

/** What the update does to the active runs, for the chosen `force` (VM-2570); null = none is affected. */
export function runsWarning(stopped: number, force: boolean, kept = 0): string | null {
  if (stopped <= 0) return null;
  const one = stopped === 1;
  const active = `${stopped}${kept > 0 ? ' other' : ''} ${one ? 'run is' : 'runs are'} active on this node`;
  return force
    ? `${active}: the update stops ${one ? 'it and its' : 'them and their'} unfinished work is lost.`
    : `${active}: the update waits for ${one ? 'it' : 'them'} to end.`;
}

/** The request: when nothing differs the update is a reinstall, which still waits for the runs without `force`. */
export function updateBody(available: boolean, force: boolean): NodeUpdateRequest {
  if (force) return { force: true };
  return available ? {} : { reinstall: true };
}

function useStartUpdate(n: Node, onDone: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: NodeUpdateRequest) => api.ops.updateNodeImage({ params: { id: n.id }, body }),
    onSuccess: () => {
      onDone();
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      void qc.invalidateQueries({ queryKey: ['nodes'] });
    },
  });
}

/** The confirmation: what happens, and `force` (no waiting for active runs), never preselected. */
function UpdateDialog({ node: n, onClose }: { node: Node; onClose: () => void }) {
  const u = n.update!;
  const [force, setForce] = useState(false);
  const start = useStartUpdate(n, onClose);
  const { stopped, kept } = updateRuns(n);
  const warning = runsWarning(stopped, force, kept);
  const summary = updateSummary(u);
  return (
    <Dialog
      title={`Update ${n.name}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={start.isPending}
            onClick={() => start.mutate(updateBody(u.available, force))}
          >
            Update node
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        {summary ? <p className="break-words font-mono text-[12px]">{summary}</p> : null}
        <p>
          {u.protocol_mismatch
            ? `The master refused this node (protocol ${u.protocol_mismatch.proto} ≠ ${u.protocol_mismatch.master_proto}). The update reaches it when it connects again — within a minute when its container restarts by itself.`
            : 'The node is cordoned, pulls the published images the master runs and replaces its own container; its data and settings stay.'}{' '}
          Afterwards the job checks that the node is back on the master&apos;s version, Docker works and the run image
          is there.
        </p>
        {kept > 0 ? <p>{kept === 1 ? '1 active run goes' : `${kept} active runs go`} on across the update.</p> : null}
        {warning ? (
          <p role="status" className={force ? 'text-red' : 'text-yellow'}>
            {warning}
          </p>
        ) : null}
        <label className="flex items-start gap-2 max-md:min-h-11 max-md:items-center">
          <input
            type="checkbox"
            className="mt-0.5 max-md:mt-0"
            checked={force}
            onChange={(e) => setForce(e.target.checked)}
          />
          <span>Force: do not wait for active runs</span>
        </label>
        {start.error ? <ErrorLine className="break-words">{errorMessage(start.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

/** Over every tab of the node page while an update is available or running. */
export function NodeUpdateBanner({ node: n }: { node: Node }) {
  const [open, setOpen] = useState(false);
  const u = n.update;
  if (!u || (!u.available && !jobActive(u))) return null;
  const running = jobActive(u);
  if (!running && updatesItself(n.auto_update, Date.now())) return null;
  const summary = updateSummary(u);
  return (
    <div
      role="status"
      data-testid="update-banner"
      className="flex flex-wrap items-center gap-2.5 rounded-lg border px-3.5 py-2.5 max-md:items-start"
      style={{
        borderColor: `color-mix(in srgb, ${toneVar('blue')} 45%, transparent)`,
        background: `color-mix(in srgb, ${toneVar('blue')} 8%, transparent)`,
      }}
    >
      <Download size={15} className="shrink-0 text-blue max-md:mt-0.5" aria-hidden="true" />
      <div className="min-w-0 flex-1 text-[13px]">
        <p className="font-semibold">{running ? 'Updating' : 'Update available'}</p>
        <p className="mt-0.5 break-words text-[12px] text-tx2">
          {summary ? <span className="font-mono">{summary}</span> : null}
          {summary ? ' — ' : ''}
          {u.reason}
        </p>
      </div>
      {running && u.job ? (
        <Link to={`/activity/jobs?job=${u.job.id}`} className="shrink-0 text-[12px] text-blue hover:underline">
          Open job
        </Link>
      ) : (
        <Button kind="primary" onClick={() => setOpen(true)}>
          Update node
        </Button>
      )}
      {open ? <UpdateDialog node={n} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

function useUpdateJob(jobId: string | null) {
  const qc = useQueryClient();
  const queryKey = ['jobs', 'node-update', jobId];
  return useQuery({
    queryKey,
    enabled: jobId !== null,
    queryFn: async () => {
      // The job first: once it has ended nothing polls again, and its log must hold the last lines (VM-2536).
      const job = (await api.ops.getJob({ params: { id: jobId! } })) as Job;
      const known = qc.getQueryData<{ lines: JobLogLine[] }>(queryKey)?.lines;
      return { job, lines: await readJobLog(jobId!, known) };
    },
    refetchInterval: (q) => (q.state.data && ACTIVE.has(q.state.data.job.status) ? 3000 : false),
  });
}

/** System tab: the update state, the button, and the latest update job with its log. */
export function NodeUpdateCard({ node: n }: { node: Node }) {
  const [open, setOpen] = useState(false);
  const u = n.update;
  const q = useUpdateJob(u?.job?.id ?? null);
  const follow = useFollowEnd<HTMLPreElement>(q.data?.lines.length ?? 0);
  if (!u) return null;
  const running = jobActive(u);
  const job = q.data?.job;
  const summary = updateSummary(u);
  return (
    <Card>
      <CardHeader title="Node update" />
      <div className="flex flex-col gap-1.5 px-4 pt-3 text-[12px]">
        <p className={u.available ? 'font-[550] text-tx' : 'text-tx2'}>
          {u.available ? 'Update available' : u.in_process ? 'Runs the master’s image' : capitalise(u.reason)}
        </p>
        {u.available ? (
          <p className="break-words text-tx2">
            {summary ? <span className="font-mono">{summary}</span> : null}
            {summary ? ' — ' : ''}
            {u.reason}
          </p>
        ) : null}
      </div>
      {u.job ? (
        <div className="flex flex-col gap-1.5 px-4 py-3 text-[12px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-tx3">Last update</span>
            <StatusPill status={u.job.status} />
            <span className="text-tx3">{ago(u.job.ended_at ?? u.job.created_at)}</span>
            <Link to={`/activity/jobs?job=${u.job.id}`} className="ml-auto text-blue hover:underline">
              Open job
            </Link>
          </div>
          {job && ACTIVE.has(job.status) && job.progress.message ? (
            <p className="break-words text-tx2">
              {Math.round(job.progress.percent)}% · {job.progress.message}
            </p>
          ) : null}
          {job?.status === 'failed' && job.error ? <ErrorLine className="break-words">{job.error}</ErrorLine> : null}
          {q.error ? <ErrorLine className="break-words">{errorMessage(q.error)}</ErrorLine> : null}
          {q.data?.lines.length ? (
            <pre
              {...follow}
              className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-bd bg-bg p-2 font-mono text-[11px] leading-[1.45] text-tx2"
              data-testid="update-log"
            >
              {q.data.lines.map((l) => l.line).join('\n')}
            </pre>
          ) : null}
        </div>
      ) : (
        <Note>No update of this node yet.</Note>
      )}
      {!u.in_process ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-bd px-4 py-2.5">
          <Button disabled={running} onClick={() => setOpen(true)}>
            {u.available ? 'Update node' : 'Update anyway'}
          </Button>
          {running ? <p className="text-[12px] text-tx3">An update is running.</p> : null}
        </div>
      ) : null}
      {open ? <UpdateDialog node={n} onClose={() => setOpen(false)} /> : null}
    </Card>
  );
}
