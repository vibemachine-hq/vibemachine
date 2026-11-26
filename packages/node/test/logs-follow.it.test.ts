// Real Docker check of followed container logs (task 258):
// VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/logs-follow.it.test.ts
// Uses alpine:latest (must exist locally); containers are memory-capped, managed-labelled and removed.
import { execFileSync } from 'node:child_process';
import { managedLabels } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { containerLogFollower } from '../src/docker/actions.js';
import { DockerEngine } from '../src/docker/engine.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8);
const names: string[] = [];

afterAll(() => {
  if (enabled && names.length) execFileSync('docker', ['rm', '-f', ...names], { stdio: 'ignore' });
});

function start(name: string, script: string, tty = false): string {
  const full = `vibem-test-logs-${tag}-${name}`;
  names.push(full);
  const labels = Object.entries(managedLabels({ kind: 'test_stack', createdBy: 'system' })).flatMap(([k, v]) => [
    '--label',
    `${k}=${v}`,
  ]);
  execFileSync('docker', [
    'run',
    '-d',
    '--name',
    full,
    '--memory',
    '32m',
    ...(tty ? ['-t'] : []),
    ...labels,
    'alpine:latest',
    'sh',
    '-c',
    script,
  ]);
  return full;
}

async function readAll(stream: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

describe.skipIf(!enabled)('followed container logs against Docker (task 258)', () => {
  const follow = containerLogFollower(new DockerEngine({ timeoutMs: 15_000 }));

  it('streams the tail, then new stdout+stderr, decoded, and ends when the container stops', async () => {
    const name = start('a', 'echo old1; echo old2; sleep 1; echo new-out; echo new-err >&2; sleep 1');
    await new Promise((r) => setTimeout(r, 400));
    const out = await readAll(await follow({ type: 'logs.open', stream_id: 's', container: name, tail: 1 }));
    // stdout and stderr are separate pipes: Docker does not guarantee their relative order (flaked in test 33).
    const lines = out.split('\n');
    expect(lines[0]).toBe('old2');
    expect(lines.slice(1).sort()).toEqual(['', 'new-err', 'new-out']);
  });

  it('streams raw output of a TTY container and stops following when destroyed', async () => {
    const name = start('b', 'echo tty-line; sleep 30', true);
    await new Promise((r) => setTimeout(r, 400));
    const stream = await follow({ type: 'logs.open', stream_id: 's', container: name, tail: 10 });
    const first = await new Promise<string>((resolve) => stream.once('data', (c: Buffer) => resolve(c.toString())));
    expect(first).toMatch(/^tty-line\r?\n/);
    stream.destroy();
    expect(stream.destroyed).toBe(true);
  });
});
