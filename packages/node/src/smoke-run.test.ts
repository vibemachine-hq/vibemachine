// The node update smoke's hello run (task VM-468): a fake runtime and the test replay runtime, no Docker.
import { describe, expect, it } from 'vitest';
import type { Runtime, RuntimeExit, RuntimeSpec } from '@vibem/shared';
import { smokeRun } from './smoke-run.js';
import { ReplayRuntime } from './test-runtime.js';

function fakeRuntime(opts: { lines?: string[]; exit?: RuntimeExit; startError?: Error; hang?: boolean } = {}) {
  const specs: RuntimeSpec[] = [];
  let stops = 0;
  const runtime: Runtime = {
    name: 'docker',
    capabilities: { isolation: 'container', resourceLimits: true, networkPolicy: true, gpu: false, inspect: true },
    async start(spec) {
      specs.push(spec);
      if (opts.startError) throw opts.startError;
      let release: (e: RuntimeExit) => void = () => undefined;
      const done = opts.hang
        ? new Promise<RuntimeExit>((r) => (release = r))
        : Promise.resolve(opts.exit ?? { exitCode: 0, killed: false });
      return {
        id: 'c1',
        async *output() {
          await done;
          for (const l of opts.lines ?? ['hello']) yield l;
        },
        wait: () => done,
        async stop() {
          stops++;
          release({ exitCode: 137, killed: true });
          return done;
        },
      };
    },
    list: async () => [],
  };
  return { runtime, specs, stops: () => stops };
}

describe('smokeRun', () => {
  it('starts echo hello in a confined one-off container of the given image (else the node run image)', async () => {
    const f = fakeRuntime();
    const r = await smokeRun({ runtime: f.runtime, image: () => 'own-run:1', nodeId: 'N1' }, { image: 'master-run:2' });
    expect(r).toMatchObject({ ok: true, runtime: 'docker', image: 'master-run:2', exit_code: 0, output: ['hello'] });
    expect(r.error).toBeNull();
    expect(f.specs[0]).toMatchObject({
      image: 'master-run:2',
      argv: ['sh', '-c', 'echo hello'],
      network: 'none',
      limits: { memoryMb: 64 },
      labels: { 'vibem.node': 'N1' },
    });
    expect(f.specs[0]!.runId).toMatch(/^smoke-[0-9a-f]{12}$/);
    const own = await smokeRun({ runtime: fakeRuntime().runtime, image: () => 'own-run:1' }, {});
    expect(own.image).toBe('own-run:1');
  });

  it('reports a failed start, a non-zero exit, a missing hello and a timeout', async () => {
    const image = () => 'run:1';
    const noStart = await smokeRun(
      { runtime: fakeRuntime({ startError: new Error('No such image') }).runtime, image },
      {},
    );
    expect(noStart).toMatchObject({ ok: false, error: 'the hello run did not start: No such image' });
    const exit = await smokeRun(
      { runtime: fakeRuntime({ lines: ['sh: not found'], exit: { exitCode: 127, killed: false } }).runtime, image },
      {},
    );
    expect(exit).toMatchObject({ ok: false, exit_code: 127, output: ['sh: not found'], error: 'exit 127' });
    const silent = await smokeRun({ runtime: fakeRuntime({ lines: [] }).runtime, image }, {});
    expect(silent).toMatchObject({ ok: false, exit_code: 0, error: 'it did not print hello' });
    const oom = await smokeRun(
      { runtime: fakeRuntime({ exit: { exitCode: 137, killed: false, oom: true } }).runtime, image },
      {},
    );
    expect(oom.error).toBe('killed for its memory limit');
    const hang = fakeRuntime({ hang: true });
    const slow = await smokeRun({ runtime: hang.runtime, image, timeoutMs: 20 }, {});
    expect(slow).toMatchObject({ ok: false, error: 'took longer than 0 s' });
    expect(hang.stops()).toBe(1);
  });

  it('replays a session in the test replay mode (no image, no hello needed)', async () => {
    const runtime = new ReplayRuntime({ transcript: '{"type":"result"}\n', delayMs: 0 });
    const r = await smokeRun({ runtime, image: () => 'run:1' }, { image: 'master-run:2' });
    expect(r).toMatchObject({ ok: true, runtime: 'replay', image: null, exit_code: 0, output: ['{"type":"result"}'] });
    expect(runtime.started).toHaveLength(1);
  });
});
