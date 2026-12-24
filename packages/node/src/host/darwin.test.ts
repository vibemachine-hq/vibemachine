import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeSpec } from '@vibem/shared';
import {
  darwinCommands,
  darwinIsolationGaps,
  DarwinHostRuntime,
  NO_NETWORK_PROFILE,
  pathMapper,
  SANDBOX_EXEC,
  type DarwinCommands,
  type DarwinSpawnOptions,
} from './darwin.js';
import { HostSetups } from './setup.js';

const lines = async (h: { output(): AsyncIterable<string> }) => {
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return out;
};

describe('pathMapper (VM-2167)', () => {
  it('maps whole path components, longest target first', () => {
    const map = pathMapper([
      ['/vibem/cache', '/data/cache'],
      ['/vibem/cache-seed', '/data/seed'],
      ['/vibem/tools', '/data/tools'],
    ]);
    expect(map('/vibem/tools/bin/claude')).toBe('/data/tools/bin/claude');
    expect(map('PATH=/vibem/tools/bin:/usr/bin')).toBe('PATH=/data/tools/bin:/usr/bin');
    expect(map('/vibem/cache-seed/x and /vibem/cache')).toBe('/data/seed/x and /data/cache');
    expect(map('/vibem/toolsx /a/vibem/tools')).toBe('/vibem/toolsx /a/vibem/tools');
    expect(map('cd "/vibem/tools"')).toBe('cd "/data/tools"');
  });
});

describe('darwinIsolationGaps (VM-2167)', () => {
  const spec: RuntimeSpec = {
    runId: '01RUN',
    image: 'host',
    env: {},
    argv: ['true'],
    cwd: '/w',
    user: '502:20',
    limits: { memoryMb: 4096, cpus: 2, pids: 1024 },
    mounts: [{ source: '/s', target: '/vibem/tools', readonly: true }],
  };

  it('lists the limits, privileges, mounts and network macOS cannot enforce', () => {
    const gaps = darwinIsolationGaps(spec, { root: true, sandbox: true });
    expect(gaps).toEqual([
      'memory limit 4096 MB not enforced (no cgroups on macOS)',
      'CPU limit 2 not enforced (no cgroups on macOS)',
      'process limit 1024 not enforced (no cgroups on macOS)',
      'NoNewPrivileges not available on macOS',
      'read-only mounts not enforced (mapped paths, Unix permissions only)',
      'no private /tmp or mount namespace (container paths mapped to host paths)',
      'shares the Mac network (no network namespace)',
    ]);
    const none = darwinIsolationGaps(
      { ...spec, network: 'none', limits: {}, mounts: [] },
      { root: false, sandbox: false },
    );
    expect(none).toEqual([
      'runs as the node user (the node is not root: no separate run user)',
      'no private /tmp or mount namespace (container paths mapped to host paths)',
      'network none not enforced (no sandbox-exec)',
    ]);
    expect(darwinIsolationGaps({ ...spec, network: 'none' }, { root: true, sandbox: true })).not.toContain(
      'network none not enforced (no sandbox-exec)',
    );
  });
});

