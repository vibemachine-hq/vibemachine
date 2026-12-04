// Performance budgets (task 228): regressions over 20 % warn; a CLI with an injected 300 ms start-up delay is caught.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { compare, measureCli, report, REGRESSION } from './perf-budget.mjs';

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
      { cli_cold_ms: 130, cli_warm_median_ms: 100, master_rss_idle_mb: 90 },
      { metrics: { cli_cold_ms: 100, cli_warm_median_ms: 100, master_rss_idle_mb: 100, node_rss_idle_mb: 80 } },
    );
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(REGRESSION).toBe(0.2);
    expect(by.cli_cold_ms).toMatchObject({ change: 0.3, regressed: true });
    expect(by.cli_warm_median_ms).toMatchObject({ change: 0, regressed: false });
    expect(by.master_rss_idle_mb).toMatchObject({ regressed: false });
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

  it('a 300 ms sleep injected into CLI start-up triggers the warning', () => {
    // Five samples and half the delay as the bound (VM-546): under gate load Node's own start-up jitters by tens of
    // ms between samples (a 3-sample median kept only 241 of the 300 ms); the warning below is what must hold.
    const fast = measureCli(fakeCli('fast', 0), 5);
    const slow = measureCli(fakeCli('slow', 300), 5);
    expect(slow.cli_warm_median_ms - fast.cli_warm_median_ms).toBeGreaterThan(150);
    const rows = compare(slow, { metrics: fast });
    expect(rows.find((r) => r.name === 'cli_warm_median_ms')?.regressed).toBe(true);
    expect(report(rows).some((l) => l.startsWith('WARN: cli_warm_median_ms'))).toBe(true);
  }, 30_000);
});
