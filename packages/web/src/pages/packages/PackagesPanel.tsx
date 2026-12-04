/**
 * Packages (task 299, SPEC §17.32): the shared Nix package list (Settings › Packages) or a project's list (Project ›
 * Settings › Packages). Search nixpkgs with descriptions and install; the list with per-node status, pin/unpin and
 * remove; open agent requests (approve / reject); nodes with their convergence state; Sync now; and on the shared
 * page the nixpkgs revision with "Check for update" (a preview job with the version diff), Move, and garbage collection.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InboxItem, Job, PackagesOverview, Project } from '@vibem/shared';
import { Check, Pin, PinOff, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { plural } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { Markdown } from '../../transcript/markdown.js';
import { Button, Dialog } from '../controls.js';
import { useNodeList } from '../NodesPage.js';
import {
  approvalAttrs,
  approvalText,
  NODE_STATE_TONE,
  nodeStateLabel,
  packageApprovals,
  packageSearchKey,
  packagesKey,
  packageStatus,
  shortRev,
} from './model.js';

/** Human labels of `packages.agent_policy` (no raw enums in the UI, VM-735). */
const AGENT_POLICY_LABEL: Record<PackagesOverview['agent_policy'], string> = {
  catalog: 'catalog packages only',
  ask: 'ask you first',
  allow: 'any package',
};

const input =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:h-11';

/**
 * The master is building the search index of the cluster's nixpkgs revision (task 304): the index job to wait for,
 * else null.
 */