describe('DarwinHostRuntime (VM-2167)', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vibem-darwin-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const me = `${process.getuid!()}:${process.getgid!()}`;

  it('runs a session in its run dir with mapped paths, files, home links and secrets; cleans up after', async () => {
    const tools = join(root, 'tools');
    const account = join(root, 'account');
    const ws = join(root, 'ws');
    for (const d of [tools, account, ws]) mkdirSync(d, { recursive: true });
    writeFileSync(join(tools, 'hello'), 'tool');
    writeFileSync(join(account, 'x'), 'acct');
    const rt = new DarwinHostRuntime({ stateDir: join(root, 'state'), root: false, sandbox: false });
    const h = await rt.start({
      runId: '01RUNA',
      image: 'host',
      argv: [
        'sh',
        '-c',
        'echo "home=$HOME"; echo "tmp=$TMPDIR"; cat /vibem/tools/hello; echo; cat /etc/vibem/note; echo; ' +
          'cat "$HOME/.claude/x"; echo; echo "tok=$TOKEN"; echo "p=$TOOLS"; pwd; ' +
          'command -v git-remote-vibem-push-denied',
      ],
      env: { TOOLS: '/vibem/tools/bin' },
      secretEnv: { TOKEN: 's3cr3t' }, // secret-scan: allow (fake)
      cwd: ws,
      user: me,
      files: { '/etc/vibem/note': 'note', '/home/vibem/.gitconfig': '[user]\n' },
      mounts: [
        { source: tools, target: '/vibem/tools', readonly: true },
        { source: account, target: '/home/vibem/.claude', readonly: false },
      ],
    });
    const dir = rt.runDir('vibem-run-01runa');
    expect(readlinkSync(join(dir, 'home', '.claude'))).toBe(account);
    const out = await lines(h);
    const exit = await h.wait();
    expect(exit).toMatchObject({ exitCode: 0, killed: false });
    expect(out).toContain(`home=${join(dir, 'home')}`);
    expect(out).toContain(`tmp=${join(dir, 'tmp')}/`);
    expect(out).toContain('tool');
    expect(out).toContain('note');
    expect(out).toContain('acct');
    expect(out).toContain('tok=s3cr3t');
    expect(out).toContain(`p=${tools}/bin`);
    expect(out).toContain(ws);
    expect(out).toContain(join(dir, 'bin', 'git-remote-vibem-push-denied'));
    expect(await rt.list()).toEqual([]);
  });

  it('reports exit codes and stops the whole process group', async () => {
    const rt = new DarwinHostRuntime({ stateDir: join(root, 'state'), root: false, sandbox: false });
    const failed = await rt.start({ runId: '01RUNB', image: 'host', env: {}, argv: ['sh', '-c', 'exit 3'], cwd: root });
    await lines(failed);
    expect((await failed.wait()).exitCode).toBe(3);
    const long = await rt.start({
      runId: '01RUNC',
      image: 'host',
      env: {},
      argv: ['sh', '-c', 'trap "" INT; echo ready; sleep 30 & sleep 30; wait'],
      cwd: root,
      labels: { 'vibem.run': '01RUNC' },
    });
    expect((await rt.list()).map((i) => [i.runId, i.state])).toEqual([['01RUNC', 'running']]);
    // Not before the shell ignores SIGINT: an earlier one ends it gracefully with 130 (VM-2369).
    expect((await long.output()[Symbol.asyncIterator]().next()).value).toBe('ready');
    const exit = await long.stop(200);
    expect(exit).toMatchObject({ killed: true, signal: 'SIGKILL', exitCode: 137 });
  });

  it('refuses restricted egress and a foreign run user on a node that is not root', async () => {
    const rt = new DarwinHostRuntime({ stateDir: join(root, 'state'), root: false, sandbox: false });
    const base = { runId: '01RUND', image: 'host', env: {}, argv: ['true'], cwd: root };
    await expect(rt.start({ ...base, egress: { allow: ['example.com'] } } as unknown as RuntimeSpec)).rejects.toThrow(
      /egress/,
    );
    await expect(rt.start({ ...base, user: '99999:99999' })).rejects.toThrow(/not root/);
  });

  it('root node: hands the run dir and rw mounts to the run user, sandboxes network none, grants and revokes sudo', async () => {
    const calls: string[][] = [];
    const spawned: { argv: readonly string[]; opts: DarwinSpawnOptions }[] = [];
    const real = darwinCommands();
    const fake: DarwinCommands = {
      spawn: (argv, opts) => {
        spawned.push({ argv, opts });
        // Run something harmless as ourselves instead.
        return real.spawn(['true'], { cwd: opts.cwd, env: opts.env });
      },
      run: (argv) => {
        calls.push([...argv]);
        return Promise.resolve({ code: 0, stdout: '', stderr: '' });
      },
      killGroup: () => false,
      alive: () => false,
    };
    const cache = join(root, 'cache');
    mkdirSync(cache);
    const rt = new DarwinHostRuntime({
      stateDir: join(root, 'state'),
      root: true,
      sandbox: true,
      commands: fake,
      sudoersDir: join(root, 'sudoers.d'),
    });
    const h = await rt.start({
      runId: '01RUNE',
      image: 'host',
      env: {},
      argv: ['git', 'status'],
      cwd: root,
      user: '502:20',
      network: 'none',
      fullAccess: true,
      mounts: [{ source: cache, target: '/vibem/cache', readonly: false }],
    });
    await lines(h);
    await h.wait();
    expect(spawned[0]!.opts).toMatchObject({ uid: 502, gid: 20 });
    expect(spawned[0]!.argv.slice(0, 3)).toEqual([SANDBOX_EXEC, '-p', NO_NETWORK_PROFILE]);
    const dir = rt.runDir('vibem-run-01rune');
    expect(calls).toContainEqual(['chown', '-R', '502:20', dir]);
    expect(calls).toContainEqual(['chown', '-R', '502:20', cache]);
    expect(calls.find((c) => c[0] === 'install')).toEqual([
      'install',
      '-o',
      'root',
      '-g',
      'wheel',
      '-m',
      '0440',
      join(dir, 'sudoers'),
      join(root, 'sudoers.d', 'vibem-full-vibem-run-01rune'),
    ]);
    expect(calls).toContainEqual(['rm', '-f', join(root, 'sudoers.d', 'vibem-full-vibem-run-01rune')]);
  });

  it('reaps sessions of runs that are no longer active', async () => {
    const rt = new DarwinHostRuntime({ stateDir: join(root, 'state'), root: false, sandbox: false });
    const h = await rt.start({
      runId: '01RUNF',
      image: 'host',
      env: {},
      argv: ['sleep', '30'],
      cwd: root,
      labels: { 'vibem.run': '01RUNF' },
    });
    const reaped = await rt.reapOrphans(new Set());
    expect(reaped.map((r) => r.runId)).toEqual(['01RUNF']);
    expect((await h.wait()).signal).toBe('SIGKILL');
    expect(await rt.list()).toEqual([]);
  });
});

