// Why the previous node process ended (task VM-528): clean stop, crash with its error, or killed without a word.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  installCrashRecorder,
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
