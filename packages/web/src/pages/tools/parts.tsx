/**
 * Tools section building blocks (VM-875, design VM-877): the data every Tools page shares (catalog, nodes, node tools,
 * Nix overview), `NodeStatusDots` / `NodeVersions`, the agent `ToolRequestCard`s and the `NixSearch` box.
 */
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InboxItem, Job, Node, NodeTools, PackagesOverview, Project, ToolCatalog, ToolList } from '@vibem/shared';
import { Check, ChevronDown, Plus, Search, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { Markdown } from '../../transcript/markdown.js';
import { Card, CardHeader, ErrorLine, Pill, toneVar } from '../../ui/kit.js';
import { Button, INPUT } from '../controls.js';
import { NODES_KEYS } from '../NodesPage.js';
import { useCatalogText } from '../../ui/simple.js';
import {
  CELL_LABEL,
  nodeCells,
  nodeToolsKey,
  TOOL_CATALOG_KEY,
  toolListKey,
  versionSummary,
  type CatalogTool,
  type CellState,
  type NodeCell,
  type NodeRef,
} from './model.js';
import {
  approvalAttrs,
  approvalText,
  packageApprovals,
  packageSearchKey,
  packagesKey,
  shortRev,
} from './packages-model.js';
import { useBackCloses } from '../../ui/backClose.js';

export function useCatalog() {
  return useQuery({ queryKey: TOOL_CATALOG_KEY, queryFn: () => api.ops.getToolCatalog() as Promise<ToolCatalog> });
}

export function usePackages(projectId: string | null) {
  return useQuery({
    queryKey: packagesKey(projectId),
    queryFn: () =>
      api.ops.getPackages({ query: (projectId ? { project: projectId } : {}) as never }) as Promise<PackagesOverview>,
    refetchInterval: 20_000,
  });
}

export function useToolList(projectId: string | null) {
  return useQuery({
    queryKey: toolListKey(projectId),
    queryFn: () =>
      api.ops.getToolList({ query: (projectId ? { project: projectId } : {}) as never }) as Promise<ToolList>,
  });
}

/** Invalidates every query a tool-list or catalog change touches. */
export function useToolsRefresh() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['tools'] });
    void qc.invalidateQueries({ queryKey: ['packages'] });
    void qc.invalidateQueries({ queryKey: ['config'] });
  };
}

/** Reads the nodes' tools again when an install pass of the every-node list is queued or ends (VM-2709). */
export function useInstallPasses(): void {
  const qc = useQueryClient();
  useEventListener((e) => {
    if (e.type !== 'job.created' && e.type !== 'job.finished') return;
    const kind = (e.data as { job?: { kind?: unknown } } | undefined)?.job?.kind;
    if (kind === 'tool_preinstall') void qc.invalidateQueries({ queryKey: ['tools', 'node'] });
  });
}

/** The nodes and each ready node's tool dir; unreachable nodes have no entry (unknown). */
export function useNodeStates() {
  useInstallPasses();
  const nodes = useQuery({
    queryKey: NODES_KEYS.list,
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
  });
  const list = nodes.data ?? [];
  const ready = list.filter((n) => n.status === 'ready');
  const results = useQueries({
    queries: ready.map((n) => ({
      queryKey: nodeToolsKey(n.id),
      queryFn: () => api.ops.getNodeTools({ params: { id: n.id } }) as Promise<NodeTools>,
      retry: false,
    })),
  });
  const tools = new Map<string, NodeTools | null>();
  ready.forEach((n, i) => {
    const r = results[i];
    if (r?.data) tools.set(n.id, r.data);
    else if (r?.error) tools.set(n.id, null);
  });
  const refs: NodeRef[] = list.map((n) => ({ id: n.id, name: n.name }));
  return { nodes, list, ready, refs, tools };
}

export type NodeStates = ReturnType<typeof useNodeStates>;

/** The cells of one catalog entry on every node. */
export function cellsOf(
  t: Pick<CatalogTool, 'name' | 'source' | 'package'> & Partial<Pick<CatalogTool, 'smoke'>>,
  states: NodeStates,
  packages: PackagesOverview | undefined,
  exclude: Record<string, string[]>,
  wanted: boolean,
): NodeCell[] {
  return nodeCells(t, states.refs, states.tools, packages, exclude, wanted);
}

const DOT: Record<CellState, string> = {
  installed: 'var(--green)',
  installing: 'var(--blue)',
  failed: 'var(--red)',
  missing: 'transparent',
  excluded: 'transparent',
  unknown: 'var(--s3)',
};

