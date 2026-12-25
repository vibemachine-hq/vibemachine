/**
 * Settings › Tools (VM-875, design VM-877; replaces Settings › Tools and › Packages): `SubTabs` Tools / Projects /
 * Advanced (Nix) (`?view=`). Tools: agent requests, the catalog by category with one preinstall switch per row
 * (`tools.preinstall`, staged in the page's Save bar), `NodeVersions` per row, List · By node (`VersionMatrix` with
 * policy and pin), Check for updates, the `ToolDrawer` (`&tool=<name>`) and Add any package (nixpkgs search).
 */
import { useMutation } from '@tanstack/react-query';
import type { PackagesOverview } from '@vibem/shared';
import { pinsOfKind } from '@vibem/shared';
import { Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Chip, Note, Pill, SCROLL_FADE, QueryLoadError } from '../../ui/kit.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { useProjects } from '../../ui/projects.js';
import { NoReadyNode } from '../NoReadyNode.js';
import { Button, INPUT, Segmented, Tag, Toggle } from '../controls.js';
import { configValue, recordValue, stageList, stageRecord } from '../settings/GeneralSettings.js';
import { ExpertOnly, useCatalogText } from '../../ui/simple.js';
import { AdvancedNix } from './AdvancedNix.js';
import { CustomToolDialog } from './CustomTool.js';
import { HeldUpdates, useHeldUpdates } from './HeldUpdates.js';
import {
  byCategory,
  collapseGroup,
  CATALOG_FILTERS,
  filterCounts,
  matchesFilter,
  sizeLabel,
  SOURCES,
  TOOLS_VIEW_LABEL,
  TOOLS_VIEWS,
  type CatalogFilter,
  type CatalogTool,
  type NodeCell,
  type ToolsView,
} from './model.js';
import {
  CellLog,
  cellsOf,
  DotsLegend,
  NixSearch,
  NodeVersions,
  ToolRequests,
  useCatalog,
  useNodeStates,
  usePackages,
  type NodeStates,
} from './parts.js';
import { liveProjects, ProjectsOverview } from './ProjectsOverview.js';
import { ToolDrawer } from './ToolDrawer.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';

export const POLICIES = ['auto', 'notify', 'manual'] as const;
export const DEFAULT_POLICY = 'notify';

/** The typed config values the Tools pages read (staged edits included). */
export function toolsConfig(rows: readonly ConfigRow[], editing: ConfigEditing, catalogPreinstall: string[] = []) {
  const v = <T,>(p: string, d: T) => (configValue(rows, editing, p) as T | undefined) ?? d;
  // Records merge per key: read from their per-key rows, write with `stageRecord` (VM-1866).
  const pins = recordValue(rows, editing, 'tools.pins') as Record<string, string>;
  return {
    preinstall: v<string[]>('tools.preinstall', catalogPreinstall),
    exclude: recordValue(rows, editing, 'tools.exclude') as Record<string, string[]>,
    policy: recordValue(rows, editing, 'tools.policy') as Record<string, string>,
    /** The whole pin list (VM-1732: tool versions and nixpkgs commits); stage changes with `stageRecord`. */
    pins,
    /** Its tool versions only (the commit pins are the packages', `GET /packages` shows them). */
    versions: pinsOfKind(pins, 'version'),
  };
}

