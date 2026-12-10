import { readFileSync } from 'node:fs';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { testMachineBody } from './test-machines.js';
import {
  isOwnTestMachine,
  TEST_MACHINE_DOCKERFILE,
  TEST_MACHINE_EXEC_WRAPPER,
  TEST_MACHINE_IMAGE,
  TestMachines,
  type TestMachineDocker,
} from './test-machines.js';

const NODE = '01JNODE00000000000000000AA';
const OTHER_NODE = '01JNODE00000000000000000BB';
const RUN = '01JRUN000000000000000000AA';
const RUN2 = '01JRUN000000000000000000BB';
const NOW = Date.parse('2026-12-03T00:00:00.000Z');

interface Container {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Created: number;
  Labels: Record<string, string> | null;
}
interface Volume {
  Name: string;
  Labels: Record<string, string> | null;
}

function tmLabels(id: string, run: string, expires: string, node = NODE): Record<string, string> {
  return {
    'vibem.managed': 'true',
    'vibem.kind': 'test-machine',
    'vibem.run': run,
    'vibem.test_machine': id,
    'vibem.expires': expires,
    'vibem.memory_mb': '3072',
    'vibem.node': node,
  };
}

/**
 * A fake Docker that, like a careless daemon, ignores label filters: every list returns every object. The code under
 * test must still touch only its own test machines.
 */
class FakeDocker implements TestMachineDocker {
  calls: { method: string; path: string; body?: unknown }[] = [];
  containers: Container[] = [];
  volumes: Volume[] = [];
  images = new Set<string>();
  builds: { query: string; context: Buffer }[] = [];
  execs: { id: string; cmd: readonly string[]; opts?: unknown }[] = [];
  archives = new Map<string, Buffer>();
  execResult: { out?: string; err?: string; code: number | null } = { out: 'hello\n', code: 0 };

  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    this.calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    const [p] = path.split('?');
    const notFound = () => Object.assign(new Error('not found'), { status: 404 });
    if (method === 'GET' && p === '/version') return { Arch: 'amd64' } as T;
    if (method === 'GET' && p!.startsWith('/images/')) {
      if (this.images.has(decodeURIComponent(p!.slice(8, -5)))) return {} as T;
      throw notFound();
    }
    if (method === 'GET' && p === '/containers/json') return structuredClone(this.containers) as T;
    if (method === 'GET' && p === '/volumes') return { Volumes: structuredClone(this.volumes) } as T;
    if (method === 'GET' && p!.startsWith('/volumes/')) {
      const v = this.volumes.find((x) => x.Name === decodeURIComponent(p!.slice(9)));
      if (!v) throw notFound();
      return structuredClone(v) as T;
    }
    if (method === 'POST' && p === '/volumes/create') {
      const b = body as Volume;
      this.volumes.push({ Name: b.Name, Labels: b.Labels });
      return {} as T;
    }
    if (method === 'POST' && p === '/containers/create') {
      const name = decodeURIComponent(path.split('name=')[1] ?? '');
      const b = body as { Image: string; Labels: Record<string, string> };
      const id = `c${this.containers.length + 1}`;
      this.containers.push({
        Id: id,
        Names: [`/${name}`],
        Image: b.Image,
        State: 'created',
        Created: NOW / 1000,
        Labels: b.Labels,
      });
      return { Id: id } as T;
    }
    if (method === 'POST' && p!.endsWith('/start')) {
      const c = this.containers.find((x) => x.Id === decodeURIComponent(p!.split('/')[2]!));
      if (c) c.State = 'running';
      return undefined as T;
    }
    if (method === 'DELETE' && p!.startsWith('/containers/')) {
      const id = decodeURIComponent(p!.split('/')[2]!);
      this.containers = this.containers.filter((c) => c.Id !== id);
      return undefined as T;
    }
    if (method === 'DELETE' && p!.startsWith('/volumes/')) {
      const name = decodeURIComponent(p!.slice(9));
      this.volumes = this.volumes.filter((v) => v.Name !== name);
      return undefined as T;
    }
    throw new Error(`unexpected ${method} ${path}`);
  }

  async execFollow(
    id: string,
    cmd: readonly string[],
    onData: (stream: 'stdout' | 'stderr', chunk: Buffer) => void,
    opts?: unknown,
  ): Promise<number | null> {
    this.execs.push({ id, cmd, opts });
    if (this.execResult.out) onData('stdout', Buffer.from(this.execResult.out));
    if (this.execResult.err) onData('stderr', Buffer.from(this.execResult.err));
    return this.execResult.code;
  }

  async putArchive(id: string, path: string, tar: Readable): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of tar) chunks.push(Buffer.from(chunk));
    this.archives.set(`${id}:${path}`, Buffer.concat(chunks));
  }

  async getArchive(id: string, path: string): Promise<Readable> {
    const tar = this.archives.get(`${id}:${path}`);
    if (!tar) throw new Error('archive not found');
    return Readable.from([tar]);
  }

  async buildImage(context: Buffer, query: string): Promise<void> {
    this.builds.push({ query, context });
    this.images.add(TEST_MACHINE_IMAGE);
  }

  deleted(): string[] {
    return this.calls.filter((c) => c.method === 'DELETE').map((c) => c.path.split('?')[0]!);
  }
}

