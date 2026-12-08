import type { NodeTools, PackagesOverview } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  catalogEntryOf,
  filterCounts,
  heldFrom,
  installLabel,
  nodeCells,
  toolsView,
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

  it('summary: one version, mixed versions, installing, on demand, run image', () => {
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
    expect(versionSummary([c('missing')], false, 'tool').text).toBe('on demand');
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
