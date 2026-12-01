// Test-only replay mode of a node (task VM-266).
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeRunMode, ReplayRuntime, replayTools, replayWorkspace } from './test-runtime.js';

const spec = { runId: 'R1', argv: ['codex', 'exec'], env: {}, cwd: '/w', labels: { 'vibem.run': 'R1' } };
const collect = async (h: { output(): AsyncIterable<string> }) => {
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return out;
};

describe('replay mode (VM-266)', () => {
  it('is off without the variable and refused without VIBEM_TESTING=1', () => {
    expect(fakeRunMode({})).toBeNull();
    const refused = fakeRunMode({ VIBEM_TEST_FAKE_RUNTIME: '/f.jsonl' });
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toMatch(/refused without VIBEM_TESTING=1/);
    expect(
      fakeRunMode({ VIBEM_TEST_FAKE_RUNTIME: '/f.jsonl', VIBEM_TESTING: '1', VIBEM_TEST_FAKE_RUNTIME_DELAY_MS: '250' }),
    ).toEqual({ file: '/f.jsonl', delayMs: 250 });
  });

  it('a session prints the transcript and exits 0; it is listed while it runs; stop ends it early', async () => {
    const rt = new ReplayRuntime({ transcript: '{"a":1}\n\n{"b":2}\n', delayMs: 0 });
    const h = await rt.start(spec);
    expect(await collect(h)).toEqual(['{"a":1}', '{"b":2}']);
    expect(await h.wait()).toEqual({ exitCode: 0, killed: false });
    expect(rt.started.map((s) => s.runId)).toEqual(['R1']);

    const slow = new ReplayRuntime({ transcript: '{"a":1}', delayMs: 60_000 });
    const held = await slow.start(spec);
    expect((await slow.list()).map((i) => i.runId)).toEqual(['R1']);
    expect(await held.stop(10)).toEqual({ exitCode: 130, killed: true, signal: 'SIGINT' });
    expect(await collect(held)).toEqual([]);
    expect(await slow.list()).toEqual([]);
  });

  it('an empty workspace and a version-stamp "install"', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibem-replay-'));
    try {
      const ws = await replayWorkspace(root).prepare({ sessionId: 'S1' });
      expect(ws).toMatchObject({ sessionId: 'S1', repos: [], mounts: [] });
      expect((await stat(ws.dir)).isDirectory()).toBe(true);
      expect((await replayWorkspace(root).prepare({ sessionId: 'S2', asRoot: true })).user).toBe('0:0');
      await replayTools.installer.install('@openai/codex', '0.0.0-replay', join(root, 'tool'));
      expect(await replayTools.installer.smoke(join(root, 'tool'), 'codex')).toBe('replay 0.0.0-replay\n');
      expect(await replayTools.registry.latest('x')).toBe('0.0.0-replay');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
