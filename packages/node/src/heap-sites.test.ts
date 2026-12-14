import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HEAP_SITES_KEPT,
  HeapSiteWatch,
  heapSites,
  newestHeapSites,
  v8SamplingProfiler,
  type ProfileNode,
  type SamplingProfiler,
} from './heap-sites.js';

const MB = 1024 * 1024;
const frame = (functionName: string, url = '', lineNumber = 0) => ({ functionName, url, lineNumber });
const node = (callFrame: ProfileNode['callFrame'], selfSize: number, children: ProfileNode[] = []): ProfileNode => ({
  callFrame,
  selfSize,
  children,
});

describe('heap sites (VM-1917)', () => {
  it('sums the live bytes per innermost frame and the first frame of the node’s own code', () => {
    const own = frame('FrameDecoder.push', 'file:///app/node/dist/docker/engine.js', 553);
    const head = node(frame('(root)'), 0, [
      node(own, 0, [node(frame('concat', 'node:buffer', 10), 40 * MB), node(frame('slice', 'node:buffer', 3), 2 * MB)]),
      node(frame('append', 'file:///app/node/dist/spool.js', 9), 0, [
        node(frame('stringify'), 0, [node(frame('concat', 'node:buffer', 10), 5 * MB)]),
      ]),
      node(frame('(idle)'), 1 * MB),
    ]);
    const sites = heapSites(head);
    expect(sites.map((s) => [s.site, s.bytes / MB])).toEqual([
      ['concat (node:buffer:11) ← FrameDecoder.push (engine.js:554)', 40],
      ['concat (node:buffer:11) ← append (spool.js:10)', 5],
      ['slice (node:buffer:4) ← FrameDecoder.push (engine.js:554)', 2],
      ['(idle)', 1],
    ]);
  });

  it('writes the top sites once per threshold, logs them and keeps the newest files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-heap-sites-'));
    const log: string[] = [];
    let live = 100 * MB;
    let t = Date.parse('2026-12-14T04:00:00Z');
    const profiler: SamplingProfiler = {
      start: async () => undefined,
      stop: () => undefined,
      profile: async () =>
        node(frame('(root)'), 0, [
          node(frame('pump', 'file:///app/node/dist/runs.js', 41), 0, [node(frame('readline'), live * 0.7)]),
        ]),
    };
    const watch = new HeapSiteWatch({
      dir,
      log: (m) => log.push(m),
      profiler,
      live: () => live,
      limit: () => 780 * MB,
      now: () => (t += 60_000),
    });
    expect(await watch.check()).toBeNull(); // 13 %
    live = 400 * MB; // 51 %
    const first = await watch.check();
    expect(first).toMatchObject({ heap_live_mb: 400, heap_limit_mb: 780, threshold: 0.5 });
    expect(first!.sites[0]).toEqual({ site: 'readline ← pump (runs.js:42)', mb: 280 });
    expect(log[0]).toBe(
      'node heap: 400 of 780 MB live (over 50 %); by allocation site: readline ← pump (runs.js:42) 280 MB',
    );
    expect(await watch.check()).toBeNull(); // the same threshold once
    live = 700 * MB; // 90 %: straight past 65 and 80 — one file, the highest threshold
    expect((await watch.check())!.threshold).toBe(0.8);
    live = 200 * MB; // fell well below: 50 % is armed again
    expect(await watch.check()).toBeNull();
    live = 420 * MB;
    expect((await watch.check())!.threshold).toBe(0.5);
    live = 700 * MB;
    expect((await watch.check())!.threshold).toBe(0.8);
    const files = readdirSync(dir).filter((f) => f.startsWith('heap-sites.'));
    expect(files).toHaveLength(HEAP_SITES_KEPT);
    expect((readFileSync(join(dir, files.sort().at(-1)!), 'utf8').match(/"threshold":0.8/) ?? []).length).toBe(1);
  });

  it('newestHeapSites reads the newest file written since a time, null before or without one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-heap-sites-'));
    expect(newestHeapSites(dir, 0)).toBeNull();
    const write = (name: string, mb: number, at: number) => {
      const file = join(dir, name);
      writeFileSync(file, JSON.stringify({ at: '', heap_live_mb: mb, heap_limit_mb: 780, threshold: 0.5, sites: [] }));
      utimesSync(file, new Date(at), new Date(at));
    };
    write('heap-sites.a.json', 400, 1_000_000);
    write('heap-sites.b.json', 600, 2_000_000);
    expect(newestHeapSites(dir, 0)!.heap_live_mb).toBe(600);
    expect(newestHeapSites(dir, 3_000_000)).toBeNull();
  });

  it('V8’s sampling profiler names the function that holds live memory', async () => {
    const profiler = v8SamplingProfiler(16 * 1024);
    await profiler.start();
    const held: number[][] = [];
    function retainBigArrays() {
      // Flat arrays (a padded string would be a rope of a few small parts).
      for (let i = 0; i < 400; i++) held.push(new Array<number>(16 * 1024).fill(i + 0.5));
    }
    retainBigArrays();
    try {
      const sites = heapSites(await profiler.profile());
      const mine = sites.filter((s) => s.site.includes('retainBigArrays')).reduce((n, s) => n + s.bytes, 0);
      expect(mine).toBeGreaterThan(20 * MB);
      expect(sites[0]!.site).toContain('retainBigArrays');
    } finally {
      profiler.stop();
    }
    expect(held).toHaveLength(400);
  });
});
