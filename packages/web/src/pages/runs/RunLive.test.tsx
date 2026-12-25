// Run tab Live (task 185): control bar, resources, process tree with kill, background jobs, ports with preview,
// child containers, "Now".
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run, RunMonitor } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  deadlineText,
  elapsed,
  limitSource,
  memoryUse,
  monitorPollMs,
  nextTimeLimit,
  processTree,
  runLimits,
  timeLimit,
} from './model.js';
import { PREFERENCES_KEY } from '../../ui/pins.js';
import type { Block } from '../../transcript/model.js';
import { lastSteer, latestTodos, monitorKey, monitorProblem, RunLive, TodoCard } from './RunLive.js';
import { ApiError } from '../../lib/api.js';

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

  it('memory reads in GB like the rest of the UI (VM-2807)', () => {
    expect(memoryUse(3710, 4096)).toBe('3.6 of 4 GB');
    expect(memoryUse(100, 512)).toBe('100 of 512 MB');
    expect(memoryUse(null, 8064)).toBe('– of 7.9 GB');
    expect(memoryUse(2048, null)).toBe('2.0 of – GB');
  });
});

/** The titles of the monitor column's cards, in order. */
const cards = (html: string) => [...html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);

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
    // Its visible label says "run", never a bare "Pause" next to the project header's Pause (VM-618).
    expect(html).toMatch(/aria-label="Pause run"[^>]*>.*?<\/svg> Pause run<\/button>/);
    expect(html).toContain('120 min');
    expect(html).toContain('2 CPU · 4.0 GB');
    expect(html).toContain('1.0 of 4 GB');
    expect(html).toContain('aria-label="Kill process 30"');
    expect(html).not.toContain('aria-label="Kill process 1"');
    expect(html).toContain('Background jobs');
    expect(html).toContain('href="/preview-open/x/5173"');
    expect(html).toContain('no preview');
    expect(html).toContain('aria-label="Stop and remove shop-db-1"');
    // An exited child is only removed (task 353); both ask in a dialog before acting.
    expect(html).toContain('aria-label="Remove shop-seed-1"');
    expect(html).not.toContain('aria-label="Stop and remove shop-seed-1"');
    expect(html).toContain('/projects/shop/workbench/containers');
    // The Child containers header shows a count like the other cards (task 401).
    expect(html).toMatch(/Child containers<\/h2><div[^>]*><span class="font-mono">2<\/span>/);
    // The tool name in mono, the time relative with the absolute one on hover, like Last event (VM-623).
    expect(html).toMatch(/<span class="font-mono">Bash<\/span> · <span title="[^"]+">just now<\/span>/);
    // Now first, then Resources; the empty Browser session card stays away (VM-2807).
    expect(cards(html)).toEqual(['Now', 'Resources', 'Processes', 'Background jobs', 'Ports', 'Child containers']);
    // The command, then its number small behind it, in one line.
    expect(html).toMatch(/title="pnpm vitest run"><span[^>]*>└ <\/span>pnpm vitest run<\/span><span[^>]*>30<\/span>/);
    expect(html).toContain('steer-box');
  });

  it('a card without content stays away; simple mode shows Now, Resources and the previews only (VM-2807)', () => {
    const show = (m: RunMonitor, ui_mode: 'simple' | 'expert') => {
      const c = new QueryClient();
      c.setQueryData(monitorKey(R), m);
      c.setQueryData(PREFERENCES_KEY, { ui_mode });
      return renderToString(
        <QueryClientProvider client={c}>
          <StaticRouter location="/">
            <RunLive run={run} project={project} steer={null} />
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    const idle = { ...monitor, processes: monitor.processes.slice(0, 2), ports: [], children: [], previews: [] };
    expect(cards(show(idle, 'expert'))).toEqual(['Now', 'Resources', 'Processes']);
    const simple = show(monitor, 'simple');
    expect(cards(simple)).toEqual(['Now', 'Resources', 'Previews']);
    expect(simple).toContain('href="/preview-open/x/5173"');
    expect(simple).not.toContain('no preview');
    expect(cards(show(idle, 'simple'))).toEqual(['Now', 'Resources']);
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

describe('a disconnected node (VM-373)', () => {
  it("shows '–' for CPU and RAM without samples and a framed notice in the monitor column", () => {
    const c = new QueryClient();
    const text = 'The node is not connected; live resources appear when it reconnects.';
    c.setQueryData(monitorKey(R), {
      ...monitor,
      container: null,
      processes: [],
      ports: [],
      children: [],
      previews: [],
      error: text,
    });
    // No per-run limits: the meters scale against the node, which still reports its size.
    c.setQueryData(['nodes', 'detail', monitor.node_id], {
      id: monitor.node_id,
      name: 'pi',
      last_heartbeat: { cpus: 4, ram: { total_mb: 8064 } },
    });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/">
          <RunLive run={{ ...run, resources: null } as unknown as Run} project={project} steer={null} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('– / 4 CPU (node)');
    expect(html).toContain('– of 7.9 GB (node)');
    expect(html).not.toMatch(/\b0% \/ /);
    // The notice is a framed card inside the monitor column, before the Resources card.
    const column = html.slice(html.indexOf('aria-label="Run monitor"'));
    expect(column).toMatch(new RegExp(`role="status" class="[^"]*border[^"]*"><div[^>]*><p[^>]*>${text}</p>`));
    expect(column.indexOf(text)).toBeLessThan(column.indexOf('>Resources</h2>'));
    expect(html).not.toContain('role="alert"');
    expect(cards(html)).toEqual(['Now', 'Resources']);
    // No measured-looking zero for subagent calls either (VM-1238).
    expect(html).toMatch(/Subagent calls<\/dt><dd class="font-mono">—<\/dd>/);
  });
});

describe('Run Live cosmetics round 3 (VM-1238)', () => {
  it('a connected node shows the subagent calls; the control bar says how long it ran like the header', () => {
    const c = new QueryClient();
    c.setQueryData(monitorKey(R), monitor);
    const long = { ...run, started_at: new Date(Date.now() - 108 * 60_000).toISOString() } as Run;
    const html = renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/">
          <RunLive run={long} project={project} steer={null} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toMatch(/Subagent calls<\/dt><dd class="font-mono">2<\/dd>/);
    expect(html).toContain('ran 1h 48m');
    expect(html).not.toContain('ran 108 min');
  });
});

describe('a failed monitor request (VM-617)', () => {
  const failed = (err: Error) => {
    // An errored query stays errored on mount (in the page the failed request already happened there).
    const c = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
    c.getQueryCache()
      .build(c, { queryKey: monitorKey(R) })
      .setState({ status: 'error', error: err, fetchStatus: 'idle' });
    c.setQueryData(['nodes', 'detail', 'N1'], { id: 'N1', name: 'audit-live' });
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/">
          <RunLive run={{ ...run, node_id: 'N1' } as Run} project={project} steer={<div>steer-box</div>} />
        </StaticRouter>
      </QueryClientProvider>,
    );
  };

  it('keeps the cards with the run limits and shows a framed notice with Retry', () => {
    const html = failed(new ApiError(502, 'bad_gateway', 'connect ENOENT /tmp/audit/no-docker.sock'));
    expect(html).toContain('role="alert"');
    expect(html).toContain('audit-live cannot reach Docker; live resources unavailable.');
    expect(html).toContain('Connect ENOENT /tmp/audit/no-docker.sock.');
    expect(html).toContain('aria-label="Retry the monitor"');
    expect(html).not.toContain('Monitor unavailable');
    // Now and Resources stay, with '–' for live values and the limits the run knows; empty cards stay away (VM-2807).
    expect(cards(html)).toEqual(['Now', 'Resources']);
    expect(html).toContain('– / 2 CPU');
    expect(html).toContain('– of 4 GB');
    expect(html).toContain('steer-box');
  });

  it('is asked again by itself unless the master refused (VM-2722)', () => {
    expect(monitorPollMs(null, 5000)).toBe(5000);
    expect(monitorPollMs(new TypeError('aborted'), 5000)).toBe(5000);
    for (const status of [0, 429, 500, 502, 503, 504])
      expect(monitorPollMs(new ApiError(status, 'x', 'x'), 5000), String(status)).toBe(5000);
    // The node is not connected: seldom, but it goes on when the node is back.
    expect(monitorPollMs(new ApiError(409, 'conflict', 'node is not connected'), 15_000)).toBe(60_000);
    for (const status of [401, 403, 404])
      expect(monitorPollMs(new ApiError(status, 'x', 'x'), 5000), String(status)).toBe(false);
  });

  it('names the cause in plain words', () => {
    expect(monitorProblem(new ApiError(0, 'network', 'fetch failed'), 'pi').text).toBe(
      'The master is not reachable; live resources unavailable.',
    );
    expect(monitorProblem(new ApiError(502, 'bad_gateway', 'Docker daemon not running'), null).text).toBe(
      "The run's node cannot reach Docker; live resources unavailable.",
    );
    expect(monitorProblem(new ApiError(504, 'timeout', 'node did not answer'), 'pi')).toEqual({
      text: "pi did not report the run's live resources.",
      detail: 'Node did not answer.',
    });
  });
});

describe("the agent's todo list has one name (VM-1238)", () => {
  it('the Live card reads "Todos 1/2 done" like the transcript rows', () => {
    const html = renderToString(
      <TodoCard
        todos={[
          { text: 'read note', status: 'completed' },
          { text: 'reply', status: 'pending' },
        ]}
      />,
    );
    expect(html).toMatch(/<h2[^>]*>Todos<\/h2>/);
    expect(html).toContain('1/2 done');
    expect(html).not.toContain('Agent&#x27;s plan');
  });
});
