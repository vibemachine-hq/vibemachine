/**
 * Tools section (VM-875, design VM-877): pure helpers — the catalog grouped by category, the per-node state of one
 * catalog entry (`NodeVersions`: node tools for `tool`/`mcp` entries, the shared Nix profile for `nix` entries), its
 * one-line summary, the catalog filters with their counts and the sub-tab URLs.
 */
import type {
  HeldToolUpdates,
  NodeNixProfile,
  NodeNixProfiles,
  NodeTools,
  PackagesOverview,
  ToolCatalog,
} from '@vibem/shared';
import type { Tone } from '../../ui/kit.js';

export type CatalogTool = ToolCatalog['tools'][number];

export const TOOL_CATALOG_KEY = ['tools', 'catalog'] as const;
export const nodeToolsKey = (id: string) => ['tools', 'node', id] as const;
/** `GET /nodes/:id/packages` (VM-1267); under `packages` so the tools refresh invalidates it. */
export const nodeProfilesKey = (id: string) => ['packages', 'node', id] as const;
export const toolListKey = (projectId: string | null) => ['tools', 'list', projectId ?? 'global'] as const;

/** The sub-tabs of Settings › Tools (`?view=`). */
export const TOOLS_VIEWS = ['tools', 'projects', 'nix'] as const;
export type ToolsView = (typeof TOOLS_VIEWS)[number];
export const TOOLS_VIEW_LABEL: Record<ToolsView, string> = {
  tools: 'Tools',
  projects: 'Projects',
  nix: 'Advanced (Nix)',
};
export const toolsView = (v: string | null): ToolsView =>
  (TOOLS_VIEWS as readonly string[]).includes(v ?? '') ? (v as ToolsView) : 'tools';

/** Group headers of the catalog, in this order (as the setup wizard groups it); others after them. */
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

/** The categories an own tool can go into: the ones of `tools` too, never those of agents and MCP servers (VM-2844). */
export function ownCategories(tools: readonly Pick<CatalogTool, 'category'>[]): string[] {
  const known = CATEGORIES.map(([k]) => k).filter((k) => k !== 'agent' && k !== 'mcp');
  const others = tools.map((t) => t.category).filter((c) => !CATEGORIES.some(([k]) => k === c));
  return [...known, ...[...new Set(others)].sort()];
}

export const categoryLabel = (c: string) =>
  CATEGORIES.find(([k]) => k === c)?.[1] ?? c.charAt(0).toUpperCase() + c.slice(1);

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
    .map(([c, items]) => [categoryLabel(c), items]);
}

/** Rows a catalog group shows before 'Show n more in <category>' (design VM-877 01, VM-1268). */
export const GROUP_ROWS = 3;

/**
 * A catalog group collapsed (VM-1268): rows that matter (`keep`: on every node, failed, pinned, open, staged…) always
 * show, the others in order until {@link GROUP_ROWS} rows show; the rest is hidden. Fewer than 2 hidden rows are not
 * worth a 'Show more' line: then everything shows.
 */
export function collapseGroup<T>(
  items: readonly T[],
  keep: (t: T) => boolean,
  rows = GROUP_ROWS,
): { visible: T[]; hidden: number } {
  const kept = items.filter(keep).length;
  let room = Math.max(0, rows - kept);
  const visible = items.filter((t) => keep(t) || (room > 0 && room-- > 0));
  const hidden = items.length - visible.length;
  return hidden < 2 ? { visible: [...items], hidden: 0 } : { visible, hidden };
}

