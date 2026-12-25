// Read-only host inspection through the node (task VM-136): the inspection container's confinement, the result of a
// finished, failed, killed or unstartable command, the clean-up, and the capped split log reader of the engine.
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockerEngine } from './docker/engine.js';
import { HostInspector, inspectArgv, inspectContainerBody, type HostInspectDocker } from './host-inspect.js';

type Call = { method: string; path: string; body?: unknown };

function fakeDocker(opts: { status?: number; startError?: string; waitMs?: number; createError?: string } = {}) {
  const calls: Call[] = [];
  let killed = false;
  let release: (() => void) | null = null;
  const docker: HostInspectDocker = {
    json: <T>(method: string, path: string, body?: unknown) => {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      if (path.startsWith('/containers/create')) {
        return opts.createError ? Promise.reject(new Error(opts.createError)) : Promise.resolve({ Id: 'c1' } as T);
      }
      if (path.endsWith('/start') && opts.startError) return Promise.reject(new Error(opts.startError));
      if (path.endsWith('/kill')) {
        killed = true;
        release?.();
      }
      if (path.endsWith('/wait')) {
        if (opts.waitMs === undefined) return Promise.resolve({ StatusCode: opts.status ?? 0 } as T);
        return new Promise<T>((resolve) => {
          release = () => resolve({ StatusCode: killed ? 137 : (opts.status ?? 0) } as T);
          setTimeout(release, opts.waitMs);
        });
      }
      return Promise.resolve(undefined as T);
    },
    logsSplit: () => Promise.resolve({ stdout: 'out\n', stderr: 'err\n', truncated: false }),
  };
  return { docker, calls };
}

afterEach(() => vi.useRealTimers());

