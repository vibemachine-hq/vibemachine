import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DockerApiError, FrameDecoder, tarFiles } from './engine.js';
import {
  DockerRuntime,
  MEMORY_HIGH_LABEL,
  OOM_MARKER,
  PIDS_MARKER,
  runContainerName,
  runLabel,
  secretsLine,
  splitStderrTail,
} from './runtime.js';
import { OOM_CHILD_NOTE, type RuntimeSpec } from '@vibem/shared';
import { outcomeOf } from '../runs.js';

/** The parts of the create body the tests read. */
interface CreateBody {
  Cmd: string[];
  Env: string[];
  User?: string;
  Labels: Record<string, string>;
  OpenStdin: boolean;
  HostConfig: Record<string, unknown> & { Mounts: unknown[] };
}

/** A fake engine answering by `METHOD path` prefix, recording every call. */
const engineWith = (responses: Record<string, () => Promise<unknown>>) => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const engine = {
    json: (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      const hit = Object.entries(responses).find(([p]) => `${method} ${path}`.startsWith(p));
      return hit ? hit[1]() : Promise.resolve({});
    },
  };
  return { engine, calls };
};

describe('session secrets outside Env (task 252)', () => {
  it('secretEnv sets only VIBEM_SECRETS_STDIN and opens stdin; the values go as one base64 line of exports', () => {
    const rt = new DockerRuntime();
    const body = rt.createBody({
      runId: '01RUN',
      image: 'img',
      argv: ['codex'],
      env: { VIBEM_API: 'http://m:3100' },
      secretEnv: { VIBEM_TOKEN: 'vbm_secret', ODD: "it's $HOME `x`" },
      cwd: '/w',
    }) as unknown as CreateBody & { StdinOnce: boolean };
    expect(body.Env).toContain('VIBEM_SECRETS_STDIN=1');
    expect(body.Env.join('\n')).not.toContain('vbm_secret');
    expect(body.OpenStdin).toBe(true);
    expect(body.StdinOnce).toBe(true);
    const line = secretsLine({ VIBEM_TOKEN: 'vbm_secret', ODD: "it's $HOME `x`" });
    expect(line.endsWith('\n')).toBe(true);
    expect(line.trimEnd()).not.toContain('\n');
    const script = Buffer.from(line, 'base64').toString('utf8');
    expect(script).toBe("export VIBEM_TOKEN='vbm_secret'\nexport ODD='it'\\''s $HOME `x`'");
    // The shell reads back exactly the values.
    const out = execFileSync(
      'sh',
      ['-c', `eval "$(printf '%s' "$1" | base64 -d)"; printf '%s|%s' "$VIBEM_TOKEN" "$ODD"`, 'sh', line.trim()],
      {
        encoding: 'utf8',
      },
    );
    expect(out).toBe("vbm_secret|it's $HOME `x`");
    expect(() => secretsLine({ 'BAD NAME': 'x' })).toThrow(/invalid secret env name/);
    // Without secrets nothing changes.
    const plain = rt.createBody({
      runId: '01RUN',
      image: 'img',
      argv: ['x'],
      env: {},
      cwd: '/w',
    }) as unknown as CreateBody;
    expect(plain.OpenStdin).toBe(false);
    expect(plain.Env).not.toContain('VIBEM_SECRETS_STDIN=1');
  });
});

