import type { NodeNixProfile, NodeNixProfiles, NodeTools, PackagesOverview } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  catalogEntryOf,
  collapseGroup,
  filterCounts,
  heldFrom,
  installLabel,
  nodeCells,
  profileCell,
  profileOf,
  profileState,
  toolsView,
  unlistedTools,
  versionSummary,
  type CatalogTool,
} from './model.js';

const nodes = [
  { id: 'N1', name: 'pi5' },
  { id: 'N2', name: 'pi4' },
  { id: 'N3', name: 'nuc' },
];
const tool = (o: Partial<CatalogTool>): CatalogTool =>
  ({
    name: 'x',
    category: 'search',
    description: '',
    source: 'tool',
    package: 'x',
    size_mb: 1,
    licence: 'MIT',
    recommended: false,
    smoke: null,
    login: false,
    unavailable: [],
    custom: false,
    preinstall: false,
    cache_env: [],
    ...o,
  }) as CatalogTool;
const nt = (id: string, tools: NodeTools['tools']): NodeTools => ({ node_id: id, node_name: id, tools });
const pkgNode = (o: Partial<PackagesOverview['nodes'][number]>): PackagesOverview['nodes'][number] => ({
  node_id: 'N1',
  node_name: 'pi5',
  state: 'ok',
  bootstrapped: true,
  installed: [],
  missing: [],
  error: null,
  ...o,
});
const overview = (list: PackagesOverview['nodes']): PackagesOverview => ({
  scope: 'shared',
  project_id: null,
  nixpkgs: 'a'.repeat(40),
  channel: 'nixos-26.05',
  pins: {},
  agent_policy: 'catalog',
  wanted: [],
  nodes: list,
});

