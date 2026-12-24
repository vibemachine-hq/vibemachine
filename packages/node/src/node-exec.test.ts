// Commands on nodes (task VM-347): `as: node` runs a real `sh` here (streamed lines per stream, exit code, clean env,
// memory cap, time limit, cancel, output cap); a root node drops to its run user; `as: host` goes through the
// privileged nsenter helper on a container node (fake Docker), or is refused (VIBEM_HOST_EXEC=off, no root).
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { NODE_EXEC_MEMORY_DEFAULT_MB } from '@vibem/shared/node';
import { describe, expect, it } from 'vitest';
import {
  execArgv,
  execDropUser,
  hostExecMode,
  hostHelperBody,
  LineSink,
  NodeExecError,
  NodeExecutor,
  type NodeExecDocker,
  type NodeExecInput,
  type NodeExecStream,
} from './node-exec.js';

const input = (command: string, more: Partial<NodeExecInput> = {}): NodeExecInput => ({
  command,
  as: 'node',
  timeout_s: 10,
  memory_mb: 256,
  ...more,
});

function collect() {
  const lines: [NodeExecStream, string][] = [];
  return { lines, out: (stream: NodeExecStream, ls: string[]) => ls.forEach((l) => lines.push([stream, l])) };
}

const notRoot = { uid: () => 1000, self: { name: 'node', home: '/tmp' }, host: { kind: 'none', why: 'test' } as const };
const isRoot = process.getuid?.() === 0;