describe('DockerRuntime.createBody (task 36)', () => {
  const rt = new DockerRuntime();
  const spec = {
    runId: '01RUN',
    image: 'vibem-project-p:abc',
    argv: ['claude', '-p', 'hi'],
    env: { VIBEM_API: 'http://m:3100', VIBEM_TOKEN: 'vbm_x' },
    cwd: '/work/ws',
    mounts: [
      { source: '/work', target: '/work', readonly: false },
      { source: 'vibem-cache-p-npm', target: '/home/vibem/.npm', type: 'volume' as const, readonly: false },
      { source: '/creds/claude/main', target: '/home/vibem/.claude' },
    ],
    limits: { memoryMb: 1024, cpus: 1.5, pids: 256 },
    labels: { 'vibem.project': '01P', 'vibem.task': 'SM-1' },
  };

  it("an owner's root terminal container keeps Docker's default capabilities (task 533); runs never do", () => {
    const body = rt.createBody({ ...spec, rootShell: true }) as unknown as CreateBody;
    expect(body.HostConfig).not.toHaveProperty('CapDrop');
    expect(body.HostConfig).not.toHaveProperty('SecurityOpt');
    expect(body.HostConfig).not.toHaveProperty('CapAdd');
    expect(body.HostConfig).toMatchObject({ Init: true, NetworkMode: 'bridge', RestartPolicy: { Name: 'no' } });
    const root = rt.createBody({ ...spec, user: '0:0' }) as unknown as CreateBody;
    expect(root.HostConfig).toMatchObject({ CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'] });
  });

  it("full machine access (VM-36): a root run keeps Docker's default capabilities and may gain privileges (apt)", () => {
    const full = rt.createBody({ ...spec, user: '0:0', fullAccess: true }) as unknown as CreateBody & { User: string };
    expect(full.User).toBe('0:0');
    expect(full.HostConfig).not.toHaveProperty('CapDrop');
    expect(full.HostConfig).not.toHaveProperty('SecurityOpt');
    expect(full.HostConfig).not.toHaveProperty('CapAdd');
    // Still never the host network, still an init, still no restart.
    expect(full.HostConfig).toMatchObject({ Init: true, NetworkMode: 'bridge', RestartPolicy: { Name: 'no' } });
  });

  it('run pressure settings (task VM-130): OOM score, CPU shares, memory.high label; absent without them', () => {
    const body = rt.createBody({
      ...spec,
      limits: { ...spec.limits, memoryHighMb: 960, oomScoreAdj: 800, cpuShares: 256 },
    }) as unknown as CreateBody & { Labels: Record<string, string> };
    expect(body.HostConfig).toMatchObject({ Memory: 1024 * 1024 * 1024, OomScoreAdj: 800, CpuShares: 256 });
    expect(body.Labels[MEMORY_HIGH_LABEL]).toBe('960');
    const plain = rt.createBody(spec) as unknown as CreateBody;
    expect(plain.HostConfig).not.toHaveProperty('OomScoreAdj');
    expect(plain.HostConfig).not.toHaveProperty('CpuShares');
  });

  it('node settings (task VM-134): swap on top of the memory limit, DNS servers and extra hosts; none by default', () => {
    const body = rt.createBody({
      ...spec,
      limits: { ...spec.limits, swapMb: 512 },
      dns: ['10.0.1.53'],
      extraHosts: ['gitea.example.com:10.0.1.5'],
    }) as unknown as CreateBody;
    expect(body.HostConfig).toMatchObject({
      Memory: 1024 * 1024 * 1024,
      MemorySwap: 1536 * 1024 * 1024,
      Dns: ['10.0.1.53'],
      ExtraHosts: ['gitea.example.com:10.0.1.5'],
    });
    const plain = rt.createBody(spec) as unknown as CreateBody;
    expect(plain.HostConfig).toMatchObject({ MemorySwap: 1024 * 1024 * 1024 });
    expect(plain.HostConfig).not.toHaveProperty('Dns');
    expect(plain.HostConfig).not.toHaveProperty('ExtraHosts');
  });

  it('node mounts (task VM-135): bind mounts, read-only unless rw, the owner flag does not reach Docker', () => {
    const body = rt.createBody({
      ...spec,
      mounts: [
        { source: '/srv/models', target: '/srv/models', readonly: true, keepOwner: true },
        { source: '/mnt/nas/out', target: '/data/out', readonly: false, keepOwner: true },
      ],
    }) as unknown as CreateBody;
    expect(body.HostConfig.Mounts).toEqual([
      { Type: 'bind', Source: '/srv/models', Target: '/srv/models', ReadOnly: true },
      { Type: 'bind', Source: '/mnt/nas/out', Target: '/data/out', ReadOnly: false },
    ]);
  });

  it('sets limits, labels, mounts and keeps the run off the host network', () => {
    const body = rt.createBody(spec) as unknown as CreateBody;
    expect(body.Cmd).toEqual(['claude', '-p', 'hi']);
    // The image's tini runs under Docker's init: as a subreaper it neither warns nor leaks zombies (task 248).
    expect(body.Env).toEqual(['TINI_SUBREAPER=1', 'VIBEM_API=http://m:3100', 'VIBEM_TOKEN=vbm_x']);
    expect(body.User).toBeUndefined(); // the image's non-root user
    expect(body.Labels).toEqual({
      'vibem.project': '01P',
      'vibem.task': 'SM-1',
      'vibem.managed': 'true',
      'vibem.kind': 'run',
      'vibem.run': '01RUN',
      'vibem.created_by': 'system',
    });
    expect(body.HostConfig).toMatchObject({
      Memory: 1024 * 1024 * 1024,
      MemorySwap: 1024 * 1024 * 1024,
      NanoCpus: 1.5e9,
      PidsLimit: 256,
      Ulimits: [{ Name: 'core', Soft: 0, Hard: 0 }], // no core dumps into the checkout (VM-678)
      NetworkMode: 'bridge',
      Init: true,
      SecurityOpt: ['no-new-privileges'],
      CapDrop: ['ALL'],
      RestartPolicy: { Name: 'no' },
    });
    expect(body.HostConfig).not.toHaveProperty('CapAdd');
    expect(body.HostConfig.Mounts).toEqual([
      { Type: 'bind', Source: '/work', Target: '/work', ReadOnly: false },
      { Type: 'volume', Source: 'vibem-cache-p-npm', Target: '/home/vibem/.npm', ReadOnly: false },
      { Type: 'bind', Source: '/creds/claude/main', Target: '/home/vibem/.claude', ReadOnly: true },
    ]);
    expect(body.OpenStdin).toBe(false);
    expect(body.HostConfig).not.toHaveProperty('Devices');
    // Host devices (task 519): read-only ones get only the read cgroup permission.
    const withDevices = rt.createBody({
      ...spec,
      devices: [
        { path: '/dev/ttyUSB0', readonly: false },
        { path: '/dev/sda', readonly: true },
      ],
    }) as unknown as { HostConfig: { Devices: unknown } };
    expect(withDevices.HostConfig.Devices).toEqual([
      { PathOnHost: '/dev/ttyUSB0', PathInContainer: '/dev/ttyUSB0', CgroupPermissions: 'rw' },
      { PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'r' },
    ]);
    expect(() => rt.createBody({ ...spec, network: 'host' })).toThrow(/host network/);
    expect(() => rt.createBody({ ...spec, image: undefined })).toThrow(/image/);
    expect((rt.createBody({ ...spec, limits: undefined }) as unknown as CreateBody).HostConfig).toMatchObject({
      Memory: 2048 * 1024 * 1024,
      NanoCpus: 2e9,
      PidsLimit: 1024,
    });
    expect(runContainerName('01ABC')).toBe('vibem-run-01abc');
  });

  it('drops every capability, keeps a minimal set only for explicit root runs, allow-lists networks (task 236)', () => {
    const caps = (user?: string) =>
      (rt.createBody({ ...spec, ...(user ? { user } : {}) }) as unknown as { HostConfig: { CapAdd?: string[] } })
        .HostConfig.CapAdd;
    expect(caps()).toBeUndefined();
    expect(caps('1000:1000')).toBeUndefined();
    expect(caps('0:0')).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETUID', 'SETGID', 'KILL']);
    expect(caps('root')).toHaveLength(7);
    for (const network of ['container:abc', 'other-net', 'VIBEM-x', 'host']) {
      expect(() => rt.createBody({ ...spec, network }), network).toThrow(/not allowed|host network/);
    }
    for (const network of ['bridge', 'none', 'vibem-test-stack_default']) {
      expect(() => rt.createBody({ ...spec, network }), network).not.toThrow();
    }
  });
});

describe('Docker stream helpers', () => {
  it('puts a restricted-egress run on its internal network (task 178)', () => {
    const body = new DockerRuntime().createBody({
      runId: '01RUN',
      image: 'img',
      argv: ['true'],
      env: {},
      cwd: '/tmp',
      network: 'bridge',
      egress: { allow: ['x.com'] },
    }) as {
      HostConfig: { NetworkMode: string };
    };
    expect(body.HostConfig.NetworkMode).toBe('vibem-net-01run');
  });

  it('FrameDecoder splits multiplexed frames across chunk boundaries', () => {
    const frame = (type: number, s: string) => {
      const p = Buffer.from(s);
      const h = Buffer.alloc(8);
      h[0] = type;
      h.writeUInt32BE(p.length, 4);
      return Buffer.concat([h, p]);
    };
    const all = Buffer.concat([frame(1, 'out line\n'), frame(2, 'err line\n'), frame(1, 'x')]);
    const got: string[] = [];
    const d = new FrameDecoder((stream, payload) => got.push(`${stream}:${payload.toString()}`));
    for (let i = 0; i < all.length; i += 5) d.push(all.subarray(i, i + 5));
    expect(got).toEqual(['stdout:out line\n', 'stderr:err line\n', 'stdout:x']);
  });

  it('tarFiles writes a valid ustar archive owned by the run user', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-tar-'));
    try {
      const long = `${'d'.repeat(80)}/${'e'.repeat(60)}/file.txt`;
      const tar = tarFiles({ '/home/vibem/.mcp.json': '{"a":1}\n', 'opt/run.sh': 'echo hi\n', [long]: 'deep' });
      execFileSync('tar', ['-x', '-C', dir], { input: tar });
      expect(execFileSync('cat', [join(dir, 'home/vibem/.mcp.json')], { encoding: 'utf8' })).toBe('{"a":1}\n');
      expect(execFileSync('cat', [join(dir, long)], { encoding: 'utf8' })).toBe('deep');
      const listing = execFileSync('tar', ['-tvf', '-', '--numeric-owner'], { input: tar, encoding: 'utf8' });
      expect(listing).toMatch(/-rwxr-xr-x 1000\/1000 .* opt\/run\.sh/);
      expect(listing).toMatch(/-rw-r--r-- 1000\/1000 .* home\/vibem\/\.mcp\.json/);
      expect(() => tarFiles({ '../x': 'no' })).toThrow(/invalid file path/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('DockerRuntime project networks (task 364)', () => {
  it('creates the network once (an existing one is fine) and attaches the node container when it has one', async () => {
    const { engine, calls } = engineWith({
      'GET /networks?': () => Promise.resolve([{ Id: 'n1', Name: 'vibem-proj-p1' }]),
      'POST /networks/create': () => Promise.reject(new DockerApiError(409, 'network exists')),
      'POST /networks/vibem-proj-p1/connect': () => Promise.reject(new DockerApiError(403, 'already attached')),
    });
    const rt = new DockerRuntime({ engine: engine as never, selfContainer: 'abc123' });
    await rt.ensureProjectNetwork('vibem-proj-p1', { 'vibem.project': 'P1' });
    expect(calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /networks/create',
      'POST /networks/vibem-proj-p1/connect',
    ]);
    expect(calls[0]!.body).toMatchObject({
      Name: 'vibem-proj-p1',
      Driver: 'bridge',
      Labels: { 'vibem.managed': 'true', 'vibem.kind': 'project-network', 'vibem.project': 'P1' },
    });
    expect(calls.at(-1)!.body).toEqual({ Container: 'abc123' });
    // On the host (no own container): no attach; other networks are refused.
    const host = engineWith({});
    await new DockerRuntime({ engine: host.engine as never, selfContainer: null }).ensureProjectNetwork(
      'vibem-proj-p1',
    );
    expect(host.calls.filter((c) => c.method !== 'GET').map((c) => c.path)).toEqual(['/networks/create']);
    await expect(rt.ensureProjectNetwork('bridge')).rejects.toThrow(/not a project network/);
    const failing = engineWith({ 'POST /networks/create': () => Promise.reject(new DockerApiError(500, 'boom')) });
    await expect(
      new DockerRuntime({ engine: failing.engine as never, selfContainer: null }).ensureProjectNetwork('vibem-proj-p1'),
    ).rejects.toThrow(/boom/);
  });

  /** Docker before 25: a create answers later and refuses only the names it saw when it began; names can be ambiguous. */
  const oldDocker = () => {
    const nets: { Id: string; Name: string; Created: string; Containers: Record<string, object> }[] = [];
    const tick = () => new Promise<void>((r) => setImmediate(r));
    const add = (Id: string, Name: string, ...containers: string[]) =>
      nets.push({
        Id,
        Name,
        Created: `2026-12-27T21:10:48.${100 + nets.length}Z`,
        Containers: Object.fromEntries(containers.map((c) => [c, {}])),
      });
    const find = (ref: string) => {
      const byId = nets.find((n) => n.Id === ref);
      if (byId) return byId;
      const named = nets.filter((n) => n.Name === ref);
      if (named.length > 1) throw new DockerApiError(400, `network ${ref} is ambiguous`);
      if (!named[0]) throw new DockerApiError(404, `network ${ref} not found`);
      return named[0];
    };
    const json = async (method: string, path: string, body?: { Name?: string; Container?: string }) => {
      if (path === '/networks/create') {
        if (nets.some((n) => n.Name === body!.Name)) throw new DockerApiError(409, 'network exists');
        await tick();
        add(`id${nets.length + 1}`, body!.Name!);
        return {};
      }
      await tick();
      if (path.startsWith('/networks?')) {
        const { name } = JSON.parse(decodeURIComponent(path.split('filters=')[1]!)) as { name: string[] };
        return nets.filter((n) => n.Name.includes(name[0]!)).map(({ Id, Name }) => ({ Id, Name }));
      }
      const [, , ref, action] = path.split('/');
      const net = find(ref!);
      if (action === 'connect') net.Containers[body!.Container!] = {};
      else if (action === 'disconnect') delete net.Containers[body!.Container!];
      else if (method === 'DELETE') {
        if (Object.keys(net.Containers).length) throw new DockerApiError(403, 'active endpoints');
        nets.splice(nets.indexOf(net), 1);
      }
      return structuredClone(net);
    };
    const logs: string[] = [];
    const runtime = () =>
      new DockerRuntime({ engine: { json } as never, selfContainer: 'self', log: (m: string) => logs.push(m) });
    return { nets, add, json, logs, runtime };
  };

  it('starts at once, also from two runtimes of the node, create one network (VM-3082)', async () => {
    const d = oldDocker();
    await Promise.all([1, 2].map(() => d.json('POST', '/networks/create', { Name: 'raw' })));
    expect(d.nets).toHaveLength(2); // the engine itself lets both through
    d.nets.length = 0;
    const [a, b] = [d.runtime(), d.runtime()];
    await Promise.all([a, b, a].map((rt) => rt.acquireProjectNetwork('vibem-proj-p1')));
    expect(d.nets).toMatchObject([{ Name: 'vibem-proj-p1', Containers: { self: {} } }]);
    expect(d.logs).toEqual([]);
  });

  it('repairs an existing duplicate: keeps the one in use, else the oldest (VM-3082)', async () => {
    const d = oldDocker();
    d.add('old', 'vibem-proj-p1', 'self');
    d.add('used', 'vibem-proj-p1', 'run1');
    d.add('longer', 'vibem-proj-p12');
    await d.runtime().ensureProjectNetwork('vibem-proj-p1');
    expect(d.nets.map((n) => [n.Id, Object.keys(n.Containers)])).toEqual([
      ['used', ['run1', 'self']],
      ['longer', []],
    ]);
    expect(d.logs).toEqual(['network vibem-proj-p1 existed twice: removed the unused old, kept used']);

    const idle = oldDocker();
    idle.add('first', 'vibem-proj-p1');
    idle.add('second', 'vibem-proj-p1');
    await idle.runtime().ensureProjectNetwork('vibem-proj-p1');
    expect(idle.nets.map((n) => n.Id)).toEqual(['first']);

    const busy = oldDocker();
    busy.add('a', 'vibem-proj-p1', 'run1');
    busy.add('b', 'vibem-proj-p1', 'run2');
    await busy.runtime().ensureProjectNetwork('vibem-proj-p1');
    expect(busy.nets.map((n) => n.Id)).toEqual(['a', 'b']);
    expect(busy.logs[0]).toMatch(/both are in use: b stays/);
  });

  it('the last release removes every idle duplicate, but not under a start that comes in meanwhile (VM-3082)', async () => {
    const d = oldDocker();
    const rt = d.runtime();
    await rt.acquireProjectNetwork('vibem-proj-p1');
    await Promise.all([rt.releaseProjectNetwork('vibem-proj-p1'), rt.acquireProjectNetwork('vibem-proj-p1')]);
    expect(d.nets).toMatchObject([{ Name: 'vibem-proj-p1', Containers: { self: {} } }]);
    d.add('dup', 'vibem-proj-p1');
    await rt.releaseProjectNetwork('vibem-proj-p1');
    expect(d.nets).toEqual([]);
  });

  it('the egress sidecar gets its aliases on the run network (task VM-580: vibem-master)', async () => {
    const { engine, calls } = engineWith({ 'POST /containers/create': () => Promise.resolve({ Id: 'side1' }) });
    const full = Object.assign(engine, {
      putArchive: () => Promise.resolve(),
      logs: () => Promise.resolve('{"kind":"ready"}'),
    });
    const rt = new DockerRuntime({ engine: full as never, selfContainer: null, egressImage: 'img' });
    const start = (aliases?: string[]) =>
      (rt as unknown as { startEgress(s: RuntimeSpec): Promise<void> }).startEgress({
        runId: '01RUN',
        image: 'img',
        argv: ['true'],
        env: {},
        cwd: '/tmp',
        egress: { allow: [], ...(aliases ? { aliases } : {}) },
      });
    await start(['vibem-master']);
    const create = calls.find((c) => c.path.startsWith('/containers/create'))!;
    expect(create.body).toMatchObject({
      HostConfig: { NetworkMode: 'vibem-net-01run' },
      NetworkingConfig: { EndpointsConfig: { 'vibem-net-01run': { Aliases: ['vibem-master'] } } },
    });
    calls.length = 0;
    await start();
    expect(calls.find((c) => c.path.startsWith('/containers/create'))!.body).not.toHaveProperty('NetworkingConfig');
  });
});

describe("run helper containers keep their run's label (VM-1568)", () => {
  it('an explicit vibem.run label wins over the runtime id; without one the runtime id is the label', () => {
    const rt = new DockerRuntime();
    const spec = { image: 'img', argv: ['true'], env: {}, cwd: '/w' };
    const clone = rt.createBody({
      ...spec,
      runId: '01RUN-clone',
      labels: { 'vibem.run': '01RUN', 'vibem.step': 'clone' },
    }) as unknown as CreateBody;
    expect(clone.Labels).toMatchObject({ 'vibem.run': '01RUN', 'vibem.step': 'clone', 'vibem.kind': 'run' });
    const plain = rt.createBody({ ...spec, runId: '01RUN' }) as unknown as CreateBody;
    expect(plain.Labels['vibem.run']).toBe('01RUN');
    expect(runLabel({ runId: 'x', labels: { 'vibem.run': '' } })).toBe('x');
  });

  it("the clone's egress sidecar and network carry the real run id; names stay per runtime id", async () => {
    const { engine, calls } = engineWith({ 'POST /containers/create': () => Promise.resolve({ Id: 'side1' }) });
    const full = Object.assign(engine, {
      putArchive: () => Promise.resolve(),
      logs: () => Promise.resolve('{"kind":"ready"}'),
    });
    const rt = new DockerRuntime({ engine: full as never, selfContainer: null, egressImage: 'img' });
    await (rt as unknown as { startEgress(s: RuntimeSpec): Promise<void> }).startEgress({
      runId: '01RUN-clone',
      image: 'img',
      argv: ['true'],
      env: {},
      cwd: '/tmp',
      labels: { 'vibem.run': '01RUN', 'vibem.node': 'N1' },
      egress: { allow: [] },
    });
    const net = calls.find((c) => c.path.startsWith('/networks/create'))!.body as { Name: string; Labels: object };
    expect(net.Name).toBe('vibem-net-01run-clone');
    expect(net.Labels).toMatchObject({ 'vibem.run': '01RUN', 'vibem.node': 'N1' });
    const side = calls.find((c) => c.path.startsWith('/containers/create'))!.body as { Labels: object };
    expect(side.Labels).toMatchObject({ 'vibem.run': '01RUN', 'vibem.role': 'egress' });
  });
});

describe('DockerRuntime.reapOrphans (tasks 269, 232)', () => {
  it("removes only this node's inactive run containers and egress networks when given a node id", async () => {
    const calls: string[] = [];
    const ctr = (id: string, labels: Record<string, string>) => ({
      Id: id,
      State: 'running',
      Labels: { 'vibem.managed': 'true', 'vibem.kind': 'run', ...labels },
    });
    const engine = {
      json: (method: string, path: string) => {
        calls.push(`${method} ${path.split('?')[0]}`);
        if (path.startsWith('/containers/json')) {
          return Promise.resolve([
            ctr('mine-old', { 'vibem.run': 'R1', 'vibem.node': 'N1' }),
            ctr('mine-live', { 'vibem.run': 'R2', 'vibem.node': 'N1' }),
            // The clone container of an active run (VM-1568): labelled with the run's own id, so it stays.
            ctr('mine-live-clone', { 'vibem.run': 'R2', 'vibem.step': 'clone', 'vibem.node': 'N1' }),
            ctr('other-node', { 'vibem.run': 'R3', 'vibem.node': 'N2' }),
            ctr('unlabelled', { 'vibem.run': 'R4' }),
            // Job containers (task 285): this node's leftover login goes; another node's and unlabelled ones stay.
            ctr('job-mine', { 'vibem.kind': 'job', 'vibem.run': 'login-x', 'vibem.node': 'N1' }),
            ctr('job-other', { 'vibem.kind': 'job', 'vibem.run': 'login-y', 'vibem.node': 'N2' }),
            ctr('job-legacy', { 'vibem.kind': 'job', 'vibem.run': 'tool-install-z' }),
          ]);
        }
        // Project networks (task 364): an idle one is removed, one with a container attached stays.
        if (path.startsWith('/networks?') && decodeURIComponent(path).includes('project-network')) {
          return Promise.resolve([{ Name: 'vibem-proj-idle' }, { Name: 'vibem-proj-busy' }]);
        }
        const named = /"name":\["vibem-proj-(\w+)"\]/.exec(decodeURIComponent(path))?.[1];
        if (named) return Promise.resolve([{ Id: `net-${named}`, Name: `vibem-proj-${named}` }]);
        if (path === '/networks/net-idle') return Promise.resolve({ Containers: {} });
        if (path === '/networks/net-busy') return Promise.resolve({ Containers: { c1: {} } });
        if (path.startsWith('/networks?')) {
          return Promise.resolve([
            { Id: 'net-mine', Labels: { 'vibem.run': 'R1', 'vibem.node': 'N1' } },
            { Id: 'net-other', Labels: { 'vibem.run': 'R3', 'vibem.node': 'N2' } },
          ]);
        }
        return Promise.resolve({});
      },
    };
    const rt = new DockerRuntime({ engine: engine as never, selfContainer: null });
    const reaped = await rt.reapOrphans(new Set(['R2']), 'N1');
    expect(reaped.map((c) => c.id)).toEqual(['mine-old', 'job-mine']);
    expect(calls.filter((c) => c.startsWith('DELETE'))).toEqual([
      'DELETE /containers/mine-old',
      'DELETE /containers/job-mine',
      'DELETE /networks/net-mine',
      'DELETE /networks/net-idle',
    ]);
    // Without a node id (legacy callers) every inactive managed run container is a candidate.
    calls.length = 0;
    const all = await rt.reapOrphans(new Set(['R2']));
    expect(all.map((c) => c.id)).toEqual(['mine-old', 'other-node', 'unlabelled']);
  });

  it('leaves containers alone that were created since `before` (VM-2494)', async () => {
    const labels = { 'vibem.managed': 'true', 'vibem.kind': 'terminal', 'vibem.node': 'N1' };
    const engine = {
      json: (_method: string, path: string) =>
        Promise.resolve(
          path.startsWith('/containers/json')
            ? [
                { Id: 'left', State: 'exited', Created: 99, Labels: labels },
                { Id: 'opened-meanwhile', State: 'running', Created: 101, Labels: labels },
              ]
            : [],
        ),
    };
    const rt = new DockerRuntime({ engine: engine as never, selfContainer: null });
    expect((await rt.reapOrphans(new Set(), 'N1', 100_000)).map((c) => c.id)).toEqual(['left']);
  });
});

describe('DockerRuntime exit OOM detection (task 212)', () => {
  const engineWith = (oomKilled: boolean, events: { Action: string }[], status = 1) => ({
    json: (method: string, path: string) => {
      if (path.endsWith('/wait')) return Promise.resolve({ StatusCode: status });
      if (method === 'GET' && path.endsWith('/json')) return Promise.resolve({ State: { OOMKilled: oomKilled } });
      return Promise.resolve({});
    },
    events: () => Promise.resolve(events),
  });
  const exitOf = (engine: object) => {
    const rt = new DockerRuntime({ engine: engine as never });
    const handle = (
      rt as unknown as {
        handle(
          id: string,
          lines: unknown,
        ): { wait(): Promise<{ oom?: boolean; exitCode: number | null; killed: boolean }> };
      }
    ).handle('c1', new PassThrough());
    return handle.wait();
  };

  it('reports oom for a killed main process and for an oom event of a child process', async () => {
    expect((await exitOf(engineWith(true, []))).oom).toBe(true);
    expect((await exitOf(engineWith(false, [{ Action: 'oom' }]))).oom).toBe(true);
    expect((await exitOf(engineWith(false, []))).oom).toBeUndefined();
  });

  it('a child OOM-killed earlier with the container exiting 0 ends the run succeeded with a note; 137 fails (VM-313)', async () => {
    const childOom = await exitOf(engineWith(false, [{ Action: 'oom' }], 0));
    expect(childOom).toMatchObject({ exitCode: 0, oom: true });
    expect(outcomeOf(childOom, { result: true }, undefined)).toMatchObject({
      outcome: 'succeeded',
      oom: true,
      reason: OOM_CHILD_NOTE,
    });
    const killed = await exitOf(engineWith(false, [{ Action: 'oom' }], 137));
    expect(outcomeOf(killed, {}, undefined)).toMatchObject({
      outcome: 'failed',
      reason: 'oom: the run exceeded its memory limit',
    });
  });

  it('queries again after an unexplained exit 137, when the oom event arrives late (task 368)', async () => {
    let calls = 0;
    const late = (status: number) => ({
      json: (method: string, path: string) => {
        if (path.endsWith('/wait')) return Promise.resolve({ StatusCode: status });
        if (method === 'GET' && path.endsWith('/json')) return Promise.resolve({ State: { OOMKilled: false } });
        return Promise.resolve({});
      },
      events: () => Promise.resolve(++calls >= 3 ? [{ Action: 'oom' }] : []),
    });
    const exit = (engine: object) =>
      (
        new DockerRuntime({ engine: engine as never, oomRetryMs: [1, 1] }) as unknown as {
          handle(id: string, lines: unknown): { wait(): Promise<{ oom?: boolean; exitCode: number }> };
        }
      )
        .handle('c1', new PassThrough())
        .wait();
    expect(await exit(late(137))).toMatchObject({ exitCode: 137, oom: true });
    expect(calls).toBe(3);
    // Other exit codes are not retried.
    calls = 0;
    expect((await exit(late(1))).oom).toBeUndefined();
    expect(calls).toBe(1);
    // Nothing arrives: plain 137 after the retries.
    calls = -10;
    expect((await exit(late(137))).oom).toBeUndefined();
    expect(calls).toBe(-7);
  });

  it("trusts the run image entrypoint's OOM marker for a failed exit, without any oom event (task 368)", async () => {
    const engine = (status: number) => ({
      json: (method: string, path: string) => {
        if (path.endsWith('/wait')) return Promise.resolve({ StatusCode: status });
        if (method === 'GET' && path.endsWith('/json')) return Promise.resolve({ State: { OOMKilled: false } });
        return Promise.resolve({});
      },
      events: () => Promise.resolve([]),
    });
    const exit = (status: number, reported: boolean) =>
      (
        new DockerRuntime({ engine: engine(status) as never, oomRetryMs: [1] }) as unknown as {
          handle(
            id: string,
            lines: unknown,
            egress: undefined,
            oomReported: () => boolean,
          ): { wait(): Promise<{ oom?: boolean; exitCode: number }> };
        }
      )
        .handle('c1', new PassThrough(), undefined, () => reported)
        .wait();
    expect(await exit(137, true)).toMatchObject({ exitCode: 137, oom: true });
    expect(await exit(2, true)).toMatchObject({ exitCode: 2, oom: true });
    // A successful run cannot be turned into an OOM failure by printing the marker.
    expect((await exit(0, true)).oom).toBeUndefined();
    expect((await exit(137, false)).oom).toBeUndefined();
    expect(OOM_MARKER).toBe('vibem: oom-kill: ');
  });

  it("parses the entrypoint's pids marker and keeps the command's stderr without the markers (VM-758)", () => {
    expect(
      splitStderrTail(
        'partial\nnode: Assertion failed\nvibem: oom-kill: 1 process(es) killed\nAborted\n' +
          'vibem: pids: peak=1024 limit=1024 refused=3\n',
      ),
    ).toEqual({
      pids: { peak: 1024, limit: 1024, refused: 3 },
      rest: 'partial\nnode: Assertion failed\nAborted',
    });
    // No pids.peak on older kernels, no limit: null; no marker at all: no pids.
    expect(splitStderrTail('vibem: pids: peak=- limit=max refused=0\n')).toEqual({
      pids: { peak: null, limit: null, refused: 0 },
      rest: '',
    });
    expect(splitStderrTail('just stderr\r\n')).toEqual({ rest: 'just stderr' });
    expect(PIDS_MARKER).toBe('vibem: pids: ');
  });

  it('the exit carries the pids report and the stderr tail (VM-758)', async () => {
    const engine = {
      json: (method: string, path: string) => {
        if (path.endsWith('/wait')) return Promise.resolve({ StatusCode: 134 });
        if (method === 'GET' && path.endsWith('/json')) return Promise.resolve({ State: { OOMKilled: false } });
        return Promise.resolve({});
      },
      events: () => Promise.resolve([]),
    };
    const exit = await (
      new DockerRuntime({ engine: engine as never, oomRetryMs: [1] }) as unknown as {
        handle(
          id: string,
          lines: unknown,
          egress: undefined,
          oomReported: () => boolean,
          projectNet: undefined,
          stderrTail: () => string,
        ): { wait(): Promise<Record<string, unknown>> };
      }
    )
      .handle(
        'c1',
        new PassThrough(),
        undefined,
        () => false,
        undefined,
        () => 'Aborted\nvibem: pids: peak=64 limit=64 refused=2\n',
      )
      .wait();
    expect(exit).toEqual({
      exitCode: 134,
      killed: false,
      pids: { peak: 64, limit: 64, refused: 2 },
      stderrTail: 'Aborted',
    });
  });

  it('queries past events only: until is not in the future, so the daemon answers at once (task 283)', async () => {
    const windows: { since: number; until: number }[] = [];
    const engine = {
      ...engineWith(false, []),
      events: (_f: unknown, since: number, until: number) => {
        windows.push({ since, until });
        return Promise.resolve([]);
      },
    };
    await exitOf(engine);
    const now = Date.now() / 1000;
    expect(windows).toHaveLength(1);
    expect(windows[0]!.until).toBeLessThanOrEqual(now);
    expect(windows[0]!.since).toBeLessThan(windows[0]!.until);
  });
});

describe('DockerRuntime.start with a missing bind source (VM-2220)', () => {
  it('fails with an error of its own that names the directory', async () => {
    const engine = {
      json: (method: string, path: string) =>
        method === 'POST' && path.startsWith('/containers/create')
          ? Promise.reject(
              new DockerApiError(
                400,
                'POST /containers/create: invalid mount config for type "bind": bind source path does not exist: /s/R1/meta',
              ),
            )
          : Promise.resolve({}),
    };
    const rt = new DockerRuntime({ engine: engine as never });
    await expect(rt.start({ runId: 'R1', image: 'img', argv: ['x'], env: {}, cwd: '/w' })).rejects.toThrow(
      'session directory incomplete: a mounted directory does not exist on the node: /s/R1/meta',
    );
  });
});

describe('DockerRuntime hard disk quota (task 256)', () => {
  const spec = { runId: 'R1', image: 'img', argv: ['x'], env: {}, cwd: '/w', limits: { diskGb: 20 } };
  type Body = { HostConfig: { StorageOpt?: Record<string, string> } };
  const fakeEngine = (info: object, refuse: boolean, bodies: Body[]) => ({
    json: (method: string, path: string, body?: Body) => {
      if (method === 'GET' && path === '/info') return Promise.resolve(info);
      if (method === 'POST' && path.startsWith('/containers/create')) {
        bodies.push(body!);
        if (refuse && body!.HostConfig.StorageOpt) {
          return Promise.reject(
            new Error("Docker 500: --storage-opt is supported only for overlay over xfs with 'pquota' mount option"),
          );
        }
        return Promise.resolve({ Id: 'C1' });
      }
      return Promise.resolve({});
    },
    // The session itself is out of scope here: stop right after create.
    attach: () => Promise.reject(new Error('stop here')),
  });
  const xfs = { Driver: 'overlay2', DriverStatus: [['Backing Filesystem', 'xfs']] };

  it('only drivers that enforce it: overlay2 on xfs, btrfs, zfs; not ext4 or the containerd snapshotter', async () => {
    const { storageQuotaDriver } = await import('./runtime.js');
    expect(storageQuotaDriver(xfs)).toBe(true);
    expect(storageQuotaDriver({ Driver: 'overlay2', DriverStatus: [['Backing Filesystem', 'extfs']] })).toBe(false);
    expect(
      storageQuotaDriver({ Driver: 'overlayfs', DriverStatus: [['driver-type', 'io.containerd.snapshotter.v1']] }),
    ).toBe(false);
    expect(storageQuotaDriver({ Driver: 'btrfs' })).toBe(true);
  });

  it('asks for StorageOpt size on an enforcing driver', async () => {
    const bodies: Body[] = [];
    const rt = new DockerRuntime({ engine: fakeEngine(xfs, false, bodies) as never });
    expect(rt.diskQuotaSupported()).toBeNull();
    await expect(rt.start(spec)).rejects.toThrow('stop here');
    expect(bodies.map((b) => b.HostConfig.StorageOpt ?? null)).toEqual([{ size: '20G' }]);
    expect(rt.diskQuotaSupported()).toBe(true);
  });

  it('xfs without pquota refuses: falls back once and remembers; other drivers never ask', async () => {
    const bodies: Body[] = [];
    const logs: string[] = [];
    const rt = new DockerRuntime({ engine: fakeEngine(xfs, true, bodies) as never, log: (m) => logs.push(m) });
    await expect(rt.start(spec)).rejects.toThrow('stop here');
    await expect(rt.start(spec)).rejects.toThrow('stop here');
    expect(bodies.map((b) => b.HostConfig.StorageOpt ?? null)).toEqual([{ size: '20G' }, null, null]);
    expect(rt.diskQuotaSupported()).toBe(false);
    expect(logs).toEqual([expect.stringMatching(/no disk quotas/)]);
    const plain: Body[] = [];
    const ext4 = new DockerRuntime({
      engine: fakeEngine({ Driver: 'overlayfs', DriverStatus: [] }, false, plain) as never,
    });
    await expect(ext4.start(spec)).rejects.toThrow('stop here');
    expect(plain[0]!.HostConfig.StorageOpt).toBeUndefined();
    expect(ext4.diskQuotaSupported()).toBe(false);
  });

  it('other create errors are not swallowed', async () => {
    const engine = {
      json: (method: string, path: string) => {
        if (path === '/info') return Promise.resolve(xfs);
        if (method === 'POST' && path.startsWith('/containers/create')) {
          return Promise.reject(new Error('Docker 404: No such image: img'));
        }
        return Promise.resolve({});
      },
    };
    const rt = new DockerRuntime({ engine: engine as never });
    await expect(rt.start(spec)).rejects.toThrow(/No such image/);
    expect(rt.diskQuotaSupported()).toBe(true);
  });
});

describe('DockerRuntime device groups (task 519)', () => {
  const spec = {
    runId: '01RUNDEV',
    image: 'vibemachine-run:dev',
    argv: ['x'],
    env: {},
    cwd: '/w',
    devices: [
      { path: '/dev/kvm', readonly: true },
      { path: '/dev/ttyUSB0', readonly: false },
    ],
  };
  type Body = {
    Image?: string;
    Entrypoint?: string[];
    Cmd?: string[];
    User?: string;
    HostConfig: Record<string, unknown>;
  };
  const engine = (out: string, calls: { method: string; path: string; body?: Body }[], status = 0) => ({
    json: (method: string, path: string, body?: Body) => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      if (method === 'POST' && path.startsWith('/containers/create?name=vibem-devstat-'))
        return Promise.resolve({ Id: 'H1' });
      if (method === 'POST' && path === '/containers/H1/wait') return Promise.resolve({ StatusCode: status });
      if (method === 'POST' && path.startsWith('/containers/create')) return Promise.resolve({ Id: 'C1' });
      return Promise.resolve({});
    },
    logs: () => Promise.resolve(out),
    attach: () => Promise.reject(new Error('stop here')),
  });

  it('a helper container stats the devices; the run user joins their host groups; cached per path', async () => {
    const calls: { method: string; path: string; body?: Body }[] = [];
    const rt = new DockerRuntime({ engine: engine('/dev/kvm 993\n/dev/ttyUSB0 20\n', calls) as never });
    await expect(rt.start(spec)).rejects.toThrow('stop here');
    const helper = calls.find((c) => c.path.startsWith('/containers/create?name=vibem-devstat-01rundev'))!.body!;
    expect(helper).toMatchObject({
      Image: 'vibemachine-run:dev',
      Entrypoint: ['stat'],
      Cmd: ['-c', '%n %g', '/dev/kvm', '/dev/ttyUSB0'],
      HostConfig: { NetworkMode: 'none', CapDrop: ['ALL'], Memory: 32 * 1024 * 1024 },
    });
    expect((helper.HostConfig.Devices as { CgroupPermissions: string }[]).map((d) => d.CgroupPermissions)).toEqual([
      'r',
      'r',
    ]);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/containers/H1?force=1')).toBe(true);
    const run = calls.find((c) => c.path.startsWith('/containers/create?name=vibem-run-'))!.body!;
    expect(run.HostConfig.GroupAdd).toEqual(['993', '20']);
    // A second run within the cache window: no helper.
    calls.length = 0;
    await expect(rt.start({ ...spec, runId: '01RUNDEV2' })).rejects.toThrow('stop here');
    expect(calls.some((c) => c.path.includes('vibem-devstat-'))).toBe(false);
    expect(
      calls.find((c) => c.path.startsWith('/containers/create?name=vibem-run-'))!.body!.HostConfig.GroupAdd,
    ).toEqual(['993', '20']);
  });

  it('root runs and runs without devices need no lookup; a failed lookup starts the run without groups', async () => {
    const calls: { method: string; path: string; body?: Body }[] = [];
    const logs: string[] = [];
    const rt = new DockerRuntime({ engine: engine('stat: cannot stat', calls, 1) as never, log: (m) => logs.push(m) });
    await expect(rt.start({ ...spec, user: '0:0' })).rejects.toThrow('stop here');
    expect(calls.some((c) => c.path.includes('vibem-devstat-'))).toBe(false);
    await expect(rt.start({ ...spec, devices: [] })).rejects.toThrow('stop here');
    expect(calls.some((c) => c.path.includes('vibem-devstat-'))).toBe(false);
    await expect(rt.start(spec)).rejects.toThrow('stop here');
    expect(logs).toEqual([expect.stringMatching(/device groups not found \(stat exited 1/)]);
    const run = calls.filter((c) => c.path.startsWith('/containers/create?name=vibem-run-')).at(-1)!.body!;
    expect(run.HostConfig).not.toHaveProperty('GroupAdd');
    // gid 0 (root-owned device) adds nothing; a gid given in the spec skips the lookup.
    expect(
      rt.createBody({ ...spec, devices: [{ path: '/dev/sda', readonly: true, gid: 0 }] }).HostConfig,
    ).not.toHaveProperty('GroupAdd');
  });

  it('parses only the asked paths', async () => {
    const { parseDeviceGids } = await import('./runtime.js');
    expect([...parseDeviceGids('/dev/kvm 993\n/etc/passwd 0\ngarbage\n', ['/dev/kvm'])]).toEqual([['/dev/kvm', 993]]);
  });
});

describe('DockerRuntime memory.high (task VM-130)', () => {
  const spec = {
    runId: 'R1',
    image: 'img',
    argv: ['x'],
    env: {},
    cwd: '/w',
    limits: { memoryMb: 2048, memoryHighMb: 1946 },
  };
  const engine = (pid: number | undefined) => ({
    json: (method: string, path: string) => {
      if (method === 'POST' && path.startsWith('/containers/create')) return Promise.resolve({ Id: 'C1' });
      if (method === 'GET' && path === '/containers/C1/json') return Promise.resolve({ State: { Pid: pid } });
      return Promise.resolve({});
    },
    attach: async () => new (await import('node:stream')).PassThrough(),
  });

  it("writes memory.high into the started container's cgroup; a failure only logs once", async () => {
    const written: [number, number][] = [];
    const rt = new DockerRuntime({
      engine: engine(4242) as never,
      cgroup: { setMemoryHigh: async (pid, bytes) => void written.push([pid, bytes]) },
    });
    await rt.start(spec);
    expect(written).toEqual([[4242, 1946 * 1024 * 1024]]);

    const logs: string[] = [];
    const failing = new DockerRuntime({
      engine: engine(4242) as never,
      cgroup: { setMemoryHigh: () => Promise.reject(new Error('EACCES')) },
      log: (m) => logs.push(m),
    });
    await failing.start(spec);
    await failing.start(spec);
    expect(logs).toEqual([expect.stringMatching(/memory\.high not set \(EACCES\)/)]);
  });
});

describe('DockerRuntime GPU passthrough (task VM-272)', () => {
  const spec = {
    runId: '01RUNGPU',
    image: 'vibemachine-run:dev',
    argv: ['x'],
    env: { A: '1' },
    cwd: '/w',
    devices: [{ path: '/dev/dri/renderD128', readonly: false, gid: 992 }],
  };
  type Body = { Env: string[]; HostConfig: Record<string, unknown> };
  const body = (over: Partial<RuntimeSpec>) => new DockerRuntime().createBody({ ...spec, ...over }) as unknown as Body;
  const devicePaths = (b: Body) => ((b.HostConfig.Devices ?? []) as { PathOnHost: string }[]).map((d) => d.PathOnHost);

  it('NVIDIA: DeviceRequests for the nvidia driver by index with the gpu capability, NVIDIA_VISIBLE_DEVICES', () => {
    const b = body({
      gpus: [
        { vendor: 'nvidia', index: 0, path: '/dev/dri/renderD128' },
        { vendor: 'nvidia', index: 2, path: '/dev/dri/renderD130' },
      ],
    });
    expect(b.HostConfig.DeviceRequests).toEqual([
      { Driver: 'nvidia', Count: 0, DeviceIDs: ['0', '2'], Capabilities: [['gpu']] },
    ]);
    expect(b.Env).toContain('NVIDIA_VISIBLE_DEVICES=0,2');
    expect(b.Env).toContain('A=1');
    // Render nodes stay passed (the one missing from devices is added); no /dev/kfd.
    expect(devicePaths(b)).toEqual(['/dev/dri/renderD128', '/dev/dri/renderD130']);
  });

  it('an NVIDIA GPU without an nvidia-smi index fails instead of starting without it', () => {
    expect(() => body({ gpus: [{ vendor: 'nvidia', index: null, path: '/dev/dri/renderD128' }] })).toThrow(
      /NVIDIA GPU \/dev\/dri\/renderD128 has no nvidia-smi index/,
    );
  });

  it('AMD: /dev/kfd (read-write, once) plus the render nodes; Intel and others: render node only; no DeviceRequests', () => {
    const amd = body({
      gpus: [
        { vendor: 'amd', index: 0, path: '/dev/dri/renderD128' },
        { vendor: 'amd', index: 1, path: '/dev/dri/renderD129' },
      ],
    });
    expect(amd.HostConfig.Devices).toEqual([
      { PathOnHost: '/dev/dri/renderD128', PathInContainer: '/dev/dri/renderD128', CgroupPermissions: 'rw' },
      { PathOnHost: '/dev/dri/renderD129', PathInContainer: '/dev/dri/renderD129', CgroupPermissions: 'rw' },
      { PathOnHost: '/dev/kfd', PathInContainer: '/dev/kfd', CgroupPermissions: 'rw' },
    ]);
    expect(amd.HostConfig).not.toHaveProperty('DeviceRequests');
    expect(amd.Env.some((e) => e.startsWith('NVIDIA_'))).toBe(false);
    for (const vendor of ['intel', 'other'] as const) {
      const b = body({ gpus: [{ vendor, index: null, path: '/dev/dri/renderD128' }] });
      expect(devicePaths(b)).toEqual(['/dev/dri/renderD128']);
      expect(b.HostConfig).not.toHaveProperty('DeviceRequests');
    }
    // No GPUs: nothing GPU-specific.
    const plain = body({});
    expect(plain.HostConfig).not.toHaveProperty('DeviceRequests');
    expect(devicePaths(plain)).toEqual(['/dev/dri/renderD128']);
  });

  it('start looks up the host group of /dev/kfd with the render node', async () => {
    const calls: { path: string; body?: Body & { Cmd?: string[] } }[] = [];
    const engine = {
      json: (method: string, path: string, b?: Body & { Cmd?: string[] }) => {
        calls.push({ path, ...(b ? { body: b } : {}) });
        if (method === 'POST' && path.startsWith('/containers/create?name=vibem-devstat-'))
          return Promise.resolve({ Id: 'H1' });
        if (method === 'POST' && path === '/containers/H1/wait') return Promise.resolve({ StatusCode: 0 });
        if (method === 'POST' && path.startsWith('/containers/create')) return Promise.resolve({ Id: 'C1' });
        return Promise.resolve({});
      },
      logs: () => Promise.resolve('/dev/dri/renderD128 992\n/dev/kfd 992\n'),
      attach: () => Promise.reject(new Error('stop here')),
    };
    const rt = new DockerRuntime({ engine: engine as never });
    await expect(
      rt.start({
        ...spec,
        devices: [{ path: '/dev/dri/renderD128', readonly: false }],
        gpus: [{ vendor: 'amd', index: 0, path: '/dev/dri/renderD128' }],
      }),
    ).rejects.toThrow('stop here');
    const helper = calls.find((c) => c.path.startsWith('/containers/create?name=vibem-devstat-'))!.body!;
    expect(helper.Cmd).toEqual(['-c', '%n %g', '/dev/dri/renderD128', '/dev/kfd']);
    const created = calls.find((c) => c.path.startsWith('/containers/create?name=vibem-run-'))!.body!;
    expect(created.HostConfig.GroupAdd).toEqual(['992']);
  });
});

describe('DockerRuntime.adopt (VM-1661)', () => {
  const frame = (type: number, s: string) => {
    const p = Buffer.from(s);
    const h = Buffer.alloc(8);
    h[0] = type;
    h.writeUInt32BE(p.length, 4);
    return Buffer.concat([h, p]);
  };
  const adoptable = (opts: { labels?: Record<string, string>; network?: string; running?: boolean } = {}) => {
    const log = new PassThrough();
    const calls: string[] = [];
    let exit!: (code: number) => void;
    const exited = new Promise<{ StatusCode: number }>((r) => (exit = (code) => r({ StatusCode: code })));
    const engine = {
      json: (method: string, path: string) => {
        calls.push(`${method} ${path}`);
        if (path.endsWith('/wait')) return exited;
        if (method === 'GET' && path === '/containers/c1/json') {
          return Promise.resolve({
            Id: 'c1full',
            State: { Running: opts.running ?? true },
            Config: {
              Labels: opts.labels ?? {
                'vibem.managed': 'true',
                'vibem.kind': 'run',
                'vibem.run': '01RUN',
                'vibem.project': 'p1',
              },
            },
            HostConfig: { NetworkMode: opts.network ?? 'bridge' },
          });
        }
        if (path.startsWith('/networks?')) return Promise.resolve([{ Id: 'net1', Name: 'vibem-proj-p1' }]);
        if (method === 'GET' && path.startsWith('/networks/')) return Promise.resolve({ Containers: {} });
        return Promise.resolve({ State: {} });
      },
      logStream: (id: string) => {
        calls.push(`logs ${id}`);
        return Promise.resolve(log);
      },
      events: () => Promise.resolve([]),
    };
    return { engine, log, calls, exit };
  };

  it('replays the container log after the lines already consumed, keeps the stderr tail and ends with the exit', async () => {
    const c = adoptable();
    const rt = new DockerRuntime({ engine: c.engine as never, selfContainer: null });
    const handle = await rt.adopt('c1', { skipLines: 2 });
    expect(handle).toMatchObject({ id: 'c1full', running: true });
    expect(handle.write).toBeUndefined();
    expect(c.calls).toContain('logs c1full');
    c.log.write(frame(1, 'one\ntwo\n'));
    c.log.write(frame(2, `three\n${PIDS_MARKER}peak=5 limit=64 refused=0\n`));
    c.log.write(frame(1, 'four\n'));
    c.log.end();
    const lines: string[] = [];
    for await (const line of handle.output()) lines.push(line);
    expect(lines).toEqual(['three', `${PIDS_MARKER}peak=5 limit=64 refused=0`, 'four']);
    c.exit(0);
    const exit = await handle.wait();
    expect(exit).toMatchObject({ exitCode: 0, killed: false, pids: { peak: 5, limit: 64, refused: 0 } });
    expect(c.calls).toContain('DELETE /containers/c1full?force=1');
  });

  it('counts the project network of a restricted-egress run and removes its sidecar with it', async () => {
    const c = adoptable({ network: 'vibem-net-01run' });
    const rt = new DockerRuntime({ engine: c.engine as never, selfContainer: null });
    const handle = await rt.adopt('c1');
    c.log.end();
    c.exit(1);
    await handle.wait();
    expect(c.calls).toContain('DELETE /containers/vibem-egress-01run?force=1');
    expect(c.calls).toContain('DELETE /networks/vibem-net-01run');
    // The project network had one user (the adopted run): released, so the idle network goes.
    expect(c.calls).toContain('DELETE /networks/net1');
  });

  it('refuses containers that are not run containers', async () => {
    const c = adoptable({ labels: { 'vibem.managed': 'true', 'vibem.kind': 'terminal', 'vibem.run': '01RUN' } });
    const rt = new DockerRuntime({ engine: c.engine as never, selfContainer: null });
    await expect(rt.adopt('c1')).rejects.toThrow(/not a VibeMachine run container/);
  });
});
