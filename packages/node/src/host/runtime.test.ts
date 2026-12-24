// Host runtime (task 466) with a fake systemd: the wrapped command runs locally under /bin/sh with the unit's -E env;
// `systemctl` answers come from a table. The real systemd behaviour is covered by scripts/host-it.sh on the Pi.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OOM_MARKER } from '../docker/runtime.js';
import {
  HOST_HOME,
  HOST_IO_DIR,
  HOST_WRAPPER,
  HostRuntime,
  hostCommands,
  envFileLine,
  literalCommand,
  parseSystemdVersion,
  hostUnitArgs,
  hostUnitName,
  sudoersDropIn,
  type HostCommands,
} from './runtime.js';
import { fakeSystemd as killableSystemd } from '../../test/run-harness.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-host-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const base = { runId: '01RUN0000000000000000000AB', argv: ['true'], env: {}, cwd: '/work' };

describe('hostUnitArgs', () => {
  it('limits, user, binds, private roots, env', () => {
    const args = hostUnitArgs(
      {
        ...base,
        env: { PATH: '/vibem/tools/claude/1/bin:/usr/bin', A: 'x y' },
        user: '1000:1000',
        limits: { memoryMb: 2048, cpus: 1.5, pids: 512, diskGb: 10 },
        network: 'none',
        mounts: [
          { source: '/data/tools', target: '/vibem/tools', readonly: true },
          { source: '/ws/shop', target: '/ws/shop', readonly: false },
          { source: '/data/nix', target: '/nix' },
          { source: 'vibem-cache-p1', target: '/vibem/cache', type: 'volume', readonly: false },
        ],
      },
      { files: [{ source: '/state/f/0', target: '/tmp/vibem-mcp.json' }], envFile: '/state/secrets.env' },
      { exists: (p) => p === '/ws', volumeDir: (n) => `/state/volumes/${n}` },
    );
    const props = args.filter((_, i) => args[i - 1] === '-p');
    const env = args.filter((_, i) => args[i - 1] === '-E');
    expect(props).toEqual([
      'Description=VibeMachine run 01RUN0000000000000000000AB',
      'WorkingDirectory=/work',
      'User=1000',
      'Group=1000',
      'NoNewPrivileges=yes',
      'MemoryMax=2048M',
      'MemorySwapMax=0',
      'CPUQuota=150%',
      'TasksMax=512',
      'IOWeight=50',
      'LimitCORE=0',
      'OOMPolicy=continue',
      'PrivateNetwork=yes',
      'PrivateTmp=yes',
      `TemporaryFileSystem=${HOST_HOME}:mode=0700,uid=1000,gid=1000`,
      'TemporaryFileSystem=/nix:ro',
      'TemporaryFileSystem=/vibem:ro',
      'BindReadOnlyPaths=/data/tools:/vibem/tools',
      'BindPaths=/ws/shop:/ws/shop',
      'BindReadOnlyPaths=/data/nix:/nix',
      'BindPaths=/state/volumes/vibem-cache-p1:/vibem/cache',
      'BindReadOnlyPaths=/state/f/0:/tmp/vibem-mcp.json',
      'EnvironmentFile=/state/secrets.env',
    ]);
    expect(env).toEqual([`HOME=${HOST_HOME}`, 'PATH=/vibem/bin:/vibem/tools/claude/1/bin:/usr/bin', 'A=x y']);
  });

  it('run pressure settings (task VM-130): MemoryHigh, CPUWeight below the default 100, OOMScoreAdjust', () => {
    const args = hostUnitArgs(
      { ...base, limits: { memoryMb: 2048, memoryHighMb: 1946, cpus: 4, oomScoreAdj: 800, cpuShares: 256 } },
      { files: [], envFile: null },
      { exists: () => false },
    );
    const props = args.filter((_, i) => args[i - 1] === '-p');
    expect(props).toEqual(
      expect.arrayContaining(['MemoryMax=2048M', 'MemoryHigh=1946M', 'CPUWeight=10', 'OOMScoreAdjust=800']),
    );
  });

  it('/vibem is always a private tmpfs, even when it exists on the host', () => {
    const args = hostUnitArgs(
      { ...base, mounts: [{ source: '/data/tools', target: '/vibem/tools' }] },
      { files: [], envFile: null },
      { exists: () => true },
    );
    expect(args).toContain('TemporaryFileSystem=/vibem:ro');
  });

  it('root runs keep privileges; a run may set its own HOME; egress and bad env names are refused', () => {
    const root = hostUnitArgs({ ...base, user: '0:0', env: { HOME: '/home/vibem' } }, { files: [], envFile: null });
    expect(root).toContain('User=0');
    expect(root).not.toContain('NoNewPrivileges=yes');
    expect(root).not.toContain('PrivateNetwork=yes');
    expect(() => hostUnitArgs({ ...base, egress: { allow: ['example.com'] } }, { files: [], envFile: null })).toThrow(
      /docker runtime/,
    );
    expect(() => hostUnitArgs({ ...base, env: { 'A-B': '1' } }, { files: [], envFile: null })).toThrow(/env name/);
  });

  it('full machine access (VM-36): a non-root run may gain privileges (sudo); the drop-in names its user', () => {
    const full = hostUnitArgs({ ...base, user: '1000:1000', fullAccess: true }, { files: [], envFile: null });
    expect(full).toContain('User=1000');
    expect(full).not.toContain('NoNewPrivileges=yes');
    expect(hostUnitArgs({ ...base, user: '1000:1000' }, { files: [], envFile: null })).toContain('NoNewPrivileges=yes');
    expect(sudoersDropIn('01RUN', '1000')).toBe(
      '# VibeMachine: full machine access of run 01RUN (task VM-36); removed when the run ends.\n' +
        '#1000 ALL=(ALL:ALL) NOPASSWD: ALL\n',
    );
    expect(sudoersDropIn('01RUN', 'vibem')).toContain('\nvibem ALL=(ALL:ALL) NOPASSWD: ALL\n');
    expect(() => sudoersDropIn('01RUN', 'x ALL=(ALL) ALL\n#')).toThrow(/invalid run user/);
  });

  it('the wrapper leaves the exit code of its command in the io dir (VM-2285)', async () => {
    const r = spawnSync('/bin/sh', ['-c', HOST_WRAPPER, 'vibem-run', dir, 'sh', '-c', 'exit "$1"', 'x', '7']);
    expect(r.status).toBe(7);
    expect(await readFile(join(dir, 'exit'), 'utf8')).toBe('7\n');
  });

  it('unit names and env file quoting', () => {
    expect(hostUnitName('01RUN0000000000000000000AB')).toBe('vibem-run-01run0000000000000000000ab');
    expect(hostUnitName('job_x.y')).toBe('vibem-run-job-x-y');
    expect(envFileLine('T', 'a"b\\c$d\ne')).toBe('T="a\\"b\\\\c\\$d\ne"');
  });

  it.each([
    ['a key with line breaks', '-----BEGIN KEY-----\nAAAA\n\nBBBB\n-----END KEY-----\n'], // secret-scan: allow (fake)
    ['CRLF line breaks', 'a\r\nb\r\n'],
    ['JSON with escaped line breaks', '{\n  "key": "a\\nb\\\\"\n}\n'],
    ['quotes, dollars, backslashes and backticks', 'a"b\\c$d`e\'f\\'],
    ['a backslash before a line break, comment signs and outer spaces', ' a\\\n# b\n; c '],
  ])('systemd reads the secret back unchanged: %s (VM-2416)', (_what, value) => {
    expect(systemdValue(envFileLine('T', value))).toBe(value);
  });
});

