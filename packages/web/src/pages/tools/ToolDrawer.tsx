/**
 * `ToolDrawer` (VM-875, design VM-877 artboards 03/04): one catalog entry — About, Install (every node / on demand +
 * the node checklist of `tools.exclude`), Versions on nodes (Roll back for tools, Sync for Nix), Updates
 * (`tools.policy`, tools and MCP servers only), Pin (`tools.pins`: a version for tools, a nixpkgs commit for packages; VM-1732), Used by
 * (project lists) and Remove from catalog (custom entries). Config edits are staged in the page's Save bar; rollback,
 * sync, Nix pins and removing a custom entry act at once. VM-1268: a `tool` entry's Versions end with the registry's
 * newest version, when it was checked and Check now (`GET|POST /tools/catalog/:name/latest`).
 */
import { EntityLink } from '../../ui/EntityLink.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PackagesOverview, ToolCatalog, ToolLatest } from '@vibem/shared';
import { Pencil, Pin, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useModal } from '../../ui/useModal.js';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { ErrorLine, Pill } from '../../ui/kit.js';
import { Button, INPUT, Segmented, Tag } from '../controls.js';
import { stageList, stageRecord } from '../settings/GeneralSettings.js';
import { categoryLabel, CELL_LABEL, sizeLabel, TOOL_CATALOG_KEY, type CatalogTool, type NodeCell } from './model.js';
import { shortRev } from './packages-model.js';
import { CellLog, cellsOf, NodeStatusDots, useToolsRefresh, type NodeStates } from './parts.js';
import { useProjectLists } from './ProjectsOverview.js';
import { CustomToolDialog, listNames, RemoveCustomTool } from './CustomTool.js';
import { ExpertOnly, useCatalogText, useKitMode } from '../../ui/simple.js';
import { useProjects } from '../../ui/projects.js';
import { DEFAULT_POLICY, POLICIES, toolsConfig } from './ToolsSection.js';
import { latestError } from '../../lib/latestError.js';
import { DrawerFrame } from '../../ui/frames.js';

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;

function Section({ title, keyName, children }: { title: string; keyName?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-b border-bd px-4 py-3">
      <header className="flex items-baseline justify-between gap-2">
        <h3 className="vm-label">{title}</h3>
        {keyName ? <span className="font-mono text-[11px] text-tx3">{keyName}</span> : null}
      </header>
      {children}
    </section>
  );
}

