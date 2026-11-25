// Real Docker check of the run runtime (task 36): VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/runtime.it.test.ts
// Uses alpine:latest (must exist locally); every container is memory-capped, labelled and removed.
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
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

  it('a process above the memory limit is OOM-killed and reported as oom (task 131)', async () => {
    const h = await rt.start(base('O', ['sh', '-c', 'x=$(head -c 200000000 /dev/zero | tr "\\0" a); echo ${#x}']));
    const exit = await h.wait();
    expect(exit.oom, JSON.stringify(exit)).toBe(true);
    expect(exit.exitCode).not.toBe(0);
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
});