/** `1.3 GB` / `420 MB`. */
export function sizeLabel(mb: number): string {
  if (mb <= 0) return '–';
  return mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** One node's state of one catalog entry (a `NodeStatusDots` dot). */
export type CellState = 'installed' | 'installing' | 'failed' | 'missing' | 'excluded' | 'unknown';
export interface NodeCell {
  node_id: string;
  node: string;
  state: CellState;
  version: string | null;
  /** Older versions kept for rollback (tool entries). */
  versions: string[];
  error: string | null;
  /** The output of the failure (a failed Nix entry with a node profile, VM-1267; a failed check, VM-2844). */
  log?: string | null;
}

export interface NodeRef {
  id: string;
  name: string;
}

/**
 * An installed cell whose node ran the entry's check and it failed (VM-2844): failed, with the version it has and the
 * check's output. A failure of another command (the check was edited since) does not count.
 */
export function withCheck(
  cell: NodeCell,
  tool: Pick<CatalogTool, 'package'> & Partial<Pick<CatalogTool, 'smoke'>>,
  packages: PackagesOverview | undefined,
): NodeCell {
  if (cell.state !== 'installed' || !tool.smoke) return cell;
  const failure = packages?.nodes
    .find((n) => n.node_id === cell.node_id)
    ?.failed_checks?.find((f) => f.attr === tool.package && f.command === tool.smoke);
  if (!failure) return cell;
  return { ...cell, state: 'failed', error: `Check failed: ${failure.command}`, log: failure.output || 'No output.' };
}

/**
 * The state of `tool` on every node: `tool`/`mcp` entries from the node's tool dir (`GET /nodes/:id/tools`; `null` =
 * unreachable or failed), `nix` entries from the shared Nix profile (`GET /packages`). `wanted` = on the every-node
 * list: a node that lacks it is installing (or failed), not just "not on that node".
 */
export function nodeCells(
  tool: Pick<CatalogTool, 'name' | 'source' | 'package'> & Partial<Pick<CatalogTool, 'smoke'>>,
  nodes: readonly NodeRef[],
  nodeTools: ReadonlyMap<string, NodeTools | null>,
  packages: PackagesOverview | undefined,
  exclude: Readonly<Record<string, readonly string[]>>,
  wanted: boolean,
): NodeCell[] {
  return nodes.map((n) => {
    const base = { node_id: n.id, node: n.name, version: null, versions: [], error: null };
    if (exclude[n.name]?.includes(tool.name)) return { ...base, state: 'excluded' };
    if (tool.source === 'image') return { ...base, state: 'installed' };
    if (tool.source === 'nix') {
      const p = packages?.nodes.find((x) => x.node_id === n.id);
      if (!p || p.state === 'offline' || p.state === 'outdated') return { ...base, state: 'unknown' };
      const hit = p.installed.find((i) => i.attr === tool.package);
      if (hit) return withCheck({ ...base, state: 'installed', version: hit.version }, tool, packages);
      // The node's error belongs to the packages it misses, not to everything it has not installed yet.
      if (p.missing.includes(tool.package))
        return p.error ? { ...base, state: 'failed', error: p.error } : { ...base, state: 'installing' };
      return { ...base, state: wanted ? 'installing' : 'missing' };
    }
    if (!nodeTools.has(n.id)) return { ...base, state: 'unknown' };
    const t = nodeTools.get(n.id);
    if (!t) return { ...base, state: 'unknown' };
    const names = tool.source === 'mcp' ? [tool.name, `mcp-${tool.name}`, tool.package] : [tool.name];
    const hit = t.tools.find((x) => names.includes(x.name));
    if (hit?.current) return { ...base, state: 'installed', version: hit.current, versions: hit.versions };
    // The node's last install pass failed on it (VM-2709): nothing is installing it until the next pass.
    const failure = wanted ? t.failures?.find((f) => f.name === tool.name) : undefined;
    if (failure) return { ...base, state: 'failed', error: failure.error };
    return { ...base, state: wanted ? 'installing' : 'missing' };
  });
}

export interface VersionSummary {
  text: string;
  /** null = normal text. */
  tone: Tone | null;
}

/** `2.1.325` · `2 versions` (yellow) · `failed on pi4` (red) · `—`; empty for a tool that is not installed and need not be. */
export function versionSummary(cells: readonly NodeCell[], wanted: boolean, source: string): VersionSummary {
  const failed = cells.find((c) => c.state === 'failed');
  if (failed) return { text: `failed on ${failed.node}`, tone: 'red' };
  if (source === 'image') return { text: 'in the run image', tone: 'tx3' };
  const versions = [...new Set(cells.flatMap((c) => (c.state === 'installed' && c.version ? [c.version] : [])))];
  if (versions.length > 1) return { text: `${versions.length} versions`, tone: 'yellow' };
  const installing = cells.some((c) => c.state === 'installing');
  if (versions.length === 1) return { text: installing ? `${versions[0]} + installing` : versions[0]!, tone: null };
  if (installing) return { text: 'installing', tone: 'blue' };
  if (!wanted) return { text: '', tone: null };
  return { text: '—', tone: 'tx3' };
}

/** Dot colours of `NodeStatusDots`. */
export const CELL_LABEL: Record<CellState, string> = {
  installed: 'installed',
  installing: 'installing',
  failed: 'failed',
  missing: 'not on that node',
  excluded: 'excluded',
  unknown: 'unknown (unreachable)',
};

export type CatalogFilter = 'all' | 'every' | 'recommended' | 'updates' | 'problems' | 'custom';
export const CATALOG_FILTERS: { key: CatalogFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'every', label: 'On every node' },
  { key: 'recommended', label: '★ Recommended' },
  { key: 'updates', label: 'Updates' },
  { key: 'problems', label: 'Problems' },
  { key: 'custom', label: 'Custom' },
];
export const SOURCES = ['tool', 'nix', 'mcp', 'image'] as const;

export interface FilterInput {
  filter: CatalogFilter;
  source: string;
  text: string;
  preinstall: readonly string[];
  failed: ReadonlySet<string>;
  /** Tools with a held update (`GET /updates/tools`, VM-1266). */
  updates?: ReadonlySet<string>;
}

export function matchesFilter(t: CatalogTool, f: CatalogFilter, input: Omit<FilterInput, 'filter'>): boolean {
  if (input.source !== 'any' && t.source !== input.source) return false;
  const q = input.text.trim().toLowerCase();
  if (q && !`${t.name} ${t.package} ${t.description}`.toLowerCase().includes(q)) return false;
  switch (f) {
    case 'every':
      return input.preinstall.includes(t.name);
    case 'recommended':
      return t.recommended;
    case 'updates':
      return !!input.updates?.has(t.name);
    case 'problems':
      return input.failed.has(t.name);
    case 'custom':
      return t.custom;
    default:
      return true;
  }
}

