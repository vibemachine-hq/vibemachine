// Shared session container with real Docker (task VM-2121): two sessions of one share key run as execs in ONE holder
// container (`vibem-run-shared-<key>`), each with its own stdin, output and exit code; stopping one leaves the other
// running; the holder goes away with the last session. Gate: VIBEM_IT_DOCKER=1; image VIBEM_IT_RUN_IMAGE (default
// vibemachine-run:dev). Holder: 64 MB per session, removed afterwards.
// Inside a run (Docker-in-run) the proxy owns the vibem.* labels and the limits and refuses bind mounts: the test's
// engine leaves the labels out on create, records the holder's limit updates instead of sending them (the resize is
// unit-tested), and the sessions dir is a named volume (`sharePlan` hook).
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerEngine } from '../src/docker/engine.js';
import { DockerRuntime, runContainerName, sharedHolderId, type SharePlan } from '../src/docker/runtime.js';
import type { RuntimeHandle, RuntimeSpec } from '@vibem/shared';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const IMAGE = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:dev';
/** Docker through a run's socket proxy (VM-109): it owns the vibem.* labels and the containers' limits. */
const inRun = !!process.env.VIBEM_RUN_ID && (process.env.DOCKER_HOST ?? '').startsWith('unix://');
const stamp = Date.now().toString(36).toUpperCase();
const KEY = `it${stamp.toLowerCase()}`;
const VOLUME = `vibem-test-shared-${KEY}`;
const runId = (n: string) => `01M9SHR${n}${stamp.padStart(18, '0')}`.slice(0, 26);
const A = runId('A');
const B = runId('B');
const HOLDER = runContainerName(sharedHolderId(KEY));

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

describe.skipIf(!enabled)('shared session container (VM-2121)', () => {
  afterAll(() => {
    for (const args of [
      ['rm', '-f', HOLDER, runContainerName(A), runContainerName(B)],
      ['volume', 'rm', '-f', VOLUME],
    ]) {
      try {
        execFileSync('docker', args, { stdio: 'ignore' });
      } catch {
        // already gone
      }
    }
  });

  it('two sessions share one holder: own stdin, output and exit code; a stop keeps the other; the holder goes last', async () => {
    const updates: { path: string; body: unknown }[] = [];
    const engine = new DockerEngine();
    const json = engine.json.bind(engine) as DockerEngine['json'];
    engine.json = ((method: string, path: string, body?: unknown, timeout?: number) => {
      if (inRun && method === 'POST' && path.startsWith('/containers/create')) {
        const b = body as { Labels: Record<string, string> };
        b.Labels = Object.fromEntries(Object.entries(b.Labels).filter(([k]) => !k.startsWith('vibem.')));
      }
      if (inRun && method === 'POST' && /^\/containers\/[^/]+\/update$/.test(path)) {
        updates.push({ path, body });
        return Promise.resolve({});
      }
      return json(method, path, body, timeout);
    }) as DockerEngine['json'];
    const logs: string[] = [];
    const plan: SharePlan = {
      mounts: [{ type: 'volume', source: VOLUME, target: '/vibem-sessions', readonly: false }],
      compat: 'it',
    };
    const runtime = new DockerRuntime({
      engine,
      selfContainer: null,
      defaultLimits: { memoryMb: 64, cpus: 0.5, pids: 64 },
      log: (l) => logs.push(l),
      ...(inRun ? { sharePlan: () => plan } : {}),
    });
    const spec = (id: string, script: string, stdinOpen: boolean): RuntimeSpec => ({
      runId: id,
      image: IMAGE,
      argv: ['sh', '-c', script],
      env: { VIBEM_RUN_ID: id },
      cwd: '/tmp',
      stdinOpen,
      labels: { 'vibem.run': id, 'vibem.node': 'NODE-IT' },
      limits: { memoryMb: 64, cpus: 0.5, pids: 64 },
      share: { key: KEY },
      ...(inRun ? {} : { mounts: [{ source: '/tmp', target: `/vibem-sessions/sessions/${id}`, readonly: false }] }),
    });
    // A: an interactive session that answers each line until it is stopped.
    const a = await runtime.start(
      spec(
        A,
        'setsid sleep 4321 >/dev/null 2>&1 & echo "a:ready"; while read l; do echo "a:$l"; done; echo a:eof; sleep 600',
        true,
      ),
    );
    // B: reads its stdin, then waits for a file A cannot see, then exits 3.
    const b = await runtime.start(
      spec(B, 'setsid sleep 4322 >/dev/null 2>&1 & read l; echo "b:$l"; sleep 2; echo b:bye; exit 3', false),
    );
    expect(a.id).toBe(b.id);
    expect(logs.join('\n')).not.toMatch(/not in the shared session container|failed/);

    // One container for both: the holder, no container per run.
    const names = docker('ps', '--format', '{{.Names}}').split('\n');
    expect(names).toContain(HOLDER);
    expect(names).not.toContain(runContainerName(A));
    expect(names).not.toContain(runContainerName(B));
    if (inRun) {
      // The holder's limits follow its live sessions: 64 MB, then 128 MB with B.
      const mem = updates.map((u) => (u.body as { Memory: number }).Memory / 1024 / 1024);
      expect(mem.slice(0, 2)).toEqual([64, 128]);
    } else {
      expect(Number(docker('inspect', '-f', '{{.HostConfig.Memory}}', HOLDER)) / 1024 / 1024).toBe(128);
    }

    // Each left a detached process in the background.
    const sleeps = async () =>
      (
        await a.exec!([
          'sh',
          '-c',
          'for f in /proc/[0-9]*/cmdline; do tr "\\000" " " <"$f"; echo; done 2>/dev/null; true',
        ])
      )
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^sleep 432\d$/.test(l))
        .sort();
    expect(await sleeps()).toEqual(['sleep 4321', 'sleep 4322']);

    const aOut = lines(a);
    expect(await aOut.next()).toBe('a:ready');
    a.write!('hello\n');
    expect(await aOut.next()).toBe('a:hello');

    // B ends on its own with its exit code, A goes on.
    const bLines: string[] = [];
    // The entrypoint's markers (pids, OOM) come on stderr as with a container per run.
    for await (const l of b.output()) if (!l.startsWith('vibem: ')) bLines.push(l);
    const bExit = await b.wait();
    expect(bLines).toEqual(['b:', 'b:bye']);
    expect(bExit.exitCode).toBe(3);
    expect(bExit.killed).toBe(false);
    // B's background process went with it (VM-2396), A's goes on.
    expect(await sleeps()).toEqual(['sleep 4321']);
    a.write!('still\n');
    expect(await aOut.next()).toBe('a:still');
    expect(docker('ps', '--format', '{{.Names}}').split('\n')).toContain(HOLDER);

    // A's stop: its stdin closed gives a:eof, the INT ends its sleep; then the holder is removed.
    a.endInput!();
    expect(await aOut.next()).toBe('a:eof');
    const aExit = await a.stop(3_000);
    expect(aExit.exitCode).not.toBe(0);
    expect(aExit.signal).toBeDefined();
    expect(docker('ps', '-a', '--format', '{{.Names}}').split('\n')).not.toContain(HOLDER);
  }, 120_000);
});

/** Reads a handle's output line by line across awaits. */
function lines(h: RuntimeHandle): { next(): Promise<string | undefined> } {
  const it = h.output()[Symbol.asyncIterator]();
  return {
    async next() {
      for (;;) {
        const r = await it.next();
        if (r.done) return undefined;
        if (!r.value.startsWith('vibem: ')) return r.value;
      }
    },
  };
}