describe('HostInspector (task VM-136)', () => {
  it('confines the container: host / read-only at /host, nobody + adm, no caps, no network, limits, labels', () => {
    const body = inspectContainerBody('vibemachine-run:dev', ['journalctl', '-D', '/host/var/log/journal'], 'N1');
    expect(body).toMatchObject({
      Image: 'vibemachine-run:dev',
      Entrypoint: ['journalctl'],
      Cmd: ['-D', '/host/var/log/journal'],
      User: '65534:65534',
      WorkingDir: '/host',
      NetworkDisabled: true,
      Labels: { 'vibem.managed': 'true', 'vibem.kind': 'host-inspect', 'vibem.node': 'N1' },
      HostConfig: {
        Binds: ['/:/host:ro'],
        ReadonlyRootfs: true,
        GroupAdd: ['4'],
        NetworkMode: 'none',
        Memory: 128 * 1024 * 1024,
        MemorySwap: 128 * 1024 * 1024,
        PidsLimit: 64,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        RestartPolicy: { Name: 'no' },
      },
    });
    // Nothing else is mounted, no privileges, no devices.
    expect(Object.keys(body.HostConfig)).not.toContain('Privileged');
    expect(Object.keys(body.HostConfig)).not.toContain('Devices');
    expect(inspectArgv({ script: 'ls /host/etc | head' })).toEqual(['sh', '-c', 'ls /host/etc | head']);
    expect(inspectArgv({ argv: ['cat', '/host/etc/fstab'] })).toEqual(['cat', '/host/etc/fstab']);
  });

  it('returns exit code and both streams, and always removes the container', async () => {
    const { docker, calls } = fakeDocker({ status: 3 });
    const r = await new HostInspector({ docker, image: 'img' }).run({ argv: ['cat', '/host/nope'] }, 10);
    expect(r).toEqual({
      ok: false,
      exit_code: 3,
      signal: null,
      timed_out: false,
      stdout: 'out\n',
      stderr: 'err\n',
      truncated: false,
      error: null,
    });
    expect(calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'POST /containers/create',
      'POST /containers/c1/start',
      'POST /containers/c1/wait',
      'DELETE /containers/c1',
    ]);
    expect(calls[0]!.path).toMatch(/^\/containers\/create\?name=vibem-host-inspect-/);
    const ok = await new HostInspector({ docker: fakeDocker().docker, image: 'img' }).run({ script: 'uptime' }, 10);
    expect(ok).toMatchObject({ ok: true, exit_code: 0 });
  });

  it('sends the output on while the command runs, and answers when a followed stream hangs (VM-3036)', async () => {
    const { docker } = fakeDocker({ waitMs: 30 });
    const got: string[] = [];
    const out = (stream: string, lines: string[]) => got.push(...lines.map((l) => `${stream}: ${l}`));
    let atStart = 0;
    const live: HostInspectDocker = {
      ...docker,
      followSplit: async (_id, onData) => {
        onData('stdout', Buffer.from('one\ntw'));
        await vi.waitFor(() => expect(got).toEqual(['stdout: one']));
        atStart = got.length;
        onData('stdout', Buffer.from('o'));
        onData('stderr', Buffer.from('oops\n'));
      },
    };
    const r = await new HostInspector({ docker: live, image: 'img' }).run({ script: 'x' }, 10, out);
    expect(atStart).toBe(1);
    expect(got).toEqual(['stdout: one', 'stdout: two', 'stderr: oops']);
    expect(r.stdout).toBe('out\n');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hung: HostInspectDocker = { ...fakeDocker().docker, followSplit: () => new Promise(() => undefined) };
    const pending = new HostInspector({ docker: hung, image: 'img' }).run({ script: 'x' }, 10, out);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toMatchObject({ ok: true });
  });

  it('kills a command past its limit and says so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { docker, calls } = fakeDocker({ waitMs: 60_000 });
    const pending = new HostInspector({ docker, image: 'img' }).run({ argv: ['sleep', '100'] }, 5);
    await vi.advanceTimersByTimeAsync(5000);
    const r = await pending;
    expect(r).toMatchObject({
      ok: false,
      exit_code: null,
      signal: 'SIGKILL',
      timed_out: true,
      error: 'took longer than 5 s',
    });
    expect(calls.some((c) => c.path === '/containers/c1/kill')).toBe(true);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/containers/c1?force=1&v=1' });
  });

  it('a command that cannot start or a container that cannot be created is an error result', async () => {
    const s = fakeDocker({ startError: 'exec: "nosuch": executable file not found in $PATH' });
    const r = await new HostInspector({ docker: s.docker, image: 'img' }).run({ argv: ['nosuch'] }, 5);
    expect(r).toMatchObject({ ok: false, exit_code: null, error: expect.stringMatching(/did not start: .*nosuch/) });
    expect(s.calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/containers/c1?force=1&v=1' });
    const c = fakeDocker({ createError: 'No such image: img' });
    const r2 = await new HostInspector({ docker: c.docker, image: 'img' }).run({ argv: ['id'] }, 5);
    expect(r2).toMatchObject({ ok: false, error: 'the inspection container was not created: No such image: img' });
    expect(c.calls).toHaveLength(1);
  });
});

describe('DockerEngine.logsSplit (task VM-136)', () => {
  let dir: string;
  let daemon: Server;
  afterEach(async () => {
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const frame = (type: 1 | 2, text: string) => {
    const payload = Buffer.from(text);
    const head = Buffer.alloc(8);
    head[0] = type;
    head.writeUInt32BE(payload.length, 4);
    return Buffer.concat([head, payload]);
  };

  it('splits stdout from stderr and cuts each stream at the limit', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-engine-'));
    daemon = createServer((req, res) => {
      expect(req.url).toBe('/containers/c1/logs?stdout=1&stderr=1');
      res.writeHead(200);
      res.write(frame(1, 'hello '));
      res.write(frame(2, 'warn\n'));
      res.end(frame(1, 'world and much more\n'));
    });
    await new Promise<void>((resolve) => daemon.listen(join(dir, 'd.sock'), resolve));
    const engine = new DockerEngine({ socketPath: join(dir, 'd.sock') });
    expect(await engine.logsSplit('c1', 1000)).toEqual({
      stdout: 'hello world and much more\n',
      stderr: 'warn\n',
      truncated: false,
    });
    expect(await engine.logsSplit('c1', 11)).toEqual({ stdout: 'hello world', stderr: 'warn\n', truncated: true });
  });
});