/** Every filter chip's count under the current source and text. */
export function filterCounts(tools: readonly CatalogTool[], input: Omit<FilterInput, 'filter'>) {
  return Object.fromEntries(
    CATALOG_FILTERS.map((f) => [f.key, tools.filter((t) => matchesFilter(t, f.key, input)).length]),
  ) as Record<CatalogFilter, number>;
}

export const HELD_UPDATES_KEY = ['tools', 'held-updates'] as const;
export type HeldUpdate = HeldToolUpdates['items'][number];

/**
 * The "from" side of a held update (VM-1266): `0.141.0` when every node has the same version, else the distinct
 * versions oldest first (`0.140.0, 0.141.0`).
 */
export function heldFrom(u: Pick<HeldUpdate, 'nodes'>): string {
  const versions = [...new Set(u.nodes.map((n) => n.current))];
  return versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(', ');
}

/** `Install on 3 nodes` / `Install on pi`. */
export function installLabel(u: Pick<HeldUpdate, 'nodes'>): string {
  return u.nodes.length === 1 ? `Install on ${u.nodes[0]!.node_name}` : `Install on ${u.nodes.length} nodes`;
}

/** Human labels of `tools.agent_policy` (design VM-877: `catalog` reads Allowlist). */
export const AGENT_POLICY_LABEL: Record<string, string> = { catalog: 'Allowlist', ask: 'Ask', allow: 'Allow' };
export const AGENT_POLICY_HINT =
  'Allowlist: packages on the agent allowlist (Advanced (Nix)) are added at once, anything else asks you in the Inbox. Ask: every request asks. Allow: every request is added.';

/** The catalog entry a tool-list entry names (`nix:<attr>` or a custom/seed entry with that attribute), if any. */
export function catalogEntryOf(entry: string, tools: readonly CatalogTool[]): CatalogTool | undefined {
  if (!entry.startsWith('nix:')) return tools.find((t) => t.name === entry);
  const attr = entry.slice(4);
  return tools.find((t) => t.source === 'nix' && t.package === attr);
}

/** Old links: `/settings?section=packages` opens Tools › Advanced (Nix) (design VM-877). */
export const LEGACY_PACKAGES_VIEW: ToolsView = 'nix';

/**
 * The cell of a Nix attribute in one profile of a node (VM-1267, `GET /nodes/:id/packages`): its version when the
 * profile holds it, failed with the last converge's error and log, installing while the list wants it, else not there.
 */
export function profileCell(
  attr: string,
  profile: NodeNixProfile | undefined,
  node: NodeRef,
  wanted: boolean,
): NodeCell {
  const base = { node_id: node.id, node: node.name, version: null, versions: [], error: null };
  const hit = profile?.installed.find((i) => i.attr === attr);
  if (hit) return { ...base, state: 'installed', version: hit.version };
  const failed = profile?.failed.find((f) => f.attr === attr);
  if (failed) return { ...base, state: 'failed', error: failed.error, log: failed.log };
  if (profile?.missing.includes(attr) || wanted) return { ...base, state: 'installing' };
  return { ...base, state: 'missing' };
}

/** A node's profile of a scope: the shared one (`null`) or a project's. */
export function profileOf(data: NodeNixProfiles | undefined, projectId: string | null): NodeNixProfile | undefined {
  return data?.profiles.find((p) => (projectId ? p.project_id === projectId : p.scope === 'shared'));
}

/** `in sync` · `syncing 2/3` · `pending 2/3` · `1 failed` · `stale` and its tone (Node › Tools, VM-1267). */
export function profileState(p: NodeNixProfile, syncing: boolean): { text: string; tone: Tone } {
  const have = p.wanted.length - p.missing.length;
  if (p.state === 'failed') {
    const n = p.failed.filter((f) => p.missing.includes(f.attr)).length;
    return { text: `${n} failed`, tone: 'red' };
  }
  if (p.state === 'pending')
    return { text: `${syncing ? 'syncing' : 'pending'} ${have}/${p.wanted.length}`, tone: 'blue' };
  if (p.state === 'stale') return { text: 'not wanted any more', tone: 'yellow' };
  return { text: 'in sync', tone: 'green' };
}

/**
 * Tools in the node's tool dir that no list names (VM-1267): installed (a current version) and not one of `listed`
 * (catalog names; an MCP entry also matches `mcp-<name>` and its package).
 */
export function unlistedTools(
  tools: NodeTools | null | undefined,
  listed: readonly Pick<CatalogTool, 'name' | 'source' | 'package'>[],
): NodeTools['tools'] {
  const names = new Set(listed.flatMap((t) => (t.source === 'mcp' ? [t.name, `mcp-${t.name}`, t.package] : [t.name])));
  return (tools?.tools ?? []).filter((t) => t.current !== null && !names.has(t.name));
}
