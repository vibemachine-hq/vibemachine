// Peak memory of runs (task VM-441): cgroup high-water marks from fake cgroup files, sampled maxima, the exit's peak.
import { describe, expect, it } from 'vitest';
import { cgroupPeakMb, containerPeakPaths, exitPeak, RUN_PEAK_STALE_MS, RunPeaks } from './run-peaks.js';
import { RunStatsCollector } from './run-stats.js';

const MB = 1024 * 1024;
const files = (map: Record<string, string>) => (path: string) =>
  path in map ? Promise.resolve(map[path]!) : Promise.reject(new Error(`ENOENT ${path}`));

describe('cgroup peak (task VM-441)', () => {
  it('reads memory.peak of the systemd or cgroupfs layout, or v1 max_usage; null without access', async () => {
    const [systemd, cgroupfs, v1] = containerPeakPaths('abc', '/cg');
    expect([systemd, cgroupfs, v1]).toEqual([
      '/cg/system.slice/docker-abc.scope/memory.peak',
      '/cg/docker/abc/memory.peak',
      '/cg/memory/docker/abc/memory.max_usage_in_bytes',
    ]);
    const paths = containerPeakPaths('abc', '/cg');
    expect(await cgroupPeakMb(files({ [systemd!]: `${3900 * MB}\n` }), paths)).toBe(3900);
    expect(await cgroupPeakMb(files({ [cgroupfs!]: String(512 * MB) }), paths)).toBe(512);
    expect(await cgroupPeakMb(files({ [v1!]: String(1.5 * MB) }), paths)).toBe(1.5);
    expect(await cgroupPeakMb(files({}), paths)).toBeNull();
    expect(await cgroupPeakMb(files({ [systemd!]: 'max' }), paths)).toBeNull();
  });

  it('keeps the highest measurement per run until the exit takes it; an OOM kill reached the limit', () => {
    const peaks = new RunPeaks();
    peaks.observe('R1', 300);
    peaks.observe('R1', 900);
    peaks.observe('R1', 400);
    peaks.observe('R1', null);
    expect(peaks.peak('R1')).toBe(900);
    expect(peaks.take('R1')).toBe(900);
    expect(peaks.take('R1')).toBeNull();
    expect(exitPeak(900, 4096, false)).toBe(900);
    expect(exitPeak(900, 4096, true)).toBe(4096);
    expect(exitPeak(null, 4096, true)).toBe(4096);
    expect(exitPeak(null, null, false)).toBeNull();
  });

  it('the run stats collector records the cgroup peak, else its samples, and reports peak_mb', async () => {
    const usage = [600, 450];
    const engine = {
      json: (_m: string, path: string) =>
        path.startsWith('/containers/json')
          ? Promise.resolve([{ Id: 'c1', Labels: { 'vibem.run': 'R1', 'vibem.node': 'N1' } }])
          : Promise.resolve({ memory_stats: { usage: usage.shift()! * MB, stats: { inactive_file: 0 } } }),
    };
    const peaks = new RunPeaks();
    // No cgroup access: the samples' maximum.
    const sampled = new RunStatsCollector(engine as never, 'N1', { runs: peaks, read: files({}) });
    expect((await sampled.collect()).R1).toMatchObject({ memory_mb: 600, peak_mb: 600 });
    expect((await sampled.collect()).R1).toMatchObject({ memory_mb: 450, peak_mb: 600 });
    // With the cgroup's high-water mark (higher than any sample).
    usage.push(500);
    const cg = new RunStatsCollector(engine as never, 'N1', {
      runs: peaks,
      read: files({ '/sys/fs/cgroup/system.slice/docker-c1.scope/memory.peak': String(2048 * MB) }),
    });
    expect((await cg.collect()).R1).toMatchObject({ memory_mb: 500, peak_mb: 2048 });
    expect(peaks.take('R1')).toBe(2048);
  });

  it('forgets a peak nobody took: a sample after the exit, a run that never exits here (VM-688)', () => {
    let t = 0;
    const peaks = new RunPeaks({ now: () => t });
    peaks.observe('R1', 300);
    expect(peaks.take('R1')).toBe(300);
    // A heartbeat sample that raced the exit re-adds the run; nothing takes it again.
    peaks.observe('R1', 310);
    peaks.observe('R2', 100);
    t += RUN_PEAK_STALE_MS / 2;
    peaks.observe('R3', 200);
    expect(peaks.size).toBe(3);
    t += RUN_PEAK_STALE_MS / 2 + 1;
    peaks.observe('R3', 250);
    expect(peaks.size).toBe(1);
    expect(peaks.peak('R3')).toBe(250);
  });
});
