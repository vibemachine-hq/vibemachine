// Real Docker check of terminals (task 480): TTY exec, input, resize, scrollback re-attach, hang-up on close.
// VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/terminals.it.test.ts
// Uses alpine:latest (must exist locally); the container is memory-capped, managed-labelled and removed.
import { execFileSync } from 'node:child_process';
import { managedLabels } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerEngine } from '../src/docker/engine.js';
import { TerminalManager } from '../src/terminals.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const name = `vibem-test-term-${Math.random().toString(36).slice(2, 8)}`;
const ID = '01HXXXXXXXXXXXXXXXXXXXXXXX';

afterAll(() => {
  if (enabled) execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
});

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe.skipIf(!enabled)('terminals against Docker (task 480)', () => {
  it('a TTY shell: input, resize, scrollback after re-attach, exit and hang-up on close', async () => {
    const labels = Object.entries(managedLabels({ kind: 'test_stack', createdBy: 'system' })).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    execFileSync('docker', [
      'run',
      '-d',
      '--name',
      name,
      '--memory',
      '32m',
      ...labels,
      'alpine:latest',
      'sleep',
      '300',
    ]);
    const engine = new DockerEngine({ timeoutMs: 15_000 });
    const tm = new TerminalManager({ engine, reapEveryMs: 0 });
    const spec = {
      id: ID,
      kind: 'container' as const,
      run_id: null,
      container: name,
      user: null,
      cols: 80,
      rows: 24,
      idle_minutes: 5,
    };
    await tm.open(spec);
    let out = '';
    let ended = false;
    const a = tm.attach(ID, { data: (c) => (out += c.toString()), end: () => (ended = true) });
    a.input(Buffer.from('echo hi-$((40+2))\r'));
    await until(() => out.includes('hi-42'));
    // A TTY: stty reports the size, and a resize changes it.
    a.input(Buffer.from('stty size\r'));
    await until(() => out.includes('24 80'));
    a.resize(132, 40);
    await new Promise((r) => setTimeout(r, 200));
    a.input(Buffer.from('stty size\r'));
    await until(() => out.includes('40 132'));
    // Re-attach: the scrollback holds what was on screen.
    a.detach();
    let again = '';
    const b = tm.attach(ID, { data: (c) => (again += c.toString()), end: () => (ended = true) });
    expect(again).toContain('hi-42');
    expect(again).toContain('40 132');
    // `exit` ends the shell and the terminal.
    b.input(Buffer.from('exit\r'));
    await until(() => ended);
    expect(tm.list()).toEqual([]);

    // A second terminal, closed from outside: the shell is hung up (no process left behind).
    await tm.open({ ...spec, id: '01HWWWWWWWWWWWWWWWWWWWWWWW' });
    await new Promise((r) => setTimeout(r, 300));
    const before = execFileSync('docker', ['exec', name, 'ps', '-o', 'comm']).toString();
    expect(before.split('\n').filter((l) => l.trim() === 'sh').length).toBeGreaterThan(0);
    expect(await tm.close('01HWWWWWWWWWWWWWWWWWWWWWWW')).toEqual({ closed: true });
    await until(
      () =>
        execFileSync('docker', ['exec', name, 'ps', '-o', 'comm'])
          .toString()
          .split('\n')
          .filter((l) => l.trim() === 'sh').length === 0,
    );
  });
});