/** The sub-tab row (`SubTabs` pills) of Settings › Tools. */
export function ToolsSubTabs({ view, counts }: { view: ToolsView; counts: Partial<Record<ToolsView, number>> }) {
  const [, setParams] = useLiveSearchParams();
  return (
    <nav aria-label="Tools views" className={`flex gap-1.5 max-md:overflow-x-auto ${SCROLL_FADE}`}>
      {TOOLS_VIEWS.map((v) => (
        <button
          key={v}
          type="button"
          aria-current={v === view ? 'page' : undefined}
          onClick={() => {
            setParams((prev) => {
              const next = new URLSearchParams(prev);
              next.delete('tool');
              if (v === 'tools') next.delete('view');
              else next.set('view', v);
              return next;
            });
          }}
          className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] whitespace-nowrap max-md:h-11 ${
            v === view ? 'border-tx3 bg-s3 font-semibold text-tx' : 'border-bd text-tx2 hover:bg-s2'
          }`}
        >
          {TOOLS_VIEW_LABEL[v]}
          {counts[v] ? <span className="font-mono text-[11px] text-ac">{counts[v]}</span> : null}
        </button>
      ))}
    </nav>
  );
}

export function ToolsSection({
  rows,
  editing,
  view,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  view: ToolsView;
}) {
  const words = useCatalogText();
  const projects = useProjects();
  const live = liveProjects(projects.data);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="max-w-[72ch] text-[13px] text-tx2">
        {view === 'nix' ? (
          'The machinery under the tool list. You rarely need it: the tool list decides what is installed; this page decides from which nixpkgs commit, and keeps the store tidy.'
        ) : (
          <>
            {words('One list of tools for every node.')} Nix installs the system packages underneath; its revision,
            store and cleanup are under <ViewLink view="nix">Advanced (Nix)</ViewLink>.
          </>
        )}
      </p>
      <ToolsSubTabs view={view} counts={{ projects: live.length }} />
      {view === 'projects' ? (
        <ProjectsOverview rows={rows} editing={editing} />
      ) : view === 'nix' ? (
        <AdvancedNix rows={rows} editing={editing} />
      ) : (
        <ToolsTab rows={rows} editing={editing} />
      )}
    </div>
  );
}

function ViewLink({ view, children }: { view: ToolsView; children: string }) {
  return (
    <Link className="text-blue hover:underline" to={`/settings/tools${view === 'tools' ? '' : `?view=${view}`}`}>
      {children}
    </Link>
  );
}

function ToolsTab({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const words = useCatalogText();
  const [params, setParams] = useLiveSearchParams();
  const catalog = useCatalog();
  const states = useNodeStates();
  const packages = usePackages(null);
  const projects = useProjects();
  const cfg = toolsConfig(rows, editing);
  const [searchFor, setSearchFor] = useState('');
  const open = params.get('tool');
  const setOpen = (name: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (name) next.set('tool', name);
        else next.delete('tool');
        return next;
      },
      { replace: !!name && !!open },
    );
  };
  const tools = catalog.data?.tools ?? [];
  const live = liveProjects(projects.data);
  const openTool = tools.find((t) => t.name === open);
  const held = useHeldUpdates();
  return (
    <>
      <ToolRequests project={null} />
      <HeldUpdates items={held.data ?? []} />
      {catalog.error ? (
        <Card>
          <CardHeader title="Catalog" />
          <QueryLoadError what="the catalog" q={catalog} />
        </Card>
      ) : !catalog.data ? (
        <Skeleton title="Catalog" control />
      ) : (
        <CatalogCard
          rows={rows}
          editing={editing}
          tools={tools}
          states={states}
          packages={packages.data}
          open={open}
          onOpen={setOpen}
          onSearchNix={setSearchFor}
          catalogPreinstall={catalog.data.preinstall}
          updates={new Set((held.data ?? []).map((u) => u.tool))}
        />
      )}
      <NixSearch
        catalog={tools}
        listed={cfg.preinstall}
        revision={packages.data?.nixpkgs ?? null}
        channel={packages.data?.channel ?? null}
        initial={searchFor}
        targets={[
          { project: null, label: words('every node') },
          ...live.map((p) => ({ project: p.id, label: p.name })),
        ]}
      />
      {openTool ? (
        <ToolDrawer
          tool={openTool}
          tools={tools}
          rows={rows}
          editing={editing}
          states={states}
          packages={packages.data}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </>
  );
}

function CatalogCard({
  rows,
  editing,
  tools,
  states,
  packages,
  open,
  onOpen,
  onSearchNix,
  catalogPreinstall,
  updates,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  tools: CatalogTool[];
  states: NodeStates;
  packages: PackagesOverview | undefined;
  open: string | null;
  onOpen: (name: string) => void;
  onSearchNix: (text: string) => void;
  catalogPreinstall: string[];
  /** Tools with a held update (VM-1266): the Updates chip and an `update` pill on their rows. */
  updates: ReadonlySet<string>;
}) {
  const words = useCatalogText();
  const cfg = toolsConfig(rows, editing, catalogPreinstall);
  const [filter, setFilter] = useState<CatalogFilter>('all');
  const [source, setSource] = useState('any');
  const [text, setText] = useState('');
  const [adding, setAdding] = useState(false);
  const [layout, setLayout] = useState<'list' | 'node'>('list');
  const [checked, setChecked] = useState<string | null>(null);
  // Categories the owner opened with 'Show n more' (VM-1268); groups collapse only in the unfiltered list.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const noNode = !!states.nodes.data && states.ready.length === 0;
  const check = useMutation({
    mutationFn: async () => {
      for (const n of states.ready) await api.ops.checkNodeTools({ params: { id: n.id } });
      return states.ready.length;
    },
    onSuccess: (n) =>
      setChecked(words(`Update check queued on ${n} node${n === 1 ? '' : 's'} — results arrive as jobs.`)),
  });
  const stored = (rows.find((r) => r.path === 'tools.preinstall')?.value as string[] | undefined) ?? catalogPreinstall;
  const wanted = (name: string) => cfg.preinstall.includes(name);
  const cells = new Map<string, NodeCell[]>(
    tools.map((t) => [t.name, cellsOf(t, states, packages, cfg.exclude, wanted(t.name))]),
  );
  const failed = new Set(tools.filter((t) => cells.get(t.name)!.some((c) => c.state === 'failed')).map((t) => t.name));
  const input = { source, text, preinstall: cfg.preinstall, failed, updates };
  const counts = filterCounts(tools, input);
  const shown = tools.filter((t) => matchesFilter(t, filter, input));
  const every = tools.filter((t) => wanted(t.name));
  const total = every.reduce((sum, t) => sum + t.size_mb, 0);
  const toggle = (name: string, next: boolean) =>
    stageList(
      rows,
      editing,
      'tools.preinstall',
      next ? [...cfg.preinstall, name] : cfg.preinstall.filter((n) => n !== name),
    );
  return (
    <Card>
      <CardHeader
        title="Catalog"
        right={
          <span className="text-[12px] text-tx3 max-md:hidden">
            {words(
              `${tools.length} tools · ${every.length} on every node${total ? ` · ≈ ${sizeLabel(total)} per node` : ''}`,
            )}
          </span>
        }
      />
      <div className="flex flex-wrap items-center gap-2 border-b border-bd px-4 py-2.5">
        <label className="relative min-w-[180px] flex-1 max-md:basis-full">
          <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3" aria-hidden="true" />
          <input
            aria-label="Filter the catalog"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Filter the catalog"
            className={`${INPUT} pl-8`}
          />
        </label>
        <select
          aria-label="Source"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          className={`${INPUT} max-md:min-w-[120px] max-md:flex-1 md:w-[130px]!`}
        >
          <option value="any">Any source</option>
          {SOURCES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <Segmented
          label="Layout"
          value={layout}
          options={['list', 'node'] as const}
          labels={{ list: 'List', node: words('By node') }}
          onChange={setLayout}
        />
        <Button
          disabled={states.ready.length === 0 || check.isPending}
          title={noNode ? words('No node is ready: updates are checked on a node.') : undefined}
          onClick={() => check.mutate()}
        >
          Check for updates
        </Button>
        <ExpertOnly>
          <Button onClick={() => setAdding(true)}>
            <Plus size={14} aria-hidden="true" />
            Add own tool
          </Button>
        </ExpertOnly>
      </div>
      <div
        role="group"
        aria-label="Tool filters"
        className={`flex gap-1.5 border-b border-bd px-4 py-2 max-md:overflow-x-auto md:flex-wrap ${SCROLL_FADE}`}
      >
        {CATALOG_FILTERS.map((f) => (
          <Chip key={f.key} active={filter === f.key} onClick={() => setFilter(f.key)} count={counts[f.key]}>
            <span
              className={
                f.key === 'problems' && counts.problems
                  ? 'text-red'
                  : f.key === 'updates' && counts.updates
                    ? 'text-yellow'
                    : undefined
              }
            >
              {words(f.label)}
            </span>
          </Chip>
        ))}
      </div>
      {noNode ? (
        <div className="border-b border-bd px-4 py-2 [&>*]:max-w-[72ch]">
          <NoReadyNode>
            No node is ready: versions show once a node is ready, and Check for updates asks each ready node.
          </NoReadyNode>
        </div>
      ) : null}
      {checked || check.error ? (
        <p
          role={check.error ? 'alert' : 'status'}
          className={`border-b border-bd px-4 py-2 text-[12px] ${check.error ? 'text-red' : 'text-tx2'}`}
        >
          {check.error ? errorMessage(check.error) : checked}
        </p>
      ) : null}
      {tools.length === 0 ? (
        <Note>The catalog is empty.</Note>
      ) : shown.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2 px-4 py-3 text-[13px] text-tx3">
          {text.trim()
            ? `Nothing in the catalog matches “${text.trim()}”.`
            : filter === 'custom' && source === 'any'
              ? 'No tool of your own yet. Any Nix package can become one, with a check of its own.'
              : 'No tools match this filter.'}
          {text.trim() ? (
            <Button onClick={() => onSearchNix(text.trim())}>{`Search nixpkgs for “${text.trim()}”`}</Button>
          ) : null}
        </div>
      ) : layout === 'node' ? (
        <VersionMatrix rows={rows} editing={editing} tools={shown} cells={cells} states={states} onOpen={onOpen} />
      ) : (
        <>
          {filter === 'all' && source === 'any' && !text && every.length === 0 ? (
            <p className="border-b border-bd px-4 py-2.5 text-[13px] text-tx2">
              <span className="block max-w-[72ch]">
                {words(
                  'Nothing is on every node yet: tools install on a node the first time a run needs them. Switch on the ★ recommended ones to preinstall them.',
                )}
              </span>
            </p>
          ) : null}
          <div className="@container">
            <div
              className="grid grid-cols-[minmax(0,1fr)_64px_190px_64px_120px] gap-3 border-b border-bd px-4 py-1.5 text-[11px] font-semibold tracking-[.04em] text-tx3 uppercase @max-[660px]:hidden"
              aria-hidden="true"
            >
              <span>Tool</span>
              <span>Source</span>
              <span>{words('Version on nodes')}</span>
              <span className="text-right">Size</span>
              <span className="text-right">Preinstall</span>
            </div>
            <ul className="divide-y divide-bd" aria-label="Tool catalog">
              {byCategory(shown).flatMap(([category, items]) => {
                const collapse = filter === 'all' && source === 'any' && !text.trim() && !expanded.has(category);
                const { visible, hidden } = collapse
                  ? collapseGroup(
                      items,
                      (t) =>
                        wanted(t.name) ||
                        failed.has(t.name) ||
                        updates.has(t.name) ||
                        open === t.name ||
                        wanted(t.name) !== stored.includes(t.name) ||
                        !!cfg.versions[t.name],
                    )
                  : { visible: items, hidden: 0 };
                return [
                  <li
                    key={`category:${category}`}
                    className="vm-label flex justify-between gap-2 bg-s2 px-4 py-1.5"
                    data-testid="tool-category"
                  >
                    <span>{category}</span>
                    <span className="font-normal normal-case">
                      {items.every((t) => t.source === 'image')
                        ? 'built in'
                        : items.some((t) => wanted(t.name))
                          ? words(`${items.filter((t) => wanted(t.name)).length} of ${items.length} on every node`)
                          : null}
                    </span>
                  </li>,
                  ...visible.map((t) => (
                    <ToolRow
                      key={t.name}
                      tool={t}
                      cells={cells.get(t.name)!}
                      wanted={wanted(t.name)}
                      staged={wanted(t.name) !== stored.includes(t.name)}
                      pinned={!!cfg.versions[t.name] || !!(t.source === 'nix' && packages?.pins[t.package])}
                      active={open === t.name}
                      onOpen={() => onOpen(t.name)}
                      extra={updates.has(t.name) ? <Pill tone="yellow">update</Pill> : null}
                      control={
                        t.source === 'image' ? (
                          <span className="text-[11px] whitespace-nowrap text-tx3">in the run image</span>
                        ) : (
                          <span className="flex items-center gap-2">
                            <span className="text-[11px] whitespace-nowrap text-tx3">
                              {wanted(t.name) ? words('every node') : 'on demand'}
                            </span>
                            <Toggle
                              label={`Preinstall ${t.name}`}
                              on={wanted(t.name)}
                              onChange={(next) => toggle(t.name, next)}
                            />
                          </span>
                        )
                      }
                    />
                  )),
                  ...(hidden
                    ? [
                        <li key={`more:${category}`} className="px-4 py-1.5">
                          <button
                            type="button"
                            className="text-[12px] text-blue hover:underline max-md:py-2"
                            onClick={() => setExpanded((cur) => new Set([...cur, category]))}
                          >
                            {`Show ${hidden} more in ${category}`}
                          </button>
                        </li>,
                      ]
                    : []),
                ];
              })}
            </ul>
          </div>
          <DotsLegend nodes={states.refs} />
        </>
      )}
      {adding ? (
        <CustomToolDialog
          tools={tools}
          onClose={() => setAdding(false)}
          onSaved={(name) => {
            setAdding(false);
            onOpen(name);
          }}
        />
      ) : null}
    </Card>
  );
}

/**
 * One catalog row (`ToolRow`): name + ★ + pills, description, source, `NodeVersions`, size, the control. The columns need
 * 660 px of list width (the name keeps 140 px); a narrower list, on any window, has the phone layout: the list around the
 * rows is the `@container` (VM-2773).
 */
export function ToolRow({
  tool: t,
  cells,
  wanted,
  staged = false,
  pinned = false,
  active = false,
  onOpen,
  control,
  extra,
  showLog = false,
}: {
  tool: Pick<
    CatalogTool,
    'name' | 'source' | 'description' | 'size_mb' | 'recommended' | 'custom' | 'login' | 'cache_env'
  >;
  cells: NodeCell[];
  wanted: boolean;
  staged?: boolean;
  pinned?: boolean;
  active?: boolean;
  onOpen?: () => void;
  control: React.ReactNode;
  extra?: React.ReactNode;
  /** The output of failed cells under the row, for lists without a drawer (VM-2844). */
  showLog?: boolean;
}) {
  return (
    <li
      className={`relative grid min-w-0 grid-cols-[minmax(0,1fr)_64px_190px_64px_120px] items-center gap-3 px-4 py-2 @max-[660px]:grid-cols-[minmax(0,1fr)_auto] @max-[660px]:gap-y-1 ${
        active ? 'bg-[color-mix(in_srgb,var(--ac)_7%,transparent)]' : ''
      }`}
    >
      {staged ? <span className="absolute inset-y-0 left-0 w-[3px] bg-ac" aria-hidden="true" /> : null}
      <div className="flex min-w-0 flex-col @max-[660px]:col-start-1 @max-[660px]:row-start-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {onOpen ? (
            <button
              type="button"
              onClick={onOpen}
              className="truncate text-start font-mono text-[13px] font-semibold hover:underline"
              title={`Details of ${t.name}`}
            >
              {t.name}
            </button>
          ) : (
            <span className="truncate font-mono text-[13px] font-semibold">{t.name}</span>
          )}
          {t.recommended ? (
            <span className="text-[12px] text-ac" title="Recommended">
              ★
            </span>
          ) : null}
          {t.custom ? <Pill tone="blue">custom</Pill> : null}
          {t.login ? <Pill tone="tx3">login</Pill> : null}
          {pinned ? <Pill tone="tx3">pinned</Pill> : null}
          {staged ? <Pill tone="ac">unsaved</Pill> : null}
          {extra}
        </span>
        <span className="text-[12px] text-tx3 @max-[660px]:line-clamp-2 @min-[660px]:truncate" title={t.description}>
          {t.description}
        </span>
        {t.cache_env.length ? (
          <span
            className="truncate font-mono text-[11px] text-tx3"
            title="Its downloads persist per project under /vibem/cache"
          >
            {`cache: ${t.cache_env.join(', ')}`}
          </span>
        ) : null}
      </div>
      <span className="@max-[660px]:hidden">
        <Tag>{t.source}</Tag>
      </span>
      <span className="min-w-0 @max-[660px]:hidden">
        <NodeVersions cells={cells} wanted={wanted} source={t.source} />
      </span>
      <span className="text-right font-mono text-[12px] text-tx2 @max-[660px]:hidden">{sizeLabel(t.size_mb)}</span>
      <span className="flex justify-end @max-[660px]:col-start-2 @max-[660px]:row-start-1 @max-[660px]:self-start">
        {control}
      </span>
      {/* Narrow lists: one meta line under the text (source, versions, size). */}
      <span className="col-span-2 col-start-1 row-start-2 flex min-w-0 items-center gap-2 @min-[660px]:hidden">
        <Tag>{t.source}</Tag>
        <NodeVersions cells={cells} wanted={wanted} source={t.source} />
        <span className="ml-auto shrink-0 font-mono text-[12px] text-tx3">{sizeLabel(t.size_mb)}</span>
      </span>
      {showLog
        ? cells.flatMap((c) =>
            c.state === 'failed' && c.log
              ? [
                  <div key={c.node_id} className="col-span-full flex min-w-0 flex-col gap-1 text-[12px]">
                    <span className="[overflow-wrap:anywhere] text-red">{`${c.node}: ${c.error ?? 'failed'}`}</span>
                    <CellLog label={`Output of ${t.name} on ${c.node}`} log={c.log} />
                  </div>,
                ]
              : [],
          )
        : null}
    </li>
  );
}

/** `VersionMatrix`: tool × node, the update policy for `tool`/`mcp` entries and the pin (staged). */
function VersionMatrix({
  rows,
  editing,
  tools,
  cells,
  states,
  onOpen,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  tools: CatalogTool[];
  cells: Map<string, NodeCell[]>;
  states: NodeStates;
  onOpen: (name: string) => void;
}) {
  const words = useCatalogText();
  const cfg = toolsConfig(rows, editing);
  const tone = (c: NodeCell) =>
    c.state === 'failed'
      ? 'text-red'
      : c.state === 'installing'
        ? 'text-blue'
        : c.state === 'installed'
          ? 'text-tx2'
          : 'text-tx3';
  const label = (c: NodeCell) =>
    c.state === 'installed'
      ? (c.version ?? 'yes')
      : c.state === 'installing'
        ? 'installing'
        : c.state === 'failed'
          ? 'failed'
          : c.state === 'excluded'
            ? 'excluded'
            : c.state === 'unknown'
              ? '?'
              : '—';
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] text-[13px]" aria-label={words('Versions by node')}>
        <thead>
          <tr className="border-b border-bd text-[11px] tracking-[.04em] text-tx3 uppercase">
            <th className="px-4 py-2 font-semibold">Tool</th>
            {states.refs.map((n) => (
              <th key={n.id} className="px-2 py-2 font-mono font-semibold normal-case">
                {n.name}
              </th>
            ))}
            <th className="px-2 py-2 font-semibold">Policy</th>
            <th className="px-4 py-2 font-semibold">Pin</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-bd">
          {tools.map((t) => (
            <tr key={t.name}>
              <td className="px-4 py-1.5">
                <button
                  type="button"
                  onClick={() => onOpen(t.name)}
                  className="font-mono font-semibold hover:underline"
                >
                  {t.name}
                </button>
              </td>
              {cells.get(t.name)!.map((c) => (
                <td key={c.node_id} className={`px-2 py-1.5 font-mono text-[12px] ${tone(c)}`}>
                  {label(c)}
                </td>
              ))}
              <td className="px-2 py-1.5">
                {t.source === 'tool' || t.source === 'mcp' ? (
                  <select
                    aria-label={`Update policy of ${t.name}`}
                    value={cfg.policy[t.name] ?? DEFAULT_POLICY}
                    onChange={(e) =>
                      stageRecord(rows, editing, 'tools.policy', { ...cfg.policy, [t.name]: e.target.value })
                    }
                    className={`${INPUT} h-8 w-[110px]!`}
                  >
                    {POLICIES.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="text-[12px] text-tx3">{t.source === 'nix' ? 'with nixpkgs' : '—'}</span>
                )}
              </td>
              <td className="px-4 py-1.5 font-mono text-[12px] text-tx3">{cfg.versions[t.name] ?? '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