describe('tools model (VM-875)', () => {
  it('tool entries: node tool dir versions, unreachable unknown, excluded struck, wanted = installing', () => {
    const tools = new Map<string, NodeTools | null>([
      ['N1', nt('N1', [{ name: 'claude', package: 'c', current: '2.1.3', versions: ['2.1.2', '2.1.3'] }])],
      ['N2', null],
    ]);
    const cells = nodeCells(tool({ name: 'claude' }), nodes, tools, undefined, {}, true);
    expect(cells.map((c) => c.state)).toEqual(['installed', 'unknown', 'unknown']);
    expect(cells[0]!.versions).toEqual(['2.1.2', '2.1.3']);
    tools.set('N3', nt('N3', []));
    expect(
      nodeCells(tool({ name: 'claude' }), nodes, tools, undefined, { pi4: ['claude'] }, true).map((c) => c.state),
    ).toEqual(['installed', 'excluded', 'installing']);
    expect(nodeCells(tool({ name: 'claude' }), nodes, tools, undefined, {}, false)[2]!.state).toBe('missing');
  });

  it('a tool or MCP server whose install failed is failed with the reason, not installing (VM-2709)', () => {
    const failures = [
      { name: 'claude', error: 'no Docker', at: null },
      { name: 'mcp-gitea', error: 'checksum mismatch', at: null },
    ];
    const tools = new Map([['N1', { ...nt('N1', []), failures }]]);
    const on = [nodes[0]!];
    const claude = nodeCells(tool({ name: 'claude' }), on, tools, undefined, {}, true);
    expect(claude).toMatchObject([{ state: 'failed', error: 'no Docker' }]);
    expect(versionSummary(claude, true, 'tool')).toEqual({ text: 'failed on pi5', tone: 'red' });
    const mcp = tool({ name: 'mcp-gitea', source: 'mcp', package: 'gitea' });
    expect(nodeCells(mcp, on, tools, undefined, {}, true)[0]!.state).toBe('failed');
    // Another tool is still on its way; one off the list is just not there; one there by now is installed.
    expect(nodeCells(tool({ name: 'codex' }), on, tools, undefined, {}, true)[0]!.state).toBe('installing');
    expect(nodeCells(tool({ name: 'claude' }), on, tools, undefined, {}, false)[0]!.state).toBe('missing');
    const there = nt('N1', [{ name: 'claude', package: null, current: '2.1.3', versions: ['2.1.3'] }]);
    const later = new Map([['N1', { ...there, failures }]]);
    expect(nodeCells(tool({ name: 'claude' }), on, later, undefined, {}, true)[0]!.state).toBe('installed');
  });

  it('nix entries: the shared profile per node, failures with the error, offline unknown', () => {
    const o = overview([
      pkgNode({ installed: [{ attr: 'ripgrep', version: '14.1', revision: null }] }),
      pkgNode({ node_id: 'N2', node_name: 'pi4', state: 'pending', missing: ['ripgrep'], error: 'build failed' }),
      pkgNode({ node_id: 'N3', node_name: 'nuc', state: 'offline' }),
    ]);
    const cells = nodeCells(
      tool({ name: 'ripgrep', source: 'nix', package: 'ripgrep' }),
      nodes,
      new Map(),
      o,
      {},
      true,
    );
    expect(cells.map((c) => c.state)).toEqual(['installed', 'failed', 'unknown']);
    expect(cells[1]!.error).toBe('build failed');
    expect(versionSummary(cells, true, 'nix')).toEqual({ text: 'failed on pi4', tone: 'red' });
    // Another wanted package the node lacks is installing there, not failed by fd's error.
    const other = nodeCells(tool({ name: 'jq', source: 'nix', package: 'jq' }), nodes, new Map(), o, {}, true);
    expect(other.map((c) => c.state)).toEqual(['installing', 'installing', 'unknown']);
  });

  it('summary: one version, mixed versions, installing, not installed, run image', () => {
    const c = (state: 'installed' | 'installing' | 'missing', version: string | null = null) => ({
      node_id: Math.random().toString(),
      node: 'n',
      state,
      version,
      versions: [],
      error: null,
    });
    expect(versionSummary([c('installed', '1.0'), c('installed', '1.0')], true, 'tool')).toEqual({
      text: '1.0',
      tone: null,
    });
    expect(versionSummary([c('installed', '1.0'), c('installed', '1.1')], true, 'tool').text).toBe('2 versions');
    expect(versionSummary([c('installed', '1.0'), c('installing')], true, 'tool').text).toBe('1.0 + installing');
    expect(versionSummary([c('missing')], false, 'tool').text).toBe('');
    expect(versionSummary([], true, 'image').text).toBe('in the run image');
  });

  it('filter counts and catalog lookups', () => {
    const tools = [
      tool({ name: 'claude', recommended: true }),
      tool({ name: 'rg', source: 'nix', package: 'ripgrep' }),
      tool({ name: 'im', source: 'nix', package: 'imagemagick', custom: true }),
    ];
    const counts = filterCounts(tools, { source: 'any', text: '', preinstall: ['claude'], failed: new Set(['rg']) });
    expect(counts).toEqual({ all: 3, every: 1, recommended: 1, updates: 0, problems: 1, custom: 1 });
    const updates = new Set(['claude']);
    expect(filterCounts(tools, { source: 'any', text: '', preinstall: [], failed: new Set(), updates }).updates).toBe(
      1,
    );
    expect(filterCounts(tools, { source: 'nix', text: 'magick', preinstall: [], failed: new Set() }).all).toBe(1);
    expect(catalogEntryOf('nix:ripgrep', tools)?.name).toBe('rg');
    expect(catalogEntryOf('nix:gdb', tools)).toBeUndefined();
    expect(toolsView('nix')).toBe('nix');
    expect(toolsView('packages')).toBe('tools');
  });

  it('held updates: the versions they replace and the install button (VM-1266)', () => {
    const node = (node_name: string, current: string) => ({ node_id: node_name, node_name, current });
    expect(heldFrom({ nodes: [node('a', '0.141.0'), node('b', '0.141.0')] })).toBe('0.141.0');
    expect(heldFrom({ nodes: [node('a', '0.141.0'), node('b', '0.99.0')] })).toBe('0.99.0, 0.141.0');
    expect(installLabel({ nodes: [node('pi', '1.0.0')] })).toBe('Install on pi');
    expect(installLabel({ nodes: [node('pi', '1.0.0'), node('deck', '1.0.0')] })).toBe('Install on 2 nodes');
  });
});