describe('NodeExecutor as node (task VM-347)', () => {
  it('streams stdout and stderr lines apart, returns the exit code and runs with a clean environment', async () => {
    process.env.VIBEM_TOKEN_TEST_LEAK = 'secret-node-env';
    const c = collect();
    const r = await new NodeExecutor(notRoot).run(
      input('echo one; echo two >&2; printf "no newline"; echo "env=${VIBEM_TOKEN_TEST_LEAK:-clean}" >&2; exit 3'),
      c.out,
    );
    delete process.env.VIBEM_TOKEN_TEST_LEAK;
    expect(r).toMatchObject({
      exit_code: 3,
      signal: null,
      timed_out: false,
      cancelled: false,
      truncated: false,
      user: 'node (uid 1000)',
      error: null,
    });
    expect(c.lines.filter(([s]) => s === 'stdout').map(([, l]) => l)).toEqual(['one', 'no newline']);
    expect(c.lines.filter(([s]) => s === 'stderr').map(([, l]) => l)).toEqual(['two', 'env=clean']);
    expect(r.stdout_bytes).toBe('one\nno newline'.length);
  });

  it('runs in cwd with a data cap per process above the limit and no address-space cap (task VM-2235)', async () => {
    const c = collect();
    const r = await new NodeExecutor(notRoot).run(
      input('ulimit -d; ulimit -v; pwd', { memory_mb: 64, cwd: '/' }),
      c.out,
    );
    expect(r.exit_code).toBe(0);
    expect(c.lines.map(([, l]) => l)).toEqual([String((64 + 1024) * 1024), 'unlimited', '/']);
    expect(execArgv('id', 2)).toEqual(['sh', '-c', expect.stringContaining('ulimit -d "$1"'), 'id', '1050624']);
  });

  const nodeJs = (script: string) => `'${process.execPath}' -e '${script}'`;

  it('Node.js starts under the default limit, WebAssembly included', async () => {
    const c = collect();
    const r = await new NodeExecutor(notRoot).run(
      input(nodeJs('new WebAssembly.Memory({ initial: 1 }); console.log(1)'), {
        memory_mb: NODE_EXEC_MEMORY_DEFAULT_MB,
      }),
      c.out,
    );
    expect(c.lines).toEqual([['stdout', '1']]);
    expect(r).toMatchObject({ exit_code: 0, error: null });
  });

  it('stops a command whose processes together use more than the limit and names --memory', async () => {
    // Each of the two stays below 160 MB; one left the process group.
    const hold = nodeJs('globalThis.b = Buffer.alloc(100e6, 1); setTimeout(() => {}, 30000)');
    const r = await new NodeExecutor(notRoot).run(
      input(`setsid ${hold} & ${hold}; echo never`, { memory_mb: 160, timeout_s: 20 }),
      collect().out,
    );
    expect(r).toMatchObject({ exit_code: null, signal: 'SIGKILL', timed_out: false });
    expect(r.error).toMatch(/^stopped at its memory limit of 160 MB \(it used \d+ MB\); raise it with --memory/);
  });

  it('one allocation past the data cap fails in the command, and the error names --memory', async () => {
    const r = await new NodeExecutor(notRoot).run(input(nodeJs('Buffer.alloc(3e9)')), collect().out);
    expect(r).toMatchObject({ exit_code: 1, signal: null });
    expect(r.error).toMatch(/^exit 1; an allocation failed: with the memory limit of 256 MB .*--memory/);
  });

  it('a command past its limit is killed with its children; cancel stops it too', async () => {
    const t0 = Date.now();
    const r = await new NodeExecutor({ ...notRoot, killGraceMs: 200 }).run(
      input('sleep 30 & sleep 30; echo never', { timeout_s: 1 }),
      collect().out,
    );
    expect(r).toMatchObject({ exit_code: null, signal: 'SIGTERM', timed_out: true, error: 'took longer than 1 s' });
    expect(Date.now() - t0).toBeLessThan(5000);
    const abort = new AbortController();
    setTimeout(() => abort.abort('cancel'), 100);
    const c = await new NodeExecutor(notRoot).run(input('sleep 30'), collect().out, abort.signal);
    expect(c).toMatchObject({ cancelled: true, timed_out: false, error: 'cancelled', exit_code: null });
  });

  it('cuts the output per stream, redacts lines and hands long ones on whole', async () => {
    const c = collect();
    const r = await new NodeExecutor({ ...notRoot, maxOutput: 10, redact: (s) => s.replace(/hunter2/g, '***') }).run(
      input('echo hunter2; echo 0123456789abcdef'),
      c.out,
    );
    expect(r.truncated).toBe(true);
    expect(c.lines.map(([, l]) => l)).toEqual(['***', '01', '… output cut at 10 bytes']);
    const long = collect();
    await new NodeExecutor(notRoot).run(input('head -c 9000 /dev/zero | tr "\\0" x; echo'), long.out);
    expect(long.lines.map(([, l]) => l.length)).toEqual([9000]);
  });

  it('a word the output limit cuts is left out; a redrawn long line comes one redraw at a time', async () => {
    const cut = collect();
    await new NodeExecutor({ ...notRoot, maxOutput: 12 }).run(input('echo one two-three-four'), cut.out);
    expect(cut.lines.map(([, l]) => l)).toEqual(['one ', '… output cut at 12 bytes']);
    const got: string[] = [];
    const sink = new LineSink('stdout', (_s, lines) => got.push(...lines), 1 << 20, String);
    sink.write(Buffer.from(`${'a'.repeat(3000)}\r${'b'.repeat(3000)}\r${'c'.repeat(3000)}\r`));
    sink.flush();
    expect(got.join('|')).toBe(`${'a'.repeat(3000)}\r${'b'.repeat(3000)}`);
    sink.write(Buffer.from('\n'));
    sink.end();
    expect(got.slice(1)).toEqual(['c'.repeat(3000)]);
  });

  it('a missing working directory is an error result, not a throw', async () => {
    const r = await new NodeExecutor(notRoot).run(input('id', { cwd: '/no/such/dir' }), collect().out);
    expect(r.exit_code).toBeNull();
    expect(r.error).toMatch(/did not start/);
  });

  it('a root node never runs `as: node` as root: it drops to its run user (nobody without one)', async () => {
    const seen: SpawnOptions[] = [];
    const spawn = (_cmd: string, _args: readonly string[], opts: SpawnOptions) => {
      seen.push(opts);
      return fakeChild(0);
    };
    const base = { uid: () => 0, host: { kind: 'root' } as const, spawn };
    const r = await new NodeExecutor({ ...base, dropTo: { uid: 998, gid: 997, name: 'vibem', home: '/tmp' } }).run(
      input('id'),
      collect().out,
    );
    expect(r.user).toBe('vibem (uid 998)');
    expect(seen[0]).toMatchObject({ uid: 998, gid: 997, detached: true, env: { USER: 'vibem', HOME: '/tmp' } });
    expect(Object.keys(seen[0]!.env!).sort()).toEqual(['HOME', 'LANG', 'PATH', 'USER']);
    const n = await new NodeExecutor(base).run(input('id'), collect().out);
    expect(n.user).toBe('nobody (uid 65534)');
    expect(seen[1]).toMatchObject({ uid: 65534, gid: 65534 });
    // As host the root node runs it itself.
    const h = await new NodeExecutor(base).run(input('id', { as: 'host' }), collect().out);
    expect(h.user).toBe('root');
    expect(seen[2]!.uid).toBeUndefined();
    expect(execDropUser({}, () => ({ uid: 998, gid: 997 }))).toEqual(
      isRoot || process.getuid === undefined ? { uid: 998, gid: 997, name: 'vibem', home: '/tmp' } : null,
    );
  });
});

