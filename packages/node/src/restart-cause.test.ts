// Why the previous node process ended (task VM-528): clean stop, crash with its error, or killed without a word.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  installCrashRecorder,
  installFatalReports,
  REPORTS_KEPT,
  markCleanExit,
  notePreviousExit,
  ownMemoryLimitMb,
  recordCrash,
} from './restart-cause.js';

let dir: string;
const T0 = Date.parse('2026-12-02T21:55:44.000Z');

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), 'vibem-restart-')), 'process');
});
afterEach(async () => {
  await rm(join(dir, '..'), { recursive: true, force: true });
});

describe('restart cause (VM-528)', () => {
  it('first start and a clean stop report nothing; a process that never stopped cleanly was killed', () => {
    expect(notePreviousExit(dir, { now: () => T0, memoryLimitMb: 256 })).toBeNull();
    markCleanExit(dir);
    expect(notePreviousExit(dir, { now: () => T0 + 1000, memoryLimitMb: 256 })).toBeNull();
    // No clean stop: the next start says so, with the node's memory limit as the likely suspect.
    const killed = notePreviousExit(dir, { now: () => T0 + 2000, memoryLimitMb: 256 });
    expect(killed).toMatchObject({ cause: 'killed', at: null });
    expect(killed!.detail).toMatch(/started 2026-12-02T21:55:45\.000Z\) was killed without a clean stop/);
    expect(killed!.detail).toContain('its memory limit is 256 MB');
    expect(notePreviousExit(dir, { memoryLimitMb: null })!.detail).not.toContain('memory limit');
  });

  it('a recorded crash is reported once with its error', async () => {
    notePreviousExit(dir, { now: () => T0 });
    recordCrash(dir, new Error('boom in run start'), () => T0 + 5000);
    const crash = notePreviousExit(dir, { now: () => T0 + 9000 });
    expect(crash).toMatchObject({ cause: 'crash', at: '2026-12-02T21:55:49.000Z' });
    expect(crash!.detail).toContain('the previous node process crashed: Error: boom in run start');
    // The crash record is consumed; the marker of this process stays.
    expect(notePreviousExit(dir, { now: () => T0 + 10_000, memoryLimitMb: null })!.cause).toBe('killed');
    expect(JSON.parse(await readFile(join(dir, 'running.json'), 'utf8'))).toMatchObject({ pid: process.pid });
  });

  it('the crash recorder writes the record and exits 1 on an unhandled rejection', () => {
    notePreviousExit(dir, { now: () => T0 });
    const logs: string[] = [];
    const exits: number[] = [];
    const before = process.listeners('unhandledRejection').length;
    const uninstall = installCrashRecorder(
      dir,
      (m) => logs.push(m),
      (c) => exits.push(c),
    );
    const handler = process.listeners('unhandledRejection').at(-1)! as (err: unknown) => void;
    uninstall();
    expect(process.listeners('unhandledRejection')).toHaveLength(before);
    handler(new Error('unhandled spool write'));
    expect(exits).toEqual([1]);
    expect(logs[0]).toMatch(/^node crashed: Error: unhandled spool write/);
    expect(notePreviousExit(dir)!.detail).toContain('unhandled spool write');
  });

  it('reads the cgroup v2 memory limit; max or unreadable is unknown', () => {
    expect(ownMemoryLimitMb(() => '268435456\n')).toBe(256);
    expect(ownMemoryLimitMb(() => 'max\n')).toBeNull();
    expect(
      ownMemoryLimitMb(() => {
        throw new Error('ENOENT');
      }),
    ).toBeNull();
  });
});

