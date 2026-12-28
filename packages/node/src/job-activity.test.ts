// VM-3090: which background jobs of a finished turn are still working, from real processes and from recorded samples.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACTIVITY_SCRIPT, jobWorked, parseActivity, type ActivitySample } from './job-activity.js';
import { commandRuns } from './runs.js';
import { claudeShellScript } from '../test/claude-shell.js';

const sh = promisify(execFile);

interface P {
  pid: number;
  ppid: number;
  ticks?: number;
  children?: number;
  cmd?: string;
  sock?: string;
  file?: [size: number, name: string];
  group?: string;
}
/** Output of the script for these processes; inode 900 listens. */
const sample = (at: number, procs: P[], unit?: string) =>
  parseActivity(
    [
      '--procs',
      ...procs.map(
        (p) =>
          `${p.pid}\t${p.pid} (a b) S ${p.ppid} 0 0 0 0 0 0 0 0 0 ${p.ticks ?? 0} 0 ${p.children ?? 0} 0 0 0 1 0 5\t0\t${p.sock ?? ''}\t${p.cmd ?? 'x'}`,
      ),
      '--uptime',
      '10 10',
      '--tcp',
      '0: 00000000:0BB8 00000000:0000 0A 0:0 0:0 0 1000 0 900',
      '--files',
      ...procs.filter((p) => p.file).map((p) => `${p.pid} ${p.file![0]} ${p.file![1]}`),
      '--cgroups',
      ...procs.filter((p) => p.group).map((p) => `${p.pid} 0::${p.group}`),
      '',
    ].join('\n'),
    at,
    unit,
  )!;
const isJob = (cmd: string) => cmd.includes('gate.sh');
const worked = (before: P[], after: P[]) => jobWorked(sample(0, before), sample(60_000, after), isJob);
const root = { pid: 30, ppid: 21, cmd: 'bash -c gate.sh' };

describe('jobWorked (VM-3090)', () => {
  it('CPU of the whole tree counts, also of children that ended', () => {
    expect(worked([root], [root, { pid: 31, ppid: 30 }, { pid: 32, ppid: 31, ticks: 400 }])).toBe(true);
    expect(worked([root], [{ ...root, children: 400 }])).toBe(true);
  });

  it('an idle tree, a gone one and work outside of it do not', () => {
    expect(worked([{ ...root, ticks: 5000 }], [{ ...root, ticks: 5010 }])).toBe(false);
    expect(worked([root], [{ pid: 40, ppid: 21, ticks: 900 }])).toBe(false);
    expect(worked([root], [root, { pid: 40, ppid: 21, ticks: 900 }])).toBe(false);
  });

  it('growing output counts, unchanged output does not', () => {
    const out = (size: number): P => ({ ...root, file: [size, '1:2'] });
    expect(worked([out(10)], [out(11)])).toBe(true);
    expect(worked([out(10)], [out(10)])).toBe(false);
  });

  it('a server does not: neither its CPU, its children nor its log; work beside it does', () => {
    const server = (ticks: number, size: number): P[] => [
      { ...root, file: [size, '1:2'] },
      { pid: 31, ppid: 30, ticks, sock: '[900]' },
      { pid: 32, ppid: 31, ticks },
    ];
    expect(worked(server(0, 1), server(5000, 99))).toBe(false);
    expect(worked(server(0, 1), [...server(0, 1), { pid: 33, ppid: 30, ticks: 5000 }])).toBe(true);
  });

  it('a host run looks at its own unit only', () => {
    const procs: P[] = [
      { ...root, group: '/system.slice/vibem-run-a.service' },
      { pid: 50, ppid: 1, cmd: 'bash -c gate.sh', ticks: 900, group: '/system.slice/vibem-run-b.service' },
    ];
    expect(sample(0, procs, 'vibem-run-a').procs.map((p) => p.pid)).toEqual([30]);
  });

  it('no processes (no /proc) = unknown', () => {
    expect(parseActivity('--procs\n--uptime\n--tcp\n--files\n--cgroups\n', 0)).toBeNull();
  });
});

describe.skipIf(process.platform !== 'linux')('with real processes (VM-3090)', () => {
  let dir: string;
  const started: ChildProcess[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-activity-'));
  });
  afterEach(() => {
    for (const c of started.splice(0)) process.kill(-c.pid!, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  const take = async (): Promise<ActivitySample> =>
    parseActivity((await sh('sh', ['-c', ACTIVITY_SCRIPT], { maxBuffer: 1 << 26 })).stdout, Date.now())!;
  const job = (name: string, script: string) => {
    const out = openSync(join(dir, name), 'w');
    started.push(
      spawn('sh', ['-c', `: ${dir}/${name}; ${script}; :`], { detached: true, stdio: ['ignore', out, out] }),
    );
    return (cmd: string) => cmd.startsWith('sh -c :') && cmd.includes(`${dir}/${name};`);
  };

  it('tells a busy, a printing and an idle command apart', async () => {
    const busy = job('busy', 'while :; do :; done');
    const prints = job('prints', 'while :; do echo x; sleep 0.05; done');
    const idle = job('idle', 'sleep 600');
    const first = await take();
    let now = first;
    const deadline = Date.now() + 10_000;
    do now = await take();
    while (!(jobWorked(first, now, busy) && jobWorked(first, now, prints)) && Date.now() < deadline);
    expect([busy, prints, idle].map((j) => jobWorked(first, now, j))).toEqual([true, true, false]);
  });

  it('finds the command behind the long shell setup Claude Code puts before it', async () => {
    const start = (command: string) => {
      const script = claudeShellScript(command);
      expect(script.lastIndexOf('eval ')).toBeGreaterThan(1000);
      started.push(spawn('bash', ['-c', script], { detached: true, stdio: 'ignore' }));
      return (cmd: string) => commandRuns(cmd, command);
    };
    const busy = start(`: '${dir}/b'; end=$((SECONDS+60)); while [ $SECONDS -lt $end ]; do :; done; echo "done"`);
    const idle = start(`: '${dir}/i'; sleep 600; echo "done"`);
    const first = await take();
    let now = first;
    const deadline = Date.now() + 10_000;
    do now = await take();
    while (!jobWorked(first, now, busy) && Date.now() < deadline);
    expect(now.procs.some((p) => idle(p.cmd))).toBe(true);
    expect([busy, idle].map((j) => jobWorked(first, now, j))).toEqual([true, false]);
  });
});
