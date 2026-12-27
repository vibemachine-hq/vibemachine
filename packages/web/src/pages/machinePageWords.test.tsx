// VM-3055: simple mode calls the Nodes page Machines, and its pages, self-test fixes and terminals say machine.
import type { QueryClient } from '@tanstack/react-query';
import type { DoctorAction, Node } from '@vibem/shared';
import type { ReactElement } from 'react';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import { jumpTargets, rankJumps } from '../shell/CommandPalette.js';
import { titleOf } from '../shell/nav.js';
import { renderBothModes } from '../ui/renderModes.js';
import { LoadError, RefreshError } from '../ui/kit.js';
import { PROJECTS_KEY } from '../ui/projects.js';
import { plainErrorText, useNodeText } from '../ui/simple.js';
import { RUNS_OVERVIEW_KEY } from '../ui/slots.js';
import { ME_KEY } from '../auth/AuthGate.js';
import { FirstRunChecklist } from './FirstRunChecklist.js';
import { refusalText } from './nodeConsole.js';
import { FreeDiskView } from './NodeFreeDisk.js';
import { DeleteLoginsView } from './NodeLoginsDialog.js';
import { NodeUpdateCard, UpdateDialog } from './NodeUpdateCard.js';
import { NodeDeployTargetsCard } from './NodeDeployTargetsCard.js';
import { NodesPage } from './NodesPage.js';
import { actionControl, CheckActionDialog } from './settings/CheckAction.js';
import { ContainersPanel } from './containers/ContainersPanel.js';
import { DiagnosticsSettings } from './settings/DiagnosticsSettings.js';
import { NODES_KEYS, MainProblem } from './nodeModel.js';
import { containersKey } from './containers/NodeDockerLine.js';

const NODE = /\bnodes?\b/i;
function texts(el: ReactElement, seed: (c: QueryClient) => void = () => undefined, location = '/') {
  const html = renderBothModes(el, { seed, location });
  const text = (h: string) =>
    h
      .replace(/<!-- -->/g, '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ');
  return { simple: text(html.simple), expert: text(html.expert) };
}
const page = (
  <Routes>
    <Route path="/nodes/*" element={<NodesPage />} />
  </Routes>
);