/**
 * The value systemd reads from a double-quoted env file line: parse_env_file_internal() in its src/basic/env-file.c
 * unescapes only `"`, `\`, `` ` `` and `$`, joins a line ending in `\` and keeps any other backslash.
 */
function systemdValue(line: string): string {
  const body = line.slice(line.indexOf('="') + 2);
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '"') return out;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const next = body[++i]!;
    if ('"\\`$'.includes(next)) out += next;
    else if (next !== '\n') out += `\\${next}`;
  }
  throw new Error('unterminated value');
}

/**
 * A fake systemd: `systemd-run` starts `/bin/sh -c WRAPPER vibem-run argv…` locally with the -E env, its stdout and
 * stderr appended to the unit's StandardOutput/StandardError files and `/vibem/io` mapped to its BindPaths source;
 * `systemctl show` reports the process (running, failed with its status, gone after exit 0), `show` overrides it.
 * `kill` and `stop` do nothing (the commands end by themselves).
 */
function fakeSystemd(
  show: (unit: string, live: boolean) => Partial<Record<string, string>> = () => ({}),
  /** `systemctl --version` output; below 254 the command line is unescaped (`$$` -> `$`) as systemd does (VM-714). */
  version = '',
) {
  const calls: string[][] = [];
  const spawned: string[][] = [];
  const units = new Map<
    string,
    { child: ChildProcess; exit?: { code: number | null; signal: NodeJS.Signals | null } }
  >();
  const startUnit = (argv: readonly string[]) => {
    const unit = argv[argv.indexOf('--unit') + 1]!;
    const at = argv.indexOf('--');
    const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
    const props: string[] = [];
    for (let i = 0; i < at; i++) {
      if (argv[i] === '-E') {
        const kv = argv[i + 1]!;
        env[kv.slice(0, kv.indexOf('='))] = kv.slice(kv.indexOf('=') + 1);
      }
      if (argv[i] === '-p') props.push(argv[i + 1]!);
    }
    const prop = (k: string) => props.find((p) => p.startsWith(`${k}=`))?.slice(k.length + 1);
    const io = props.find((p) => p.startsWith('BindPaths=') && p.endsWith(`:${HOST_IO_DIR}`));
    const ioDir = io?.slice('BindPaths='.length, -`:${HOST_IO_DIR}`.length);
    const old = (parseSystemdVersion(version) ?? 999) < 254;
    const cmd = argv
      .slice(at + 1)
      .map((a) => (old ? a.replaceAll('$$', '$') : a))
      .map((a) => (a === HOST_IO_DIR && ioDir ? ioDir : a));
    const out = openSync(prop('StandardOutput')!.replace(/^append:/, ''), 'a');
    const err = openSync(prop('StandardError')!.replace(/^append:/, ''), 'a');
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: ['ignore', out, err], env, cwd: tmpdir() });
    closeSync(out);
    closeSync(err);
    const u: { child: ChildProcess; exit?: { code: number | null; signal: NodeJS.Signals | null } } = { child };
    units.set(unit, u);
    child.on('exit', (code, signal) => (u.exit = { code, signal }));
  };
  const state = (unit: string): Record<string, string> => {
    const u = units.get(unit);
    if (!u) return { LoadState: 'not-found', ActiveState: 'inactive' };
    if (!u.exit) return { LoadState: 'loaded', ActiveState: 'active', MainPID: '4242' };
    if (u.exit.signal) {
      const signo = { SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[u.exit.signal as string] ?? 9;
      return {
        LoadState: 'loaded',
        ActiveState: 'failed',
        Result: 'signal',
        ExecMainCode: '2',
        ExecMainStatus: `${signo}`,
      };
    }
    if (u.exit.code === 0) return { LoadState: 'not-found', ActiveState: 'inactive' };
    return {
      LoadState: 'loaded',
      ActiveState: 'failed',
      Result: 'exit-code',
      ExecMainCode: '1',
      ExecMainStatus: `${u.exit.code}`,
    };
  };
  const commands: HostCommands = {
    spawn(argv) {
      spawned.push([...argv]);
      const at = argv.indexOf('--');
      return spawn(argv[at + 1]!, argv.slice(at + 2), { stdio: 'pipe' });
    },
    async run(argv) {
      calls.push([...argv]);
      if (argv[0] === 'systemd-run') {
        spawned.push([...argv]);
        startUnit(argv);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[1] === '--version') return { code: 0, stdout: version, stderr: '' };
      const unit = argv[2]?.replace(/\.service$/, '') ?? '';
      if (argv[1] === 'show') {
        const u = units.get(unit);
        const s = { ...state(unit), ...show(unit, !!u && !u.exit) };
        return {
          code: 0,
          stdout: Object.entries(s)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n'),
          stderr: '',
        };
      }
      if (argv[1] === 'reset-failed' && units.get(unit)?.exit) units.delete(unit);
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { commands, calls, spawned, units };
}

/** Commands of a node process that dies on `die()`: its calls never answer any more (a restart in a test). */
function gone(commands: HostCommands) {
  let dead = false;
  return {
    die: () => (dead = true),
    commands: {
      spawn: (argv: readonly string[]) => commands.spawn(argv),
      run: (argv: readonly string[]) => (dead ? new Promise<never>(() => undefined) : commands.run(argv)),
    } satisfies HostCommands,
  };
}

/** Waits for a condition (no fixed sleeps). */
async function until(ok: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * A command that runs until `open()` (VM-2936): one that only sleeps a moment has ended, and its unit is cleaned up,
 * before a loaded machine gets to look at it. It also ends when the test's directory goes.
 */
function gated() {
  const file = join(dir, 'gate');
  return {
    argv: ['sh', '-c', `until [ -e ${file} ] || [ ! -d ${dir} ]; do sleep 0.02; done`],
    open: () => writeFile(file, ''),
  };
}

async function collect(h: { output(): AsyncIterable<string> }): Promise<string[]> {
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return out;
}

describe('HostRuntime', () => {
  it('runs the command with env, stdin and staged files; the exit code and labels come back', async () => {
    // Still activating: the secrets file stays until the unit is up (it is deleted at the end at the latest).
    const fake = fakeSystemd((_unit, live) => (live ? { ActiveState: 'activating' } : {}));
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands, startTimeoutMs: 100 });
    const h = await rt.start({
      ...base,
      argv: ['sh', '-c', 'sleep 0.3; echo "hi $GREETING"; read x; echo "got $x"; echo oops >&2; exit 3'],
      env: { GREETING: 'there' },
      stdin: 'line\n',
      files: { '/tmp/vibem-mcp.json': '{"a":1}' },
      secretEnv: { TOKEN: 's3cret' },
      labels: { 'vibem.run': base.runId, 'vibem.node': 'N1' },
    });
    expect(h.id).toBe('vibem-run-01run0000000000000000000ab');
    const argv = fake.spawned[0]!;
    // Not tied to this process (VM-1673): no --wait/--pipe; stdin through the relay, output into files.
    expect(argv.slice(0, 5)).toEqual(['systemd-run', '--unit', h.id, '--service-type=exec', '--quiet']);
    expect(argv).toContain('StandardInput=null');
    expect(argv).toContain(`BindPaths=${join(dir, 'runs', h.id, 'io')}:${HOST_IO_DIR}`);
    expect(argv).toContain(`StandardOutput=append:${join(dir, 'runs', h.id, 'out.log')}`);
    expect(argv).toContain(`StandardError=append:${join(dir, 'runs', h.id, 'err.log')}`);
    // Literal command line: systemd must not expand `$` / `%` in the wrapper or a prompt.
    expect(argv).toContain('--expand-environment=no');
    const fileBind = argv.find((a) => a.startsWith('BindReadOnlyPaths=') && a.endsWith(':/tmp/vibem-mcp.json'))!;
    const staged = fileBind.slice('BindReadOnlyPaths='.length).split(':')[0]!;
    expect(await readFile(staged, 'utf8')).toBe('{"a":1}');
    const envFile = argv.find((a) => a.startsWith('EnvironmentFile='))!.slice('EnvironmentFile='.length);
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(await readFile(envFile, 'utf8')).toBe('TOKEN="s3cret"\n');
    expect(argv.join(' ')).not.toContain('s3cret');
    expect((await rt.list()).map((u) => [u.id, u.runId, u.state, u.labels['vibem.kind']])).toEqual([
      [h.id, base.runId, 'running', 'run'],
    ]);
    const lines = await collect(h);
    expect(lines).toEqual(expect.arrayContaining(['hi there', 'got line', 'oops']));
    // The command's stderr comes back for a crash's reason (VM-758).
    expect(await h.wait()).toEqual({ exitCode: 3, killed: false, stderrTail: 'oops' });
    // Cleaned up: staged files, secrets, the unit's labels; the failed unit is reset.
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(envFile)).toBe(false);
    expect(await readdir(join(dir, 'units'))).toEqual([]);
    expect(fake.calls).toContainEqual(['systemctl', 'reset-failed', `${h.id}.service`]);
  });

  it('systemd < 254 (VM-714): no --expand-environment, every $ of the command line escaped as $$', async () => {
    const fake = fakeSystemd(() => ({ LoadState: 'loaded' }), 'systemd 252 (252.39-1~deb12u2)\n+PAM +AUDIT');
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands, startTimeoutMs: 100 });
    const h = await rt.start({
      ...base,
      argv: ['sh', '-c', 'echo "hi $GREETING ${GREETING} 100%"'],
      env: { GREETING: 'x' },
    });
    const argv = fake.spawned[0]!;
    expect(argv).not.toContain('--expand-environment=no');
    const cmd = argv.slice(argv.indexOf('--') + 1);
    expect(cmd.at(-1)).toBe('echo "hi $$GREETING $${GREETING} 100%"');
    // No single `$` is left anywhere in the command line (the wrapper included).
    expect(cmd.join(' ').replaceAll('$$', '')).not.toContain('$');
    expect(await collect(h)).toContain('hi x x 100%');
    // The version is read once per runtime.
    const second = await rt.start({ ...base, runId: '01run0000000000000000000ac', argv: ['true'] });
    await collect(second);
    expect(fake.calls.filter((c) => c[1] === '--version')).toHaveLength(1);
  });

  it('literalCommand and parseSystemdVersion (VM-714)', () => {
    expect(parseSystemdVersion('systemd 257 (257.9-1~deb13u1)\n+PAM')).toBe(257);
    expect(parseSystemdVersion('')).toBeNull();
    expect(literalCommand(['sh', '-c', 'a $X ${Y} $$'], 254)).toEqual({
      flags: ['--expand-environment=no'],
      argv: ['sh', '-c', 'a $X ${Y} $$'],
    });
    expect(literalCommand(['sh', '-c', 'a $X'], null).flags).toEqual(['--expand-environment=no']);
    expect(literalCommand(['sh', '-c', 'a $X ${Y} $$ 5%'], 249)).toEqual({
      flags: [],
      argv: ['sh', '-c', 'a $$X $${Y} $$$$ 5%'],
    });
  });

  it('the secrets file outlives a loaded-but-inactive unit and goes once the unit is active (task 466)', async () => {
    // A transient unit is `loaded` + `inactive` before systemd starts it; deleting the file then made the start fail.
    const states = ['inactive', 'inactive', 'inactive', 'active'];
    let shows = 0;
    const fake = fakeSystemd((_unit, live) =>
      live ? { LoadState: 'loaded', ActiveState: states[Math.min(shows++, states.length - 1)]! } : {},
    );
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands, startTimeoutMs: 5_000 });
    let envFile = '';
    const seenWhileInactive: boolean[] = [];
    const origRun = fake.commands.run.bind(fake.commands);
    fake.commands.run = async (argv) => {
      if (argv[1] === 'show' && envFile && shows < 3) seenWhileInactive.push(existsSync(envFile));
      if (!envFile) {
        const a = fake.spawned[0]?.find((x) => x.startsWith('EnvironmentFile='));
        if (a) envFile = a.slice('EnvironmentFile='.length);
      }
      return origRun(argv);
    };
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'sleep 0.5'], secretEnv: { TOKEN: 's3cret' } });
    expect(envFile).not.toBe('');
    expect(seenWhileInactive.length).toBeGreaterThan(0);
    expect(seenWhileInactive.every(Boolean)).toBe(true);
    expect(shows).toBeGreaterThanOrEqual(4);
    expect(existsSync(envFile)).toBe(false);
    await collect(h);
    await h.wait();
  });

  it('a failed unit reports its exit status, signal and OOM result', async () => {
    const fake = fakeSystemd((_unit, live) =>
      live ? {} : { LoadState: 'loaded', Result: 'oom-kill', ExecMainCode: '2', ExecMainStatus: '9' },
    );
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'exit 1'] });
    await collect(h);
    expect(await h.wait()).toEqual({ exitCode: 137, killed: false, signal: 'SIGKILL', oom: true });
  });

  it('an OOM-killed child is reported by the wrapper marker only for a failed exit', async () => {
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fakeSystemd().commands });
    const failed = await rt.start({ ...base, argv: ['sh', '-c', `echo "${OOM_MARKER}1 process(es)" >&2; exit 137`] });
    await collect(failed);
    expect((await failed.wait()).oom).toBe(true);
    const ok = await rt.start({ ...base, runId: 'R2', argv: ['sh', '-c', `echo "${OOM_MARKER}x" >&2; exit 0`] });
    await collect(ok);
    expect(await ok.wait()).toEqual({ exitCode: 0, killed: false });
  });

  it('live stdin stays open until endInput; stop sends SIGINT to the cgroup, then SIGKILL after the grace', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'while read l; do echo "echo $l"; done'], stdinOpen: true });
    const it = h.output()[Symbol.asyncIterator]();
    expect(h.write!('one\n')).toBe(true);
    expect((await it.next()).value).toBe('echo one');
    h.endInput!();
    expect(h.write!('two\n')).toBe(false);
    expect((await h.wait()).exitCode).toBe(0);

    // It ignores SIGINT and ends with the SIGKILL.
    const { argv, open } = gated();
    const run = fake.commands.run;
    fake.commands.run = async (a) => {
      if (a.includes('--signal=SIGKILL')) await open();
      return run(a);
    };
    const slow = await rt.start({ ...base, runId: 'R3', argv });
    const exit = await slow.stop(50);
    expect(fake.calls).toContainEqual(['systemctl', 'kill', '--signal=SIGINT', `${slow.id}.service`]);
    expect(fake.calls).toContainEqual(['systemctl', 'kill', '--signal=SIGKILL', `${slow.id}.service`]);
    expect(exit).toMatchObject({ killed: true, signal: 'SIGKILL' });
  });

  it('a stalled reader holds nothing: the command ends, its output waits in the files (VM-1972, VM-1673)', async () => {
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fakeSystemd().commands });
    const big = 8 << 20;
    const h = await rt.start({
      ...base,
      stdinOpen: true,
      argv: ['sh', '-c', `echo ready; read x; head -c ${big} /dev/zero | tr "\\000" x; echo; echo end`],
    });
    const it = h.output()[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe('ready');
    h.write!('go\n');
    h.endInput!();
    // The reader stalls after its first line: the command still ends (nothing of it waits for this process).
    const exit = await h.wait();
    expect(exit.exitCode).toBe(0);
    // Pulling again reads the rest from the open files, although the unit's dir is gone.
    const line = (await it.next()).value as string;
    expect(line.length).toBe(big);
    expect(/^x+$/.test(line)).toBe(true);
    expect((await it.next()).value).toBe('end');
    expect((await it.next()).done).toBe(true);
    expect(await readdir(join(dir, 'runs'))).toEqual([]);
  });

  it('output() read only after the end of the unit still gives every line (VM-2459)', async () => {
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fakeSystemd().commands });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'echo "login expired"; exit 1'] });
    expect((await h.wait()).exitCode).toBe(1);
    expect(await readdir(join(dir, 'runs'))).toEqual([]);
    expect(await collect(h)).toEqual(['login expired']);
    // The first reader has finished: the files are closed.
    expect(await collect(h)).toEqual([]);
  });

  it('output nobody reads is closed a while after the end of the unit (VM-2459)', async () => {
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fakeSystemd().commands, unreadOutputMs: 1 });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'echo unread'] });
    await h.wait();
    const open = () =>
      readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`).startsWith(join(dir, 'runs'));
        } catch {
          return false;
        }
      });
    if (existsSync('/proc/self/fd')) await until(() => open().length === 0);
  });

  it('a reader that leaves early: the unit ends and is cleaned up (VM-1972)', async () => {
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fakeSystemd().commands });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'echo ready; echo more; echo done'] });
    const it = h.output()[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe('ready');
    await it.return!(undefined);
    expect((await h.wait()).exitCode).toBe(0);
    expect(await readdir(join(dir, 'units')).catch(() => [])).toEqual([]);
  });

  it('re-adopts a unit after a node restart (VM-1673): output after the cursor, input through the relay', async () => {
    const fake = fakeSystemd();
    const old = gone(fake.commands);
    const first = new HostRuntime({ stateDir: dir, pollMs: 10, commands: old.commands });
    const h = await first.start({
      ...base,
      stdinOpen: true,
      stdin: 'one\n',
      argv: ['sh', '-c', 'echo out-start; echo err-start >&2; while read l; do echo "got $l"; done; echo bye'],
      labels: { 'vibem.node': 'N1' },
    });
    const it = h.output()[Symbol.asyncIterator]();
    const seen: string[] = [];
    while (!seen.includes('got one')) seen.push((await it.next()).value as string);
    expect(seen.sort()).toEqual(['err-start', 'got one', 'out-start']);
    const cursor = h.cursor!();
    expect(cursor).toBe(`${'out-start\ngot one\n'.length}:${'err-start\n'.length}`);
    // The node process goes: this one's handle is dropped without ending the input; the unit keeps running.
    old.die();
    (h as unknown as { input: { detach(): void } }).input.detach();
    expect(fake.units.get(h.id)?.exit).toBeUndefined();
    // A new node process with the same state dir takes it over from the cursor.
    const second = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands });
    expect((await second.list()).map((u) => [u.id, u.state])).toEqual([[h.id, 'running']]);
    const again = await second.adopt(h.id, { cursor });
    expect(again.running).toBe(true);
    expect(again.write!('two\n')).toBe(true);
    again.endInput!();
    expect(await collect(again)).toEqual(['got two', 'bye']);
    expect(await again.wait()).toEqual({ exitCode: 0, killed: false, stderrTail: 'err-start' });
    expect(await readdir(join(dir, 'units'))).toEqual([]);
    await expect(second.adopt(h.id)).rejects.toThrow(/not a VibeMachine run unit/);
  });

  it('re-adopts a unit that ended while no node watched it: the rest of its output and its exit (VM-1673)', async () => {
    const fake = fakeSystemd();
    const old = gone(fake.commands);
    const first = new HostRuntime({ stateDir: dir, pollMs: 10, commands: old.commands });
    const h = await first.start({
      ...base,
      argv: ['sh', '-c', 'echo a; read x; echo b; echo oops >&2; exit 5'],
      stdinOpen: true,
    });
    const it = h.output()[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe('a');
    const cursor = h.cursor!();
    (h as unknown as { input: { end(): void } }).input.end();
    old.die();
    await until(() => !!fake.units.get(h.id)?.exit);
    const second = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands });
    const again = await second.adopt(h.id, { cursor });
    expect(again.running).toBe(false);
    // Its input was ended before: nothing more goes in.
    expect(again.write).toBeUndefined();
    expect((await collect(again)).sort()).toEqual(['b', 'oops']);
    expect(await again.wait()).toEqual({ exitCode: 5, killed: false, stderrTail: 'oops' });
  });

  it('exec enters the unit as its user with the run env', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands });
    const { argv, open } = gated();
    const h = await rt.start({ ...base, argv, user: '1000:1000', env: { V: '1' } });
    expect(await h.exec!(['sh', '-c', 'echo "v=$V home=$HOME"'])).toBe(`v=1 home=${HOST_HOME}\n`);
    const ns = fake.spawned.find((a) => a[0] === 'nsenter')!;
    expect(ns.slice(0, 9)).toEqual(['nsenter', '-t', '4242', '-m', '-S', '1000', '-G', '1000', '--wd=/work']);
    await open();
    await h.wait();
  });

  it('every run gets the push-denied git helper on its PATH (task 468)', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands });
    const cmd = gated();
    const h = await rt.start({ ...base, argv: cmd.argv });
    const argv = fake.spawned[0]!;
    const bind = argv.find((a) => a.endsWith(':/vibem/bin/git-remote-vibem-push-denied'))!;
    const staged = bind.slice('BindReadOnlyPaths='.length).split(':')[0]!;
    expect(statSync(staged).mode & 0o777).toBe(0o755);
    expect(argv).toContain('PATH=/vibem/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
    // The helper itself: a readable refusal, exit 128.
    const r = spawnSync('sh', [staged, 'origin', 'vibem-push-denied://infra/not-in-push_allow'], { encoding: 'utf8' });
    expect(r.status).toBe(128);
    expect(r.stderr).toContain("pushing 'infra' is not allowed in this run");
    await cmd.open();
    await h.wait();
  });

  it('chownRw hands read-write mounts to the run user when someone else owns them (task 468)', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands, chownRw: true });
    const me = `${process.getuid!()}:${process.getgid!()}`;
    const h = await rt.start({
      ...base,
      argv: ['true'],
      user: '4242:4242',
      mounts: [
        { source: dir, target: '/w', readonly: false },
        { source: tmpdir(), target: '/ro', readonly: true },
      ],
    });
    await h.wait();
    expect(fake.calls).toContainEqual(['chown', '-R', '4242:4242', dir]);
    expect(fake.calls.filter((c) => c[0] === 'chown')).toHaveLength(1);
    // Already the run user's, or a root run: nothing to hand over.
    fake.calls.length = 0;
    await (
      await rt.start({ ...base, argv: ['true'], user: me, mounts: [{ source: dir, target: '/w', readonly: false }] })
    ).wait();
    await (
      await rt.start({ ...base, argv: ['true'], user: '0:0', mounts: [{ source: dir, target: '/w', readonly: false }] })
    ).wait();
    expect(fake.calls.filter((c) => c[0] === 'chown')).toEqual([]);
  });

  it('a workspace below the data dir only root may enter gets a way in for the run user (VM-2711)', () => {
    const ws = '/var/lib/vibemachine/node/workspaces/shop/sessions/1/ws';
    const tmpfs = (user: string, target: string) =>
      hostUnitArgs(
        { ...base, user, cwd: target, mounts: [{ source: target, target, readonly: false }] },
        { files: [], envFile: null },
        { exists: () => true, closedDir: '/var/lib/vibemachine/node' },
      ).filter((a) => a.startsWith('TemporaryFileSystem=/var'));
    expect(tmpfs('997:997', ws)).toEqual(['TemporaryFileSystem=/var/lib/vibemachine/node:ro']);
    expect(tmpfs('0:0', ws)).toEqual([]);
    expect(tmpfs('997:997', '/var/lib/vibemachine/node-other/ws')).toEqual([]);
  });

  it('node mounts (task VM-135): BindPaths/BindReadOnlyPaths, and an owner rw path is never chowned', async () => {
    const args = hostUnitArgs(
      {
        ...base,
        mounts: [
          { source: '/srv/models', target: '/srv/models', readonly: true, keepOwner: true },
          { source: '/mnt/nas/out', target: '/data/out', readonly: false, keepOwner: true },
        ],
      },
      { files: [], envFile: null },
      { exists: (p) => p === '/srv' },
    );
    const props = args.filter((_, i) => args[i - 1] === '-p');
    expect(props).toContain('BindReadOnlyPaths=/srv/models:/srv/models');
    expect(props).toContain('BindPaths=/mnt/nas/out:/data/out');
    // A top-level target missing on the host becomes a private read-only tmpfs (no stub dirs on the host).
    expect(props).toContain('TemporaryFileSystem=/data:ro');
    expect(props).not.toContain('TemporaryFileSystem=/srv:ro');
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands, chownRw: true });
    await (
      await rt.start({
        ...base,
        argv: ['true'],
        user: '4242:4242',
        mounts: [{ source: dir, target: '/w', readonly: false, keepOwner: true }],
      })
    ).wait();
    expect(fake.calls.filter((c) => c[0] === 'chown')).toEqual([]);
  });

  it('reapOrphans stops units of inactive runs and this node’s jobs, keeps active runs and other nodes', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands });
    const { argv, open } = gated();
    const start = (runId: string, labels: Record<string, string>) => rt.start({ ...base, runId, argv, labels });
    const handles = [
      await start('ACTIVE', { 'vibem.node': 'N1' }),
      await start('GONE', { 'vibem.node': 'N1' }),
      await start('OTHER', { 'vibem.node': 'N2' }),
      await start('JOB', { 'vibem.node': 'N1', 'vibem.kind': 'job' }),
    ];
    const reaped = await rt.reapOrphans(new Set(['ACTIVE']), 'N1');
    expect(reaped.map((u) => u.runId).sort()).toEqual(['GONE', 'JOB']);
    expect(fake.calls).toContainEqual(['systemctl', 'stop', 'vibem-run-gone.service']);
    expect((await rt.list()).map((u) => u.runId).sort()).toEqual(['ACTIVE', 'OTHER']);
    await open();
    for (const h of handles) await h.wait();
  });

  it('full machine access (VM-36): the sudoers drop-in is checked, installed for the unit and removed when it ends', async () => {
    const fake = fakeSystemd();
    const sudoers = join(dir, 'sudoers.d');
    await mkdir(sudoers);
    const run = fake.commands.run;
    fake.commands.run = async (argv) => {
      if (argv[0] !== 'systemctl') fake.calls.push([...argv]);
      if (argv[0] === 'visudo') return { code: 127, stdout: '', stderr: 'not installed' };
      if (argv[0] === 'install') {
        await copyFile(argv.at(-2)!, argv.at(-1)!);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'rm') {
        await rm(argv.at(-1)!, { force: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'ls') return { code: 0, stdout: (await readdir(argv.at(-1)!)).join('\n'), stderr: '' };
      return run(argv);
    };
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: fake.commands, sudoersDir: sudoers });
    const { argv, open } = gated();
    const h = await rt.start({ ...base, user: '1000:1000', fullAccess: true, argv });
    const file = join(sudoers, `vibem-full-${h.id}`);
    expect(await readFile(file, 'utf8')).toContain('#1000 ALL=(ALL:ALL) NOPASSWD: ALL');
    expect(fake.calls).toContainEqual(expect.arrayContaining(['visudo', '-cf']));
    expect(fake.calls.find((c) => c[0] === 'install')).toEqual([
      'install',
      '-o',
      'root',
      '-g',
      'root',
      '-m',
      '0440',
      expect.stringMatching(/sudoers$/),
      file,
    ]);
    await open();
    await h.wait();
    // The mode ends with the unit: no drop-in is left behind.
    expect(await readdir(sudoers)).toEqual([]);

    // A run without the mode gets none; a crashed node's leftover drop-in goes with reapOrphans.
    const plain = await rt.start({ ...base, runId: 'PLAIN', user: '1000:1000', argv: ['true'] });
    expect(await readdir(sudoers)).toEqual([]);
    await plain.wait();
    await writeFile(join(sudoers, 'vibem-full-vibem-run-crashed'), '#1000 ALL=(ALL:ALL) NOPASSWD: ALL\n');
    await writeFile(join(sudoers, 'someone-else'), 'keep\n');
    await rt.reapOrphans(new Set(), 'N1');
    expect(await readdir(sudoers)).toEqual(['someone-else']);

    // A drop-in visudo rejects is never installed and the run does not start.
    fake.commands.run = async (argv) =>
      argv[0] === 'visudo' ? { code: 1, stdout: '', stderr: 'syntax error' } : run(argv);
    await expect(rt.start({ ...base, runId: 'BAD', user: '1000:1000', fullAccess: true })).rejects.toThrow(
      /rejected by visudo: syntax error/,
    );
  });
});

// A systemctl call that failed says nothing about the unit: systemd re-executes itself in a package update, answers too
// late, or no process could be started. The harness's fake systemd really signals its units.
describe('HostRuntime and failed systemctl calls (VM-2418)', () => {
  let systemd: ReturnType<typeof killableSystemd>;
  afterEach(() => systemd.killAll());

  /** Commands whose next `n` calls of a systemctl verb fail as they do while systemd is away. */
  function flaky(version = '') {
    systemd = killableSystemd(() => ({}), version);
    const left: Record<string, number> = {};
    const failed: string[] = [];
    const commands: HostCommands = {
      spawn: (argv) => systemd.commands.spawn(argv),
      run: (argv) => {
        const verb = argv[1]!;
        if (argv[0] === 'systemctl' && (left[verb] ?? 0) > 0) {
          left[verb]!--;
          failed.push(verb);
          return Promise.resolve({ code: 1, stdout: '', stderr: 'Failed to connect to bus: Connection refused\n' });
        }
        // `--kill-whom` exists since systemd 252 (`--kill-who` before).
        if (verb === 'kill' && (parseSystemdVersion(version) ?? 999) < 252 && argv.some((a) => /^--kill-whom/.test(a)))
          return Promise.resolve({ code: 1, stdout: '', stderr: "systemctl: unrecognized option '--kill-whom=all'\n" });
        return systemd.commands.run(argv);
      },
    };
    return { commands, left, failed };
  }
  const alive = () => [...systemd.units.values()].filter((u) => !u.exit).length;
  /** A session that works until it is stopped; started = its command runs (a signal before that hits the wrapper only). */
  const working = async (rt: HostRuntime, runId = base.runId) => {
    const h = await rt.start({ ...base, runId, argv: ['sh', '-c', 'echo ready; exec sleep 60'] });
    expect((await h.output()[Symbol.asyncIterator]().next()).value).toBe('ready');
    return h;
  };
  const stateFile = (id: string) => join(dir, 'units', `${id}.json`);

  it('failed status calls do not end the run; it ends with its own exit code and is logged once', async () => {
    const { commands, left, failed } = flaky();
    const log: string[] = [];
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands, log: (m) => log.push(m) });
    const gate = join(dir, 'go');
    const h = await rt.start({ ...base, argv: ['sh', '-c', `until [ -e ${gate} ]; do sleep 0.02; done; exit 3`] });
    let ended = false;
    void h.wait().then(() => (ended = true));
    left.show = 3;
    const answered = () => systemd.calls.filter((c) => c[1] === 'show').length;
    await until(() => failed.length === 3);
    const before = answered();
    await until(() => ended || answered() >= before + 2);
    expect({ ended, alive: alive(), stateKept: existsSync(stateFile(h.id)) }).toEqual({
      ended: false,
      alive: 1,
      stateKept: true,
    });
    await writeFile(gate, '');
    expect((await h.wait()).exitCode).toBe(3);
    expect(log.filter((l) => l.includes('no status of'))).toEqual([
      expect.stringContaining('exit code 1: Failed to connect to bus: Connection refused'),
    ]);
  });

  it('a unit systemd cannot read back after a daemon-reload (LoadState error) runs on until it ends', async () => {
    let shows = 0;
    systemd = killableSystemd(() => (++shows > 2 ? { LoadState: 'error' } : {}));
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands: systemd.commands });
    const gate = join(dir, 'go');
    const h = await rt.start({ ...base, argv: ['sh', '-c', `until [ -e ${gate} ]; do sleep 0.02; done; exit 3`] });
    let ended = false;
    void h.wait().then(() => (ended = true));
    await until(() => ended || shows > 5);
    expect({ ended, alive: alive() }).toEqual({ ended: false, alive: 1 });
    expect((await rt.list()).map((u) => u.state)).toEqual(['running']);
    await writeFile(gate, '');
    expect((await h.wait()).exitCode).toBe(3);
  });

  it('a start keeps the secrets file until systemd says that the unit runs', async () => {
    const { commands, left } = flaky();
    const secrets = join(dir, 'runs', hostUnitName(base.runId), 'secrets.env');
    const kept: boolean[] = [];
    const run = commands.run;
    commands.run = async (argv) => {
      if (argv[1] === 'show') kept.push(existsSync(secrets));
      return run(argv);
    };
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands });
    left.show = 2;
    const h = await rt.start({ ...base, argv: ['sleep', '60'], secretEnv: { TOKEN: 's3cret' } });
    expect(kept.slice(0, 3)).toEqual([true, true, true]);
    expect(existsSync(secrets)).toBe(false);
    await h.stop(0);
  });

  it.each([249, 252])('systemd %i: a stop interrupts the run', async (version) => {
    const { commands } = flaky(`systemd ${version} (${version}.11)\n`);
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands });
    const h = await working(rt);
    expect(await h.stop(5_000)).toMatchObject({ killed: false, signal: 'SIGINT' });
    expect(alive()).toBe(0);
  });

  it('a failed signal is sent again: SIGINT within the grace, SIGKILL until the unit is gone', async () => {
    const { commands, left, failed } = flaky();
    const rt = new HostRuntime({ stateDir: dir, pollMs: 10, commands });
    const soft = await working(rt);
    left.kill = 2;
    expect(await soft.stop(5_000)).toMatchObject({ killed: false, signal: 'SIGINT' });
    expect(failed).toEqual(['kill', 'kill']);
    const hard = await working(rt, 'R2');
    left.kill = 12;
    expect(await hard.stop(20)).toMatchObject({ killed: true, signal: 'SIGKILL' });
    expect(alive()).toBe(0);
  });

  it('a restarted node takes a unit without an answer for running; one that cannot be stopped keeps its state', async () => {
    const { commands, left } = flaky();
    const old = gone(commands);
    const first = new HostRuntime({ stateDir: dir, pollMs: 10, commands: old.commands });
    const h = await first.start({ ...base, argv: ['sleep', '60'] });
    old.die();
    const second = new HostRuntime({ stateDir: dir, pollMs: 1, commands });
    left.show = 3;
    expect((await second.list()).map((u) => u.state)).toEqual(['running']);
    left.show = Infinity;
    expect((await second.list()).map((u) => u.state)).toEqual(['running']);
    await expect(second.exitOf(h.id)).rejects.toThrow(/no status/);
    left.stop = Infinity;
    expect(await second.reapOrphans(new Set())).toEqual([]);
    expect(existsSync(stateFile(h.id))).toBe(true);
    left.show = 0;
    left.stop = 2;
    expect((await second.reapOrphans(new Set())).map((u) => u.id)).toEqual([h.id]);
    expect(existsSync(stateFile(h.id))).toBe(false);
  });

  it('a command that cannot be started is a failed call', async () => {
    const r = await hostCommands().run(['/nonexistent/systemctl', 'show']);
    expect(r).toMatchObject({ code: 127, stdout: '' });
  });
});
