/**
 * Settings › Tools › Advanced (Nix) (VM-875, design VM-877 artboards 10–13): the one-time migration banner (VM-873 dry
 * run → apply), the nixpkgs revision with Update… (a preview job with the version diff, then Move), the channel, store
 * and sync per node (Sync, Sync all nodes, Collect garbage…), pinned packages (Unpin), the agent allowlist
 * (`packages.catalog`, staged) and the recent Nix jobs.
 */
import { EntityLink } from '../../ui/EntityLink.js';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { Job, ToolMigration } from '@vibem/shared';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { ago, plural } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, QueryLoadError, Note, Pill, StatusPill } from '../../ui/kit.js';
import { Button, Dialog, INPUT, Tag } from '../controls.js';
import { configValue, stageValue } from '../settings/GeneralSettings.js';
import { useNodeList } from '../NodesPage.js';
import { useCatalogText } from '../../ui/simple.js';
import { NODE_STATE_TONE, nodeStateLabel, shortRev } from './packages-model.js';
import { usePackages, useToolsRefresh } from './parts.js';
import { latestError } from '../../lib/latestError.js';
import { openClean } from '../../lib/openClean.js';
import { ActionNote, type ActionResult } from './ActionNote.js';

const ATTR = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/;

export function AdvancedNix({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const overview = usePackages(null);
  const o = overview.data;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <MigrationBanner />
      <RevisionCard current={o?.nixpkgs ?? null} channel={o?.channel ?? null} />
      <StoresCard />
      <Card>
        <CardHeader title="Pinned packages" right={<span className="font-mono">tools.pins</span>} />
        <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
          A pinned package stays at its commit when the revision moves. Pin from a tool's drawer; tool versions and
          package commits share one pin list.
        </p>
        <PinsList pins={o?.pins ?? null} />
      </Card>
      <Allowlist rows={rows} editing={editing} />
      <NixJobs />
    </div>
  );
}

