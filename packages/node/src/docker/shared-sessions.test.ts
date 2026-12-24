// Shared session container (task VM-2121) with a fake engine: one holder for the sessions of a share key, its limits
// the sum of the live sessions', removal with the last one, the fallbacks to a container of its own, the stop by the
// session's processes; and the pure parts (sharePlan, execEntrypoint). The real Docker run is
// packages/node/test/shared-sessions.it.test.ts.
import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { RuntimeSpec } from '@vibem/shared';
import {
  DockerRuntime,
  SESSION_SIGNAL_SCRIPT,
  SHARE_LABEL,
  execEntrypoint,
  runContainerName,
  sharePlan,
  sharedHolderId,
} from './runtime.js';

const MB = 1024 * 1024;
const SESSIONS = '/var/lib/vibemachine/node/workspaces/p1/sessions';

/** One stdout frame of Docker's multiplexed stream. */
const frame = (text: string) => {
  const payload = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = 1;
  head.writeUInt32BE(payload.length, 4);
  return Buffer.concat([head, payload]);
};

interface FakeExec {
  id: string;
  argv: readonly string[];
  env: readonly string[];
  stdin: string;
  stream: Duplex;
  exitCode: number | null;
  /** Ends the exec with an exit code (its output first). */
  finish(code: number, output?: string): void;
}

function fakeEngine() {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const execs: FakeExec[] = [];
  const commands: { id: string; argv: readonly string[] }[] = [];
  const archives: string[] = [];
  let containers = 0;
  const engine = {
    json: (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (method === 'POST' && path.startsWith('/containers/create'))
        return Promise.resolve({ Id: `c${++containers}` });
      if (method === 'GET' && path.startsWith('/images/')) {
        return Promise.resolve({ Config: { Entrypoint: ['/usr/bin/tini', '--', '/entrypoint.sh'] } });
      }
      if (method === 'GET' && path.startsWith('/containers/json')) return Promise.resolve([]);
      if (method === 'GET' && path.startsWith('/networks')) return Promise.resolve([]);
      return Promise.resolve({});
    },
    execAttach: (id: string, argv: readonly string[], opts: { env?: readonly string[] }) => {
      const exec: FakeExec = {
        id: `e${execs.length + 1}`,
        argv,
        env: opts.env ?? [],
        stdin: '',
        exitCode: null,
        stream: new Duplex({
          read() {},
          write(chunk: Buffer, _enc, cb) {
            exec.stdin += chunk.toString();
            cb();
          },
        }),
        finish(code, output) {
          if (output) exec.stream.push(frame(output));
          exec.exitCode = code;
          exec.stream.push(null);
        },
      };
      void id;
      execs.push(exec);
      return Promise.resolve({ execId: exec.id, stream: exec.stream });
    },
    execInspect: (execId: string) => {
      const e = execs.find((x) => x.id === execId)!;
      return Promise.resolve({ running: e.exitCode === null, exitCode: e.exitCode });
    },
    exec: (id: string, argv: readonly string[]) => {
      commands.push({ id, argv });
      // A signal to a session ends its exec (INT: 130).
      if (argv[2] === SESSION_SIGNAL_SCRIPT) {
        const e = execs.find((x) => x.argv[3] === argv[4] && x.exitCode === null);
        e?.finish(argv[5] === 'KILL' ? 137 : 130);
      }
      return Promise.resolve('');
    },
    // A container of its own (the fallback): an attach that stays open.
    attach: () => Promise.resolve(new Duplex({ read() {}, write: (_c, _e, cb) => cb() })),
    putArchive: (_id: string, _path: string, tar: Buffer) => {
      archives.push(tar.toString('latin1'));
      return Promise.resolve();
    },
  };
  const updates = () =>
    calls
      .filter((c) => c.method === 'POST' && c.path.endsWith('/update'))
      .map((c) => {
        const b = c.body as { Memory: number; PidsLimit: number };
        return [b.Memory / MB, b.PidsLimit];
      });
  const creates = () => calls.filter((c) => c.method === 'POST' && c.path.startsWith('/containers/create'));
  const deletes = () => calls.filter((c) => c.method === 'DELETE' && c.path.startsWith('/containers/c'));
  return { engine, calls, execs, commands, archives, updates, creates, deletes };
}