/** Whether a process group has a member; a killed one is gone within milliseconds. */
const alive = (pgid: number) => darwinCommands().alive(pgid);
const gone = (pgid: number) => vi.waitFor(() => expect(alive(pgid)).toBe(false), { timeout: 5000, interval: 10 });

describe('a session ends with its main process (VM-2419)', () => {
  let dir: string;
  let rt: DarwinHostRuntime;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-darwin-'));
    rt = new DarwinHostRuntime({ stateDir: dir, root: false, sandbox: false, sudoersDir: join(dir, 'sudoers.d') });
  });
  afterEach(async () => {
    await rt.reapOrphans(new Set());
    rmSync(dir, { recursive: true, force: true });
  });
  const spec = { runId: 'R1', image: 'host', env: {}, cwd: '/' };

  it('a background program that holds its output is killed with it, and everything written is read', async () => {
    const h = await rt.start({ ...spec, argv: ['sh', '-c', 'sleep 60 & echo $!; seq 20000; exit 4'] });
    const out = await lines(h);
    expect(await h.wait()).toMatchObject({ exitCode: 4, killed: false });
    expect(out).toHaveLength(20001);
    await vi.waitFor(() => expect(() => process.kill(Number(out[0]), 0)).toThrow(), { timeout: 5000, interval: 10 });
  });

  it("a project's setup script that starts a server does not block its runs", async () => {
    const setups = new HostSetups(join(dir, 'setups'));
    const script = { script: 'sleep 60 &\necho server started\n', sha256: 'ab'.repeat(32) };
    const res = await setups.ensure('P1', script, rt, { ...spec, argv: ['true'] }, 'config');
    expect(res).toMatchObject({ ran: true, ok: true });
  });

  it('the output of a program that left the group is closed after the grace time', async () => {
    const quick = new DarwinHostRuntime({ stateDir: join(dir, 'q'), root: false, sandbox: false, outputGraceMs: 50 });
    // `set -m` gives the background job a process group of its own.
    const h = await quick.start({ ...spec, argv: ['bash', '-c', 'set -m; sleep 60 & echo $!'] });
    const out = await lines(h);
    try {
      expect(await h.wait()).toMatchObject({ exitCode: 0, killed: false });
    } finally {
      process.kill(Number(out[0]), 'SIGKILL');
    }
  });

  it('a stop after the end signals nothing: the number may be taken again', async () => {
    const real = darwinCommands();
    const signals: string[] = [];
    const commands: DarwinCommands = {
      ...real,
      killGroup: (pgid, signal) => {
        signals.push(signal);
        return real.killGroup(pgid, signal);
      },
    };
    const own = new DarwinHostRuntime({ stateDir: join(dir, 'o'), root: false, sandbox: false, commands });
    const h = await own.start({ ...spec, argv: ['true'] });
    await h.wait();
    signals.length = 0;
    expect(await h.stop(10)).toMatchObject({ exitCode: 0, killed: false });
    expect(signals).toEqual([]);
  });
});