describe('node profiles (VM-1267)', () => {
  const node = { id: 'N1', name: 'pi' };
  const profile = (over: Partial<NodeNixProfile> = {}): NodeNixProfile => ({
    scope: 'project',
    project_id: 'P1',
    project_name: 'Shop',
    project_slug: 'shop',
    generation: 12,
    state: 'failed',
    wanted: ['gdb', 'protobuf', 'crane'],
    installed: [{ attr: 'gdb', version: '16.3', revision: null }],
    missing: ['protobuf', 'crane'],
    failed: [{ attr: 'protobuf', error: 'hash mismatch', log: 'hash mismatch\n  got: x', at: 'now' }],
    ...over,
  });

  it('a project entry reads its version, failure (with log) or install state from its profile', () => {
    const p = profile();
    expect(profileCell('gdb', p, node, false)).toMatchObject({ state: 'installed', version: '16.3' });
    expect(profileCell('protobuf', p, node, false)).toMatchObject({
      state: 'failed',
      error: 'hash mismatch',
      log: 'hash mismatch\n  got: x',
    });
    expect(profileCell('crane', p, node, false)).toMatchObject({ state: 'installing' });
    expect(profileCell('jq', p, node, false)).toMatchObject({ state: 'missing' });
    expect(profileCell('jq', undefined, node, true)).toMatchObject({ state: 'installing' });
  });

  it('finds a scope and labels its state', () => {
    const shared = profile({ scope: 'shared', project_id: null, state: 'ok', missing: [], failed: [] });
    const data = { profiles: [shared, profile()] } as NodeNixProfiles;
    expect(profileOf(data, null)).toBe(shared);
    expect(profileOf(data, 'P1')?.project_name).toBe('Shop');
    expect(profileOf(data, 'P2')).toBeUndefined();
    expect(profileState(profile(), false)).toEqual({ text: '1 failed', tone: 'red' });
    const pending = profile({ state: 'pending', failed: [] });
    expect(profileState(pending, true).text).toBe('syncing 1/3');
    expect(profileState(pending, false).text).toBe('pending 1/3');
    expect(profileState(shared, false)).toEqual({ text: 'in sync', tone: 'green' });
    expect(profileState(profile({ state: 'stale' }), false).tone).toBe('yellow');
  });

  it('unlisted tools: installed in the tool dir and named by no list', () => {
    const tools = {
      node_id: 'N1',
      node_name: 'pi',
      tools: [
        { name: 'claude', package: '@anthropic-ai/claude-code', current: '2.1.3', versions: ['2.1.3'] },
        { name: 'mcp-context7', package: null, current: '1.0.0', versions: ['1.0.0'] },
        { name: 'aider', package: null, current: '0.9', versions: ['0.9'] },
        { name: 'codex', package: '@openai/codex', current: null, versions: [] },
      ],
    } as NodeTools;
    const listed = [
      { name: 'claude', source: 'tool' as const, package: '@anthropic-ai/claude-code' },
      { name: 'context7', source: 'mcp' as const, package: '@upstash/context7-mcp' },
    ];
    expect(unlistedTools(tools, listed).map((t) => t.name)).toEqual(['aider']);
    expect(unlistedTools(null, listed)).toEqual([]);
  });
});

describe('catalog group collapse (VM-1268)', () => {
  const items = ['a', 'b', 'c', 'd', 'e', 'f'];
  it('keeps the rows that matter, fills up to 3 in order and hides the rest', () => {
    expect(collapseGroup(items, () => false)).toEqual({ visible: ['a', 'b', 'c'], hidden: 3 });
    expect(collapseGroup(items, (t) => t === 'e')).toEqual({ visible: ['a', 'b', 'e'], hidden: 3 });
    expect(collapseGroup(items, (t) => 'bdef'.includes(t))).toEqual({ visible: ['b', 'd', 'e', 'f'], hidden: 2 });
  });
  it('shows everything when fewer than 2 rows would hide', () => {
    expect(collapseGroup(items.slice(0, 4), () => false)).toEqual({ visible: ['a', 'b', 'c', 'd'], hidden: 0 });
    expect(collapseGroup(items, (t) => t !== 'a')).toEqual({ visible: items, hidden: 0 });
    expect(collapseGroup([], () => false)).toEqual({ visible: [], hidden: 0 });
  });
});

describe('check of an own tool (VM-2844)', () => {
  const own = tool({ name: 'gm', source: 'nix', package: 'graphicsmagick', smoke: 'gm version', custom: true });
  const packages = (command: string) =>
    ({
      nodes: [
        pkgNode({
          installed: [{ attr: 'graphicsmagick', version: '1.3', revision: null }],
          failed_checks: [{ attr: 'graphicsmagick', command, output: 'gm: not found', at: '2026-12-25T00:00:00Z' }],
        }),
      ],
    }) as unknown as PackagesOverview;
  const cell = (command: string) => nodeCells(own, [nodes[0]!], new Map(), packages(command), {}, true)[0]!;

  it('a failed check fails the installed cell and keeps its version and output', () => {
    expect(cell('gm version')).toMatchObject({
      state: 'failed',
      version: '1.3',
      error: 'Check failed: gm version',
      log: 'gm: not found',
    });
    expect(versionSummary([cell('gm version')], true, 'nix')).toEqual({ text: 'failed on pi5', tone: 'red' });
  });

  it('a failure of the command before an edit does not count', () => {
    expect(cell('gm --old')).toMatchObject({ state: 'installed', version: '1.3', error: null });
  });
});