/** One 9 px dot per node: green installed, blue installing, red failed, hollow not there, struck excluded. */
export function NodeStatusDots({ cells }: { cells: readonly NodeCell[] }) {
  const words = useCatalogText();
  return (
    <span className="inline-flex shrink-0 items-center gap-[3px]">
      {cells.map((c) => (
        <span
          key={c.node_id}
          title={`${c.node}: ${words(CELL_LABEL[c.state])}${c.version ? ` ${c.version}` : ''}`}
          className="relative inline-block size-[9px] rounded-full"
          style={{
            background: DOT[c.state],
            border: c.state === 'missing' || c.state === 'excluded' ? '1.5px solid var(--tx3)' : undefined,
          }}
        >
          {c.state === 'excluded' ? (
            <span className="absolute top-1/2 left-[-1px] h-[1.5px] w-[9px] -rotate-45 bg-tx3" aria-hidden="true" />
          ) : null}
        </span>
      ))}
    </span>
  );
}

/** The output of a failed install or check, scrolling in its own box. */
export function CellLog({ label, log }: { label: string; log: string }) {
  return (
    <pre
      aria-label={label}
      className="max-h-60 min-w-0 basis-full overflow-auto rounded-md border border-bd bg-s2 px-3 py-2 font-mono text-[11px] whitespace-pre-wrap text-tx2 [overflow-wrap:anywhere]"
    >
      {log}
    </pre>
  );
}

/** Version text + dots (`NodeVersions`); nothing for a tool installed nowhere that need not be (VM-2797). */
export function NodeVersions({
  cells,
  wanted,
  source,
}: {
  cells: readonly NodeCell[];
  wanted: boolean;
  source: string;
}) {
  const s = versionSummary(cells, wanted, source);
  if (!s.text) return null;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span
        className="truncate font-mono text-[12px]"
        style={{ color: s.tone ? toneVar(s.tone) : 'var(--tx2)' }}
        title={s.text}
      >
        {s.text}
      </span>
      {cells.length ? <NodeStatusDots cells={cells} /> : null}
    </span>
  );
}

export function DotsLegend({ nodes }: { nodes: readonly NodeRef[] }) {
  const words = useCatalogText();
  const item = (state: CellState, label: string) => (
    <span className="inline-flex items-center gap-1">
      <NodeStatusDots cells={[{ node_id: state, node: label, state, version: null, versions: [], error: null }]} />
      {label}
    </span>
  );
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-bd px-4 py-2 text-[11px] text-tx3">
      {item('installed', 'installed')}
      {item('installing', 'installing')}
      {item('failed', 'failed')}
      {item('missing', words('not on that node'))}
      {item('excluded', 'excluded')}
      {nodes.length ? <span className="font-mono">{nodes.map((n) => n.name).join(' · ')}</span> : null}
    </p>
  );
}

/** Small uppercase section label with a count (`REQUESTS FROM AGENTS 2`). */
export function SectionLabel({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h2 className="vm-label">{children}</h2>
      {right ? <span className="text-[12px] text-tx3">{right}</span> : null}
    </div>
  );
}

/** Open agent requests (`package_install` approvals), of one project or all: accent cards with Approve / Reject. */
export function ToolRequests({ project }: { project: Project | null }) {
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
      void qc.invalidateQueries({ queryKey: ['tools'] });
    },
  });
  const open = packageApprovals(items.data ?? [], project?.id ?? null);
  if (!open.length) return null;
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Requests from agents">
      <SectionLabel right="Approving adds it to that project's list; the run waits and continues">
        Requests from agents <span className="font-mono text-ac">{open.length}</span>
      </SectionLabel>
      {open.map((i) => {
        const attrs = approvalAttrs(i);
        return (
          <div
            key={i.id}
            className="flex min-w-0 items-center gap-3 rounded-lg border px-4 py-3 max-md:flex-col max-md:items-stretch"
            style={{
              borderColor: 'color-mix(in srgb, var(--ac) 55%, transparent)',
              background: 'color-mix(in srgb, var(--ac) 6%, var(--s1))',
            }}
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-mono text-[13px] font-semibold [overflow-wrap:anywhere]">
                  {attrs.length ? attrs.join(', ') : i.title}
                </span>
                <Pill tone="tx3" mono>
                  nix
                </Pill>
              </span>
              <Markdown
                text={approvalText(i.context)}
                className="text-[12px] [overflow-wrap:anywhere] text-tx2 [&_p]:line-clamp-3"
                breaks
              />
            </div>
            <div className="flex shrink-0 gap-2 max-md:[&>*]:flex-1">
              <Button
                disabled={answer.isPending}
                label={`Approve ${attrs.join(', ') || i.title}`}
                onClick={() => answer.mutate({ id: i.id, option: 'approve' })}
              >
                <Check size={14} aria-hidden="true" className="text-ac" />
                Approve
              </Button>
              <Button disabled={answer.isPending} onClick={() => answer.mutate({ id: i.id, option: 'reject' })}>
                Reject
              </Button>
            </div>
          </div>
        );
      })}
      {answer.error ? <ErrorLine className="text-[12px]">{errorMessage(answer.error)}</ErrorLine> : null}
    </section>
  );
}

