import { describe, expect, it } from 'vitest';
import { RunPeaks } from './run-peaks.js';
import { parseProcSnapshot, RunMonitor, type MonitorEngine } from './run-monitor.js';
import { commandRuns } from './runs.js';
import { claudeShellScript } from '../test/claude-shell.js';

const RUN = '01KAVJ5Y3M8Q2S7T4W6X9Z0B1C';
const stat = (pid: number, comm: string, ppid: number, utime: number, stime: number, start: number) =>
  `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 1000 100`;

/** `/proc` as the script prints it: tini (1) → claude (7) → npm test (30); a dev server (55) left on PID 1. */
function procText(claudeTicks: number) {
  return [
    '--procs',
    ['1', stat(1, 'tini', 0, 0, 0, 100), '900', '', '/sbin/tini -- claude -p'].join('\t'),
    ['7', stat(7, 'claude', 1, claudeTicks, 0, 110), '204800', ' 9001', 'claude -p --verbose'].join('\t'),
    ['30', stat(30, 'node', 7, 50, 10, 5000), '51200', '', 'node /usr/bin/npm test'].join('\t'),
    ['55', stat(55, 'node (vite)', 1, 300, 0, 3000), '81920', ' [7001] [7002]', 'node vite --port 5173'].join('\t'),
    ['90', stat(90, 'sh', 0, 0, 0, 9000), '800', '', 'sh -c echo --procs\nfor d in /proc'].join('\t'),
    ['91', stat(91, 'cat', 90, 0, 0, 9001), '700', '', 'cat /proc/91/stat'].join('\t'),
    '--uptime',
    '100.00 350.00',
    '--tcp',
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 7001 1 0',
    '   1: 0100007F:2329 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 9001 1 0',
    '   2: 0100007F:A1B2 0200007F:0050 01 00000000:00000000 00:00000000 00000000  1000        0 9002 1 0',
    '   0: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 7002 1 0',
  ].join('\n');
}

function fakeEngine(texts: string[]): MonitorEngine & { execs: string[][]; users: (string | undefined)[] } {
  const execs: string[][] = [];
  const users: (string | undefined)[] = [];
  return {
    execs,
    users,
    json: <T>(_method: string, path: string): Promise<T> => {
      if (/^\/containers\/a+\/json$/.test(path)) return Promise.resolve({ Config: { User: '1000:1000' } } as T);
      if (path.startsWith('/containers/json')) {
        return Promise.resolve([
          {
            Id: 'a'.repeat(64),
            Names: [`/vibem-run-${RUN.toLowerCase()}`],
            Image: 'vibem-project-shop:k',
            State: 'running',
            Labels: { 'vibem.run': RUN },
          },
          {
            Id: 'b'.repeat(64),
            Names: ['/vibem-test-shop-db'],
            Image: 'postgres:16',
            State: 'running',
            Labels: { 'vibem.run': RUN, 'vibem.kind': 'test_stack' },
          },
          {
            Id: 'c'.repeat(64),
            Names: ['/vibem-egress-x'],
            Image: 'x',
            State: 'running',
            Labels: { 'vibem.run': RUN, 'vibem.role': 'egress' },
          },
        ] as T);
      }
      return Promise.resolve({
        memory_stats: {
          usage: 600 * 1024 * 1024,
          limit: 3072 * 1024 * 1024,
          stats: { inactive_file: 100 * 1024 * 1024 },
        },
        pids_stats: { current: 42 },
      } as T);
    },
    exec: (_id, cmd, opts) => {
      execs.push([...cmd]);
      users.push(opts?.user);
      return Promise.resolve(texts.shift() ?? '');
    },
  };
}

