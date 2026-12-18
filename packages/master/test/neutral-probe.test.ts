import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MetricsCollector, realProbe } from '@vibem/node';
import { describe, expect, it } from 'vitest';
import { neutralProbe } from './neutral-probe.js';

// Task VM-515: in-process test nodes must not report the host's heat, or placement refuses runs at >= 80 °C.
describe('neutral probe of in-process test nodes (VM-515)', () => {
  it('reports no temperature and no throttling, whatever the host reads', async () => {
    await expect(neutralProbe.readdir('/sys/class/thermal')).rejects.toThrow();
    await expect(neutralProbe.readFile('/sys/class/thermal/thermal_zone0/temp')).rejects.toThrow();
    await expect(neutralProbe.readdir('/sys/class/hwmon')).rejects.toThrow();
    await expect(neutralProbe.exec('vcgencmd', ['get_throttled'], 1000)).rejects.toThrow();
    const hb = await new MetricsCollector({ probe: neutralProbe, slowEveryMs: 60_000 }).collect();
    expect(hb.temperature).toBeNull();
    expect(hb.throttling).toBeNull();
    expect(hb.ram).toBeDefined();
  });

  it('reports no load, so a busy host never makes placement refuse a test run as overloaded (VM-1070)', async () => {
    expect(neutralProbe.loadavg()).toEqual([0, 0, 0]);
    const hb = await new MetricsCollector({ probe: neutralProbe, slowEveryMs: 60_000 }).collect();
    expect(hb.load).toEqual([0, 0, 0]);
  });

  it('reports fixed roomy RAM and no memory pressure, so a busy host never refuses a test run for memory (VM-2127)', async () => {
    // A busy host: 1 GiB free and memory under pressure (the gate's runs failed at 1437–2058 MB free).
    const real = { memory: realProbe.memory, memoryPressure: realProbe.memoryPressure };
    realProbe.memory = () => ({ total: 8 * 1024 ** 3, free: 1024 ** 3 });
    realProbe.memoryPressure = () => 'some avg10=40.00 avg60=30.00 avg300=10.00 total=1\n';
    try {
      const hb = await new MetricsCollector({ probe: neutralProbe, slowEveryMs: 60_000 }).collect();
      expect(hb.ram).toEqual({ total_mb: 16_384, free_mb: 12_288 });
      expect(hb.memory_pressure).toBeUndefined();
    } finally {
      Object.assign(realProbe, real);
    }
  });

  it('every test that starts an in-process local node passes a probe', () => {
    const root = join(import.meta.dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === 'dist') continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name)) files.push(p);
      }
    };
    walk(join(root, 'test'));
    walk(join(root, 'src'));
    const missing: string[] = [];
    for (const file of files) {
      if (/[/\\]src[/\\](server|nodes[/\\]local)\.ts$/.test(file) || file.endsWith('neutral-probe.test.ts')) continue;
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/startLocalNode\(\{([\s\S]*?)\n\s*\}\);/g)) {
        if (!/\bprobe\s*[:,]/.test(m[1]!)) missing.push(relative(root, file));
      }
    }
    expect(missing).toEqual([]);
  });
});