const machines = (docker: FakeDocker) => new TestMachines({ docker, nodeId: NODE, now: () => NOW });
const create = { id: 'w1x2y3z4-1', run_id: RUN, memory_mb: 3072, expires_at: '2026-12-03T04:00:00.000Z' };

describe('test machines on the node (task VM-534)', () => {
  it('embeds the in-tree Dockerfile verbatim', () => {
    const file = fileURLToPath(new URL('../../../images/vibemachine-test-machine/Dockerfile', import.meta.url));
    expect(TEST_MACHINE_DOCKERFILE).toBe(readFileSync(file, 'utf8'));
    expect(TEST_MACHINE_IMAGE).toMatch(/^vibem-test-machine:[0-9a-f]{12}$/);
    expect(TEST_MACHINE_DOCKERFILE).toMatch(/systemd/);
    expect(TEST_MACHINE_DOCKERFILE).toMatch(/docker\.io/);
    expect(TEST_MACHINE_DOCKERFILE).toMatch(/CMD \["\/sbin\/init"\]/);
  });

  it('creates a privileged systemd machine with its own dockerd volume, memory capped and labelled', async () => {
    const docker = new FakeDocker();
    const tm = await machines(docker).create(create);
    // Built natively on first use, memory capped, classic builder (no BuildKit `version=2`).
    expect(docker.builds).toHaveLength(1);
    expect(docker.builds[0]!.query).toContain(`t=${encodeURIComponent(TEST_MACHINE_IMAGE)}`);
    expect(docker.builds[0]!.query).toMatch(/memory=\d+/);
    expect(docker.builds[0]!.query).not.toContain('version=2');
    expect(docker.builds[0]!.context.toString('utf8')).toContain('FROM debian:bookworm-slim');

    const vol = docker.calls.find((c) => c.path === '/volumes/create')!;
    expect(vol.body).toMatchObject({
      Name: 'vibem-test-machine-w1x2y3z4-1-docker',
      Labels: { 'vibem.managed': 'true', 'vibem.kind': 'test-machine', 'vibem.run': RUN, 'vibem.node': NODE },
    });
    const made = docker.calls.find((c) => c.path.startsWith('/containers/create'))!;
    expect(made.path).toBe('/containers/create?name=vibem-test-machine-w1x2y3z4-1');
    const body = made.body as ReturnType<typeof testMachineBody>;
    expect(body.Image).toBe(TEST_MACHINE_IMAGE);
    expect(body.Labels).toMatchObject({
      'vibem.managed': 'true',
      'vibem.kind': 'test-machine',
      'vibem.run': RUN,
      'vibem.node': NODE,
      'vibem.test_machine': 'w1x2y3z4-1',
      'vibem.expires': create.expires_at,
    });
    expect(body.HostConfig).toMatchObject({
      Privileged: true,
      CgroupnsMode: 'private',
      Memory: 3072 * 1024 * 1024,
      MemorySwap: 3072 * 1024 * 1024,
      NetworkMode: 'bridge',
      RestartPolicy: { Name: 'no' },
      Mounts: [{ Type: 'volume', Source: 'vibem-test-machine-w1x2y3z4-1-docker', Target: '/var/lib/docker' }],
    });
    expect(body.HostConfig.PidsLimit).toBeGreaterThan(0);
    expect(body.StopSignal).toBe('SIGRTMIN+3');
    expect(tm).toMatchObject({
      id: 'w1x2y3z4-1',
      run_id: RUN,
      container: 'vibem-test-machine-w1x2y3z4-1',
      volume: 'vibem-test-machine-w1x2y3z4-1-docker',
      arch: 'amd64',
      status: 'running',
      memory_mb: 3072,
      expires_at: create.expires_at,
    });

    // One per run; the image is not built again.
    await expect(machines(docker).create({ ...create, id: 'w1x2y3z4-2' })).rejects.toMatchObject({ code: 'limit' });
    await machines(docker).create({ ...create, id: 'aaaabbbb-1', run_id: RUN2 });
    expect(docker.builds).toHaveLength(1);
  });

  it('removes what it made when the start fails', async () => {
    const docker = new FakeDocker();
    docker.images.add(TEST_MACHINE_IMAGE);
    const json = docker.json.bind(docker);
    docker.json = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      if (method === 'POST' && path.endsWith('/start')) {
        docker.calls.push({ method, path });
        throw new Error('no cgroup');
      }
      return json<T>(method, path, body);
    };
    await expect(machines(docker).create(create)).rejects.toMatchObject({ code: 'failed' });
    expect(docker.containers).toEqual([]);
    expect(docker.volumes).toEqual([]);
    expect(docker.builds).toHaveLength(0);
  });

  it('runs a script as root through the timeout wrapper, with the script on stdin', async () => {
    const docker = new FakeDocker();
    const tms = machines(docker);
    await tms.create(create);
    const lines: string[] = [];
    docker.execResult = { out: 'one\ntwo\n', err: 'warn\n', code: 3 };
    const r = await tms.exec(
      { run_id: RUN, id: 'w1x2y3z4-1', script: 'echo "$HOME"; exit 3', timeout_s: 30 },
      (stream, l) => lines.push(...l.map((x) => `${stream}:${x}`)),
    );
    expect(r).toMatchObject({ exit_code: 3, timed_out: false, cancelled: false, error: null });
    expect(lines).toEqual(['stdout:one', 'stdout:two', 'stderr:warn']);
    const cmd = docker.execs.at(-1)!.cmd;
    expect(cmd.slice(0, 5)).toEqual(['sh', '-c', TEST_MACHINE_EXEC_WRAPPER, 'vibem', '30']);
    expect(docker.execs.at(-1)!.opts).toMatchObject({ user: '0:0' });
    expect((docker.execs.at(-1)!.opts as { stdin: Buffer }).stdin.toString()).toBe('echo "$HOME"; exit 3');

    docker.execResult = { code: 124 };
    const slow = await tms.exec({ run_id: RUN, id: 'w1x2y3z4-1', script: 'sleep 99', timeout_s: 1 }, () => undefined);
    expect(slow).toMatchObject({ exit_code: null, timed_out: true, error: 'took longer than 1 s' });

    // Another run's id, or an unknown one: not found.
    await expect(
      tms.exec({ run_id: RUN2, id: 'w1x2y3z4-1', script: 'true', timeout_s: 1 }, () => undefined),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('feeds a 1 MiB script to the test machine without putting it in an exec argument', async () => {
    const docker = new FakeDocker();
    const tms = machines(docker);
    await tms.create(create);
    const script = `# ${'x'.repeat(1024 * 1024 - 2)}`;
    await tms.exec({ run_id: RUN, id: 'w1x2y3z4-1', script, timeout_s: 30 }, () => undefined);
    const exec = docker.execs.at(-1)!;
    expect(exec.cmd).not.toContain(script);
    expect((exec.opts as { stdin: Buffer }).stdin.toString()).toBe(script);
  });

  it('streams a multi-megabyte Docker archive and checks run ownership before copying', async () => {
    const docker = new FakeDocker();
    const tms = machines(docker);
    await tms.create(create);
    const parts = Array.from({ length: 5 }, (_, i) => Buffer.alloc(1024 * 1024, i));
    await tms.copyIn({ run_id: RUN, id: 'w1x2y3z4-1', path: '/tmp' }, Readable.from(parts));
    const archive = await tms.copyOut({ run_id: RUN, id: 'w1x2y3z4-1', path: '/tmp' });
    const received: Buffer[] = [];
    for await (const part of archive) received.push(Buffer.from(part));
    expect(Buffer.concat(received)).toEqual(Buffer.concat(parts));
    await expect(tms.copyOut({ run_id: RUN2, id: 'w1x2y3z4-1', path: '/tmp' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(docker.archives.size).toBe(1);
  });

  it('cleans up an interrupted archive upload without retaining partial bytes', async () => {
    const docker = new FakeDocker();
    const tms = machines(docker);
    await tms.create(create);
    const interrupted = new PassThrough();
    const transfer = tms.copyIn({ run_id: RUN, id: 'w1x2y3z4-1', path: '/tmp' }, interrupted);
    interrupted.write(Buffer.alloc(1024, 0x11));
    interrupted.destroy(new Error('client disconnected'));
    await expect(transfer).rejects.toThrow('client disconnected');
    expect(docker.archives.size).toBe(0);

    const complete = Buffer.from('complete archive');
    await tms.copyIn({ run_id: RUN, id: 'w1x2y3z4-1', path: '/tmp' }, Readable.from([complete]));
    expect([...docker.archives.values()]).toEqual([complete]);
  });

  it('the reaper touches only this node’s vibem.kind=test-machine objects (never vibem-node or vibem-node-data)', async () => {
    const docker = new FakeDocker();
    const past = '2026-12-02T23:00:00.000Z';
    const future = '2026-12-03T03:00:00.000Z';
    docker.containers = [
      // The node itself and its data volume: managed-looking, but not test machines.
      {
        Id: 'node',
        Names: ['/vibem-node'],
        Image: 'vibemachine:dev',
        State: 'running',
        Created: 1,
        Labels: { 'vibem.managed': 'true', 'vibem.kind': 'node' },
      },
      { Id: 'plain', Names: ['/vibem-node-2'], Image: 'x', State: 'running', Created: 1, Labels: null },
      // A run container of an inactive run (the run reaper's business, not this one's).
      {
        Id: 'run',
        Names: ['/vibem-run-x'],
        Image: 'x',
        State: 'running',
        Created: 1,
        Labels: { 'vibem.managed': 'true', 'vibem.kind': 'run', 'vibem.run': RUN2 },
      },
      // A container with the label but without the name prefix, and one named like a test machine without the label.
      {
        Id: 'liar1',
        Names: ['/vibem-node'],
        Image: 'x',
        State: 'running',
        Created: 1,
        Labels: tmLabels('aaaa1111-1', RUN2, past),
      },
      {
        Id: 'liar2',
        Names: ['/vibem-test-machine-zzzz-1'],
        Image: 'x',
        State: 'running',
        Created: 1,
        Labels: { 'vibem.managed': 'true', 'vibem.run': RUN2 },
      },
      // Test machines: expired, of an inactive run, live, and another node's (shared daemon).
      {
        Id: 'tm-expired',
        Names: ['/vibem-test-machine-aaaa1111-1'],
        Image: 'i',
        State: 'running',
        Created: 1,
        Labels: tmLabels('aaaa1111-1', RUN, past),
      },
      {
        Id: 'tm-inactive',
        Names: ['/vibem-test-machine-bbbb2222-1'],
        Image: 'i',
        State: 'running',
        Created: 1,
        Labels: tmLabels('bbbb2222-1', RUN2, future),
      },
      {
        Id: 'tm-live',
        Names: ['/vibem-test-machine-cccc3333-1'],
        Image: 'i',
        State: 'running',
        Created: 1,
        Labels: tmLabels('cccc3333-1', RUN, future),
      },
      {
        Id: 'tm-other-node',
        Names: ['/vibem-test-machine-dddd4444-1'],
        Image: 'i',
        State: 'running',
        Created: 1,
        Labels: tmLabels('dddd4444-1', RUN2, past, OTHER_NODE),
      },
    ];
    docker.volumes = [
      { Name: 'vibem-node-data', Labels: null },
      { Name: 'vibem-node-data-2', Labels: { 'vibem.managed': 'true', 'vibem.kind': 'node' } },
      { Name: 'vibem-test-machine-aaaa1111-1-docker', Labels: tmLabels('aaaa1111-1', RUN, past) },
      { Name: 'vibem-test-machine-bbbb2222-1-docker', Labels: tmLabels('bbbb2222-1', RUN2, future) },
      { Name: 'vibem-test-machine-cccc3333-1-docker', Labels: tmLabels('cccc3333-1', RUN, future) },
      { Name: 'vibem-test-machine-dddd4444-1-docker', Labels: tmLabels('dddd4444-1', RUN2, past, OTHER_NODE) },
      // An orphan volume (its container is gone) and one with the label but a foreign name.
      { Name: 'vibem-test-machine-eeee5555-1-docker', Labels: tmLabels('eeee5555-1', RUN, future) },
      { Name: 'precious-data', Labels: tmLabels('ffff6666-1', RUN, past) },
    ];
    const r = await machines(docker).reap(new Set([RUN]));
    expect(r.errors).toEqual([]);
    expect(r.removed.map((t) => t.id).sort()).toEqual(['aaaa1111-1', 'bbbb2222-1']);
    expect(docker.deleted().sort()).toEqual(
      [
        '/containers/tm-expired',
        '/containers/tm-inactive',
        '/volumes/vibem-test-machine-aaaa1111-1-docker',
        '/volumes/vibem-test-machine-bbbb2222-1-docker',
        '/volumes/vibem-test-machine-eeee5555-1-docker',
      ].sort(),
    );
    const left = docker.containers.map((c) => c.Id);
    expect(left).toEqual(
      expect.arrayContaining(['node', 'plain', 'run', 'liar1', 'liar2', 'tm-live', 'tm-other-node']),
    );
    expect(docker.volumes.map((v) => v.Name)).toEqual(
      expect.arrayContaining([
        'vibem-node-data',
        'vibem-node-data-2',
        'precious-data',
        'vibem-test-machine-cccc3333-1-docker',
      ]),
    );

    // Expiry only (the node's own timer): live machines stay whatever their run.
    const r2 = await machines(docker).reap(null);
    expect(r2.removed).toEqual([]);
  });

  it('removes one machine or all of a run: container and its volume, nothing else', async () => {
    const docker = new FakeDocker();
    const tms = machines(docker);
    await tms.create(create);
    await tms.create({ ...create, id: 'aaaabbbb-1', run_id: RUN2 });
    const r = await tms.remove(RUN);
    expect(r.removed.map((t) => t.id)).toEqual(['w1x2y3z4-1']);
    expect(docker.volumes.map((v) => v.Name)).toEqual(['vibem-test-machine-aaaabbbb-1-docker']);
    await expect(tms.remove(RUN, 'w1x2y3z4-1')).rejects.toMatchObject({ code: 'not_found' });
    const one = await tms.remove(RUN2, 'aaaabbbb-1');
    expect(one.removed).toHaveLength(1);
    expect(docker.containers).toEqual([]);
    expect(docker.volumes).toEqual([]);
  });

  it('isOwnTestMachine needs the managed label, the kind, the name prefix and this node', () => {
    const labels = tmLabels('aaaa1111-1', RUN, '2026-12-03T00:00:00.000Z');
    expect(isOwnTestMachine('/vibem-test-machine-aaaa1111-1', labels, NODE)).toBe(true);
    expect(isOwnTestMachine('vibem-test-machine-aaaa1111-1-docker', labels, NODE)).toBe(true);
    expect(isOwnTestMachine('/vibem-test-machine-aaaa1111-1', labels, OTHER_NODE)).toBe(false);
    expect(isOwnTestMachine('/vibem-node', labels, NODE)).toBe(false);
    expect(isOwnTestMachine('vibem-node-data', labels, NODE)).toBe(false);
    expect(isOwnTestMachine('/vibem-test-machine-x', { ...labels, 'vibem.kind': 'run' }, NODE)).toBe(false);
    expect(isOwnTestMachine('/vibem-test-machine-x', { ...labels, 'vibem.managed': 'false' }, NODE)).toBe(false);
    expect(isOwnTestMachine('/vibem-test-machine-x', null, NODE)).toBe(false);
  });
});
