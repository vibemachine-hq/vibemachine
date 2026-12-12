// Re-adoption with real Docker (task VM-1661): a run container started by one DockerRuntime keeps running when its
// node process "dies" (the attach drops, nothing waits for it any more); Docker then closes its stdin (`StdinOnce`, the
// EOF a session's CLI needs), and a fresh DockerRuntime adopts it: the output after the lines already consumed, the
// exit code, the container removed. Gate: VIBEM_IT_DOCKER=1; image VIBEM_IT_RUN_IMAGE (default vibemachine-run:dev).
// Container: vibem-run-<id>, 64 MB, removed afterwards. Inside a run (Docker-in-run) the proxy sets the vibem.* labels
// itself (the run's test stack): the test's engines leave them out on create and show the adopter the run kind.
import { execFileSync } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerEngine } from '../src/docker/engine.js';
import { DockerRuntime, runContainerName } from '../src/docker/runtime.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const IMAGE = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:dev';
/** Docker through a run's socket proxy (VM-109): it owns the vibem.* labels. */
const inRun = !!process.env.VIBEM_RUN_ID && (process.env.DOCKER_HOST ?? '').startsWith('unix://');
const RUN_ID = `01M9ADPT${Date.now().toString(36).toUpperCase().padStart(18, '0')}`.slice(0, 26);

describe.skipIf(!enabled)('re-adopting a run container (VM-1661)', () => {
  afterAll(() => {
    try {
      execFileSync('docker', ['rm', '-f', runContainerName(RUN_ID)], { stdio: 'ignore' });
    } catch {
      // already gone
    }
  });

  it('the session goes on without its node, sees EOF on stdin, and a new runtime adopts it after the consumed lines', async () => {
    // The first node process: its attach sockets are kept so the test can drop them, and once "dead" it waits for
    // nothing (its wait would otherwise remove the container under the adopter).
    let dead = false;
    const sockets: Duplex[] = [];
    const engine = new DockerEngine();
    const attach = engine.attach.bind(engine);
    engine.attach = async (id: string, stdin: boolean) => {
      const s = await attach(id, stdin);
      sockets.push(s);
      return s;
    };
    const json = engine.json.bind(engine) as DockerEngine['json'];
    engine.json = ((method: string, path: string, body?: unknown, timeout?: number) => {
      if (dead && path.endsWith('/wait')) return new Promise(() => undefined);
      if (inRun && method === 'POST' && path.startsWith('/containers/create')) {
        const b = body as { Labels: Record<string, string> };
        b.Labels = Object.fromEntries(Object.entries(b.Labels).filter(([k]) => !k.startsWith('vibem.')));
      }
      return json(method, path, body, timeout);
    }) as DockerEngine['json'];
    const first = new DockerRuntime({
      engine,
      selfContainer: null,
      defaultLimits: { memoryMb: 64, cpus: 0.5, pids: 64 },
    });
    const handle = await first.start({
      runId: RUN_ID,
      image: IMAGE,
      argv: [
        'sh',
        '-c',
        'read first; echo "got:$first"; i=0; while [ $i -lt 4 ]; do i=$((i+1)); echo line$i; sleep 1; done; ' +
          'cat >/dev/null; echo eof; exit 3',
      ],
      env: {},
      cwd: '/tmp',
      stdin: 'hello\n',
      stdinOpen: true,
      labels: { 'vibem.run': RUN_ID, 'vibem.node': 'NODE-IT' },
      limits: { memoryMb: 64, cpus: 0.5, pids: 64 },
    });
    const seen: string[] = [];
    for await (const line of handle.output()) {
      seen.push(line);
      if (seen.length === 2) break;
    }
    expect(seen).toEqual(['got:hello', 'line1']);
    // The node process dies: the attach goes (Docker closes the container's stdin with it), nobody waits.
    dead = true;
    for (const s of sockets) s.destroy();

    const engine2 = new DockerEngine();
    const json2 = engine2.json.bind(engine2) as DockerEngine['json'];
    engine2.json = (async (method: string, path: string, body?: unknown, timeout?: number) => {
      const out = (await json2(method, path, body, timeout)) as { Config?: { Labels?: Record<string, string> } };
      if (inRun && method === 'GET' && path === `/containers/${handle.id}/json` && out.Config?.Labels) {
        out.Config.Labels['vibem.kind'] = 'run';
      }
      return out;
    }) as DockerEngine['json'];
    const second = new DockerRuntime({ engine: engine2, selfContainer: null });
    const listed = (await second.list()).find((c) => c.id === handle.id);
    expect(listed?.state).toBe('running');
    const adopted = await second.adopt(handle.id, { skipLines: 2 });
    expect(adopted.write).toBeUndefined();
    const rest: string[] = [];
    for await (const line of adopted.output()) rest.push(line);
    // `eof`: Docker closed stdin with the dropped attach. The run image's entrypoint adds its pids marker (VM-758).
    expect(rest.filter((l) => !l.startsWith('vibem: pids: '))).toEqual(['line2', 'line3', 'line4', 'eof']);
    const exit = await adopted.wait();
    expect(exit).toMatchObject({ exitCode: 3, killed: false });
    if (rest.some((l) => l.startsWith('vibem: pids: '))) expect(exit.pids?.limit).toBe(64);
    expect((await second.list()).some((c) => c.id === handle.id)).toBe(false);
  }, 60_000);
});