/** A child that exits with `code` on the next tick. */
function fakeChild(code: number): ChildProcess {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined, kill: () => true });
  setImmediate(() => child.emit('close', code, null));
  return child;
}

describe('NodeExecutor as host (task VM-347)', () => {
  it('a container node runs the privileged nsenter helper: limits, labels, streamed output, removal', async () => {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const docker: NodeExecDocker = {
      json: <T>(method: string, path: string, body?: unknown) => {
        calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
        if (path.startsWith('/containers/create')) return Promise.resolve({ Id: 'h1' } as T);
        if (path.endsWith('/wait')) return Promise.resolve({ StatusCode: 0 } as T);
        return Promise.resolve(undefined as T);
      },
      followSplit: (_id, onData) => {
        onData('stdout', Buffer.from('active\n'));
        onData('stderr', Buffer.from('note\n'));
        return Promise.resolve();
      },
    };
    const c = collect();
    const ex = new NodeExecutor({
      host: { kind: 'container', selfContainer: 'vibem-node' },
      docker,
      helperImage: () => Promise.resolve('vibemachine:prod'),
      nodeId: 'N1',
    });
    const r = await ex.run(input('systemctl is-active docker', { as: 'host', memory_mb: 128 }), c.out);
    expect(r).toMatchObject({ exit_code: 0, user: 'root (host namespaces)', error: null, stdout_bytes: 7 });
    expect(c.lines).toEqual([
      ['stdout', 'active'],
      ['stderr', 'note'],
    ]);
    expect(calls.map((x) => `${x.method} ${x.path.split('?')[0]}`)).toEqual([
      'POST /containers/create',
      'POST /containers/h1/start',
      'POST /containers/h1/wait',
      'DELETE /containers/h1',
    ]);
    expect(calls[0]!.path).toMatch(/name=vibem-node-exec-/);
    expect(calls[0]!.body).toEqual(
      hostHelperBody('vibemachine:prod', input('systemctl is-active docker', { as: 'host', memory_mb: 128 }), 'N1'),
    );
    const body = hostHelperBody('img', input('id', { as: 'host', memory_mb: 128, cwd: '/etc' }), 'N1');
    expect(body).toMatchObject({
      User: '0:0',
      Entrypoint: ['nsenter', '-t', '1', '-m', '-u', '-i', '-n', '-p', '--'],
      Labels: { 'vibem.managed': 'true', 'vibem.kind': 'node-exec', 'vibem.node': 'N1' },
      HostConfig: {
        Privileged: true,
        PidMode: 'host',
        Memory: 128 * 1024 * 1024,
        MemorySwap: 128 * 1024 * 1024,
        PidsLimit: 512,
        RestartPolicy: { Name: 'no' },
      },
    });
    expect(body.Cmd.slice(0, 4)).toEqual(['sh', '-c', 'cd "$0" && exec "$@"', '/etc']);
    expect(body.Cmd.slice(4)).toEqual(execArgv('id', 128));
    // Nothing of the node's environment.
    expect(body.Env.join(' ')).not.toMatch(/VIBEM/);
  });

  it('names the memory limit when the kernel stopped the helper at it (task VM-2235)', async () => {
    const run = (oom: boolean) =>
      new NodeExecutor({
        host: { kind: 'container', selfContainer: 's' },
        docker: {
          json: <T>(_method: string, path: string) =>
            Promise.resolve(
              (path.startsWith('/containers/create')
                ? { Id: 'h1' }
                : path.endsWith('/wait')
                  ? { StatusCode: 137 }
                  : { State: { OOMKilled: oom } }) as T,
            ),
          followSplit: () => Promise.resolve(),
        },
        helperImage: async () => 'img',
      }).run(input('hog', { as: 'host' }), collect().out);
    expect((await run(true)).error).toMatch(/^stopped at its memory limit of 256 MB; raise it with --memory/);
    expect(await run(false)).toMatchObject({ signal: 'SIGKILL', error: null });
  });

  it('sudo mode signals the command through sudo', async () => {
    const calls: string[][] = [];
    let child: ChildProcess | undefined;
    const spawn = (cmd: string, args: readonly string[]) => {
      calls.push([cmd, ...args]);
      if (!child) {
        child = new EventEmitter() as ChildProcess;
        return Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), pid: 2 ** 30 });
      }
      setImmediate(() => child!.emit('close', null, 'SIGTERM'));
      return new EventEmitter() as ChildProcess;
    };
    const ex = new NodeExecutor({ host: { kind: 'sudo' }, uid: () => 1000, spawn });
    const r = await ex.run(input('sleep 99', { as: 'host' }), collect().out, AbortSignal.abort());
    expect(r).toMatchObject({ cancelled: true, error: 'cancelled' });
    expect(calls[1]).toEqual(['sudo', '-n', '--', 'sh', '-c', `kill -s TERM -- -${2 ** 30}`]);
  });

  it('kills the helper past the time limit', async () => {
    let release: (() => void) | undefined;
    const calls: string[] = [];
    const docker: NodeExecDocker = {
      json: <T>(method: string, path: string) => {
        calls.push(`${method} ${path}`);
        if (path.startsWith('/containers/create')) return Promise.resolve({ Id: 'h1' } as T);
        if (path.endsWith('/kill')) release?.();
        if (path.endsWith('/wait')) return new Promise<T>((r) => (release = () => r({ StatusCode: 137 } as T)));
        return Promise.resolve(undefined as T);
      },
      followSplit: () => Promise.resolve(),
    };
    const ex = new NodeExecutor({
      host: { kind: 'container', selfContainer: 's' },
      docker,
      helperImage: async () => 'img',
    });
    const r = await ex.run(input('sleep 99', { as: 'host', timeout_s: 1 }), collect().out);
    expect(r).toMatchObject({ timed_out: true, exit_code: null, signal: 'SIGKILL', error: 'took longer than 1 s' });
    expect(calls).toContain('POST /containers/h1/kill');
    expect(calls.at(-1)).toBe('DELETE /containers/h1?force=1&v=1');
  });

  it('refuses root when the machine says no or has no way to it', async () => {
    const off = new NodeExecutor({ host: { kind: 'root' }, hostAllowed: false });
    await expect(off.run(input('id', { as: 'host' }), collect().out)).rejects.toMatchObject({
      code: 'host_exec_refused',
    });
    const none = new NodeExecutor({ host: { kind: 'none', why: 'no root here' } });
    const err = await none.run(input('id', { as: 'host' }), collect().out).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeExecError);
    expect(err).toMatchObject({ code: 'host_exec_unavailable', message: 'no root on this node: no root here' });
    expect(hostExecMode({}, 'abc', 1000)).toEqual({ kind: 'container', selfContainer: 'abc' });
    expect(hostExecMode({}, null, 0)).toEqual({ kind: 'root' });
    expect(hostExecMode({ VIBEM_HOST_RUNTIME: 'sudo' }, null, 1000)).toEqual({ kind: 'sudo' });
    expect(hostExecMode({}, null, 1000).kind).toBe('none');
  });
});
