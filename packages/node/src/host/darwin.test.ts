import { mkdtempSync, mkdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
