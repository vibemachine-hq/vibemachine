// Real Docker check of the run runtime (task 36): VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/runtime.it.test.ts
import { existsSync, statSync } from 'node:fs';
// Uses alpine:latest (must exist locally); every container is memory-capped, labelled and removed.
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';
import { DockerRuntime, runContainerName } from '../src/docker/runtime.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const runId = (n: string) => `01IT${tag}${n}`;
const rt = new DockerRuntime({ defaultLimits: { memoryMb: 64, cpus: 0.5, pids: 64 } });

afterAll(() => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.it=${tag}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
});

const base = (n: string, argv: string[], extra: object = {}) => ({
  runId: runId(n),
  image: 'alpine:latest',
  argv,
  env: { HELLO: 'world' },
  cwd: '/tmp',
  user: '1000:1000',
  labels: { 'vibem.it': tag },
  ...extra,
});

async function collect(h: { output(): AsyncIterable<string> }) {
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return out;
}

describe.skipIf(!enabled)('DockerRuntime against Docker (task 36)', () => {
  it('runs with limits visible in docker inspect, streams output, feeds stdin and files, removes the container', async () => {
    const h = await rt.start(
      base('A', ['sh', '-c', 'echo "hi $HELLO"; id -u; cat; cat /home/vibem/note.txt; sleep 1; echo err >&2; exit 3'], {
        stdin: 'from stdin\n',
        files: { '/home/vibem/note.txt': 'file content\n' },
        limits: { memoryMb: 96, cpus: 0.5, pids: 32 },
        network: 'none',
      }),
    );
    const inspect = JSON.parse(execFileSync('docker', ['inspect', h.id], { encoding: 'utf8' }))[0];
    expect(inspect.Name).toBe(`/${runContainerName(runId('A'))}`);
    expect(inspect.HostConfig).toMatchObject({
      Memory: 96 * 1024 * 1024,
      MemorySwap: 96 * 1024 * 1024,
      NanoCpus: 0.5e9,
      PidsLimit: 32,
      NetworkMode: 'none',
      Init: true,
    });
    expect(inspect.Config.Labels).toMatchObject({
      'vibem.managed': 'true',
      'vibem.kind': 'run',
      'vibem.run': runId('A'),
    });
    const [out, exit] = await Promise.all([collect(h), h.wait()]);
    expect(out).toEqual(['hi world', '1000', 'from stdin', 'file content', 'err']);
    expect(exit).toEqual({ exitCode: 3, killed: false });
    await expect(rt.list()).resolves.not.toContainEqual(expect.objectContaining({ id: h.id }));
  }, 60_000);

  it('session secrets reach the command through the run image entrypoint, never Config.Env (task 252)', async () => {
    const secret = `vbm_${tag}_s3cr3t it's`;
    const h = await rt.start({
      ...base('S', [
        'sh',
        '-c',
        'printf "%s|%s\\n" "$VIBEM_TOKEN" "$HELLO"; env | grep -c VIBEM_SECRETS_STDIN || true; cat',
      ]),
      image: 'vibemachine-run:dev',
      secretEnv: { VIBEM_TOKEN: secret },
      stdin: 'prompt on stdin\n',
      network: 'none',
      limits: { memoryMb: 128, cpus: 0.5, pids: 64 },
    });
    const inspect = JSON.parse(execFileSync('docker', ['inspect', h.id], { encoding: 'utf8' }))[0];
    expect(JSON.stringify(inspect)).not.toContain('s3cr3t');
    expect(inspect.Config.Env).toContain('VIBEM_SECRETS_STDIN=1');
    const [out, exit] = await Promise.all([collect(h), h.wait()]);
    expect(out).toEqual([`${secret}|world`, '0', 'prompt on stdin']);
    expect(exit.exitCode).toBe(0);
  }, 60_000);

  it('live input (task 316): stdin stays open behind the entrypoint secrets line; more lines, then EOF ends it', async () => {
    const h = await rt.start({
      ...base('L', ['sh', '-c', 'echo "token=$VIBEM_TOKEN"; while read -r l; do echo "got $l"; done; echo eof']),
      image: 'vibemachine-run:dev',
      secretEnv: { VIBEM_TOKEN: 'live-secret' },
      stdin: 'first\n',
      stdinOpen: true,
      network: 'none',
      limits: { memoryMb: 128, cpus: 0.5, pids: 64 },
    });
    const lines: string[] = [];
    const reading = (async () => {
      for await (const l of h.output()) lines.push(l);
    })();
    const seen = async (want: string) => {
      const end = Date.now() + 10_000;
      while (!lines.includes(want)) {
        if (Date.now() > end) throw new Error(`no "${want}" in ${JSON.stringify(lines)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await seen('got first');
    expect(h.write!('steer message\n')).toBe(true);
    await seen('got steer message');
    h.endInput!();
    const exit = await h.wait();
    await reading;
    expect(lines).toEqual(['token=live-secret', 'got first', 'got steer message', 'eof']);
    expect(exit.exitCode).toBe(0);
  }, 60_000);

  it('stop sends SIGINT and waits; a process ignoring it is killed after the grace period', async () => {
    const polite = await rt.start(
      base('B', ['sh', '-c', 'trap "echo bye; exit 0" INT; echo ready; while :; do sleep 0.1; done']),
    );
    const out = collect(polite);
    await new Promise((r) => setTimeout(r, 800));
    expect(await polite.stop(5000)).toEqual({ exitCode: 0, killed: false, signal: 'SIGINT' });
    expect(await out).toEqual(['ready', 'bye']);

    const stubborn = await rt.start(base('C', ['sh', '-c', 'trap "" INT; while :; do sleep 0.1; done']));
    await new Promise((r) => setTimeout(r, 500));
    const t0 = Date.now();
    const exit = await stubborn.stop(1000);
    expect(exit.killed).toBe(true);
    expect(exit.signal).toBe('SIGKILL');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  }, 60_000);

  it('a process above the memory limit is OOM-killed and reported as oom (tasks 131, 368)', async () => {
    // The run image's entrypoint reports the kill from the cgroup's own counter: Docker does not always publish the
    // oom event when the container exits right after it (task 368: 3/8 under load with a plain image).
    const h = await rt.start({
      ...base('O', ['sh', '-c', 'x=$(head -c 200000000 /dev/zero | tr "\\0" a); echo ${#x}']),
      image: 'vibemachine-run:dev',
    });
    const [out, exit] = await Promise.all([collect(h), h.wait()]);
    expect(exit.oom, JSON.stringify(exit)).toBe(true);
    expect(exit.exitCode).not.toBe(0);
    expect(out.join('\n')).toMatch(/vibem: oom-kill: \d+ process/);
  }, 60_000);

  it('the run image entrypoint keeps exit codes and graceful SIGINT stops (task 368)', async () => {
    const run = (n: string, argv: string[]) =>
      rt.start({ ...base(n, argv), image: 'vibemachine-run:dev', limits: { memoryMb: 128, cpus: 0.5, pids: 64 } });
    expect((await (await run('X', ['sh', '-c', 'exit 3'])).wait()).exitCode).toBe(3);
    const h = await run('I', [
      'node',
      '-e',
      "process.on('SIGINT', () => { console.log('graceful'); process.exit(130); }); console.log('up'); setInterval(() => {}, 1000);",
    ]);
    const out = collect(h);
    await new Promise((r) => setTimeout(r, 1500));
    const exit = await h.stop(10_000);
    expect(exit).toMatchObject({ exitCode: 130, killed: false });
    expect(await out).toEqual(['up', 'graceful']);
  }, 60_000);

  it('reapOrphans removes managed run containers of inactive runs (node restart)', async () => {
    const keep = await rt.start(base('D', ['sleep', '30']));
    const orphan = await rt.start(base('E', ['sleep', '30']));
    const reaped = await rt.reapOrphans(
      new Set([
        runId('D'),
        ...(await rt.list()).map((c) => c.runId ?? '').filter((id) => !id.startsWith(`01IT${tag}`)),
      ]),
    );
    expect(reaped.map((c) => c.runId)).toEqual([runId('E')]);
    const left = (await rt.list()).map((c) => c.runId);
    expect(left).toContain(runId('D'));
    expect(left).not.toContain(runId('E'));
    await orphan.wait();
    await keep.stop(500);
  }, 60_000);
  it('drops all capabilities (root keeps a minimal set) and refuses host/container network modes (task 236)', async () => {
    const capEff = ['sh', '-c', 'grep CapEff /proc/self/status | tr -d "\\t"; sleep 1'];
    const user = await rt.start(base('K', capEff, { network: 'none' }));
    const userInspect = JSON.parse(execFileSync('docker', ['inspect', user.id], { encoding: 'utf8' }))[0];
    expect(userInspect.HostConfig.CapDrop).toEqual(['ALL']);
    expect(userInspect.HostConfig.CapAdd ?? null).toBeNull();
    const [userOut] = await Promise.all([collect(user), user.wait()]);
    expect(userOut).toEqual(['CapEff:0000000000000000']);

    const root = await rt.start(base('L', capEff, { network: 'none', user: '0:0' }));
    const rootInspect = JSON.parse(execFileSync('docker', ['inspect', root.id], { encoding: 'utf8' }))[0];
    expect(rootInspect.HostConfig.CapDrop).toEqual(['ALL']);
    expect([...rootInspect.HostConfig.CapAdd].sort()).toEqual(
      ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'SETGID', 'SETUID'].sort(),
    );
    const [rootOut] = await Promise.all([collect(root), root.wait()]);
    // CHOWN|DAC_OVERRIDE|FOWNER|FSETID|KILL|SETGID|SETUID = bits 0,1,3,4,5,6,7 = 0xfb; no NET_RAW, SYS_*, MKNOD.
    expect(rootOut).toEqual(['CapEff:00000000000000fb']);

    for (const network of ['host', `container:${user.id}`, 'some-other-net']) {
      await expect(rt.start(base('M', ['true'], { network }))).rejects.toThrow(/network/);
    }
  }, 60_000);

  it('the run image (own tini entrypoint under Docker init) prints no tini warning (task 248)', async (ctx) => {
    const has = execFileSync('docker', ['image', 'ls', '-q', 'vibemachine-run:dev'], { encoding: 'utf8' }).trim();
    if (!has) ctx.skip();
    const h = await rt.start({
      ...base('T', ['sh', '-c', 'echo ok'], { network: 'none' }),
      image: 'vibemachine-run:dev',
      user: undefined,
    });
    const [out, exit] = await Promise.all([collect(h), h.wait()]);
    expect(exit.exitCode).toBe(0);
    expect(out.join('\n')).not.toMatch(/tini/i);
    expect(out).toContain('ok');
  }, 60_000);

  it('restricted egress: only allowed hosts through the sidecar, no direct route, all removed after the run (task 178)', async () => {
    const gateway = JSON.parse(execFileSync('docker', ['network', 'inspect', 'bridge'], { encoding: 'utf8' }))[0].IPAM
      .Config[0].Gateway as string;
    const port = await freeTestPort();
    const server = createServer((_req, res) => res.end('allowed-upstream'));
    await new Promise<void>((r) => server.listen(port, '0.0.0.0', r));
    try {
      const egressRt = new DockerRuntime({
        defaultLimits: { memoryMb: 64, cpus: 0.5, pids: 64 },
        egressImage: 'vibemachine-run:dev',
      });
      const id = runId('E');
      const proxy = `http://vibem-egress-${id.toLowerCase()}:3128`;
      const h = await egressRt.start(
        base(
          'E',
          [
            'sh',
            '-c',
            [
              `echo "A:$(curl -s -m 5 http://${gateway}:${port}/ 2>&1)"`,
              'echo "B:$(curl -s -m 5 http://blocked.example.org/ 2>&1)"',
              `echo "C:$(curl -s -m 3 --noproxy '*' http://${gateway}:${port}/ 2>&1)"`,
              `echo "D:$(curl -s -m 5 --noproxy '*' http://vibem-egress-${id.toLowerCase()}:3100/ 2>&1)"`,
              // Task 311: a refused HTTPS CONNECT (curl sends its TLS hello, then resets) must not kill the proxy —
              // allowed hosts and the master forward keep working afterwards.
              `curl -s -m 5 -o /dev/null -x ${proxy} https://denied.example.org/; echo "E:rc=$?"`,
              `curl -s -m 5 -o /dev/null -x ${proxy} https://denied.example.org/ ; true`,
              `echo "F:$(curl -s -m 5 -x ${proxy} http://${gateway}:${port}/ 2>&1)"`,
              `echo "G:$(curl -s -m 5 --noproxy '*' http://vibem-egress-${id.toLowerCase()}:3100/ 2>&1)"`,
            ].join('; '),
          ],
          {
            image: 'vibemachine-run:dev',
            user: undefined,
            env: { http_proxy: proxy },
            egress: { allow: [gateway], forwards: [{ port: 3100, target: `${gateway}:${port}` }] },
          },
        ),
      );
      const inspect = JSON.parse(execFileSync('docker', ['inspect', h.id], { encoding: 'utf8' }))[0];
      expect(inspect.HostConfig.NetworkMode).toBe(`vibem-net-${id.toLowerCase()}`);
      const [out, exit] = await Promise.all([collect(h), h.wait()]);
      expect(exit.exitCode).toBe(0);
      expect(out.find((l) => l.startsWith('A:'))).toBe('A:allowed-upstream');
      expect(out.find((l) => l.startsWith('B:'))).toMatch(/blocked by the run network policy/);
      expect(out.find((l) => l.startsWith('C:'))).not.toContain('allowed-upstream');
      expect(out.find((l) => l.startsWith('D:'))).toBe('D:allowed-upstream');
      expect(out.find((l) => l.startsWith('E:'))).not.toBe('E:rc=0');
      expect(out.find((l) => l.startsWith('F:'))).toBe('F:allowed-upstream');
      expect(out.find((l) => l.startsWith('G:'))).toBe('G:allowed-upstream');
      const left = execFileSync('docker', ['ps', '-aq', '--filter', `name=vibem-egress-${id.toLowerCase()}`], {
        encoding: 'utf8',
      }).trim();
      expect(left).toBe('');
      const nets = execFileSync('docker', ['network', 'ls', '-q', '--filter', `name=vibem-net-${id.toLowerCase()}`], {
        encoding: 'utf8',
      }).trim();
      expect(nets).toBe('');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 60_000);
});

describe.skipIf(!enabled)('project networks isolate projects (task 364)', () => {
  const projA = `itpa${tag.toLowerCase()}`;
  const projB = `itpb${tag.toLowerCase()}`;
  afterAll(() => {
    for (const p of [projA, projB]) {
      try {
        execFileSync('docker', ['network', 'rm', `vibem-proj-${p}`], { stdio: 'ignore' });
      } catch {
        // already gone
      }
    }
  });

  it("a run of another project cannot open a connection to a project's container; the same project can", async () => {
    const onProject = (n: string, project: string, argv: string[]) =>
      rt.start(
        base(n, argv, {
          network: `vibem-proj-${project}`,
          labels: { 'vibem.it': tag, 'vibem.project': project },
        }),
      );
    const server = await rt.start(
      base('PS', ['node', '-e', "require('http').createServer((q, r) => r.end('project-a-secret')).listen(8080)"], {
        image: 'vibemachine-run:dev',
        limits: { memoryMb: 128 },
        network: `vibem-proj-${projA}`,
        labels: { 'vibem.it': tag, 'vibem.project': projA },
      }),
    );
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const inspect = JSON.parse(execFileSync('docker', ['inspect', server.id], { encoding: 'utf8' }))[0];
      expect(Object.keys(inspect.NetworkSettings.Networks)).toEqual([`vibem-proj-${projA}`]);
      const ip = inspect.NetworkSettings.Networks[`vibem-proj-${projA}`].IPAddress as string;
      const probe = `wget -q -T 3 -O- http://${ip}:8080/ 2>&1 || echo unreachable`;
      const same = await onProject('PA', projA, ['sh', '-c', probe]);
      const other = await onProject('PB', projB, ['sh', '-c', probe]);
      const [sameOut, otherOut] = await Promise.all([collect(same), collect(other)]);
      expect(sameOut).toEqual(['project-a-secret']);
      expect(otherOut.join(' ')).not.toContain('project-a-secret');
      expect(otherOut.join(' ')).toMatch(/unreachable|timed out/);
      // The networks carry the managed/project labels; restarting a project's run reuses its network.
      const net = JSON.parse(
        execFileSync('docker', ['network', 'inspect', `vibem-proj-${projB}`], { encoding: 'utf8' }),
      )[0];
      expect(net.Labels).toMatchObject({
        'vibem.managed': 'true',
        'vibem.kind': 'project-network',
        'vibem.project': projB,
      });
      const again = await onProject('PB2', projB, ['sh', '-c', 'echo ok']);
      expect(await collect(again)).toEqual(['ok']);
    } finally {
      await server.stop(1000).catch(() => undefined);
    }
  }, 60_000);
});

describe.skipIf(!enabled)('hard disk quota on this Docker (task 256)', () => {
  it('probes the storage driver; StorageOpt is set only where it is enforced; the run starts either way', async () => {
    const quotaRt = new DockerRuntime({ defaultLimits: { memoryMb: 64, cpus: 0.5, pids: 64 } });
    const h = await quotaRt.start(base('Q', ['sh', '-c', 'echo ok'], { limits: { memoryMb: 64, diskGb: 1 } }));
    const inspect = JSON.parse(execFileSync('docker', ['inspect', h.id], { encoding: 'utf8' }))[0];
    expect(await collect(h)).toEqual(['ok']);
    expect((await h.wait()).exitCode).toBe(0);
    const info = JSON.parse(execFileSync('docker', ['info', '--format', '{{json .}}'], { encoding: 'utf8' }));
    const { storageQuotaDriver } = await import('../src/docker/runtime.js');
    const enforced = storageQuotaDriver(info);
    // overlay2 on xfs without pquota refuses the option at create; then the runtime falls back to none.
    expect(quotaRt.diskQuotaSupported()).toBe(enforced && inspect.HostConfig.StorageOpt?.size === '1G');
    if (!quotaRt.diskQuotaSupported()) expect(inspect.HostConfig.StorageOpt ?? null).toBeNull();
  });
});

describe.skipIf(!enabled)('live run usage from Docker stats (task 277)', () => {
  it('reports CPU (from the second sample) and memory of a running run container', async () => {
    const { RunStatsCollector } = await import('../src/run-stats.js');
    const { DockerEngine } = await import('../src/docker/engine.js');
    const h = await rt.start(
      base('S', ['sh', '-c', 'i=0; while [ $i -lt 4000000 ]; do i=$((i+1)); done; sleep 30'], {
        limits: { memoryMb: 64, cpus: 0.5, pids: 32 },
      }),
    );
    const stats = new RunStatsCollector(new DockerEngine({ timeoutMs: 15_000 }));
    const first = await stats.collect();
    expect(first[runId('S')]).toMatchObject({ cpu_pct: null, memory_mb: expect.any(Number) });
    await new Promise((r) => setTimeout(r, 1500));
    const second = (await stats.collect())[runId('S')]!;
    expect(second.cpu_pct).toBeGreaterThan(0);
    expect(second.cpu_pct).toBeLessThanOrEqual(60); // capped at 0.5 CPU (+ measurement slack)
    await h.stop(1000);
  });

  it('host devices (task 519): passed only when listed; a read-only device cannot be written', async () => {
    // An unattached loop device (never loop0: it backs the Pi's swap). The write is refused by the device cgroup
    // before it reaches the device; reads are allowed (an unattached loop device answers with an I/O error, not EPERM).
    const dev = '/dev/loop7';
    const attached = execFileSync('sh', ['-c', `losetup -a 2>/dev/null | grep -c '^${dev}:' || true`], {
      encoding: 'utf8',
    }).trim();
    if (attached !== '0') return;
    const script = `test -e ${dev} && echo present || echo absent; printf x > ${dev} 2>&1 && echo wrote || echo refused`;
    const none = await rt.start(
      base('DV0', ['sh', '-c', `test -e ${dev} && echo present || echo absent`], { user: '0:0' }),
    );
    const [noneOut] = await Promise.all([collect(none), none.wait()]);
    expect(noneOut).toEqual(['absent']);
    const ro = await rt.start(
      base('DV1', ['sh', '-c', script], { user: '0:0', devices: [{ path: dev, readonly: true }] }),
    );
    const inspect = JSON.parse(execFileSync('docker', ['inspect', ro.id], { encoding: 'utf8' }))[0];
    expect(inspect.HostConfig.Devices).toEqual([{ PathOnHost: dev, PathInContainer: dev, CgroupPermissions: 'r' }]);
    const [out] = await Promise.all([collect(ro), ro.wait()]);
    expect(out).toContain('present');
    // stdout and stderr arrive interleaved in either order (test session 57).
    expect(out).toContain('refused');
    expect(out.join('\n')).toMatch(/Operation not permitted/);
  });

  // Test session 57: the run user (non-root, the default) gets the device's host group (task 519), so it can open a
  // passed device at its protect level — /dev/kvm (root:kvm 0660 on the Pi) read-only: open for read works, write not.
  it('host devices (task 519): a non-root run opens a read-only device for reading, not for writing', async () => {
    const dev = '/dev/kvm';
    if (!existsSync(dev)) return;
    const script =
      `id -G; (exec 3<${dev}) 2>/dev/null && echo read-ok || echo read-denied; ` +
      `(exec 3>${dev}) 2>/dev/null && echo write-ok || echo write-denied`;
    const h = await rt.start(base('DV2', ['sh', '-c', script], { devices: [{ path: dev, readonly: true }] }));
    const inspect = JSON.parse(execFileSync('docker', ['inspect', h.id], { encoding: 'utf8' }))[0];
    const gid = statSync(dev).gid;
    expect(inspect.HostConfig.GroupAdd).toEqual([String(gid)]);
    const [out] = await Promise.all([collect(h), h.wait()]);
    expect(out[0]!.split(' ')).toContain(String(gid));
    expect(out.slice(1)).toEqual(['read-ok', 'write-denied']);
  });
});
