// VM-3059: Settings › Tools says machine in simple mode; expert mode keeps node.
import type { QueryClient } from '@tanstack/react-query';
import type { Node } from '@vibem/shared';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { NODES_KEYS } from '../NodesPage.js';
import { RemoveCustomTool } from './CustomTool.js';
import { HeldUpdates } from './HeldUpdates.js';
import { nodeToolsKey, TOOL_CATALOG_KEY, type CatalogTool } from './model.js';
import { packagesKey } from './packages-model.js';
import { ToolsSection } from './ToolsSection.js';

const NODE = /(?<![\w<.])nodes?\b/i;
const none = () => undefined;
const tool = {
  name: 'gm',
  category: 'media',
  description: 'Image processing',
  source: 'nix',
  package: 'graphicsmagick',
  size_mb: 10,
  licence: 'MIT',
  recommended: true,
  smoke: null,
  login: false,
  unavailable: [],
  custom: true,
  preinstall: false,
  cache_env: [],
} as unknown as CatalogTool;
const machine = (status: string) => ({ id: 'N1', name: 'pi', status, last_heartbeat: null }) as unknown as Node;
/** Nothing staged, or `gm` staged for every machine. */
const editing = (preinstall?: string[]) =>
  ({
    pending: new Map(preinstall ? [['tools.preinstall', { kind: 'set', value: preinstall }]] : []),
    edit: none,
  }) as unknown as ConfigEditing;

/** Text and labels of both modes (attributes stay: titles and aria labels are words too; the links' hrefs are not). */
function texts(el: ReactElement, seed: (c: QueryClient) => void = none, location = '/settings/tools') {
  const html = renderBothModes(el, { seed, location });
  const text = (h: string) =>
    h
      .replace(/<!-- -->/g, '')
      .replace(/ (?:href|class|data-testid|id|style|value)="[^"]*"/g, '')
      .replace(/\s+/g, ' ');
  return { simple: text(html.simple), expert: text(html.expert) };
}
const seed = (nodes: Node[], preinstall: string[]) => (c: QueryClient) => {
  c.setQueryData(TOOL_CATALOG_KEY, { tools: [tool], preinstall });
  c.setQueryData(NODES_KEYS.list, nodes);
  c.setQueryData(nodeToolsKey('N1'), { tools: [] });
  c.setQueryData(packagesKey(null), { nodes: [], pins: {}, nixpkgs: 'a'.repeat(40), channel: 'nixos', packages: [] });
};
const section = (view: 'tools' | 'projects' | 'nix', preinstall?: string[]) => (
  <ToolsSection rows={[]} editing={editing(preinstall)} view={view} />
);

describe('Settings › Tools in simple mode (VM-3059)', () => {
  it('the catalog: no machine ready, nothing preinstalled', () => {
    const { simple, expert } = texts(section('tools'), seed([machine('unreachable')], []));
    for (const line of [
      'One list of tools for every machine.',
      'By machine',
      'No machine is ready: updates are checked on a machine.',
      'Nothing is on every machine yet',
      'Version on machines',
      'not on that machine',
    ])
      expect(simple).toContain(line);
    expect(simple).not.toMatch(NODE);
    for (const line of ['One list of tools for every node.', 'By node', 'Version on nodes', 'not on that node'])
      expect(expert).toContain(line);
    expect(expert).not.toMatch(/\bmachines?\b/i);
  });

  it('the drawer of a tool', () => {
    const at = '/settings/tools?tool=gm';
    const { simple, expert } = texts(section('tools', ['gm']), seed([machine('ready')], ['gm']), at);
    expect(simple).toContain('Every machine: in the every-machine Nix profile of each machine.');
    expect(simple).toContain('Untick a machine to skip it there.');
    expect(simple).not.toMatch(NODE);
    expect(expert).toContain('Every node: in the every-node Nix profile of each node.');
    expect(expert).toContain('tools.exclude.&lt;node&gt;');
    const empty = texts(section('tools'), seed([], []), at);
    expect(empty.simple).toContain('No machine has joined yet.');
    expect(empty.expert).toContain('No node has joined yet.');
  });

  it('Projects and Advanced (Nix)', () => {
    const projects = texts(section('projects'));
    expect(projects.simple).toContain('on top of the every-machine list');
    expect(projects.simple).not.toMatch(NODE);
    expect(projects.expert).toContain('on top of the every-node list');
    const nix = texts(section('nix'), seed([], []));
    expect(nix.simple).toContain('Store and sync per machine');
    expect(nix.simple).toContain('No machine has joined yet.');
    expect(nix.simple).not.toMatch(NODE);
    expect(nix.expert).toContain('Store and sync per node');
  });

  it('held updates and removing an own tool', () => {
    const target = (n: string) => ({ node_id: n, node_name: n, current: '1.0.0' });
    const update = { tool: 'gm', latest: '1.2.0', checked_at: '2026-12-13T00:00:00.000Z' };
    const held = texts(
      <HeldUpdates
        items={[
          { ...update, nodes: [target('a'), target('b')] },
          { ...update, tool: 'jq', nodes: [target('my node')] },
        ]}
      />,
    );
    expect(held.simple).toContain('Install on 2 machines');
    expect(held.simple).toContain('Checking machine connection…');
    // A name is never reworded.
    expect(held.simple).toContain('Install on my node');
    expect(held.expert).toContain('Install on 2 nodes');
    const remove = texts(
      <RemoveCustomTool tool={tool} cells={[]} lists={[]} projectsRead onClose={none} onRemove={none} />,
    );
    expect(remove.simple).toContain('leaves the catalog and the every-machine list.');
    expect(remove.simple).not.toMatch(NODE);
    expect(remove.expert).toContain('On no node for every project.');
  });
});
