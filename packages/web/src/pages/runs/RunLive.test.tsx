// Run tab Live (task 185): control bar, resources, process tree with kill, background jobs, ports with preview,
// child containers, "Now".
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run, RunMonitor } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { deadlineText, elapsed, limitSource, nextTimeLimit, processTree, runLimits, timeLimit } from './model.js';
import type { Block } from '../../transcript/model.js';
import { lastSteer, latestTodos, monitorKey, RunLive } from './RunLive.js';

const P = '01JPROJ0000000000000000001';
const R = '01JRUN00000000000000ABCDEF';
const now = new Date().toISOString();
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const run = {
  id: R,
  project_id: P,
  mode: 'dev',
  status: 'running',
  provider: 'claude',
  started_at: new Date(Date.now() - 42 * 60_000).toISOString(),
  resources: {
    limits: { cpus: 2, memory_mb: 4096, pids: 512, disk_gb: 20 },
    requests: { cpus: 1, memory_mb: 2048, pids: 512, disk_gb: 20 },
  },
  control: { paused_at: null, max_run_minutes: 120, cpus: null, memory_mb: null },
} as unknown as Run;
const proc = (pid: number, ppid: number, cmd: string, background = false) => ({
  pid,
  ppid,
  state: 'S',
  cpu_pct: 12.4,
  rss_mb: 210,
  elapsed_s: 300,
  cmd,
  background,
});
const monitor = {
  run_id: R,
  collected_at: now,
  container: { id: 'c', name: 'vibem-run-x', state: 'running', memory_mb: 1024, memory_limit_mb: 4096, pids: 23 },
  processes: [
    proc(1, 0, 'tini -- claude'),
    proc(7, 1, 'claude -p …'),
    proc(30, 7, 'pnpm vitest run'),
    proc(44, 1, 'pnpm dev --port 5173', true),
  ],
  ports: [
    { port: 5173, address: '0.0.0.0', pid: 44 },
    { port: 9229, address: '127.0.0.1', pid: 7 },
  ],
  children: [
    { id: 'k1', name: 'shop-db-1', image: 'postgres:16', state: 'running', kind: 'test_stack' },
    { id: 'k2', name: 'shop-seed-1', image: 'node:22', state: 'exited', kind: 'test_stack' },
  ],
  error: null,
  node_id: '01JNODE0000000000000000001',
  node_name: 'pi',
  status: 'running',
  agent: {
    last_tool: { name: 'Bash', at: now },
    subagent_calls: 2,
    last_event_at: now,
    background: [],
    wake: null,
    waiting: false,
  },
  previews: [{ port: 5173, path: '/preview-open/x/5173', mode: 'origin' }],
} as unknown as RunMonitor;

describe('live monitor model (task 185)', () => {
  it('orders processes as a tree with depths; background roots stay roots', () => {
    const t = processTree(monitor.processes);
    expect(t.map((x) => [x.p.pid, x.depth])).toEqual([
      [1, 0],
      [7, 1],
      [30, 2],
      [44, 1],
    ]);
  });

  it('time limit: manual first, then config; ±30 never below what already ran + 5', () => {
    expect(timeLimit(run, 90)).toBe(120);
    expect(timeLimit({ control: null }, 90)).toBe(90);
    // The limit at start beats today's config (task VM-171).
    const atStart = { control: null, stamps: { max_run_minutes: 120 } };
    expect(timeLimit(atStart, 240)).toBe(120);
    expect(limitSource(atStart, 240)).toBe('config at start; config now 240 min — next runs');
    expect(limitSource(atStart, 120)).toBe('config at start');
    expect(limitSource({ control: null }, 90)).toBe('config');
    expect(limitSource(run, 90)).toBe('set by the owner');
    const start = new Date(2026, 10, 29, 15, 33).toISOString();
    expect(deadlineText(start, 120, new Date(2026, 10, 29, 16, 0).getTime())).toBe('17:33');
    expect(deadlineText(start, 600, new Date(2026, 10, 29, 16, 0).getTime())).toBe('30 Nov 01:33');
    expect(nextTimeLimit(120, 30, 42)).toBe(150);
    expect(nextTimeLimit(60, -30, 42)).toBe(47);
    expect(nextTimeLimit(null, 30, 10)).toBe(70);
    expect(runLimits(run)).toEqual({ cpus: 2, memory_mb: 4096 });
    expect(elapsed(3900)).toBe('1h 05m');
  });
});