const spec = (runId: string, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({
  runId,
  image: 'vibemachine-run:dev',
  argv: ['claude', '-p'],
  env: { VIBEM_RUN_ID: runId },
  cwd: `${SESSIONS}/${runId}/ws`,
  mounts: [
    { source: `${SESSIONS}/${runId}/ws`, target: `${SESSIONS}/${runId}/ws`, readonly: false },
    { source: `${SESSIONS}/${runId}/meta`, target: `${SESSIONS}/${runId}/meta` },
    { source: '/var/lib/vibemachine/node/tools', target: '/vibem/tools' },
  ],
  limits: { memoryMb: 1024, cpus: 2, pids: 512 },
  labels: { 'vibem.run': runId, 'vibem.project': 'p1' },
  share: { key: 'p1' },
  ...extra,
});

const runtime = (engine: ReturnType<typeof fakeEngine>['engine'], logs: string[] = []) =>
  new DockerRuntime({ engine: engine as never, selfContainer: null, log: (l) => logs.push(l) });

describe('shared session container (VM-2121)', () => {
  it('two sessions of one key share one holder whose limits are their sum; it goes with the last one', async () => {
    const f = fakeEngine();
    const rt = runtime(f.engine);
    const a = await rt.start(spec('01RUNA'));
    const b = await rt.start(spec('01RUNB', { limits: { memoryMb: 512, cpus: 2, pids: 256 } }));
    expect(f.creates()).toHaveLength(1);
    const create = f.creates()[0]!;
    expect(create.path).toContain(encodeURIComponent(runContainerName(sharedHolderId('p1'))));
    const body = create.body as {
      Cmd: string[];
      Labels: Record<string, string>;
      HostConfig: { Mounts: { Source: string; Target: string; ReadOnly: boolean }[] };
    };
    expect(body.Cmd).toEqual(['sleep', 'infinity']);
    expect(body.Labels[SHARE_LABEL]).toBe('p1');
    expect(body.Labels['vibem.run']).toBe('shared-p1');
    // The sessions dir replaces the sessions' own mounts; the others stay.
    expect(body.HostConfig.Mounts.map((m) => [m.Source, m.Target, m.ReadOnly])).toEqual([
      ['/var/lib/vibemachine/node/tools', '/vibem/tools', true],
      [SESSIONS, SESSIONS, false],
    ]);
    expect(a.id).toBe(b.id);
    expect(f.updates()).toEqual([
      [1024, 512],
      [1536, 768],
    ]);
    // Each session is an exec of the image's entrypoint (tini as a subreaper) with its command, in its own dir.
    expect(f.execs.map((e) => e.argv.slice(3))).toEqual([
      ['01RUNA', '/usr/bin/tini', '-s', '--', '/entrypoint.sh', 'claude', '-p'],
      ['01RUNB', '/usr/bin/tini', '-s', '--', '/entrypoint.sh', 'claude', '-p'],
    ]);
    expect(f.execs[0]!.env).toContain('VIBEM_RUN_ID=01RUNA');

    f.execs[1]!.finish(3, 'bye\n');
    const exitB = await b.wait();
    expect(exitB).toMatchObject({ exitCode: 3, killed: false });
    expect(f.updates().at(-1)).toEqual([1024, 512]);
    expect(f.deletes()).toHaveLength(0);

    f.execs[0]!.finish(0);
    expect((await a.wait()).exitCode).toBe(0);
    expect(f.deletes().map((d) => d.path)).toEqual(['/containers/c1?force=1']);

    // The next session starts a fresh holder.
    await rt.start(spec('01RUNC'));
    expect(f.creates()).toHaveLength(2);
  });

  it('stop signals only that session: INT first, KILL after the grace', async () => {
    const f = fakeEngine();
    const rt = runtime(f.engine);
    const a = await rt.start(spec('01RUNA'));
    await rt.start(spec('01RUNB'));
    const exit = await a.stop(1_000);
    expect(exit).toMatchObject({ exitCode: 130, killed: false, signal: 'SIGINT' });
    const signals = f.commands.filter((c) => c.argv[2] === SESSION_SIGNAL_SCRIPT).map((c) => c.argv.slice(4));
    // It ended on the INT; the KILL is for what it left in the background (VM-2396).
    expect(signals).toEqual([
      ['01RUNA', 'INT'],
      ['01RUNA', 'KILL'],
    ]);
    expect(f.execs[1]!.exitCode).toBeNull();

    // A session that ignores INT is killed after the grace.
    const f2 = fakeEngine();
    const exec = f2.engine.exec;
    f2.engine.exec = (id, argv) => (argv[5] === 'INT' ? Promise.resolve('') : exec(id, argv));
    const c = await runtime(f2.engine).start(spec('01RUNC'));
    const killed = await c.stop(50);
    expect(killed).toMatchObject({ exitCode: 137, killed: true, signal: 'SIGKILL' });
  });

  it.each(['is stopped', 'ends by itself'])(
    'a session that %s takes its background processes with it, before its limits go (VM-2396)',
    async (how) => {
      const f = fakeEngine();
      const rt = runtime(f.engine);
      const a = await rt.start(spec('01RUNA'));
      await rt.start(spec('01RUNB'));
      const exec = f.engine.exec;
      let limitsAtKill: number[] | undefined;
      f.engine.exec = (id, argv) => {
        if (argv[2] === SESSION_SIGNAL_SCRIPT && argv[5] === 'KILL') {
          expect(argv[4]).toBe('01RUNA');
          limitsAtKill = f.updates().at(-1);
        }
        return exec(id, argv);
      };
      if (how === 'is stopped') await a.stop(1_000);
      else f.execs[0]!.finish(0);
      expect((await a.wait()).killed).toBe(false);
      expect(limitsAtKill).toEqual([2048, 1024]);
      expect(f.updates().at(-1)).toEqual([1024, 512]);
      expect(f.execs[1]!.exitCode).toBeNull();
    },
  );

  it('secrets go as the first stdin line of the exec, never in its env', async () => {
    const f = fakeEngine();
    await runtime(f.engine).start(spec('01RUNA', { secretEnv: { VIBEM_TOKEN: 'vbm_fake' } })); // secret-scan: allow (fake)
    const e = f.execs[0]!;
    expect(e.env).toContain('VIBEM_SECRETS_STDIN=1');
    expect(e.env.join('\n')).not.toContain('vbm_fake');
    expect(Buffer.from(e.stdin.split('\n')[0]!, 'base64').toString()).toContain("VIBEM_TOKEN='vbm_fake'");
  });

  it('a session that does not fit gets a container of its own', async () => {
    const logs: string[] = [];
    const f = fakeEngine();
    const rt = runtime(f.engine, logs);
    await rt.start(spec('01RUNA'));
    // Another mount while A lives: its own container (no exec).
    await rt.start(
      spec('01RUNB', {
        mounts: [
          { source: `${SESSIONS}/01RUNB/ws`, target: `${SESSIONS}/01RUNB/ws`, readonly: false },
          { source: '/srv/other', target: '/other' },
        ],
      }),
    );
    // Other content in the same session file.
    await rt.start(spec('01RUNC', { files: { '/etc/vibem/x': 'two' } }));
    expect(f.execs).toHaveLength(2);
    expect(logs.join('\n')).toMatch(/01RUNB: the shared session container runs with other mounts/);
    // A, C in the holder; B in a container of its own.
    expect(f.creates().map((c) => decodeURIComponent(c.path.split('name=')[1] ?? ''))).toEqual(
      expect.arrayContaining([runContainerName('shared-p1'), runContainerName('01RUNB')]),
    );
  });

  it('files: written once into the holder; other content at the same path refuses the join', async () => {
    const logs: string[] = [];
    const f = fakeEngine();
    const rt = runtime(f.engine, logs);
    await rt.start(spec('01RUNA', { files: { '/home/vibem/.gitconfig': 'one' } }));
    await rt.start(spec('01RUNB', { files: { '/home/vibem/.gitconfig': 'one' } }));
    await rt.start(spec('01RUNC', { files: { '/home/vibem/.gitconfig': 'two' } }));
    expect(f.execs).toHaveLength(2);
    expect(logs.join('\n')).toMatch(/01RUNC: its session files differ/);
  });

  it('a failed update leaves the holder and falls back to a container of its own', async () => {
    const logs: string[] = [];
    const f = fakeEngine();
    const json = f.engine.json;
    f.engine.json = (method, path, body) =>
      path.endsWith('/update') ? Promise.reject(new Error('limits refused')) : json(method, path, body);
    await runtime(f.engine, logs).start(spec('01RUNA'));
    expect(f.execs).toHaveLength(0);
    expect(logs.join('\n')).toMatch(/shared session container failed \(limits refused\)/);
    expect(f.deletes().length).toBeGreaterThan(0);
  });
});

describe('sharePlan (VM-2121)', () => {
  it('covers the session mounts with the sessions dir and keys the rest', () => {
    const plan = sharePlan(spec('01RUNA'));
    expect(typeof plan).toBe('object');
    const other = sharePlan(spec('01RUNB'));
    // Two sessions of one project: same compat.
    expect((plan as { compat: string }).compat).toBe((other as { compat: string }).compat);
    expect((sharePlan(spec('01RUNC', { image: 'other:1' })) as { compat: string }).compat).not.toBe(
      (plan as { compat: string }).compat,
    );
  });

  it('says why a session does not fit', () => {
    expect(sharePlan(spec('01RUNA', { egress: { allow: ['example.com'] } as never }))).toBe('restricted egress');
    expect(sharePlan(spec('01RUNA', { devices: [{ path: '/dev/ttyUSB0' }] as never }))).toBe('devices');
    expect(sharePlan(spec('01RUNA', { rootShell: true } as never))).toBe('a root shell');
    expect(sharePlan(spec('01RUNA', { mounts: [] }))).toBe('no session dir');
    expect(
      sharePlan(
        spec('01RUNA', {
          mounts: [{ source: '/elsewhere/01RUNA', target: `${SESSIONS}/01RUNA/ws` }],
        }),
      ),
    ).toMatch(/another layout on the host/);
    expect(
      sharePlan(spec('01RUNA', { mounts: [{ source: `${SESSIONS}/01RUNA/docker`, target: '/var/run/docker' }] })),
    ).toMatch(/outside the sessions dir/);
  });
});

describe('execEntrypoint (VM-2121)', () => {
  it('runs tini as a subreaper; other entrypoints unchanged', () => {
    expect(execEntrypoint(['/usr/bin/tini', '--', '/e.sh'])).toEqual(['/usr/bin/tini', '-s', '--', '/e.sh']);
    expect(execEntrypoint(['tini-static', '-s', '--'])).toEqual(['tini-static', '-s', '--']);
    expect(execEntrypoint(['/e.sh'])).toEqual(['/e.sh']);
    expect(execEntrypoint([])).toEqual([]);
  });
});