// ── NixSearch ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The master is building the nixpkgs search index (409 index_building): the job to wait for, else null. */
function indexJobOf(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const d = err.details as { reason?: string; job_id?: string } | undefined;
  return d?.reason === 'index_building' && d.job_id ? d.job_id : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

export interface NixPackage {
  attr: string;
  version: string;
  description: string;
}
interface SearchResult {
  revision: string;
  items: NixPackage[];
}

/** The nixpkgs search for `q` (none while empty); waits for the index of the revision while the master builds it. */
export function useNixSearch(q: string) {
  const [building, setBuilding] = useState(false);
  const res = useQuery({
    queryKey: packageSearchKey(q),
    queryFn: async ({ signal }) => {
      const run = () => api.ops.searchPackages({ query: { q, limit: 20 } as never }) as Promise<SearchResult>;
      try {
        return await run();
      } catch (err) {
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
  return { res, building };
}

/** Where an Add of the search goes: the global list or a project's (id). */
export interface AddTarget {
  project: string | null;
  label: string;
}

/**
 * "Add any package": nixpkgs search (revision chip), result rows with "in catalog" / "new custom entry" pills and an
 * Add ▾ split button (`targets[0]` is the main action, the others in its menu); an added row shows "Added" + Undo.
 */
export function NixSearch({
  catalog,
  listed,
  targets,
  revision,
  channel,
  owner = true,
  initial = '',
}: {
  catalog: readonly CatalogTool[];
  /** Entries (catalog names and `nix:<attr>`) already on the main target's list. */
  listed: readonly string[];
  targets: readonly AddTarget[];
  revision: string | null;
  channel: string | null;
  /** Owner pages: a package outside the catalog becomes a custom entry (else `nix:<attr>`). */
  owner?: boolean;
  initial?: string;
}) {
  const refresh = useToolsRefresh();
  const [text, setText] = useState(initial);
  const [q, setQ] = useState(initial);
  useEffect(() => {
    if (initial) {
      setText(initial);
      setQ(initial);
    }
  }, [initial]);
  const { res, building } = useNixSearch(q);
  const [added, setAdded] = useState<Record<string, AddTarget>>({});
  const change = useMutation({
    mutationFn: (v: { attr: string; target: AddTarget; undo?: boolean }) =>
      api.ops.editToolList({
        body: {
          ...(v.undo ? { remove: [v.attr] } : { add: [v.attr] }),
          ...(v.target.project ? { project: v.target.project } : {}),
        },
      }) as Promise<ToolList>,
    onSuccess: (_, v) => {
      setAdded((a) => {
        const next = { ...a };
        if (v.undo) delete next[v.attr];
        else next[v.attr] = v.target;
        return next;
      });
      refresh();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setQ(text.trim());
  };
  const sync = useMutation({ mutationFn: () => api.ops.syncPackages({ body: {} }) });
  return (
    <Card>
      <CardHeader title="Add any package" right={<span>packages in nixpkgs</span>} />
      <form className="flex flex-wrap items-center gap-2 px-4 pt-3" onSubmit={submit}>
        <label className="relative min-w-0 flex-1 max-md:basis-full">
          <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3" aria-hidden="true" />
          <input
            aria-label="Search nixpkgs"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Search nixpkgs — e.g. imagemagick, ffmpeg, postgresql_17"
            className={`${INPUT} pl-8`}
          />
        </label>
        {revision ? (
          <span
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2.5 font-mono text-[12px] text-tx2 max-md:h-11"
            title={revision}
          >
            nixpkgs <b className="text-tx">{channel}</b> · {shortRev(revision).slice(0, 7)}
          </span>
        ) : null}
        <Button type="submit" disabled={!text.trim()}>
          Search
        </Button>
      </form>
      <div className="px-4 py-3">
        {!q ? (
          <p className="max-w-[72ch] text-[12px] text-tx3">
            {owner
              ? 'Type a package name or what it does. A package that is not in the catalog becomes a Custom catalog entry when you add it, so it shows in the catalog from then on.'
              : 'Type a package name or what it does. A package that is not in the catalog is listed as nix:<attr>.'}
          </p>
        ) : res.error ? (
          <ErrorLine className="flex flex-wrap items-center gap-2 text-[13px]">
            {errorMessage(res.error)}
            <Button onClick={() => void res.refetch()}>Retry</Button>
          </ErrorLine>
        ) : !res.data ? (
          <p className="flex flex-wrap items-center gap-2 text-[13px] text-tx3">
            {building ? (
              <>
                The nixpkgs index of this revision is not built yet — building it (about a minute, once per revision)…
                <Button onClick={() => sync.mutate()} disabled={sync.isPending}>
                  {sync.isSuccess ? 'Sync queued' : 'Sync now'}
                </Button>
              </>
            ) : (
              'Searching…'
            )}
          </p>
        ) : res.data.items.length === 0 ? (
          <p className="text-[13px] text-tx3">{`Nothing in nixpkgs matches “${q}”.`}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-bd" aria-label="Search results">
            {res.data.items.map((p) => {
              const inCatalog = catalog.find((t) => t.source === 'nix' && t.package === p.attr);
              const onList = listed.includes(`nix:${p.attr}`) || (!!inCatalog && listed.includes(inCatalog.name));
              const done = added[p.attr];
              return (
                <li key={p.attr} className="flex min-w-0 items-center gap-3 py-2 max-md:flex-wrap">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="truncate font-mono text-[13px] font-semibold">{p.attr}</span>
                      {inCatalog ? (
                        <Pill tone="tx3">in catalog</Pill>
                      ) : owner ? (
                        <Pill tone="blue">new custom entry</Pill>
                      ) : (
                        <Pill tone="tx3">{`nix:${p.attr}`}</Pill>
                      )}
                    </span>
                    <span className="line-clamp-2 text-[12px] text-tx2">{p.description || 'no description'}</span>
                  </span>
                  <span className="w-24 shrink-0 truncate text-right font-mono text-[12px] text-tx2 max-md:w-auto">
                    {p.version}
                  </span>
                  <span className="flex shrink-0 items-center gap-2 max-md:ml-auto">
                    {done ? (
                      <>
                        <span className="inline-flex items-center gap-1 text-[12px] text-green">
                          <Check size={13} aria-hidden="true" />
                          {`Added to ${done.label}`}
                        </span>
                        <Button
                          square
                          label={`Undo adding ${p.attr}`}
                          disabled={change.isPending}
                          onClick={() => change.mutate({ attr: p.attr, target: done, undo: true })}
                        >
                          <Undo2 size={14} aria-hidden="true" />
                        </Button>
                      </>
                    ) : onList ? (
                      <Pill tone="green">{`on ${targets[0]?.label ?? 'the list'}`}</Pill>
                    ) : (
                      <AddMenu
                        attr={p.attr}
                        targets={targets}
                        disabled={change.isPending}
                        onAdd={(target) => change.mutate({ attr: p.attr, target })}
                      />
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {change.error ? <ErrorLine className="pt-2 text-[12px]">{errorMessage(change.error)}</ErrorLine> : null}
      </div>
    </Card>
  );
}

/** `+ Add ▾`: the main target, the others (every node / a project's list) in the menu. */
function AddMenu({
  attr,
  targets,
  disabled,
  onAdd,
}: {
  attr: string;
  targets: readonly AddTarget[];
  disabled: boolean;
  onAdd: (t: AddTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useBackCloses(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as globalThis.Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const [main, ...rest] = targets;
  if (!main) return null;
  return (
    <span ref={ref} className="relative inline-flex">
      <button
        type="button"
        disabled={disabled}
        onClick={() => onAdd(main)}
        aria-label={`Add ${attr} to ${main.label}`}
        className={`inline-flex h-8 items-center gap-1 border border-bd bg-s2 px-3 text-[12px] hover:bg-s3 disabled:opacity-50 max-md:h-11 ${rest.length ? 'rounded-l-md' : 'rounded-md'}`}
      >
        <Plus size={14} aria-hidden="true" /> Add
      </button>
      {rest.length ? (
        <button
          type="button"
          aria-label={`More places to add ${attr}`}
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen((o) => !o)}
          className="inline-flex h-8 w-8 items-center justify-center rounded-r-md border border-l-0 border-bd bg-s2 hover:bg-s3 disabled:opacity-50 max-md:h-11 max-md:w-11"
        >
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      ) : null}
      {open ? (
        <span
          role="menu"
          className="absolute top-full right-0 z-30 mt-1 flex max-h-72 w-64 flex-col overflow-y-auto rounded-md border border-bd bg-s1 py-1 shadow-lg"
        >
          {targets.map((t) => (
            <button
              key={t.project ?? 'global'}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onAdd(t);
              }}
              className="truncate px-3 py-2 text-start text-[12px] text-tx2 hover:bg-s2 hover:text-tx"
            >
              {t.project ? `${t.label}'s list` : `Add to ${t.label}`}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}