function indexJobOf(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const d = err.details as { reason?: string; job_id?: string } | undefined;
  return d?.reason === 'index_building' && d.job_id ? d.job_id : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits for the index job by polling the job (a 200 response) rather than repeating the search, so the console shows
 * one 409 per revision instead of one per poll (task 347).
 */
async function waitForJob(id: string, signal: AbortSignal): Promise<void> {
  for (let i = 0; i < 100 && !signal.aborted; i++) {
    const job = (await api.ops.getJob({ params: { id } })) as Job;
    if (job.status === 'succeeded') return;
    if (job.status === 'failed' || job.status === 'cancelled')
      throw new Error(`Building the package index failed: ${job.error ?? job.status}`);
    await sleep(3000);
  }
  throw new Error('Building the package index takes too long — try again later.');
}

interface SearchResult {
  revision: string;
  items: { attr: string; version: string; description: string }[];
}

export function PackagesPanel({ project }: { project: Project | null }) {
  const qc = useQueryClient();
  const scope = project ? { project: project.id } : {};
  const overview = useQuery({
    queryKey: packagesKey(project?.id ?? null),
    queryFn: () => api.ops.getPackages({ query: scope as never }) as Promise<PackagesOverview>,
    refetchInterval: 20_000,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['packages'] });
    void qc.invalidateQueries({ queryKey: ['config'] });
  };
  const add = useMutation({
    mutationFn: (attr: string) => api.ops.addPackages({ body: { attrs: [attr], ...scope } }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (attr: string) => api.ops.removePackages({ body: { attrs: [attr], ...scope } }),
    onSuccess: refresh,
  });
  const pin = useMutation({
    mutationFn: (v: { attr: string; revision: string | null }) => api.ops.pinPackage({ body: v }),
    onSuccess: refresh,
  });
  const sync = useMutation({ mutationFn: () => api.ops.syncPackages({ body: {} }), onSuccess: refresh });
  const [removing, setRemoving] = useState<string | null>(null);
  const o = overview.data;
  const error = add.error ?? remove.error ?? pin.error ?? sync.error;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
        <p className="min-w-0 flex-1 text-tx2 max-md:basis-full">
          {project
            ? `Nix packages only ${project.name}'s runs get, on top of the shared list.`
            : 'Nix packages every project gets, from one nixpkgs revision for the whole cluster.'}
          {o ? (
            <>
              {' '}
              Agents adding packages:{' '}
              <Link
                to="/settings?setting=packages.agent_policy"
                className="hover:underline"
                title="packages.agent_policy — change it in Settings"
              >
                <Pill tone={o.agent_policy === 'allow' ? 'yellow' : 'tx2'}>{AGENT_POLICY_LABEL[o.agent_policy]}</Pill>
              </Link>
            </>
          ) : null}
        </p>
        {/* The shared page shows the revision in its nixpkgs card below; only a project page needs it here (VM-735). */}
        {o && project ? (
          <span className="font-mono text-[12px] text-tx3" title={o.nixpkgs}>
            {`nixpkgs ${shortRev(o.nixpkgs)} · ${o.channel}`}
          </span>
        ) : null}
        <Button onClick={() => sync.mutate()} disabled={sync.isPending}>
          <RefreshCw size={14} aria-hidden="true" className={sync.isPending ? 'animate-spin' : ''} />
          {sync.isSuccess ? 'Sync queued' : 'Sync now'}
        </Button>
      </div>
      {error ? <Note tone="red">{errorMessage(error)}</Note> : null}
      {/* Artboard Packages (task 386): nixpkgs, Update… and the store first, approvals above the search. */}
      {!project ? <NixpkgsCard current={o?.nixpkgs ?? null} channel={o?.channel ?? null} /> : null}
      <Approvals project={project} />
      <SearchCard
        wanted={o?.wanted ?? []}
        onInstall={(a) => add.mutate(a)}
        installing={add.isPending ? add.variables : null}
      />
      <Card>
        <CardHeader
          title={project ? 'Project packages' : 'Shared packages'}
          right={<span className="font-mono">{o?.wanted.length ?? ''}</span>}
        />
        {overview.error ? (
          <p className="px-4 py-3 text-[13px] text-red">{errorMessage(overview.error)}</p>
        ) : !o ? (
          <Note>Loading…</Note>
        ) : o.wanted.length === 0 ? (
          <Note>No packages yet — search above to add one.</Note>
        ) : (
          <ul className="divide-y divide-bd" aria-label="Installed packages">
            {o.wanted.map((attr) => {
              const st = packageStatus(attr, o.nodes);
              const pinned = o.pins[attr];
              return (
                <li key={attr} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
                  <span className="min-w-0 flex-1 font-mono text-[13px] font-semibold [overflow-wrap:anywhere]">
                    {attr}
                  </span>
                  {pinned ? (
                    <Pill tone="blue" mono title={pinned}>
                      {`pinned ${shortRev(pinned)}`}
                    </Pill>
                  ) : null}
                  <span className="flex flex-wrap items-center gap-1 text-[12px]" aria-label={`${attr} on nodes`}>
                    {st.installed.map((n) => (
                      <Pill key={n.node} tone="green" title={`${n.node}: ${n.version ?? 'installed'}`}>
                        <Check size={11} aria-hidden="true" />
                        {`${n.node} ${n.version ?? ''}`.trim()}
                      </Pill>
                    ))}
                    {st.missing.map((n) => (
                      <Pill key={n} tone="yellow" title={`${n}: not installed yet`}>
                        {`${n} pending`}
                      </Pill>
                    ))}
                    {st.unknown.map((n) => (
                      <Pill key={n} tone="tx3" title={`${n}: unknown (unreachable, outdated or failing)`}>
                        {`${n} ?`}
                      </Pill>
                    ))}
                    {o.nodes.length === 0 ? <span className="text-tx3">no node</span> : null}
                  </span>
                  {!project ? (
                    pinned ? (
                      <Button label={`Unpin ${attr}`} onClick={() => pin.mutate({ attr, revision: null })}>
                        <PinOff size={14} aria-hidden="true" />
                      </Button>
                    ) : (
                      <Button
                        label={`Pin ${attr} at ${shortRev(o.nixpkgs)}`}
                        title="Keep this package at the current nixpkgs revision"
                        onClick={() => pin.mutate({ attr, revision: o.nixpkgs })}
                      >
                        <Pin size={14} aria-hidden="true" />
                      </Button>
                    )
                  ) : null}
                  <Button
                    kind="danger"
                    label={`Remove ${attr}`}
                    onClick={() => setRemoving(attr)}
                    disabled={remove.isPending}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="Nodes" />
        {!o ? (
          <Note>Loading…</Note>
        ) : o.nodes.length === 0 ? (
          <Note>No node has joined yet.</Note>
        ) : (
          <ul className="divide-y divide-bd" aria-label="Package state per node">
            {o.nodes.map((n) => (
              <li key={n.node_id} className="flex min-w-0 flex-wrap items-center gap-2 px-4 py-2 text-[13px]">
                <span className="min-w-0 flex-1 font-semibold">{n.node_name}</span>
                <Pill tone={NODE_STATE_TONE[n.state] ?? 'gray'}>{nodeStateLabel(n.state)}</Pill>
                <span className="text-[12px] text-tx3">
                  {n.bootstrapped === null ? 'Nix unknown' : n.bootstrapped ? 'Nix installed' : 'Nix not installed yet'}
                </span>
                {n.missing.length ? (
                  <span className="text-[12px] text-yellow">{`missing ${n.missing.join(', ')}`}</span>
                ) : null}
                {n.error ? (
                  <span className="basis-full text-[12px] [overflow-wrap:anywhere] text-red">{n.error}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {removing !== null ? (
        <Dialog
          title={`Remove ${removing}?`}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <Button onClick={() => setRemoving(null)}>Cancel</Button>
              <Button
                kind="danger"
                disabled={remove.isPending}
                onClick={() => remove.mutate(removing, { onSettled: () => setRemoving(null) })}
              >
                Remove package
              </Button>
            </>
          }
        >
          {project
            ? `${project.name}'s runs no longer get ${removing}; nodes drop it on their next sync.`
            : `Every project's runs lose ${removing} (unless a project lists it itself); nodes drop it on their next sync.`}
        </Dialog>
      ) : null}
    </div>
  );
}

function SearchCard({
  wanted,
  onInstall,
  installing,
}: {
  wanted: readonly string[];
  onInstall: (attr: string) => void;
  installing: string | null | undefined;
}) {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [building, setBuilding] = useState(false);
  const res = useQuery({
    queryKey: packageSearchKey(q),
    queryFn: async ({ signal }) => {
      const run = () => api.ops.searchPackages({ query: { q, limit: 20 } as never }) as Promise<SearchResult>;
      try {
        return await run();
      } catch (err) {
        // The first search of a revision starts its index job (409 index_building): wait for it instead of failing.
        const job = indexJobOf(err);
        if (!job) throw err;
        setBuilding(true);
        try {
          await waitForJob(job, signal);
        } finally {
          setBuilding(false);
        }
        return run();
      }
    },
    enabled: q.length > 0,
    retry: false,
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setQ(text.trim());
  };
  return (
    <Card>
      <CardHeader title="Add from nixpkgs" />
      <form className="flex items-center gap-2 px-4 pt-3" onSubmit={submit}>
        <label className="relative min-w-0 flex-1">
          <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3" aria-hidden="true" />
          <input
            aria-label="Search nixpkgs"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="ripgrep, ffmpeg, postgresql…"
            className={`${input} pl-8`}
          />
        </label>
        <Button type="submit" disabled={!text.trim()}>
          Search
        </Button>
      </form>
      <div className="px-4 py-3">
        {!q ? (
          <p className="text-[12px] text-tx3">Search by attribute or description.</p>
        ) : res.error ? (
          <p className="text-[13px] text-red">{errorMessage(res.error)}</p>
        ) : !res.data ? (
          <p className="text-[13px] text-tx3">
            {building
              ? 'Building the package index of this nixpkgs revision (about a minute, once per revision)…'
              : 'Searching…'}
          </p>
        ) : res.data.items.length === 0 ? (
          <p className="text-[13px] text-tx3">Nothing found.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-bd" aria-label="Search results">
            {res.data.items.map((p) => {
              const listed = wanted.includes(p.attr);
              return (
                <li key={p.attr} className="flex min-w-0 items-center gap-3 py-1.5">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="truncate font-mono text-[13px] font-semibold">{p.attr}</span>
                      <span className="shrink-0 font-mono text-[11px] text-tx3">{p.version}</span>
                    </span>
                    <span className="line-clamp-2 text-[12px] text-tx2">{p.description || 'no description'}</span>
                  </span>
                  {listed ? (
                    <Pill tone="green">listed</Pill>
                  ) : (
                    <Button
                      label={`Install ${p.attr}`}
                      onClick={() => onInstall(p.attr)}
                      disabled={installing === p.attr}
                    >
                      <Plus size={14} aria-hidden="true" />
                      <span className="max-md:hidden">Install</span>
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}

function Approvals({ project }: { project: Project | null }) {
  const qc = useQueryClient();
  const items = useQuery({
    queryKey: ['inbox', 'packages', 'open'],
    queryFn: async () => (await api.ops.listInbox({ query: { status: 'open', limit: 200 } })).items as InboxItem[],
    refetchInterval: 30_000,
  });
  const answer = useMutation({
    mutationFn: (v: { id: string; option: string }) =>
      api.ops.answerInboxItem({ params: { id: v.id }, body: { option: v.option } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['packages'] });
    },
  });
  const open = packageApprovals(items.data ?? [], project?.id ?? null);
  if (!open.length) return null;
  return (
    <Card>
      <CardHeader title="Requests from agents" right={<span className="font-mono">{open.length}</span>} />
      <ul className="divide-y divide-bd" aria-label="Package requests">
        {open.map((i) => (
          <li key={i.id} className="flex min-w-0 flex-col gap-1.5 px-4 py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 text-[13px] font-semibold">{i.title}</span>
              <Button
                kind="primary"
                disabled={answer.isPending}
                onClick={() => answer.mutate({ id: i.id, option: 'approve' })}
              >
                {`Approve ${approvalAttrs(i).length > 1 ? `(${approvalAttrs(i).length})` : ''}`.trim()}
              </Button>
              <Button disabled={answer.isPending} onClick={() => answer.mutate({ id: i.id, option: 'reject' })}>
                Reject
              </Button>
            </div>
            <Markdown text={approvalText(i.context)} className="text-[12px] [overflow-wrap:anywhere] text-tx2" breaks />
          </li>
        ))}
      </ul>
      {answer.error ? <p className="px-4 pb-3 text-[13px] text-red">{errorMessage(answer.error)}</p> : null}
    </Card>
  );
}

interface PreviewResult {
  channel: string;
  from: string;
  to: string;
  changes: { attr: string; from: string | null; to: string | null; scopes: string[] }[];
  unchanged: number;
}

function NixpkgsCard({ current, channel }: { current: string | null; channel: string | null }) {
  const qc = useQueryClient();
  const [jobId, setJobId] = useState<string | null>(null);
  const [gcJobs, setGcJobs] = useState<string[]>([]);
  const preview = useMutation({
    mutationFn: () => api.ops.previewNixpkgs({ body: {} }) as Promise<{ job_id: string }>,
    onSuccess: (r) => setJobId(r.job_id),
  });
  const job = useQuery({
    queryKey: ['jobs', 'one', jobId],
    queryFn: () => api.ops.getJob({ params: { id: jobId! } }) as Promise<Job>,
    enabled: jobId !== null,
    refetchInterval: (q) =>
      q.state.data && ['succeeded', 'failed', 'cancelled'].includes(q.state.data.status) ? false : 2000,
  });
  const move = useMutation({
    mutationFn: (revision: string) => api.ops.setNixpkgs({ body: { revision } }),
    onSuccess: () => {
      setJobId(null);
      void qc.invalidateQueries({ queryKey: ['packages'] });
    },
  });
  const gc = useMutation({
    mutationFn: () => api.ops.gcPackages({ body: {} }) as Promise<{ job_ids: string[] }>,
    onSuccess: (r) => setGcJobs(r.job_ids),
  });
  const result = job.data?.status === 'succeeded' ? (job.data.result as unknown as PreviewResult | null) : null;
  // The Nix stores of the nodes (heartbeat disk usage, task 297): the size every node keeps for packages.
  const nodes = useNodeList();
  const stores = (nodes.data ?? []).flatMap((n) => {
    const mb = n.last_heartbeat?.disk_usage?.nix_mb;
    return mb === undefined ? [] : [{ node: n.name, mb }];
  });
  const storeMb = stores.reduce((sum, x) => sum + x.mb, 0);
  return (
    <Card>
      <CardHeader
        title="nixpkgs and store"
        right={
          stores.length ? (
            <span
              className="font-mono"
              title={stores.map((x) => `${x.node}: ${(x.mb / 1024).toFixed(1)} GB`).join('\n')}
            >
              {`store ${(storeMb / 1024).toFixed(1)} GB${stores.length > 1 ? ` on ${stores.length} nodes` : ''}`}
            </span>
          ) : undefined
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 font-mono text-[12px] [overflow-wrap:anywhere] text-tx2 max-md:basis-full">
            {current ? `${current} (${channel})` : '…'}
          </span>
          <Button
            onClick={() => preview.mutate()}
            disabled={preview.isPending || (jobId !== null && !result && job.data?.status !== 'failed')}
          >
            Update…
          </Button>
          <Button onClick={() => gc.mutate()} disabled={gc.isPending}>
            Collect garbage
          </Button>
        </div>
        {preview.error ? <p className="text-red">{errorMessage(preview.error)}</p> : null}
        {jobId && !result ? (
          <p className="text-tx3">
            {job.data?.status === 'failed'
              ? `The update check failed: ${job.data.error ?? 'see Jobs'}`
              : 'Comparing package versions with the newest revision…'}
          </p>
        ) : null}
        {result ? (
          result.from === result.to ? (
            <p className="text-tx3">Already on the newest revision of the channel.</p>
          ) : (
            <div className="flex flex-col gap-2" aria-label="nixpkgs update preview">
              <p>{`${shortRev(result.from)} → ${shortRev(result.to)}: ${plural(result.changes.length, 'package')} change, ${result.unchanged} unchanged`}</p>
              <ul className="flex flex-col gap-0.5 font-mono text-[12px]">
                {result.changes.map((c) => (
                  <li key={c.attr} className="[overflow-wrap:anywhere]">
                    {`${c.attr} `}
                    <span className="text-red">{c.from ?? '—'}</span>
                    {' → '}
                    <span className="text-green">{c.to ?? '—'}</span>
                  </li>
                ))}
              </ul>
              <span>
                <Button kind="primary" onClick={() => move.mutate(result.to)} disabled={move.isPending}>
                  {`Move the cluster to ${shortRev(result.to)}`}
                </Button>
              </span>
              {move.error ? <p className="text-red">{errorMessage(move.error)}</p> : null}
            </div>
          )
        ) : null}
        {gc.error ? <p className="text-red">{errorMessage(gc.error)}</p> : null}
        {gc.isSuccess ? (
          <p className="text-tx3">
            {gcJobs.length
              ? `Garbage collection queued on ${plural(gcJobs.length, 'node')} — results in Jobs.`
              : 'No connected node with Nix to collect on.'}
          </p>
        ) : null}
      </div>
    </Card>
  );
}
