/**
 * Settings › Tools (task 376, mockup SettingsTools.dc.html; backends tasks 266/278/279/296): the tool catalog with
 * filters and the master-level preinstall switch per tool (`tools.preinstall`, staged in the page's Save bar), custom
 * nix entries, the tools installed on each node with the update policy per tool (`tools.policy`) and project pins, and
 * "Check for updates" (a `tool_update` job per ready node).
 */
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Node, NodeTools, ToolCatalog } from '@vibem/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Chip, Note, Pill, SCROLL_FADE } from '../../ui/kit.js';
import { NODES_KEYS } from '../NodesPage.js';
import { NoReadyNode } from '../NoReadyNode.js';
import { Button, Dialog, Toggle } from '../controls.js';
import { configValue, stageValue } from './GeneralSettings.js';

export const TOOL_CATALOG_KEY = ['tools', 'catalog'] as const;
export const nodeToolsKey = (id: string) => ['tools', 'node', id] as const;

const POLICIES = ['auto', 'notify', 'manual'] as const;
type Filter = 'all' | 'recommended' | 'preinstalled' | 'tool' | 'nix' | 'mcp' | 'image';
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'recommended', label: '★ Recommended' },
  { key: 'preinstalled', label: 'Preinstalled' },
  // One case style for every chip (VM-732: raw lowercase source kinds beside title-case chips).
  { key: 'tool', label: 'Tools' },
  { key: 'nix', label: 'Nix' },
  { key: 'mcp', label: 'MCP' },
  { key: 'image', label: 'Image' },
];

/** Group headers of the catalog, in this order (VM-732, as the setup wizard groups it); others after them. */
const CATEGORIES: [string, string][] = [
  ['agent', 'Coding agents'],
  ['browser', 'Browser testing'],
  ['search', 'Search'],
  ['data', 'Data'],
  ['quality', 'Code quality'],
  ['performance', 'Performance'],
  ['git', 'Git'],
  ['media', 'Media'],
  ['toolchain', 'Language toolchains'],
  ['mcp', 'MCP servers'],
  ['custom', 'Custom'],
];

/** The tools grouped by category, known categories first in their order, then the rest by name. */
export function byCategory<T extends { category: string }>(tools: readonly T[]): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const t of tools) groups.set(t.category, [...(groups.get(t.category) ?? []), t]);
  const rank = (c: string) => {
    const i = CATEGORIES.findIndex(([k]) => k === c);
    return i < 0 ? CATEGORIES.length : i;
  };
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([c, items]) => [CATEGORIES.find(([k]) => k === c)?.[1] ?? c.charAt(0).toUpperCase() + c.slice(1), items]);
}

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