describe('the Machines page in simple mode (VM-3055)', () => {
  it('is titled Machines; the palette finds it by both names', () => {
    expect([titleOf('/nodes/N1', 'simple'), titleOf('/nodes/N1')]).toEqual(['Machines', 'Nodes']);
    const labels = (q: string, mode: 'simple' | 'expert') =>
      rankJumps(jumpTargets([], mode), q).map((t) => `${t.label} ${t.href}`);
    expect(labels('machines', 'simple')).toEqual(['Machines /nodes']);
    expect(labels('nodes', 'simple')).toEqual(['Machines /nodes']);
    expect(labels('nodes', 'expert')).toEqual(['Nodes /nodes']);
  });

  it('a machine that is not there', () => {
    const seed = (c: QueryClient) => {
      c.setDefaultOptions({ queries: { retryOnMount: false } });
      const gone = c.getQueryCache().build(c, { queryKey: NODES_KEYS.detail('nope') });
      gone.setState({ status: 'error', error: new ApiError(404, 'not_found', 'no such node'), fetchStatus: 'idle' });
    };
    const { simple, expert } = texts(page, seed, '/nodes/nope');
    expect(simple).toMatch(/Machine not found .*There is no machine “.*All machines/);
    expect(simple).not.toMatch(NODE);
    expect(expert).toMatch(/Node not found .*There is no node “.*All nodes/);
  });

  it('self-test: fixes, the disk dialog and the empty report', () => {
    const label = (a: object, mode: 'simple' | 'expert') =>
      actionControl({ text: null, command: null, ...a } as DoctorAction, mode).label;
    const tools = { kind: 'open', params: { page: 'node_tools', node_id: 'N1' } };
    const remove = { kind: 'remove_node', params: { node_id: 'N1' } };
    const login = { kind: 'login', params: { account_id: 'A1', node_id: null } };
    expect([tools, remove, login].map((a) => label(a, 'simple'))).toEqual([
      "Open the machine's tools",
      'Remove machine…',
      'Choose a machine to log in on',
    ]);
    expect([tools, remove, login].map((a) => label(a, 'expert'))).toEqual([
      "Open the node's tools",
      'Remove node…',
      'Choose a node to log in on',
    ]);
    const free = { kind: 'free_disk', params: {}, text: null, command: null } as unknown as DoctorAction;
    const pick = texts(<CheckActionDialog action={free as never} onClose={() => undefined} />, (c) =>
      c.setQueryData(NODES_KEYS.list, []),
    );
    expect(pick.simple).toContain('Pick the one the master runs on.');
    expect(pick.simple).not.toMatch(NODE);
    expect(pick.expert).toContain('Pick the node on the master’s machine.');
    const report = texts(<DiagnosticsSettings />, (c) => c.setQueryData(['doctor'], { running: false, report: null }));
    expect(report.simple).toContain('check the master and every machine.');
    expect(report.expert).toContain('check the master and every node.');
  });

  it('the disk clean-up and the console refusal', () => {
    const plan = { items: [], before_mb: 10, after_mb: 10, target_mb: 20, over_target: false };
    const noop = () => undefined;
    const view = texts(
      <FreeDiskView
        node={{ name: 'pi' } as Node}
        usage={undefined}
        plan={plan as never}
        expert={false}
        onTarget={noop}
        onRetry={noop}
        onDelete={noop}
        onClose={noop}
      />,
    );
    expect(view.simple).toContain('on this machine, within its target');
    expect(view.expert).toContain('on this node, within its target');
    const err = new ApiError(409, 'conflict', 'x', { reason: 'no_probe', node: 'pi' });
    expect(refusalText(err, 'simple')).toContain(
      'Run the line of Machines › Add machine there, named like this machine',
    );
    expect(refusalText(err)).toContain('Run the line of Nodes › Add node there, named like this node');
  });

  it('the run line without a ready machine (VM-3065)', () => {
    const base = { labels: {}, taints: [], problems: [], capacity: { max_runs: 1 }, vibem_version: '0.5.0' };
    const at = new Date().toISOString();
    const nodes = [
      { ...base, id: 'U', name: 'pi', status: 'unreachable', last_heartbeat: null },
      { ...base, id: 'C', name: 'deck', status: 'cordoned', last_heartbeat: { at } },
    ] as unknown as Node[];
    const { simple, expert } = texts(
      page,
      (c) => {
        c.setQueryData(NODES_KEYS.list, nodes);
        c.setQueryData(
          RUNS_OVERVIEW_KEY,
          ['U', 'U', 'C'].map((node_id) => ({ mode: 'dev', status: 'running', node_id })),
        );
      },
      '/nodes',
    );
    expect(simple).toContain(
      'no run slots while no machine is ready · 2 on unreachable machines · 1 on cordoned machine',
    );
    expect(expert).toContain('no run slots while no node is ready · 2 on unreachable nodes · 1 on cordoned node');
  });

  it('the disk clean-up the master refuses (VM-3065)', () => {
    const noop = () => undefined;
    const err = new ApiError(409, 'conflict', 'the node is not connected', { reason: 'node_unavailable' });
    const plan = { items: [], before_mb: 10, after_mb: 10, target_mb: 20, over_target: false };
    const view = (state: object) =>
      texts(
        <FreeDiskView
          node={{ name: 'pi' } as Node}
          usage={undefined}
          plan={undefined}
          expert={false}
          onTarget={noop}
          onRetry={noop}
          onDelete={noop}
          onClose={noop}
          {...state}
        />,
      );
    for (const state of [{ planError: err }, { plan, deleteError: err }]) {
      const { simple, expert } = view(state);
      expect(simple).toContain('The machine is not connected.');
      expect(simple).not.toMatch(NODE);
      expect(expert).toContain('The node is not connected.');
    }
  });

  it('refusals of the other actions; names, images and run modes in them stay (VM-3067)', () => {
    const refused = (message: string) => new ApiError(409, 'conflict', message);
    const simple = (message: string) => plainErrorText(refused(message), 'simple');
    expect(simple('the node speaks protocol 30; update it for test machines')).toBe(
      'The machine speaks protocol 30; update it for test machines.',
    );
    expect(simple('node name dev is taken')).toBe('Machine name dev is taken.');
    expect(simple('cannot remove node:22-slim on my-node')).toBe('Cannot remove node:22-slim on my-node.');
    const err = refused('the node is not connected');
    expect(plainErrorText(err, 'expert')).toBe('The node is not connected.');
    expect([refusalText(err, 'simple'), refusalText(err)]).toEqual([
      'The machine is not connected.',
      'The node is not connected.',
    ]);
    const noop = () => undefined;
    const logins = texts(
      <DeleteLoginsView
        node={{ name: 'pi' }}
        logins={[{ id: 'A', name: 'main', color: null, provider: 'codex' } as never]}
        blocked={null}
        typed=""
        onTyped={noop}
        pending={false}
        error={err}
        nameOf={(id) => id}
        onDelete={noop}
        onClose={noop}
      />,
    );
    expect(logins.simple).toContain('The machine is not connected.');
    expect(logins.expert).toContain('The node is not connected.');
    expect(logins.simple).toContain('Runs on this machine can no longer use this account');
    expect(logins.simple).toContain('Logins on other machines and keys');
    expect(logins.simple).not.toMatch(NODE);
    expect(logins.expert).toContain('Runs on this node can no longer use this account');
  });

  it('a failed load or refresh (VM-3070)', () => {
    const error = new ApiError(409, 'conflict', 'the node is not connected');
    for (const Line of [LoadError, RefreshError]) {
      const { simple, expert } = texts(<Line what="the logs" error={error} onRetry={() => undefined} />);
      expect(simple).toContain('the logs: The machine is not connected.');
      expect(expert).toContain('the logs: The node is not connected.');
    }
  });

  it("the first-run checklist's machine step whose read failed (VM-3072)", () => {
    const error = new ApiError(409, 'conflict', 'the node is not connected: run vibem node ls');
    const { simple, expert } = texts(<FirstRunChecklist />, (c) => {
      c.setDefaultOptions({ queries: { retryOnMount: false } });
      c.setQueryData(ME_KEY, { authenticated: true, first_run: { run_at: null } });
      c.setQueryData(['accounts', 'first-run'], []);
      c.setQueryData(PROJECTS_KEY, []);
      const nodes = c.getQueryCache().build(c, { queryKey: NODES_KEYS.list });
      nodes.setState({ status: 'error', error, fetchStatus: 'idle' });
    });
    expect(simple).toContain('Could not check: The machine is not connected: run vibem node ls.');
    expect(expert).toContain('Could not check: The node is not connected: run vibem node ls.');
  });

  it('the update: its changes and the active runs; image tags stay (VM-3070)', () => {
    const update = {
      available: true,
      reason: 'the node is behind',
      node: { from: '0.4.0', to: '0.5.0' },
      run_image: { from: 'vibemachine-run:dev', to: 'vibemachine-run:prod' },
      protocol_mismatch: null,
      in_process: false,
      job: null,
    };
    const node = { id: 'N1', name: 'pi', status: 'ready', update } as unknown as Node;
    const card = texts(<NodeUpdateCard node={node} />);
    expect(card.simple).toContain('machine 0.4.0 → 0.5.0, run image vibemachine-run:dev → vibemachine-run:prod');
    expect(card.simple).not.toMatch(NODE);
    expect(card.expert).toContain('node 0.4.0 → 0.5.0, run image vibemachine-run:dev → vibemachine-run:prod');
    const busy = { ...node, runs_resources: { active_runs: 4, runs: [] } } as unknown as Node;
    const dialog = texts(<UpdateDialog node={busy} onClose={() => undefined} />);
    expect(dialog.simple).toContain('4 runs are active on this machine: the update waits for them to end.');
    expect(dialog.simple).not.toMatch(NODE);
    expect(dialog.expert).toContain('4 runs are active on this node: the update waits for them to end.');
  });

  it("the master's texts; commands and the role in them stay (VM-3071)", () => {
    const Text = ({ children }: { children: string }) => <>{useNodeText()(children)}</>;
    const both = (text: string) => {
      const { simple, expert } = texts(<Text>{text}</Text>);
      expect(expert).toBe(text);
      return simple;
    };
    for (const [text, simple] of [
      [
        'The node cannot reach Docker, so container runs cannot start',
        'The machine cannot reach Docker, so container runs cannot start',
      ],
      ['Node agent memory high — 90%', 'Machine agent memory high — 90%'],
      [
        'Free disk space on its Resources tab (or `vibem node gc`), or raise the disk budget in the node settings.',
        'Free disk space on its Resources tab (or `vibem node gc`), or raise the disk budget in the machine settings.',
      ],
      ['(Update node, or vibem node update pi)', '(Update machine, or vibem node update pi)'],
      ['its in-process node agent (VIBEM_ROLE=master+node)', 'its in-process machine agent (VIBEM_ROLE=master+node)'],
      // The service on the machine, not the machine itself.
      ['check the machine and the node service.', 'check the machine and the VibeMachine service.'],
      ['start the node on the machine (vibem-node).', 'start VibeMachine on the machine (vibem-node).'],
      ['restart the node when no runs are active', 'restart VibeMachine on the machine when no runs are active'],
      [
        'Restart the node container (docker restart vibem-node)',
        'Restart the VibeMachine container (docker restart vibem-node)',
      ],
      ['not in a container: the node stops and exits', 'not in a container: VibeMachine stops and exits'],
    ] as const) {
      expect(both(text)).toBe(simple);
    }
  });

  it("the machine page's problems, warnings and auto-update reason (VM-3071)", () => {
    const at = new Date().toISOString();
    const problem = {
      code: 'agent_memory_high',
      severity: 'warning',
      title: 'Node agent memory high — 90%',
      message: 'Every run on the node is lost; see `vibem node show`.',
      since: null,
      fix: null,
    };
    const auto_update = {
      channel: 'stable',
      current: { version: '0.5.0', commit: null },
      target: { version: '0.5.1', commit: 'a'.repeat(40), image: 'x' },
      update_available: false,
      reason: 'update the node by hand',
    };
    const node = {
      id: 'N1',
      name: 'pi',
      status: 'ready',
      labels: {},
      taints: [],
      devices: [],
      work_windows: [],
      mounts: [],
      settings: {},
      capacity: { max_runs: 1, max_temp_c: 80 },
      effective_resources: { totals: {}, allocatable: {}, reserve: {}, warnings: ['max exceeds the node total (4)'] },
      vibem_version: '0.5.0',
      last_heartbeat: { at, docker_ok: true },
      problems: [problem],
      auto_update,
    } as unknown as Node;
    const detail = texts(page, (c) => c.setQueryData(NODES_KEYS.detail('N1'), node), '/nodes/N1');
    expect(detail.simple).toContain('Machine agent memory high — 90%');
    expect(detail.simple).toContain('Every run on the machine is lost; see `vibem node show`.');
    expect(detail.simple).toContain('max exceeds the machine total (4)');
    expect(detail.simple).toContain('update the machine by hand');
    expect(detail.expert).toContain('Node agent memory high — 90%');
    expect(detail.expert).toContain('Every run on the node is lost; see `vibem node show`.');
    expect(detail.expert).toContain('max exceeds the node total (4)');
    expect(detail.expert).toContain('update the node by hand');
    // The list's line: its tooltip too.
    const line = renderBothModes(<MainProblem node={node} />);
    expect(line.simple).toContain('title="Every run on the machine is lost; see `vibem node show`."');
    expect(line.expert).toContain('title="Every run on the node is lost; see `vibem node show`."');
  });

  it('the cards of its tabs (VM-3057)', () => {
    const docker = texts(<ContainersPanel nodeId="N1" card="Docker" />, (c) =>
      c.setQueryData(containersKey({ nodeId: 'N1' }), { containers: [], images: [], volumes: [], error: 'no socket' }),
    );
    expect(docker.simple).toMatch(/The machine cannot read Docker: no socket/);
    expect(docker.simple).not.toMatch(NODE);
    expect(docker.expert).toMatch(/The node cannot read Docker: no socket/);
    const node = { id: 'N1', name: 'pi', status: 'unreachable', last_heartbeat: null } as unknown as Node;
    const targets = texts(<NodeDeployTargetsCard node={node} />);
    expect(targets.simple).toContain('Not connected: the machine lists its deploy targets when it connects.');
    expect(targets.expert).toContain('Not connected: the node lists its deploy targets when it connects.');
  });
});