describe('a restarted node kills only its own sessions (VM-2419)', () => {
  const FILE = 'vibem-run-r1.json';
  let dir: string;
  let first: DarwinHostRuntime;
  let foreign: ChildProcess | undefined;
  let boot: string;
  /** The groups that got a signal. */
  let signalled: number[];
  const runtime = (name: string) => {
    const real = darwinCommands();
    return new DarwinHostRuntime({
      stateDir: join(dir, name),
      root: false,
      sandbox: false,
      sudoersDir: join(dir, 'sudoers.d'),
      commands: {
        ...real,
        killGroup: (pgid, signal) => {
          signalled.push(pgid);
          return real.killGroup(pgid, signal);
        },
        run: (argv) =>
          argv[0] === 'sysctl' ? Promise.resolve({ code: 0, stdout: `${boot}\n`, stderr: '' }) : real.run(argv),
      },
    });
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-darwin-'));
    boot = 'BOOT-1';
    signalled = [];
    first = runtime('first');
    foreign = undefined;
  });
  afterEach(async () => {
    foreign?.kill('SIGKILL');
    boot = 'BOOT-1';
    await first.reapOrphans(new Set());
    rmSync(dir, { recursive: true, force: true });
  });

  interface State {
    pgid: number;
    leader: { boot: string; startedAt: number };
  }
  /** A session of the node before the restart, with the state file it wrote. */
  async function session(): Promise<State> {
    await first.start({ runId: 'R1', image: 'host', argv: ['sleep', '60'], env: {}, cwd: '/' });
    return JSON.parse(readFileSync(join(dir, 'first', 'units', FILE), 'utf8')) as State;
  }
  /** The state dir the restarted node finds. */
  function leave(state: object) {
    mkdirSync(join(dir, 'second', 'units'), { recursive: true });
    writeFileSync(join(dir, 'second', 'units', FILE), JSON.stringify(state));
  }
  /** Somebody else's program that got the session's number; the session started 10 s before it. */
  function reused(state: State): object {
    foreign = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    return { ...state, pgid: foreign.pid, leader: { ...state.leader, startedAt: state.leader.startedAt - 10 } };
  }
  it('ends the session the node left behind', async () => {
    const state = await session();
    leave(state);
    const second = runtime('second');
    expect((await second.list()).map((i) => i.state)).toEqual(['running']);
    await second.reapOrphans(new Set());
    await gone(state.pgid);
  });

  it('leaves a foreign process group with a reused number alone and removes the file', async () => {
    leave(reused(await session()));
    const second = runtime('second');
    expect((await second.list()).map((i) => i.state)).toEqual(['exited']);
    expect((await second.reapOrphans(new Set())).map((r) => r.runId)).toEqual(['R1']);
    expect(signalled).not.toContain(foreign!.pid);
    expect(await second.list()).toEqual([]);
  });

  it('so does a new session of the same run', async () => {
    leave(reused(await session()));
    const h = await runtime('second').start({ runId: 'R1', image: 'host', argv: ['true'], env: {}, cwd: '/' });
    await h.wait();
    expect(signalled).not.toContain(foreign!.pid);
  });

  it('kills nothing after a reboot or without a stored identity', async () => {
    const state = await session();
    boot = 'BOOT-2';
    leave(state);
    await runtime('second').reapOrphans(new Set());
    expect(signalled).toEqual([]);
    expect(alive(state.pgid)).toBe(true);
    boot = 'BOOT-1';
    leave({ ...state, leader: undefined });
    await runtime('second').reapOrphans(new Set());
    expect(signalled).toEqual([]);
    expect(alive(state.pgid)).toBe(true);
  });
});