/** `1.3 GB` / `420 MB`. */
export function sizeLabel(mb: number): string {
  if (mb <= 0) return '–';
  return mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

export function ToolsSettings({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const qc = useQueryClient();
  const catalog = useQuery({
    queryKey: TOOL_CATALOG_KEY,
    queryFn: () => api.ops.getToolCatalog() as Promise<ToolCatalog>,
  });
  const nodes = useQuery({
    queryKey: NODES_KEYS.list,
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
  });
  const ready = (nodes.data ?? []).filter((n) => n.status === 'ready');
  // VM-422: the disabled Check for updates says why (only once the node list is known: no flash while it loads).
  const noNode = !!nodes.data && ready.length === 0;
  const [filter, setFilter] = useState<Filter>('all');
  const [adding, setAdding] = useState(false);
  const [checked, setChecked] = useState<string | null>(null);
  const preinstall =
    (configValue(rows, editing, 'tools.preinstall') as string[] | undefined) ?? catalog.data?.preinstall ?? [];
  const check = useMutation({
    mutationFn: async () => {
      for (const n of ready) await api.ops.checkNodeTools({ params: { id: n.id } });
      return ready.length;
    },
    onSuccess: (n) => setChecked(`Update check queued on ${n} node${n === 1 ? '' : 's'} — results arrive as jobs.`),
  });
  const remove = useMutation({
    mutationFn: (name: string) => api.ops.removeCatalogEntry({ params: { name } }) as Promise<ToolCatalog>,
    onSuccess: (c) => {
      qc.setQueryData(TOOL_CATALOG_KEY, c);
      void qc.invalidateQueries({ queryKey: ['config'] });
    },
  });
  if (catalog.error) return <Note tone="red">{errorMessage(catalog.error)}</Note>;
  if (!catalog.data) return <Note>Loading…</Note>;
  const tools = catalog.data.tools;
  const on = (name: string) => preinstall.includes(name);
  const shown = tools.filter((t) =>
    filter === 'all'
      ? true
      : filter === 'recommended'
        ? t.recommended
        : filter === 'preinstalled'
          ? on(t.name)
          : t.source === filter,
  );
  const total = tools.filter((t) => on(t.name)).reduce((sum, t) => sum + t.size_mb, 0);
  const toggle = (name: string, next: boolean) =>
    stageValue(rows, editing, 'tools.preinstall', next ? [...preinstall, name] : preinstall.filter((n) => n !== name));
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader
          title="Tools"
          right={
            <span className="text-[12px] text-tx3">
              {preinstall.length
                ? `preinstall: ${preinstall.length} tool${preinstall.length === 1 ? '' : 's'} ≈ ${sizeLabel(total)} per node`
                : 'nothing preinstalled — tools install on first use'}
            </span>
          }
        />
        <div className="flex flex-wrap items-center gap-2 border-b border-bd px-4 py-2">
          {/* Phones scroll the chips; wider screens wrap them, never under the buttons (VM-356). The chips take
              their own row when the buttons leave too little room, so no chip wraps alone (VM-732). */}
          <div
            role="group"
            aria-label="Tool filters"
            className={`flex min-w-0 flex-[1_1_auto] gap-1.5 max-md:basis-full max-md:overflow-x-auto md:flex-wrap ${SCROLL_FADE}`}
          >
            {FILTERS.map((f) => (
              <Chip key={f.key} active={filter === f.key} onClick={() => setFilter(f.key)}>
                {f.label}
              </Chip>
            ))}
          </div>
          <span className="flex shrink-0 flex-wrap gap-2 md:ml-auto">
            <Button
              disabled={ready.length === 0 || check.isPending}
              title={noNode ? 'No node is ready: updates are checked on a node.' : undefined}
              onClick={() => check.mutate()}
            >
              Check for updates
            </Button>
            <Button onClick={() => setAdding(true)}>
              <Plus size={14} aria-hidden="true" />
              Custom (nix)
            </Button>
          </span>
        </div>
        {noNode ? (
          <div className="border-b border-bd px-4 py-2">
            <NoReadyNode>No node is ready: Check for updates asks each ready node for its tool versions.</NoReadyNode>
          </div>
        ) : null}
        {checked || check.error ? (
          <p className={`border-b border-bd px-4 py-2 text-[12px] ${check.error ? 'text-red' : 'text-tx2'}`}>
            {check.error ? errorMessage(check.error) : checked}
          </p>
        ) : null}
        {shown.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">No tools match this filter.</p>
        ) : (
          <ul className="divide-y divide-bd" aria-label="Tool catalog">
            {byCategory(shown).flatMap(([category, items]) => [
              <li key={`category:${category}`} className="vm-label bg-s2 px-4 py-1.5" data-testid="tool-category">
                {category}
              </li>,
              ...items.map((t) => (
                <li key={t.name} className="flex min-w-0 items-center gap-3 px-4 py-2">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-mono text-[13px] font-semibold">{t.name}</span>
                      {t.recommended ? (
                        <span className="text-[12px] text-ac" title="Recommended">
                          ★
                        </span>
                      ) : null}
                      {t.custom ? <Pill tone="blue">custom</Pill> : null}
                      {t.login ? <Pill tone="tx3">login</Pill> : null}
                    </span>
                    {/* Phones wrap it (no hover to read a cut text, VM-732). */}
                    <span className="text-[12px] text-tx3 max-md:line-clamp-3 md:truncate" title={t.description}>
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
                  <Pill tone="tx3" mono>
                    {t.source}
                  </Pill>
                  <span className="w-16 shrink-0 text-right font-mono text-[12px] text-tx2 max-md:hidden">
                    {sizeLabel(t.size_mb)}
                  </span>
                  {t.custom ? (
                    <Button kind="danger" label={`Remove ${t.name}`} onClick={() => remove.mutate(t.name)}>
                      <Trash2 size={14} aria-hidden="true" />
                    </Button>
                  ) : null}
                  {t.source === 'image' ? (
                    <span className="shrink-0 text-[11px] whitespace-nowrap text-tx3" title="Part of the run image">
                      built in
                    </span>
                  ) : (
                    <Toggle label={`Preinstall ${t.name}`} on={on(t.name)} onChange={(next) => toggle(t.name, next)} />
                  )}
                </li>
              )),
            ])}
          </ul>
        )}
        {remove.error ? <p className="px-4 py-2 text-[12px] text-red">{errorMessage(remove.error)}</p> : null}
      </Card>
      <InstalledOnNodes rows={rows} editing={editing} nodes={ready} />
      {adding ? <AddCustom onClose={() => setAdding(false)} /> : null}
    </div>
  );
}