export function ToolDrawer({
  tool: t,
  rows,
  editing,
  states,
  packages,
  tools,
  onClose,
}: {
  tool: CatalogTool;
  /** The whole catalog (names an own tool may not take). */
  tools: readonly CatalogTool[];
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  states: NodeStates;
  packages: PackagesOverview | undefined;
  onClose: () => void;
}) {
  const simple = useKitMode() === 'simple';
  const words = useCatalogText();
  const qc = useQueryClient();
  const refresh = useToolsRefresh();
  const cfg = toolsConfig(rows, editing);
  const wanted = cfg.preinstall.includes(t.name);
  const cells = cellsOf(t, states, packages, cfg.exclude, wanted);
  const lists = useProjectLists();
  const projects = useProjects();
  const [removing, setRemoving] = useState(false);
  const [changing, setChanging] = useState(false);
  const [pinText, setPinText] = useState('');
  const modalRoot = useRef<HTMLElement>(null);
  // Focus in, Tab kept inside, the page behind inert, focus back on close (VM-2052).
  useModal(modalRoot);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !removing && !changing && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, removing, changing]);
  const nix = t.source === 'nix';
  const updatable = t.source === 'tool' || t.source === 'mcp';
  const nixPin = nix ? packages?.pins[t.package] : undefined;
  const toolPin = cfg.versions[t.name];
  const usedBy = lists.filter((l) => listNames(l, t));
  const rollback = useMutation({
    mutationFn: (c: NodeCell) => api.ops.rollbackNodeTool({ params: { id: c.node_id, name: t.name }, body: {} }),
    onSuccess: refresh,
  });
  const sync = useMutation({
    mutationFn: (node: string) => api.ops.syncPackages({ body: { node } }),
    onSuccess: refresh,
  });
  const pinNix = useMutation({
    mutationFn: (revision: string | null) => api.ops.pinPackage({ body: { attr: t.package, revision } }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => api.ops.removeCatalogEntry({ params: { name: t.name } }) as Promise<ToolCatalog>,
    onSuccess: (c) => {
      qc.setQueryData(TOOL_CATALOG_KEY, c);
      refresh();
      onClose();
    },
  });
  const setInstall = (every: boolean) =>
    stageList(
      rows,
      editing,
      'tools.preinstall',
      every ? [...cfg.preinstall, t.name] : cfg.preinstall.filter((n) => n !== t.name),
    );
  const setNode = (node: string, on: boolean) => {
    const cur = cfg.exclude[node] ?? [];
    const next = { ...cfg.exclude, [node]: on ? cur.filter((n) => n !== t.name) : [...cur, t.name] };
    if (!next[node]!.length) delete next[node];
    stageRecord(rows, editing, 'tools.exclude', next);
  };
  const error = latestError(rollback, sync, pinNix);
  const newest = cells
    .flatMap((c) => (c.version ? [c.version] : []))
    .sort(cmpVersion)
    .at(-1);
  return (
    <DrawerFrame
      ref={modalRoot}
      role="dialog"
      aria-modal="true"
      aria-label={`Tool ${t.name}`}
      title={t.name}
      aside={
        <span className="flex shrink-0 items-center gap-1.5">
          {t.recommended ? <span className="text-ac">★</span> : null}
          <Tag>{t.source}</Tag>
          {t.custom ? <Pill tone="blue">custom</Pill> : null}
          {t.login ? <Pill tone="tx3">login</Pill> : null}
        </span>
      }
      subtitle={t.description}
      onClose={onClose}
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Section title="About">
          <dl className="grid grid-cols-[100px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
            <dt className="text-tx3">Category</dt>
            <dd>{categoryLabel(t.category)}</dd>
            <dt className="text-tx3">Size</dt>
            <dd className="font-mono">{t.size_mb > 0 ? words(`${sizeLabel(t.size_mb)} per node`) : '–'}</dd>
            <dt className="text-tx3">Licence</dt>
            <dd>{t.licence || '–'}</dd>
            <dt className="text-tx3">{nix ? 'nixpkgs attr' : 'Package'}</dt>
            <dd className="font-mono [overflow-wrap:anywhere]">{t.package}</dd>
            {t.smoke ? (
              <>
                <dt className="text-tx3">Check</dt>
                <dd className="font-mono [overflow-wrap:anywhere]">{t.smoke}</dd>
              </>
            ) : null}
          </dl>
        </Section>
        {t.source === 'image' ? (
          <Section title="Install">
            <p className="text-[12px] text-tx2">Part of the run image: nothing to install, every run has it.</p>
          </Section>
        ) : (
          <Section title="Install" keyName="tools.preinstall">
            <Segmented
              label={`Install ${t.name}`}
              value={wanted ? 'every' : 'demand'}
              options={['every', 'demand'] as const}
              labels={{ every: words('Every node'), demand: 'On demand' }}
              onChange={(v) => setInstall(v === 'every')}
              fill
            />
            <p className="text-[12px] text-tx2">
              {nix
                ? words(
                    'Every node: in the every-node Nix profile of each node. On demand: only projects that list it, or runs whose request was approved, get it.',
                  )
                : words(
                    'Every node: installed on each node now and kept current. On demand: installed on a node the first time a run there needs it.',
                  )}
            </p>
            {wanted && states.refs.length ? (
              <>
                <ul className="flex flex-col gap-1" aria-label={words('Nodes that install it')}>
                  {states.refs.map((n) => {
                    const on = !(cfg.exclude[n.name] ?? []).includes(t.name);
                    return (
                      <li key={n.id}>
                        <label className="flex min-h-8 items-center gap-2 text-[12px] max-md:min-h-11">
                          <input
                            type="checkbox"
                            checked={on}
                            onChange={(e) => setNode(n.name, e.target.checked)}
                            className="size-4 accent-[var(--ac)]"
                          />
                          <span className="font-mono font-semibold">{n.name}</span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
                <p className="text-[12px] text-tx3">
                  {simple ? (
                    'Untick a machine to skip it there.'
                  ) : (
                    <>
                      Untick a node to skip it there (<span className="font-mono">tools.exclude.&lt;node&gt;</span>).
                    </>
                  )}
                </p>
              </>
            ) : null}
          </Section>
        )}
        <Section title={words('Versions on nodes')}>
          {cells.length === 0 ? (
            <p className="text-[12px] text-tx3">{words('No node has joined yet.')}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-bd" aria-label={`${t.name} ${words('on nodes')}`}>
              {cells.map((c) => {
                const older = c.versions.filter((v) => v !== c.version);
                return (
                  <li key={c.node_id} className="flex min-w-0 flex-wrap items-center gap-2 py-1.5 text-[12px]">
                    <NodeStatusDots cells={[c]} />
                    <span className="min-w-0 flex-1 truncate font-mono font-semibold">{c.node}</span>
                    <span className="font-mono text-tx2">{c.version ?? '—'}</span>
                    <Pill
                      tone={
                        c.state === 'installed'
                          ? 'green'
                          : c.state === 'failed'
                            ? 'red'
                            : c.state === 'installing'
                              ? 'blue'
                              : 'tx3'
                      }
                    >
                      {c.state === 'installed' ? 'ok' : words(CELL_LABEL[c.state])}
                    </Pill>
                    {t.source === 'tool' && older.length ? (
                      <Button
                        disabled={rollback.isPending}
                        onClick={() => rollback.mutate(c)}
                        title={`Older versions kept: ${older.join(', ')}`}
                      >
                        {`Roll back to ${older.at(-1)}`}
                      </Button>
                    ) : null}
                    {nix && (c.state === 'failed' || c.state === 'installing') ? (
                      <Button disabled={sync.isPending} onClick={() => sync.mutate(c.node_id)}>
                        <RefreshCw size={13} aria-hidden="true" />
                        {c.state === 'failed' ? 'Retry' : 'Sync'}
                      </Button>
                    ) : null}
                    {c.error ? (
                      <span className="basis-full text-[11px] [overflow-wrap:anywhere] text-red">{c.error}</span>
                    ) : null}
                    {c.state === 'failed' && c.log ? (
                      <CellLog label={`Output of ${t.name} on ${c.node}`} log={c.log} />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {newest ? <p className="text-[12px] text-tx3">{`${words('Newest on a node')}: ${newest}`}</p> : null}
          {t.source === 'tool' ? <NewestVersion name={t.name} installed={newest} /> : null}
        </Section>
        {updatable ? (
          <Section title="Updates" keyName={`tools.policy.${t.name}`}>
            <Segmented
              label={`Update policy of ${t.name}`}
              value={cfg.policy[t.name] ?? DEFAULT_POLICY}
              options={POLICIES}
              labels={{ auto: 'Auto', notify: 'Notify', manual: 'Manual' }}
              onChange={(v) => stageRecord(rows, editing, 'tools.policy', { ...cfg.policy, [t.name]: v })}
              fill
            />
            <p className="text-[12px] text-tx2">
              {words(
                'Auto: a new version is smoke-tested on one node, then installed on all. Notify: it waits for you in the Inbox. Manual: only when you update it.',
              )}
            </p>
          </Section>
        ) : nix ? (
          <Section title="Updates">
            <p className="text-[12px] text-tx2">
              Moves with the nixpkgs revision (
              <Link className="text-blue hover:underline" to="/settings/tools?view=nix">
                Advanced (Nix)
              </Link>
              ), unless pinned below.
            </p>
          </Section>
        ) : null}
        {t.source === 'tool' ? (
          <Section title="Pin" keyName={`tools.pins.${t.name}`}>
            {toolPin ? (
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <span>
                  Pinned at <b className="font-mono">{toolPin}</b>: new sessions use it.
                </span>
                <Button
                  onClick={() => {
                    const next = { ...cfg.pins };
                    delete next[t.name];
                    stageRecord(rows, editing, 'tools.pins', next);
                  }}
                >
                  Unpin
                </Button>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap gap-2">
                  <input
                    aria-label={`Pin ${t.name} to a version`}
                    value={pinText}
                    onChange={(e) => setPinText(e.target.value.trim())}
                    placeholder={`e.g. ${newest ?? '2.1.325'}`}
                    className={`${INPUT} font-mono md:w-36!`}
                  />
                  <Button
                    disabled={!VERSION.test(pinText || newest || '')}
                    onClick={() => {
                      stageRecord(rows, editing, 'tools.pins', { ...cfg.pins, [t.name]: pinText || newest });
                      setPinText('');
                    }}
                  >
                    <Pin size={13} aria-hidden="true" />
                    {pinText ? 'Pin' : newest ? `Pin current (${newest})` : 'Pin'}
                  </Button>
                </div>
                <p className="text-[12px] text-tx3">Not pinned: new sessions get the newest installed version.</p>
              </>
            )}
          </Section>
        ) : nix ? (
          <Section title="Pin" keyName={`tools.pins.${t.package}`}>
            {nixPin ? (
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <span>
                  Pinned at nixpkgs <b className="font-mono">{shortRev(nixPin)}</b>: it stays when the revision moves.
                </span>
                <Button disabled={pinNix.isPending} onClick={() => pinNix.mutate(null)}>
                  Unpin
                </Button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <Button
                  disabled={!packages?.nixpkgs || pinNix.isPending}
                  onClick={() => packages && pinNix.mutate(packages.nixpkgs)}
                >
                  <Pin size={13} aria-hidden="true" />
                  Pin at current revision
                </Button>
                <span className="text-tx3">Not pinned: it follows the cluster's nixpkgs revision.</span>
              </div>
            )}
          </Section>
        ) : null}
        <Section title="Used by">
          <p className="text-[12px] text-tx2">
            {wanted
              ? words("On every node, so every project's runs have it.")
              : usedBy.length
                ? 'On demand; these project lists add it:'
                : 'On demand; no project list adds it.'}
          </p>
          {usedBy.length ? (
            <ul className="flex flex-col gap-1">
              {usedBy.map((l) => (
                <li key={l.project.id} className="flex min-w-0 items-center gap-2 text-[12px]">
                  <span className="min-w-0 flex-1 truncate" title={l.project.name}>
                    <EntityLink to={{ kind: 'project', slug: l.project.slug }}>{l.project.name}</EntityLink>
                  </span>
                  <Link
                    className="shrink-0 text-blue hover:underline"
                    to={`/projects/${encodeURIComponent(l.project.slug)}/settings?section=tools`}
                  >
                    Open →
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </Section>
        {t.custom ? (
          <Section title="Own tool">
            <div className="flex flex-wrap gap-2">
              <ExpertOnly>
                <Button onClick={() => setChanging(true)}>
                  <Pencil size={13} aria-hidden="true" />
                  Edit…
                </Button>
              </ExpertOnly>
              <Button
                kind="danger"
                onClick={() => {
                  remove.reset();
                  setRemoving(true);
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
                Remove from catalog…
              </Button>
            </div>
          </Section>
        ) : null}
        {error ? <ErrorLine className="px-4 py-2 text-[12px]">{errorMessage(error)}</ErrorLine> : null}
      </div>
      <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-bd px-4 py-2.5 text-[12px] text-tx3">
        Changes join the page's Save bar
        <Button onClick={onClose}>Close</Button>
      </footer>
      {removing ? (
        <RemoveCustomTool
          tool={t}
          cells={cells}
          lists={lists}
          projectsRead={!!projects.data}
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setRemoving(false)}
          onRemove={() => remove.mutate()}
        />
      ) : null}
      {changing ? (
        <CustomToolDialog
          tools={tools}
          tool={t}
          onClose={() => setChanging(false)}
          onSaved={() => setChanging(false)}
        />
      ) : null}
    </DrawerFrame>
  );
}

/** "Newest version 2.1.330 · checked 2 h ago · Check now" (VM-1268): the registry's answer, not what nodes have. */
function NewestVersion({ name, installed }: { name: string; installed: string | undefined }) {
  const qc = useQueryClient();
  const key = ['tools', 'latest', name] as const;
  const latest = useQuery({
    queryKey: key,
    queryFn: () => api.ops.getToolLatest({ params: { name } }) as Promise<ToolLatest>,
    retry: false,
  });
  const check = useMutation({
    mutationFn: () => api.ops.checkToolLatest({ params: { name } }) as Promise<ToolLatest>,
    onSuccess: (r) => qc.setQueryData(key, r),
  });
  const l = latest.data;
  const behind = !!(l?.latest && installed && cmpVersion(installed, l.latest) < 0);
  return (
    <div className="flex flex-col gap-1" data-testid="tool-newest">
      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-tx3">
        {latest.isPending ? (
          <span>Newest version: checking…</span>
        ) : l?.latest ? (
          <>
            <span>
              Newest version <span className="font-mono text-tx">{l.latest}</span>
            </span>
            {behind ? <Pill tone="yellow">update</Pill> : null}
            <span aria-hidden="true">·</span>
            <span title={l.checked_at ?? undefined}>{`checked ${ago(l.checked_at)}`}</span>
          </>
        ) : (
          <span>Newest version: not checked yet</span>
        )}
        <span aria-hidden="true">·</span>
        <button
          type="button"
          className="text-blue hover:underline disabled:cursor-wait disabled:opacity-60 max-md:py-2"
          disabled={check.isPending}
          onClick={() => check.mutate()}
        >
          {check.isPending ? 'Checking…' : 'Check now'}
        </button>
      </p>
      {(check.error ?? latest.error) ? (
        <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">
          {errorMessage(check.error ?? latest.error)}
        </ErrorLine>
      ) : l?.error ? (
        <p className="text-[12px] [overflow-wrap:anywhere] text-red">{`The last check failed: ${l.error}`}</p>
      ) : null}
    </div>
  );
}

/** Semver-ish compare for "newest" (numbers numerically, the rest as text). */
function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/);
  const pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '';
    const y = pb[i] ?? '';
    const d = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y);
    if (d) return d;
  }
  return 0;
}