/** Shown while `POST /tools/migrate` (dry run) would still change a layer. */
function MigrationBanner() {
  const refresh = useToolsRefresh();
  const [open, setOpen] = useState(false);
  const dry = useQuery({
    queryKey: ['tools', 'migrate', 'dry-run'],
    queryFn: () => api.ops.migrateTools({ body: { dry_run: true } }) as Promise<ToolMigration>,
    retry: false,
    staleTime: 60_000,
  });
  const apply = useMutation({
    mutationFn: () => api.ops.migrateTools({ body: { dry_run: false } }) as Promise<ToolMigration>,
    onSuccess: () => {
      setOpen(false);
      refresh();
    },
  });
  const words = useCatalogText();
  const m = dry.data;
  const changed = (m?.layers ?? []).filter((l) => JSON.stringify(l.before) !== JSON.stringify(l.after));
  if (!m || !changed.length) return null;
  const lost = m.profiles.filter((p) => p.lost.length);
  return (
    <>
      <div
        role="status"
        className="flex min-w-0 items-center gap-3 rounded-lg border px-4 py-3 text-[13px] max-md:flex-col max-md:items-stretch"
        style={{
          borderColor: 'color-mix(in srgb, var(--yellow) 45%, transparent)',
          background: 'color-mix(in srgb, var(--yellow) 8%, var(--s1))',
        }}
      >
        <AlertTriangle size={16} className="shrink-0 text-yellow max-md:hidden" aria-hidden="true" />
        <p className="min-w-0 flex-1">
          {`Old package lists are not migrated yet (${plural(changed.length, 'layer')}). Their packages are still installed from `}
          <span className="font-mono">packages.shared</span> / <span className="font-mono">packages.project</span>, but
          only the tool lists are edited now. The migration moves them into the tool lists;{' '}
          {words('no node loses a package.')}
        </p>
        <Button
          onClick={() => {
            openClean(apply);
            setOpen(true);
          }}
        >
          Preview migration…
        </Button>
      </div>
      {open ? (
        <Dialog
          size="wide"
          title="Migrate the package lists"
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              <Button kind="primary" disabled={apply.isPending || lost.length > 0} onClick={() => apply.mutate()}>
                Apply migration
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-3">
            {changed.map((l) => (
              <section key={l.project_id ?? 'global'} className="flex flex-col gap-1">
                <h3 className="text-[13px] font-semibold text-tx">
                  {l.layer === 'global' ? 'Platform' : (l.project ?? l.project_id)}
                </h3>
                <ul className="flex flex-col gap-0.5 font-mono text-[12px]">
                  {[...new Set([...Object.keys(l.before), ...Object.keys(l.after)])].map((k) => (
                    <li key={k} className="[overflow-wrap:anywhere]">
                      {`${k}: `}
                      <span className="text-red">{JSON.stringify(l.before[k] ?? null)}</span>
                      {' → '}
                      <span className="text-green">{JSON.stringify(l.after[k] ?? null)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {m.custom_added.length ? <p>{`New custom catalog entries: ${m.custom_added.join(', ')}.`}</p> : null}
            {lost.length ? (
              <ErrorLine>
                {`A profile would lose packages (${lost.map((p) => `${p.node_name ?? 'cluster'}: ${p.lost.join(', ')}`).join('; ')}) — apply is refused.`}
              </ErrorLine>
            ) : (
              <p className="text-green">{words('No node loses a package.')}</p>
            )}
            {apply.error ? <ErrorLine>{errorMessage(apply.error)}</ErrorLine> : null}
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

interface PreviewResult {
  channel: string;
  from: string;
  to: string;
  changes: { attr: string; from: string | null; to: string | null; scopes: string[] }[];
  unchanged: number;
}

/** What the Update dialog says while there is no diff to show (VM-2662); `again` = the button that helps. */
export function checkState(
  job: Pick<Job, 'status' | 'error'> | undefined,
  readError: unknown,
): { text: string; failed: boolean; again: 'check' | 'read' | null } {
  if (job?.status === 'failed')
    return { text: `The update check failed: ${job.error ?? 'see Jobs'}`, failed: true, again: 'check' };
  if (job?.status === 'cancelled') return { text: 'The update check was cancelled.', failed: true, again: 'check' };
  if (job?.status === 'succeeded')
    return { text: 'The update check ended without a result.', failed: true, again: 'check' };
  if (readError)
    return {
      text: `The state of the update check could not be read: ${errorMessage(readError)}`,
      failed: true,
      again: 'read',
    };
  return {
    text: 'Comparing package versions with the newest revision of the channel…',
    failed: false,
    again: null,
  };
}

function RevisionCard({ current, channel }: { current: string | null; channel: string | null }) {
  const refresh = useToolsRefresh();
  const [jobId, setJobId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const preview = useMutation({
    mutationFn: () => api.ops.previewNixpkgs({ body: {} }) as Promise<{ job_id: string }>,
    onSuccess: (r) => {
      setJobId(r.job_id);
      setOpen(true);
    },
  });
  const job = useQuery({
    queryKey: ['jobs', 'one', jobId],
    queryFn: () => api.ops.getJob({ params: { id: jobId! } }) as Promise<Job>,
    enabled: jobId !== null,
    // It polls anyway: more retries (with their pauses) would only keep the error back.
    retry: 1,
    // A first read that failed waits for Try again: a poll would swap the error and the waiting text every time.
    refetchInterval: (q) =>
      q.state.data
        ? ['succeeded', 'failed', 'cancelled'].includes(q.state.data.status)
          ? false
          : 2000
        : q.state.error
          ? false
          : 2000,
  });
  const move = useMutation({
    mutationFn: (revision: string) => api.ops.setNixpkgs({ body: { revision } }),
    onSuccess: () => {
      setJobId(null);
      setOpen(false);
      refresh();
    },
  });
  const result = job.data?.status === 'succeeded' ? (job.data.result as unknown as PreviewResult | null) : null;
  const check = checkState(job.data, job.error);
  return (
    <Card>
      <CardHeader title="nixpkgs revision" />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
        Every Nix tool's version comes from this one nixpkgs commit, except pinned packages. Updating shows the version
        diff first.
      </p>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 text-[13px]">
        <span
          className="inline-flex h-9 min-w-0 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2.5 font-mono text-[12px] text-tx2 max-md:h-11"
          title={current ?? undefined}
        >
          nixpkgs <b className="text-tx">{channel ?? '…'}</b> · {current ? shortRev(current) : '…'}
        </span>
        <Button
          onClick={() => {
            openClean(move);
            preview.mutate();
          }}
          disabled={preview.isPending || !current}
        >
          <RefreshCw size={14} aria-hidden="true" className={preview.isPending ? 'animate-spin' : ''} />
          Update…
        </Button>
        {preview.error ? (
          <span role="alert" className="text-[12px] text-red">
            {errorMessage(preview.error)}
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-bd px-4 py-2.5 text-[13px]">
        <span className="flex min-w-0 flex-col">
          <span>Channel</span>
          <span className="font-mono text-[11px] text-tx3">packages.channel</span>
        </span>
        <span className="font-mono text-[12px] text-tx2">{channel ?? '…'}</span>
        <Link className="ml-auto text-[12px] text-blue hover:underline" to="/settings?setting=packages.channel">
          Change
        </Link>
        <span className="basis-full text-[12px] text-tx3">
          The branch Update… looks at. Changing it does not move the revision.
        </span>
      </div>
      {open ? (
        <Dialog
          size="wide"
          title="Update nixpkgs"
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              {!result && check.again ? (
                <Button
                  kind="primary"
                  disabled={preview.isPending || job.isFetching}
                  onClick={() => (check.again === 'check' ? preview.mutate() : void job.refetch())}
                >
                  {check.again === 'check' ? 'Check again' : 'Try again'}
                </Button>
              ) : null}
              {result && result.from !== result.to ? (
                <Button kind="primary" onClick={() => move.mutate(result.to)} disabled={move.isPending}>
                  {`Move the cluster to ${shortRev(result.to)}`}
                </Button>
              ) : null}
            </>
          }
        >
          {!result ? (
            check.failed ? (
              <ErrorLine>{check.text}</ErrorLine>
            ) : (
              <p role="status">{check.text}</p>
            )
          ) : result.from === result.to ? (
            <p>Already on the newest revision of the channel.</p>
          ) : (
            <div className="flex flex-col gap-2" aria-label="nixpkgs update preview">
              <p className="font-mono">{`${shortRev(result.from)} → ${shortRev(result.to)}`}</p>
              <p>{`${plural(result.changes.length, 'package')} on your lists change, ${result.unchanged} unchanged. Pinned packages stay; running sessions keep the old store paths.`}</p>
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
            </div>
          )}
          {/* Check again refused: the card's own line is behind the dialog. */}
          {preview.error ? <ErrorLine className="pt-2">{errorMessage(preview.error)}</ErrorLine> : null}
          {move.error ? <ErrorLine className="pt-2">{errorMessage(move.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}

function StoresCard() {
  const words = useCatalogText();
  const refresh = useToolsRefresh();
  const overview = usePackages(null);
  const nodes = useNodeList();
  const [gcOpen, setGcOpen] = useState(false);
  const [gcPick, setGcPick] = useState<Set<string> | null>(null);
  // What became of the last action; the next one takes it away, like the old error (VM-2697).
  const [note, setNote] = useState<ActionResult | null>(null);
  const sync = useMutation({
    mutationFn: (node?: string) =>
      api.ops.syncPackages({ body: node ? { node } : {} }) as Promise<{ job_ids: string[] }>,
    onMutate: () => setNote(null),
    onSuccess: (r) => {
      setNote({ what: 'Sync', jobs: r.job_ids });
      refresh();
    },
  });
  const gc = useMutation({
    mutationFn: async (ids: string[]) => {
      const out: string[] = [];
      for (const node of ids)
        out.push(...((await api.ops.gcPackages({ body: { node } })) as { job_ids: string[] }).job_ids);
      return out;
    },
    onMutate: () => setNote(null),
    onSuccess: (r) => {
      setGcOpen(false);
      setNote({ what: 'Garbage collection', jobs: r });
    },
  });
  const o = overview.data;
  const store = (id: string) => (nodes.data ?? []).find((n) => n.id === id)?.last_heartbeat?.disk_usage?.nix_mb;
  const connected = (o?.nodes ?? []).filter((n) => n.state !== 'offline' && n.state !== 'outdated');
  const picked = gcPick ?? new Set(connected.map((n) => n.node_id));
  const busy = (n: { state: string }) => n.state === 'pending';
  return (
    <Card>
      <CardHeader
        title={words('Store and sync per node')}
        wrap
        right={
          <>
            <Button onClick={() => sync.mutate(undefined)} disabled={sync.isPending}>
              <RefreshCw size={14} aria-hidden="true" className={sync.isPending ? 'animate-spin' : ''} />
              {words('Sync all nodes')}
            </Button>
            <Button onClick={() => setGcOpen(true)} disabled={!connected.length}>
              Collect garbage…
            </Button>
          </>
        }
      />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
        {words("Sync installs each node's profiles from the tool lists (runs automatically after every list change).")}{' '}
        Garbage collection removes store paths no profile uses; it keeps the previous generation for rollback.
      </p>
      <ActionNote result={note} className="border-b border-bd px-4 py-2" />
      {latestError(sync, gc) ? (
        <ErrorLine className="border-b border-bd px-4 py-2 text-[12px]">
          {errorMessage(latestError(sync, gc))}
        </ErrorLine>
      ) : null}
      {overview.error ? (
        <QueryLoadError what="the packages" q={overview} />
      ) : !o ? (
        <Note>Loading…</Note>
      ) : o.nodes.length === 0 ? (
        <Note>{words('No node has joined yet.')}</Note>
      ) : (
        <ul className="divide-y divide-bd" aria-label={words('Nix per node')}>
          {o.nodes.map((n) => {
            const mb = store(n.node_id);
            return (
              <li key={n.node_id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px]">
                <span className="w-[140px] min-w-0 truncate font-mono font-semibold max-md:w-auto max-md:flex-1">
                  <EntityLink to={{ kind: 'node', id: n.node_id }}>{n.node_name}</EntityLink>
                </span>
                <span className="w-[110px] font-mono text-[12px] text-tx2 max-md:order-3 max-md:w-auto">
                  {mb === undefined ? 'store —' : `store ${(mb / 1024).toFixed(1)} GB`}
                </span>
                <Pill tone={NODE_STATE_TONE[n.state] ?? 'gray'}>
                  {n.state === 'ok' ? 'in sync' : nodeStateLabel(n.state)}
                </Pill>
                <span className="min-w-0 flex-1 text-[12px] text-tx3 max-md:order-4 max-md:basis-full">
                  {n.bootstrapped === null ? 'Nix unknown' : n.bootstrapped ? 'Nix installed' : 'Nix not installed yet'}
                  {n.missing.length ? ` · missing ${n.missing.join(', ')}` : ''}
                </span>
                <Button
                  disabled={sync.isPending || n.state === 'offline' || n.state === 'outdated'}
                  onClick={() => sync.mutate(n.node_id)}
                  label={`Sync ${n.node_name}`}
                >
                  Sync
                </Button>
                {n.error ? (
                  <span className="basis-full text-[12px] [overflow-wrap:anywhere] text-red max-md:order-5">
                    {n.error}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {gcOpen && o ? (
        <Dialog
          title="Collect garbage"
          onClose={() => setGcOpen(false)}
          actions={
            <>
              <Button onClick={() => setGcOpen(false)}>Cancel</Button>
              <Button
                kind="primary"
                disabled={gc.isPending || picked.size === 0}
                onClick={() => gc.mutate([...picked])}
              >
                {words(`Collect on ${plural(picked.size, 'node')}`)}
              </Button>
            </>
          }
        >
          <p className="pb-2">Removes store paths no profile uses; the previous generation stays for rollback.</p>
          <ul className="flex flex-col gap-1">
            {o.nodes.map((n) => {
              const off = n.state === 'offline' || n.state === 'outdated';
              return (
                <li key={n.node_id}>
                  <label className="flex min-h-8 items-center gap-2 max-md:min-h-11">
                    <input
                      type="checkbox"
                      disabled={off}
                      checked={!off && picked.has(n.node_id)}
                      onChange={(e) => {
                        const next = new Set(picked);
                        if (e.target.checked) next.add(n.node_id);
                        else next.delete(n.node_id);
                        setGcPick(next);
                      }}
                      className="size-4 accent-[var(--ac)]"
                    />
                    <span className="font-mono font-semibold text-tx">{n.node_name}</span>
                    {off ? <span className="text-tx3">unreachable — skipped</span> : null}
                    {busy(n) ? <span className="text-tx3">syncing</span> : null}
                    {store(n.node_id) !== undefined ? (
                      <span className="ml-auto font-mono text-[12px] text-tx3">
                        {`store ${((store(n.node_id) ?? 0) / 1024).toFixed(1)} GB`}
                      </span>
                    ) : null}
                  </label>
                </li>
              );
            })}
          </ul>
        </Dialog>
      ) : null}
    </Card>
  );
}

function PinsList({ pins }: { pins: Record<string, string> | null }) {
  const refresh = useToolsRefresh();
  const unpin = useMutation({
    mutationFn: (attr: string) => api.ops.pinPackage({ body: { attr, revision: null } }),
    onSuccess: refresh,
  });
  if (!pins) return <Note>Loading…</Note>;
  const entries = Object.entries(pins);
  if (!entries.length) return <Note>Nothing is pinned.</Note>;
  return (
    <ul className="divide-y divide-bd" aria-label="Pinned packages">
      {entries.map(([attr, rev]) => (
        <li key={attr} className="flex min-w-0 items-center gap-3 px-4 py-2 text-[13px]">
          <span className="min-w-0 flex-1 truncate font-mono font-semibold">{attr}</span>
          <span className="font-mono text-[12px] text-tx2" title={rev}>
            {shortRev(rev).slice(0, 7)}
          </span>
          <Button disabled={unpin.isPending} onClick={() => unpin.mutate(attr)} label={`Unpin ${attr}`}>
            Unpin
          </Button>
        </li>
      ))}
      {unpin.error ? <li className="px-4 py-2 text-[12px] text-red">{errorMessage(unpin.error)}</li> : null}
    </ul>
  );
}

function Allowlist({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const list = (configValue(rows, editing, 'packages.catalog') as string[] | undefined) ?? [];
  const [text, setText] = useState('');
  const add = () => {
    const a = text.trim();
    if (!ATTR.test(a) || list.includes(a)) return;
    stageValue(rows, editing, 'packages.catalog', [...list, a]);
    setText('');
  };
  return (
    <Card>
      <CardHeader
        title="Agent allowlist"
        right={
          <>
            <Pill tone="tx3">owner-only</Pill>
            <span className="font-mono max-md:hidden">packages.catalog</span>
          </>
        }
      />
      <div className="flex flex-wrap items-center gap-1.5 px-4 py-3">
        {list.map((a) => (
          <Tag
            key={a}
            removeLabel={`Remove ${a} from the allowlist`}
            onRemove={() =>
              stageValue(
                rows,
                editing,
                'packages.catalog',
                list.filter((x) => x !== a),
              )
            }
          >
            {a}
          </Tag>
        ))}
        {list.length === 0 ? <span className="text-[12px] text-tx3">Empty: every agent request asks you.</span> : null}
        <form
          className="flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <input
            aria-label="Add to the allowlist"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="nixpkgs attr"
            className={`${INPUT} h-8 font-mono md:w-36!`}
          />
          <Button type="submit" disabled={!ATTR.test(text.trim())}>
            Add
          </Button>
        </form>
      </div>
      <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
        With Allowlist (<span className="font-mono">tools.agent_policy: catalog</span>) agents add these at once;
        anything else asks you. It is not the catalog: the catalog also has scanners and SDKs agents should not add
        unasked.
      </p>
    </Card>
  );
}

const NIX_JOBS = ['package_sync', 'package_gc', 'nixpkgs_preview', 'nixpkgs_index'] as const;

function NixJobs() {
  const jobs = useQuery({
    queryKey: ['jobs', 'nix'],
    queryFn: async () => {
      const lists = await Promise.all(
        NIX_JOBS.map(
          async (kind) =>
            (await api.ops.listJobs({ query: { filter: { kind: { eq: kind } }, limit: 5 } as never })).items as Job[],
        ),
      );
      return lists
        .flat()
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, 6);
    },
    refetchInterval: 15_000,
  });
  return (
    <Card>
      <CardHeader
        title="Recent Nix jobs"
        right={
          <Link className="text-blue hover:underline" to="/activity/jobs">
            All jobs →
          </Link>
        }
      />
      {jobs.error ? (
        <QueryLoadError what="the Nix jobs" q={jobs} />
      ) : !jobs.data ? (
        <Note>Loading…</Note>
      ) : jobs.data.length === 0 ? (
        <Note>No Nix job yet.</Note>
      ) : (
        <ul className="divide-y divide-bd" aria-label="Recent Nix jobs">
          {jobs.data.map((j) => (
            <li key={j.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[12px]">
              <span className="w-[130px] font-mono text-tx2">{j.kind}</span>
              <span className="min-w-0 flex-1 truncate text-tx2" title={j.error ?? undefined}>
                {j.error ?? ''}
              </span>
              <StatusPill status={j.status} />
              <span className="w-16 text-right text-tx3">{ago(j.created_at)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
