// Host runtime (task 466) with a fake systemd: the wrapped command runs locally under /bin/sh with the unit's -E env;
// `systemctl` answers come from a table. The real systemd behaviour is covered by scripts/host-it.sh on the Pi.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OOM_MARKER } from '../docker/runtime.js';
import {
  HOST_HOME,
  HostRuntime,
  envFileLine,
  literalCommand,
  parseSystemdVersion,
  hostUnitArgs,
  hostUnitName,
  sudoersDropIn,
  type HostCommands,
} from './runtime.js';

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

  it('unit names and env file quoting', () => {
    expect(hostUnitName('01RUN0000000000000000000AB')).toBe('vibem-run-01run0000000000000000000ab');
    expect(hostUnitName('job_x.y')).toBe('vibem-run-job-x-y');
    expect(envFileLine('T', 'a"b\\c$d\ne')).toBe('T="a\\"b\\\\c\\$d\\ne"');
  });
});

/** A fake systemd: runs `/bin/sh -c WRAPPER vibem-run argv…` locally with the -E env; systemctl from `show`. */
function fakeSystemd(
  show: (unit: string) => Record<string, string> = () => ({ LoadState: 'loaded' }),
  /** `systemctl --version` output; below 254 the command line is unescaped (`$$` -> `$`) as systemd does (VM-714). */
  version = '',
) {
  const calls: string[][] = [];
  const spawned: string[][] = [];
  const commands: HostCommands = {
    spawn(argv) {
      spawned.push([...argv]);
      if (argv[0] === 'nsenter') {
        const at = argv.indexOf('--');
        return spawn(argv[at + 1]!, argv.slice(at + 2), { stdio: 'pipe' });
      }
      const at = argv.indexOf('--');
      const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
      for (let i = 0; i < at; i++) {
        if (argv[i] === '-E') {
          const kv = argv[i + 1]!;
          env[kv.slice(0, kv.indexOf('='))] = kv.slice(kv.indexOf('=') + 1);
        }
      }
      const old = (parseSystemdVersion(version) ?? 999) < 254;
      const cmd = argv.slice(at + 1).map((a) => (old ? a.replaceAll('$$', '$') : a));
      return spawn(cmd[0]!, cmd.slice(1), { stdio: 'pipe', env, cwd: tmpdir() });
    },
    async run(argv) {
      calls.push([...argv]);
      if (argv[1] === '--version') return { code: 0, stdout: version, stderr: '' };
      if (argv[1] === 'show') {
        const unit = argv[2]!.replace(/\.service$/, '');
        const s = { MainPID: '4242', ActiveState: 'active', ...show(unit) };
        return {
          code: 0,
          stdout: Object.entries(s)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n'),
          stderr: '',
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { commands, calls, spawned };
}

/** {@link fakeSystemd} that keeps the spawned run children and waits for a condition (VM-1972, no fixed sleeps). */
function watchedSystemd() {
  const fake = fakeSystemd();
  const children: ChildProcess[] = [];
  const spawnRun = fake.commands.spawn.bind(fake.commands);
  fake.commands.spawn = (argv) => {
    const child = spawnRun(argv);
    if (argv[0] === 'systemd-run') children.push(child);
    return child;
  };
  const until = async (ok: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end) throw new Error('condition not met in time');
      await new Promise((r) => setImmediate(r));
    }
  };
  return { fake, children, until };
}

async function collect(h: { output(): AsyncIterable<string> }): Promise<string[]> {
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return out;
}

describe('HostRuntime', () => {
  it('runs the command with env, stdin and staged files; the exit code and labels come back', async () => {
    // Still activating: the secrets file stays until the unit is up (it is deleted at the end at the latest).
    const fake = fakeSystemd(() => ({ LoadState: 'loaded', ActiveState: 'activating' }));
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands, startTimeoutMs: 100 });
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
    expect(argv.slice(0, 7)).toEqual([
      'systemd-run',
      '--unit',
      h.id,
      '--service-type=exec',
      '--wait',
      '--pipe',
      '--quiet',
    ]);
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
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands, startTimeoutMs: 100 });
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
    const fake = fakeSystemd(() => ({
      LoadState: 'loaded',
      ActiveState: states[Math.min(shows++, states.length - 1)]!,
    }));
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands, startTimeoutMs: 5_000 });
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
    const fake = fakeSystemd(() => ({
      LoadState: 'loaded',
      Result: 'oom-kill',
      ExecMainCode: '2',
      ExecMainStatus: '9',
    }));
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'exit 1'] });
    await collect(h);
    expect(await h.wait()).toEqual({ exitCode: 137, killed: false, signal: 'SIGKILL', oom: true });
  });

  it('an OOM-killed child is reported by the wrapper marker only for a failed exit', async () => {
    const rt = new HostRuntime({ stateDir: dir, commands: fakeSystemd().commands });
    const failed = await rt.start({ ...base, argv: ['sh', '-c', `echo "${OOM_MARKER}1 process(es)" >&2; exit 137`] });
    await collect(failed);
    expect((await failed.wait()).oom).toBe(true);
    const ok = await rt.start({ ...base, runId: 'R2', argv: ['sh', '-c', `echo "${OOM_MARKER}x" >&2; exit 0`] });
    await collect(ok);
    expect(await ok.wait()).toEqual({ exitCode: 0, killed: false });
  });

  it('live stdin stays open until endInput; stop sends SIGINT to the cgroup, then SIGKILL after the grace', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'while read l; do echo "echo $l"; done'], stdinOpen: true });
    const it = h.output()[Symbol.asyncIterator]();
    expect(h.write!('one\n')).toBe(true);
    expect((await it.next()).value).toBe('echo one');
    h.endInput!();
    expect(h.write!('two\n')).toBe(false);
    expect((await h.wait()).exitCode).toBe(0);

    const slow = await rt.start({ ...base, runId: 'R3', argv: ['sh', '-c', 'sleep 0.3'] });
    const exit = await slow.stop(50);
    expect(fake.calls).toContainEqual([
      'systemctl',
      'kill',
      '--kill-whom=all',
      '--signal=SIGINT',
      `${slow.id}.service`,
    ]);
    expect(fake.calls).toContainEqual([
      'systemctl',
      'kill',
      '--kill-whom=all',
      '--signal=SIGKILL',
      `${slow.id}.service`,
    ]);
    expect(exit).toMatchObject({ killed: true, signal: 'SIGKILL' });
  });

  it('a stalled reader holds the command: output stays bounded, nothing is lost (VM-1972)', async () => {
    const { fake, children, until } = watchedSystemd();
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands });
    const big = 8 << 20;
    const h = await rt.start({
      ...base,
      stdinOpen: true,
      argv: ['sh', '-c', `echo ready; read x; head -c ${big} /dev/zero | tr "\\000" x; echo; echo end`],
    });
    const child = children[0]!;
    let seen = 0;
    child.stdout!.on('data', (d: Buffer) => (seen += d.length));
    const it = h.output()[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe('ready');
    h.write!('go\n');
    h.endInput!();
    // The reader stalls after its first line: the pipes pause with about two buffers taken, the command waits.
    await until(() => child.stdout!.isPaused() && child.stderr!.isPaused());
    expect(seen).toBeLessThan(4 << 20);
    let exited = false;
    void h.wait().then(() => (exited = true));
    expect(exited).toBe(false);
    // Pulling again resumes it: every byte arrives, then the command ends cleanly.
    const line = (await it.next()).value as string;
    expect(line.length).toBe(big);
    expect(/^x+$/.test(line)).toBe(true);
    expect((await it.next()).value).toBe('end');
    expect((await it.next()).done).toBe(true);
    expect((await h.wait()).exitCode).toBe(0);
    expect(seen).toBe(big + 'ready\n'.length + '\nend\n'.length);
  });

  it('a reader that leaves resumes both pipes: the command ends and is cleaned up (VM-1972)', async () => {
    const { fake, children, until } = watchedSystemd();
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands });
    const h = await rt.start({
      ...base,
      argv: ['sh', '-c', 'echo ready; head -c 8388608 /dev/zero | tr "\\000" y >&2; echo done'],
    });
    const child = children[0]!;
    const it = h.output()[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe('ready');
    await until(() => child.stderr!.isPaused());
    expect(child.stdout!.isPaused()).toBe(true); // one buffer: both pipes wait for it
    await it.return!(undefined);
    expect(child.stdout!.isPaused() || child.stderr!.isPaused()).toBe(false);
    expect((await h.wait()).exitCode).toBe(0);
    expect(await readdir(join(dir, 'units')).catch(() => [])).toEqual([]);
  });

  it('exec enters the unit as its user with the run env', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'sleep 0.2'], user: '1000:1000', env: { V: '1' } });
    expect(await h.exec!(['sh', '-c', 'echo "v=$V home=$HOME"'])).toBe(`v=1 home=${HOST_HOME}\n`);
    const ns = fake.spawned.find((a) => a[0] === 'nsenter')!;
    expect(ns.slice(0, 9)).toEqual(['nsenter', '-t', '4242', '-m', '-S', '1000', '-G', '1000', '--wd=/work']);
    await h.wait();
  });

  it('every run gets the push-denied git helper on its PATH (task 468)', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands });
    const h = await rt.start({ ...base, argv: ['sh', '-c', 'sleep 0.3'] });
    const argv = fake.spawned[0]!;
    const bind = argv.find((a) => a.endsWith(':/vibem/bin/git-remote-vibem-push-denied'))!;
    const staged = bind.slice('BindReadOnlyPaths='.length).split(':')[0]!;
    expect(statSync(staged).mode & 0o777).toBe(0o755);
    expect(argv).toContain('PATH=/vibem/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
    // The helper itself: a readable refusal, exit 128.
    const r = spawnSync('sh', [staged, 'origin', 'vibem-push-denied://infra/not-in-push_allow'], { encoding: 'utf8' });
    expect(r.status).toBe(128);
    expect(r.stderr).toContain("pushing 'infra' is not allowed in this run");
    await h.wait();
  });

  it('chownRw hands read-write mounts to the run user when someone else owns them (task 468)', async () => {
    const fake = fakeSystemd();
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands, chownRw: true });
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
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands, chownRw: true });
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
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands });
    const start = (runId: string, labels: Record<string, string>) =>
      rt.start({ ...base, runId, argv: ['sh', '-c', 'sleep 0.3'], labels });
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
    const rt = new HostRuntime({ stateDir: dir, commands: fake.commands, sudoersDir: sudoers });
    const h = await rt.start({ ...base, user: '1000:1000', fullAccess: true, argv: ['sh', '-c', 'sleep 0.2'] });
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