describe('diagnostic report of a fatal error (VM-602)', () => {
  const report = (o: { event?: string; env?: boolean } = {}) =>
    JSON.stringify({
      header: {
        event: o.event ?? 'Allocation failed - JavaScript heap out of memory',
        trigger: 'OOMError',
        dumpEventTime: '2026-12-02T22:10:00Z',
      },
      javascriptHeap: {
        usedMemory: 379 * 1048576,
        memoryLimit: 384 * 1048576,
        heapSpaces: {
          old_space: { used: 363 * 1048576 },
          large_object_space: { used: 15 * 1048576 },
          new_space: { used: 0 },
        },
      },
      resourceUsage: { rss: String(450 * 1048576) },
      ...(o.env !== false ? { environmentVariables: { VIBEM_JOIN_TOKEN: 'vbm_join_secret' } } : {}),
    });

  it('a V8 abort with a report is a crash with the heap figures; the env is stripped, the file private', async () => {
    notePreviousExit(dir, { now: () => Date.now() - 60_000 });
    const file = join(dir, 'report.20261202.221000.42.0.001.json');
    writeFileSync(file, report(), { mode: 0o644 });
    // Dumped 30 s ago; stripping the env must keep that time (VM-681: a rewrite stamped it newer than this start).
    const dumped = Math.floor(Date.now() / 1000) - 30;
    utimesSync(file, dumped, dumped);
    const exit = notePreviousExit(dir, { memoryLimitMb: 512 });
    expect(exit).toMatchObject({ cause: 'crash', at: '2026-12-02T22:10:00.000Z' });
    expect(exit!.detail).toBe(
      'the previous node process died of a fatal error: JavaScript heap out of memory (heap 379 of 384 MB used; ' +
        `old 363 MB, large object 15 MB; RSS 450 MB) — report ${file}`,
    );
    const kept = await readFile(file, 'utf8');
    expect(kept).not.toContain('vbm_join_secret');
    expect(JSON.parse(kept).javascriptHeap.usedMemory).toBe(379 * 1048576);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file).mtimeMs).toBe(dumped * 1000);
    // The report is the previous process's only: the next unclean stop without one is a kill again.
    expect(notePreviousExit(dir, { memoryLimitMb: 512 })).toMatchObject({ cause: 'killed' });
  });

  it('names the live heap by allocation site the previous process wrote near the limit (VM-1917)', () => {
    notePreviousExit(dir, { now: () => Date.now() - 60_000 });
    const sites = {
      at: '2026-12-14T04:12:30.000Z',
      heap_live_mb: 640,
      heap_limit_mb: 780,
      threshold: 0.8,
      sites: [
        { site: 'readline ← pump (runs.js:42)', mb: 310 },
        { site: 'stringify ← send (agent.js:1730)', mb: 120.5 },
        { site: 'parse ← parse (claude.js:88)', mb: 40 },
        { site: 'other', mb: 1 },
      ],
    };
    writeFileSync(join(dir, 'heap-sites.20261214T041230000Z.json'), JSON.stringify(sites));
    const file = join(dir, 'report.20261214.041246.7.0.001.json');
    writeFileSync(file, report());
    const exit = notePreviousExit(dir, { memoryLimitMb: 1024 });
    expect(exit!.detail).toBe(
      'the previous node process died of a fatal error: JavaScript heap out of memory (heap 379 of 384 MB used; ' +
        'old 363 MB, large object 15 MB; RSS 450 MB); live heap by allocation site at 640 MB (2026-12-14T04:12:30.000Z): ' +
        'readline ← pump (runs.js:42) 310 MB, stringify ← send (agent.js:1730) 120.5 MB, parse ← parse (claude.js:88) 40 MB' +
        ` — report ${file}`,
    );
  });

  it('keeps the newest reports only; one older than the previous start is not its cause', () => {
    mkdirSync(dir, { recursive: true });
    const old = Date.now() / 1000 - 3600;
    for (let i = 0; i < 5; i++) {
      const f = join(dir, `report.old.${i}.json`);
      writeFileSync(f, report({ env: false }));
      utimesSync(f, old + i, old + i);
    }
    notePreviousExit(dir, { now: () => Date.now() - 60_000 });
    expect(notePreviousExit(dir, { memoryLimitMb: null })).toMatchObject({ cause: 'killed' });
    expect(
      readdirSync(dir)
        .filter((f) => f.startsWith('report.'))
        .sort(),
    ).toEqual(['report.old.2.json', 'report.old.3.json', 'report.old.4.json']);
    expect(REPORTS_KEPT).toBe(3);
  });

  it('reads the report Node really writes when the heap runs out', async () => {
    mkdirSync(dir, { recursive: true });
    notePreviousExit(dir, { now: () => Date.now() - 1000 });
    const script =
      `process.report.directory = ${JSON.stringify(dir)}; process.report.compact = true;` +
      'process.report.reportOnFatalError = true; globalThis.a = [];' +
      'setInterval(() => { for (let k = 0; k < 20000; k++) a.push({ k, s: "x".repeat(40) + k }); }, 1);';
    const child = spawnSync(process.execPath, ['--report-exclude-env', '--max-old-space-size=32', '-e', script], {
      encoding: 'utf8',
      timeout: 60_000,
      // The abort may dump core into the working dir: the temp dir, never the repo.
      cwd: join(dir, '..'),
      env: { PATH: process.env.PATH ?? '', VIBEM_JOIN_TOKEN: 'vbm_join_secret' },
    });
    expect(child.status ?? child.signal).not.toBe(0);
    const exit = notePreviousExit(dir, { memoryLimitMb: null });
    expect(exit?.cause).toBe('crash');
    expect(exit!.detail).toMatch(/fatal error: .*heap out of memory \(heap \d+ of \d+ MB used; old \d+ MB/);
    const [file] = readdirSync(dir).filter((f) => f.startsWith('report.'));
    expect(await readFile(join(dir, file!), 'utf8')).not.toContain('vbm_join_secret');
  }, 90_000);

  it('the opt-out leaves the runtime alone', () => {
    expect(installFatalReports(dir, { VIBEM_NODE_REPORTS: '0' })).toBe(false);
  });
});