describe('RunLive (task 185)', () => {
  it('renders the control bar and the monitor column', () => {
    const c = new QueryClient();
    c.setQueryData(monitorKey(R), monitor);
    const html = renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/">
          <RunLive run={run} project={project} steer={<div>steer-box</div>} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('aria-label="Run control"');
    expect(html).toContain('aria-label="Pause run"');
    expect(html).toContain('120 min');
    expect(html).toContain('2 CPU · 4096 MB');
    expect(html).toContain('1024 / 4096 MB');
    expect(html).toContain('aria-label="Kill process 30"');
    expect(html).not.toContain('aria-label="Kill process 1"');
    expect(html).toContain('Background jobs');
    expect(html).toContain('href="/preview-open/x/5173"');
    expect(html).toContain('no preview');
    expect(html).toContain('aria-label="Stop and remove shop-db-1"');
    // An exited child is only removed (task 353); both ask in a dialog before acting.
    expect(html).toContain('aria-label="Remove shop-seed-1"');
    expect(html).not.toContain('aria-label="Stop and remove shop-seed-1"');
    expect(html).toContain('/projects/shop/containers');
    // The Child containers header shows a count like the other cards (task 401).
    expect(html).toMatch(/Child containers<\/h2><div[^>]*><span class="font-mono">2<\/span>/);
    expect(html).toContain('Bash · just now');
    expect(html).toContain('steer-box');
  });

  it('an ended run shows a note instead', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/">
          <RunLive run={{ ...run, status: 'succeeded' } as Run} project={project} steer={null} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('The run has ended (succeeded)');
  });
});

describe('Run Live transcript facts (task 394)', () => {
  const base = { at: now };
  const tool = (seq: number, name: string, input: unknown) =>
    ({ type: 'tool', key: `t${seq}`, seq, ...base, name, label: name, args: '', input, vibem: false }) as Block;
  it('takes the newest todo list from TodoWrite or a Codex plan', () => {
    const blocks: Block[] = [
      tool(1, 'TodoWrite', { todos: [{ content: 'old', status: 'pending' }] }),
      tool(2, 'Bash', { command: 'ls' }),
      tool(3, 'TodoWrite', {
        todos: [
          { content: 'Read the spec', status: 'completed', activeForm: 'Reading' },
          { content: 'Write tests', status: 'in_progress' },
          { content: 'Ship', status: 'weird' },
        ],
      }),
    ];
    expect(latestTodos(blocks)).toEqual([
      { text: 'Read the spec', status: 'completed' },
      { text: 'Write tests', status: 'in_progress' },
      { text: 'Ship', status: 'pending' },
    ]);
    const codex: Block = { type: 'todos', key: 'p', seq: 4, ...base, todos: [{ text: 'plan', status: 'pending' }] };
    expect(latestTodos([...blocks, codex])).toEqual([{ text: 'plan', status: 'pending' }]);
    expect(latestTodos([tool(1, 'Bash', {})])).toBeNull();
  });

  it('finds the last steer message, not other owner actions', () => {
    const owner = (seq: number, action: string, text: string) =>
      ({ type: 'owner', key: `o${seq}`, seq, ...base, action, text, by: 'owner' }) as Block;
    expect(lastSteer([owner(1, 'steer', 'focus on SM-312'), owner(2, 'pause', 'paused')])?.text).toBe(
      'focus on SM-312',
    );
    expect(lastSteer([owner(1, 'kill', 'killed 12')])).toBeNull();
  });
});
