// Performance budgets (task 228): regressions over 20 % warn; a CLI with an injected 300 ms start-up delay is caught.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { freeTestPort } from '../packages/master/test/ports.js';
import { busyNote, compare, measureCli, memoryAfterGc, report, REGRESSION } from './perf-budget.mjs';

const dir = mkdtempSync(join(tmpdir(), 'vibem-perf-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in CLI that prints a version after `delayMs`. */
const fakeCli = (name, delayMs) => {
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, `const end = Date.now() + ${delayMs}; while (Date.now() < end); console.log('0.0.0');\n`);
  return file;
};

describe('perf budget comparison', () => {
  it('flags only metrics more than 20 % worse than the baseline; missing ones have no verdict', () => {
    const rows = compare(
      { cli_cold_ms: 130, cli_warm_median_ms: 100, master_rss_idle_gc_mb: 90 },
      { metrics: { cli_cold_ms: 100, cli_warm_median_ms: 100, master_rss_idle_gc_mb: 100, node_rss_idle_mb: 80 } },
    );
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(REGRESSION).toBe(0.2);
    expect(by.cli_cold_ms).toMatchObject({ change: 0.3, regressed: true });
    expect(by.cli_warm_median_ms).toMatchObject({ change: 0, regressed: false });
    expect(by.master_rss_idle_gc_mb).toMatchObject({ regressed: false });
    expect(by.node_rss_idle_mb).toMatchObject({ value: null, change: null, regressed: false });
    const lines = report(rows);
    expect(lines.filter((l) => l.startsWith('WARN'))).toEqual([
      'WARN: cli_cold_ms regressed 30 % (> 20 %) vs the baseline',
    ]);
    expect(compare({ cli_cold_ms: 50 }, null).every((r) => !r.regressed)).toBe(true);
    // Small absolute changes are jitter, not regressions (2 ms / 10 MB floors).
    const jitter = compare(
      { api_health_p95_ms: 2.5, node_rss_idle_mb: 30 },
      { metrics: { api_health_p95_ms: 1.8, node_rss_idle_mb: 22 } },
    );
    expect(jitter.filter((r) => r.regressed)).toEqual([]);
  });

  it('names a busy node so a slow measurement is not read as a code regression (VM-1639)', () => {
    expect(busyNote(0.2, 8)).toBeNull();
    expect(busyNote(3.9, 8)).toBeNull();
    expect(busyNote(6.4, 8)).toMatch(/^node busy at the start \(load 6\.4 on 8 CPUs\)/);
    expect(busyNote(1, 0)).toBeNull();
  });

  it('on a busy node timings over budget are named but not judged; memory still is (VM-2112)', () => {
    const measured = { cli_cold_ms: 143, cli_warm_median_ms: 161, cli_node_ratio: 2.1, master_rss_idle_gc_mb: 250 };
    const baseline = {
      metrics: { cli_cold_ms: 62.8, cli_warm_median_ms: 57.4, cli_node_ratio: 2.06, master_rss_idle_gc_mb: 172 },
    };
    const by = Object.fromEntries(compare(measured, baseline, { busy: true }).map((r) => [r.name, r]));
    expect(by.cli_cold_ms).toMatchObject({ regressed: false, unjudged: true });
    expect(by.cli_warm_median_ms).toMatchObject({ regressed: false, unjudged: true });
    expect(by.cli_node_ratio).toMatchObject({ regressed: false, unjudged: false });
    expect(by.master_rss_idle_gc_mb).toMatchObject({ regressed: true, unjudged: false });
    const lines = report(Object.values(by));
    expect(lines.filter((l) => /^(WARN|BUSY)/.test(l))).toEqual([
      'WARN: master_rss_idle_gc_mb regressed 45 % (> 20 %) vs the baseline',
      'BUSY: cli_cold_ms +128 % on a busy node, not judged (timings inflated by load)',
      'BUSY: cli_warm_median_ms +180 % on a busy node, not judged (timings inflated by load)',
    ]);
    expect(lines.find((l) => l.startsWith('cli_node_ratio'))).toContain('2.10 x   baseline 2.06 x');
    // The ratio is judged on a busy node too: a slower CLI start shows there.
    const slower = compare({ cli_node_ratio: 2.6 }, baseline, { busy: true }).find((r) => r.name === 'cli_node_ratio');
    expect(slower).toMatchObject({ regressed: true, unjudged: false });
    // A quiet node judges the timings as before.
    const quiet = compare(measured, baseline).find((r) => r.name === 'cli_cold_ms');
    expect(quiet).toMatchObject({ regressed: true, unjudged: false });
  });

  it('info-only metrics (the load peak RSS, VM-761) show their change but never warn', () => {
    const rows = compare(
      { master_rss_load_peak_mb: 370, master_rss_load_gc_mb: 160 },
      { metrics: { master_rss_load_peak_mb: 215, master_rss_load_gc_mb: 160 } },
    );
    const peak = rows.find((r) => r.name === 'master_rss_load_peak_mb');
    expect(peak).toMatchObject({ info: true, regressed: false });
    expect(peak.change).toBeGreaterThan(0.7);
    const lines = report(rows);
    expect(lines.some((l) => l.startsWith('WARN'))).toBe(false);
    expect(lines.find((l) => l.startsWith('master_rss_load_peak_mb'))).toContain('(info, not budgeted)');
  });

  it('memoryAfterGc drops the garbage a process holds before a major GC (VM-761)', async () => {
    const port = await freeTestPort();
    // ~120 MB of short-lived garbage that survives scavenges, then idle: only a full GC frees it.
    const script = `globalThis.keep = []; for (let i = 0; i < 120; i++) globalThis.keep.push(new Array(128 * 1024).fill(i));
      globalThis.keep = null; process.stderr.write('ready\\n'); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, [`--inspect=127.0.0.1:${port}`, '-e', script], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    try {
      await new Promise((resolve, reject) => {
        let err = '';
        child.stderr.on('data', (c) => {
          err += c;
          if (err.includes('ready')) resolve(undefined);
        });
        child.once('exit', (code) => reject(new Error(`child exited ${code}: ${err}`)));
      });
      const kept = await memoryAfterGc(port, child.pid);
      expect(kept.heap_mb).toBeGreaterThan(0.5);
      expect(kept.heap_mb).toBeLessThan(30);
      if (process.platform === 'linux') expect(kept.rss_mb).toBeGreaterThan(10);
    } finally {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
    // No inspector (the process is gone): an error, never a hang.
    await expect(memoryAfterGc(port, child.pid, 2000)).rejects.toThrow();
  }, 30_000);

  it('a 300 ms sleep injected into CLI start-up triggers the warning', () => {
    // Five samples and half the delay as the bound (VM-546): under gate load Node's own start-up jitters by tens of
    // ms between samples (a 3-sample median kept only 241 of the 300 ms); the warning below is what must hold.
    const fast = measureCli(fakeCli('fast', 0), 5);
    const slow = measureCli(fakeCli('slow', 300), 5);
    expect(slow.cli_warm_median_ms - fast.cli_warm_median_ms).toBeGreaterThan(150);
    // The same delay shows in the load-robust ratio over a bare node start (VM-2112).
    expect(slow.cli_node_ratio).toBeGreaterThan(fast.cli_node_ratio * 1.5);
    const rows = compare(slow, { metrics: fast });
    expect(rows.find((r) => r.name === 'cli_warm_median_ms')?.regressed).toBe(true);
    expect(report(rows).some((l) => l.startsWith('WARN: cli_warm_median_ms'))).toBe(true);
    expect(rows.find((r) => r.name === 'cli_node_ratio')?.regressed).toBe(true);
  }, 30_000);
});
