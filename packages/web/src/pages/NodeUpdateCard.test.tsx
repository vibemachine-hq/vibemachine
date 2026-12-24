// Manual node update in the UI (task VM-464): the summary, the list pill, the banner and the System card.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Node } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  NodeUpdateBanner,
  NodeUpdateCard,
  runsWarning,
  updateBody,
  UpdatePill,
  updateRuns,
  updateSummary,
  UpdateWaits,
  waitingRuns,
} from './NodeUpdateCard.js';

type U = NonNullable<Node['update']>;
const base: U = {
  available: false,
  reason: 'up to date',
  node: null,
  run_image: null,
  protocol_mismatch: null,
  in_process: false,
  job: null,
};
const mismatch: U = {
  ...base,
  available: true,
  reason: 'cordoned: protocol 30 ≠ 33',
  node: { from: '0.3.9 (aaaaaaaa, protocol 30)', to: '0.4.0 (bbbbbbbb, protocol 33)' },
  run_image: { from: null, to: 'prod-bbbb' },
  protocol_mismatch: { proto: 30, master_proto: 33, at: '2026-12-02T10:00:00.000Z' },
};
const node = (update: U | undefined) =>
  ({ id: '01N1', name: 'steamdeck', arch: 'amd64', status: 'cordoned', update }) as unknown as Node;

const render = (el: ReactNode) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  );

describe('node update UI (task VM-464)', () => {
  it('summarises node and run image changes', () => {
    expect(updateSummary(mismatch)).toBe(
      'node 0.3.9 (aaaaaaaa, protocol 30) → 0.4.0 (bbbbbbbb, protocol 33), run image none → prod-bbbb',
    );
    expect(updateSummary(base)).toBeNull();
  });

  it('shows the pill and the banner only while an update is available or running', () => {
    expect(render(<UpdatePill node={node(mismatch)} />)).toContain('update available');
    expect(render(<UpdatePill node={node(base)} />)).toBe('');
    expect(render(<UpdatePill node={node(undefined)} />)).toBe('');
    const running = { ...base, job: { id: '01J1', status: 'running', created_at: 'x', ended_at: null } };
    expect(render(<UpdatePill node={node(running)} />)).toContain('updating');
    const banner = render(<NodeUpdateBanner node={node(mismatch)} />);
    expect(banner).toContain('Update available');
    expect(banner).toContain('cordoned: protocol 30 ≠ 33');
    expect(banner).toContain('Update node');
    expect(render(<NodeUpdateBanner node={node(running)} />)).toContain('Open job');
    expect(render(<NodeUpdateBanner node={node(base)} />)).toBe('');
  });

  it('the dialog says what happens to the active runs with and without Force (VM-2570)', () => {
    expect(runsWarning(1, false)).toBe('1 run is active on this node: the update waits for it to end.');
    expect(runsWarning(1, true)).toBe(
      '1 run is active on this node: the update stops it and its unfinished work is lost.',
    );
    expect(runsWarning(2, false)).toBe('2 runs are active on this node: the update waits for them to end.');
    expect(runsWarning(2, true)).toContain('the update stops them and their unfinished work is lost');
    expect(runsWarning(2, false, 1)).toBe('2 other runs are active on this node: the update waits for them to end.');
    expect(runsWarning(0, true)).toBeNull();
    // Runs the restarted node re-adopts are neither waited for nor lost; ids no longer active do not count.
    const busy = {
      ...node(base),
      runs_resources: { active_runs: 2, runs: [{ run_id: 'A' }, { run_id: 'B' }] },
      last_heartbeat: { adoptable_runs: ['A', 'ENDED'] },
    } as unknown as Node;
    expect(updateRuns(busy)).toEqual({ stopped: 1, kept: 1 });
    expect(updateRuns(node(base))).toEqual({ stopped: 0, kept: 0 });
    // "Update anyway" without Force still updates, and waits.
    expect(updateBody(false, false)).toEqual({ reinstall: true });
    expect(updateBody(true, false)).toEqual({});
    expect(updateBody(false, true)).toEqual({ force: true });
  });

  it('an update that waits lists its runs and offers to start at once (VM-2830)', () => {
    const run = (run_id: string, task_key: string | null) => ({ run_id, project_id: 'P1', mode: 'dev', task_key });
    const busy = {
      ...node(base),
      runs_resources: { active_runs: 2, runs: [run('01RUNA', 'S-7'), run('01RUNB', null)] },
      last_heartbeat: { adoptable_runs: ['01RUNB'] },
    } as unknown as Node;
    const job = (status: string, percent: number) => ({ status, progress: { percent, message: '' } }) as never;
    expect(waitingRuns(busy, job('running', 20)).map((r) => r.run_id)).toEqual(['01RUNA']);
    for (const j of [job('running', 40), job('queued', 0), job('failed', 20), undefined])
      expect(waitingRuns(busy, j)).toEqual([]);
    const html = render(<UpdateWaits node={busy} runs={waitingRuns(busy, job('running', 20))} />);
    expect(html.replaceAll('<!-- -->', '')).toContain('Waits for 1 run to end:');
    expect(html).toContain('S-7');
    expect(html).toMatch(/>dev run [^<]*runa</);
    expect(html).not.toContain('run run');
    expect(html).toContain('Start at once…');
    expect(render(<UpdateWaits node={busy} runs={[]} />)).toBe('');
    expect(updateBody(true, false, true)).toEqual({ finish: true });
    expect(updateBody(false, false, true)).toEqual({ reinstall: true, finish: true });
    expect(updateBody(true, true, true)).toEqual({ force: true });
  });

  it('System card: the state and the button; none for the master’s own node', () => {
    const card = render(<NodeUpdateCard node={node(mismatch)} />);
    expect(card).toContain('Update available');
    expect(card).toContain('No update of this node yet.');
    expect(card).toContain('Update node');
    expect(render(<NodeUpdateCard node={node(base)} />)).toContain('Update anyway');
    const own = render(<NodeUpdateCard node={node({ ...base, in_process: true })} />);
    expect(own).toContain('Runs the master’s image');
    expect(own).not.toContain('Update anyway');
  });
});