function InstalledOnNodes({
  rows,
  editing,
  nodes,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  nodes: Node[];
}) {
  const results = useQueries({
    queries: nodes.map((n) => ({
      queryKey: nodeToolsKey(n.id),
      queryFn: () => api.ops.getNodeTools({ params: { id: n.id } }) as Promise<NodeTools>,
      retry: false,
    })),
  });
  const policy = (configValue(rows, editing, 'tools.policy') as Record<string, string> | undefined) ?? {};
  const pins = (configValue(rows, editing, 'tools.pins') as Record<string, string> | undefined) ?? {};
  const names = [...new Set(results.flatMap((r) => (r.data?.tools ?? []).map((t) => t.name)))].sort();
  return (
    <Card>
      <CardHeader title="Installed on nodes" />
      {nodes.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">No ready node.</p>
      ) : names.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">
          {results.some((r) => r.isPending) ? 'Loading…' : 'No tools installed on the ready nodes yet.'}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-[13px]" aria-label="Installed tools">
            <thead>
              <tr className="border-b border-bd text-left text-[11px] tracking-[.04em] text-tx3 uppercase">
                <th className="px-4 py-2 font-semibold">Tool</th>
                {nodes.map((n) => (
                  <th key={n.id} className="px-2 py-2 font-semibold normal-case">
                    {n.name}
                  </th>
                ))}
                <th className="px-2 py-2 font-semibold">Policy</th>
                <th className="px-4 py-2 font-semibold">Pin</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-bd">
              {names.map((name) => (
                <tr key={name}>
                  <td className="px-4 py-1.5 font-mono font-semibold">{name}</td>
                  {results.map((r, i) => {
                    const t = r.data?.tools.find((x) => x.name === name);
                    return (
                      <td key={nodes[i]!.id} className="px-2 py-1.5 font-mono text-[12px] text-tx2">
                        {r.error ? <span className="text-tx3">n/a</span> : (t?.current ?? '–')}
                      </td>
                    );
                  })}
                  <td className="px-2 py-1.5">
                    <select
                      aria-label={`Update policy of ${name}`}
                      value={policy[name] ?? 'notify'}
                      onChange={(e) => stageValue(rows, editing, 'tools.policy', { ...policy, [name]: e.target.value })}
                      className={`${field} h-8 w-[110px]`}
                    >
                      {POLICIES.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-4 py-1.5 font-mono text-[12px] text-tx3">{pins[name] ?? '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
        Running sessions keep the version they started with · current + 2 older versions kept for rollback · exclusions
        per node:{' '}
        <Link className="text-blue hover:underline" to="/settings?setting=tools.exclude">
          <span className="font-mono">tools.exclude</span> (General › Advanced)
        </Link>
        .
      </p>
    </Card>
  );
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ATTR = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/;

function AddCustom({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [attr, setAttr] = useState('');
  const [description, setDescription] = useState('');
  const add = useMutation({
    mutationFn: () =>
      api.ops.addCatalogEntry({
        body: { name, attr, description: description.trim() },
      }) as Promise<ToolCatalog>,
    onSuccess: (c) => {
      qc.setQueryData(TOOL_CATALOG_KEY, c);
      void qc.invalidateQueries({ queryKey: ['config'] });
      onClose();
    },
  });
  const valid = NAME.test(name) && ATTR.test(attr) && description.trim().length > 0;
  return (
    <Dialog
      title="Add a custom tool (nixpkgs)"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!valid || add.isPending} onClick={() => add.mutate()}>
            Add
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Catalog name</span>
          <input
            aria-label="Tool name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. hyperfine"
            className={`${field} font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">nixpkgs attribute</span>
          <input
            aria-label="nixpkgs attribute"
            value={attr}
            onChange={(e) => setAttr(e.target.value)}
            placeholder="e.g. hyperfine"
            className={`${field} font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Description</span>
          <input
            aria-label="Tool description"
            value={description}
            maxLength={300}
            onChange={(e) => setDescription(e.target.value)}
            className={field}
          />
        </label>
        {name && !NAME.test(name) ? <p className="text-[12px] text-red">Lower-case letters, digits, - and _.</p> : null}
        {add.error ? <p className="text-[12px] text-red">{errorMessage(add.error)}</p> : null}
      </div>
    </Dialog>
  );
}