describe('run monitor (task 183)', () => {
  it('parses processes, sockets and listening ports (IPv4 + IPv6), ignoring non-LISTEN lines', () => {
    const s = parseProcSnapshot(procText(500));
    expect(s.uptime_s).toBe(100);
    expect(s.procs.find((p) => p.pid === 55)).toMatchObject({
      ppid: 1,
      ticks: 300,
      start: 3000,
      rss_kb: 81920,
      sockets: ['7001', '7002'],
      cmd: 'node vite --port 5173',
    });
    expect(s.listening).toEqual([
      { port: 5173, address: '0.0.0.0', inode: '7001' },
      { port: 9001, address: '127.0.0.1', inode: '9001' },
      { port: 5173, address: '::', inode: '7002' },
    ]);
  });

  it('shows a cut command line but keeps the whole one to find a job in (VM-3090)', async () => {
    const cmd = `/bin/bash -c ${claudeShellScript('scripts/gate.sh --all')}`;
    const text = procText(500).replace('node /usr/bin/npm test', () => cmd);
    const m = new RunMonitor(fakeEngine([text, text]));
    expect((await m.snapshot(RUN)).processes.find((p) => p.pid === 30)?.cmd).toBe(cmd.slice(0, 1000));
    const full = (await m.processes(RUN))?.find((p) => p.pid === 30)?.cmd;
    expect(full).toBe(cmd);
    expect(commandRuns(full!, 'scripts/gate.sh --all')).toBe(true);
  });

  it('snapshots processes with CPU deltas, background leftovers, ports with pids, children and stats', async () => {
    let t = Date.parse('2026-11-25T12:00:00Z');
    const engine = fakeEngine([procText(500), procText(700)]);
    const m = new RunMonitor(engine, { now: () => t });
    const first = await m.snapshot(RUN);
    expect(engine.execs[0]?.slice(0, 2)).toEqual(['sh', '-c']);
    // As the container's user, not root: without CAP_SYS_PTRACE root cannot read the run's fds (task 261).
    expect(engine.users[0]).toBe('1000:1000');
    expect(first.container).toEqual({
      id: 'aaaaaaaaaaaa',
      name: `vibem-run-${RUN.toLowerCase()}`,
      state: 'running',
      memory_mb: 500,
      memory_limit_mb: 3072,
      pids: 42,
    });
    // With the recorded peaks (task VM-441): the run's highest memory so far, at least this sample.
    const peaks = new RunPeaks();
    peaks.observe(RUN, 900);
    const withPeak = new RunMonitor(fakeEngine([procText(500)]), { now: () => t, peaks });
    expect((await withPeak.snapshot(RUN)).container).toMatchObject({ memory_mb: 500, memory_peak_mb: 900 });
    expect(first.children).toEqual([
      { id: 'bbbbbbbbbbbb', name: 'vibem-test-shop-db', image: 'postgres:16', state: 'running', kind: 'test_stack' },
    ]);
    // The monitor's own exec (90, 91) is left out.
    expect(first.processes.map((p) => p.pid)).toEqual([1, 7, 30, 55]);
    const claude = first.processes.find((p) => p.pid === 7)!;
    // Lifetime average: 500 ticks = 5 s over 100 - 1.1 = 98.9 s.
    expect(claude).toMatchObject({ cpu_pct: 5.1, rss_mb: 200, elapsed_s: 99, background: false });
    expect(first.processes.find((p) => p.pid === 55)).toMatchObject({ background: true, elapsed_s: 70 });
    expect(first.processes.find((p) => p.pid === 30)?.background).toBe(false);
    expect(first.ports).toEqual([
      { port: 5173, address: '0.0.0.0', pid: 55 },
      { port: 5173, address: '::', pid: 55 },
      { port: 9001, address: '127.0.0.1', pid: 7 },
    ]);
    // Second snapshot 2 s later: 200 more ticks = 2 s CPU → 100 %.
    t += 2000;
    const second = await m.snapshot(RUN);
    expect(second.processes.find((p) => p.pid === 7)?.cpu_pct).toBe(100);
  });

  it('reports a missing run container', async () => {
    const engine = fakeEngine([]);
    engine.json = <T>() => Promise.resolve([] as T);
    const s = await new RunMonitor(engine).snapshot(RUN);
    expect(s).toMatchObject({ container: null, processes: [], error: 'the run container does not exist on this node' });
  });

  it('keeps a previous sample only while it can give a CPU delta, not one per run ever monitored (VM-688)', async () => {
    let t = Date.parse('2026-11-25T12:00:00Z');
    const base = fakeEngine(Array.from({ length: 6 }, () => procText(500)));
    // The same container under the run id the snapshot asks for.
    const engine: MonitorEngine = {
      ...base,
      json: async <T>(method: string, path: string): Promise<T> => {
        const res = await base.json<unknown>(method, path);
        const run = /vibem\.run=([0-9A-Z]+)/.exec(decodeURIComponent(path))?.[1];
        if (!run || !Array.isArray(res)) return res as T;
        return res.map((c: { Names: string[] }, i: number) =>
          i === 0 ? { ...c, Names: [`/vibem-run-${run.toLowerCase()}`] } : c,
        ) as T;
      },
    };
    const m = new RunMonitor(engine, { now: () => t });
    const runs = ['01KAVJ5Y3M8Q2S7T4W6X9Z0B1D', '01KAVJ5Y3M8Q2S7T4W6X9Z0B1E', '01KAVJ5Y3M8Q2S7T4W6X9Z0B1F'];
    for (const id of runs) {
      expect((await m.snapshot(id)).error).toBeNull();
      t += 10_000;
    }
    expect(m.tracked).toBe(3);
    // A minute later the old samples give no delta any more and are dropped.
    t += 60_000;
    await m.snapshot(RUN);
    expect(m.tracked).toBe(1);
  });
});
