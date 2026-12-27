// VM-3050: around adding a machine, simple mode says machine on every page; expert mode keeps node.
import type { QueryClient } from '@tanstack/react-query';
import type { DoctorAction, Project } from '@vibem/shared';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { renderBothModes } from '../ui/renderModes.js';
import { ContainersPanel } from './containers/ContainersPanel.js';
import { idleText } from './DashboardPage.js';
import { JOIN_TOKENS_KEY, JoinTokensCard, NotJoinedHints } from './JoinTokensCard.js';
import { NodesPage } from './NodesPage.js';
import { NoReadyNode, NoReadyNodeLine } from './NoReadyNode.js';
import { ProjectBlockerButton, ProjectBlockerLine, projectBlocker } from './ProjectBlocker.js';
import { AddNodeDialog, JoinProgress } from './provisions/AddNodeDialog.js';
import { actionControl } from './settings/CheckAction.js';
import { NODES_KEYS } from './nodeModel.js';
import { containersKey } from './containers/NodeDockerLine.js';

/** The text a reader sees in both modes; commands and paths in code (`vibem-node`) do not count as the word node. */
function texts(el: ReactElement, seed: (c: QueryClient) => void = () => undefined, location = '/') {
  const html = renderBothModes(el, { seed, location });
  const text = (h: string) =>
    h
      .replace(/<!-- -->/g, '')
      .replace(/<(code|pre)\b.*?<\/\1>/gs, '')
      .replaceAll('docs/INSTALL-NODE.md', '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ');
  return { simple: text(html.simple), expert: text(html.expert) };
}
const NODE = /\bnodes?\b/i;
const nodes = (list: unknown[]) => (c: QueryClient) => c.setQueryData(NODES_KEYS.list, list);
const down = (id: string) => ({ id, name: `pi${id}`, status: 'unreachable', last_heartbeat: null });
const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;

describe('adding a machine in simple mode (VM-3050)', () => {
  it('Live runs card and project blocker', () => {
    expect(idleText([], [], undefined, 'simple')).toBe(
      'Nothing running: no machine has joined yet. Add a machine to run tasks on.',
    );
    const blocker = projectBlocker(1, [], [], 'simple')!;
    expect(blocker.reason).toBe('no machine has joined yet — runs need one.');
    for (const el of [
      <ProjectBlockerLine project={project} blocker={blocker} />,
      <ProjectBlockerButton project={project} blocker={blocker} />,
    ]) {
      const { simple, expert } = texts(el);
      expect(simple).toContain('Add machine');
      expect(simple).not.toMatch(NODE);
      expect(expert).toContain('Add node');
    }
  });

  it('no ready machine: the line of the caller and its action', () => {
    const el = <NoReadyNode>{"No node is ready: files come from a node's copy of the repo."}</NoReadyNode>;
    const none = texts(el, nodes([]));
    expect(none.simple).toMatch(/No machine is ready: files come from a machine.*s copy of the repo\. Add machine/);
    expect(none.expert).toMatch(/No node is ready: files come from a node.*s copy of the repo\. Add node/);
    expect(texts(el, nodes([down('1')])).simple).toContain('Open machine');
    const line = <NoReadyNodeLine>No node is ready to run the login.</NoReadyNodeLine>;
    expect(texts(line, nodes([down('1'), down('2')]))).toEqual({
      simple: expect.stringContaining('No machine is ready to run the login. Open machines'),
      expert: expect.stringContaining('No node is ready to run the login. Open nodes'),
    });
  });

  it('containers of a project, the self-test fix, the empty list and its join tokens', () => {
    const containers = texts(<ContainersPanel project={project} />, (c) => {
      nodes([])(c);
      c.setQueryData(containersKey({ project }), { containers: [], images: [], volumes: [] });
    });
    expect(containers.simple).toMatch(/No machine yet .* on a machine; add one to run them\. Add machine/);
    expect(containers.simple).not.toMatch(NODE);
    expect(containers.expert).toMatch(/No node yet .* on a node; add one to run them\. Add node/);

    const add = { kind: 'add_node', params: {}, text: null, command: null } as unknown as DoctorAction;
    expect(actionControl(add, 'simple').label).toBe('Add machine');
    expect(actionControl(add).label).toBe('Add node');

    const list = texts(<NodesPage />, nodes([]));
    expect(list.simple).toMatch(/No machine has joined yet .* Add machine/);
    expect(list.expert).toMatch(/No node has joined yet .* Add node/);
    const tokens = texts(<JoinTokensCard />, (c) => c.setQueryData(JOIN_TOKENS_KEY, []));
    expect(tokens.simple).toContain('Manual Add machine creates one; it is used up when its machine joins.');
    expect(tokens.expert).toContain('Manual Add node creates one; it is used up when its node joins.');
  });

  it('the text inside the dialog, with and without a signed-in account', () => {
    const signed = [{ id: 'A1', name: 'c', secret: 'S', state: 'ok', nodes: [], node_states: {} }];
    for (const accounts of [[], signed]) {
      const seed = (c: QueryClient) => c.setQueryData(['accounts', 'list'], accounts);
      expect(texts(<AddNodeDialog onClose={() => undefined} />, seed).simple).not.toMatch(NODE);
    }
    const auto = texts(<AddNodeDialog onClose={() => undefined} />);
    expect(auto.simple).toContain('sets it up and joins it to VibeMachine.');
    expect(auto.expert).toContain('sets it up and joins it as a node.');
    const token = { created_at: new Date().toISOString(), expires_at: null };
    for (const joined of [true, false]) {
      const el = <JoinProgress created={{ token: token as never }} joined={joined} masterUrl="http://192.0.2.10" />;
      const { simple, expert } = texts(el);
      expect(simple).toMatch(/\bmachine\b/);
      expect(simple).not.toMatch(NODE);
      expect(expert).toMatch(NODE);
    }
    expect(texts(<NotJoinedHints lead="" />).simple).not.toMatch(NODE);
  });
});
