// Session stdin across node agent restarts (VM-1673): the relay script with a real named pipe and real processes.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FifoInput, STDIN_EOF, prepareStdinDir, relayArgv } from './stdin-relay.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-relay-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Runs argv behind the relay; resolves with its stdout and exit code. */
function relayed(io: string, argv: string[]) {
  const [cmd, ...args] = relayArgv(io, argv);
  const child = spawn(cmd!, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  child.stdout.on('data', () => {
    lines.splice(0, lines.length, ...out.split('\n').filter(Boolean));
    for (const w of waiters.splice(0)) w();
  });
  const exited = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? -1)));
  const until = async (n: number) => {
    while (lines.length < n) await new Promise<void>((r) => waiters.push(r));
  };
  return { child, exited, until, out: () => out };
}

describe('stdin relay (VM-1673)', () => {
  it('input goes on across a writer that goes away; only the end marker ends it', async () => {
    const io = join(dir, 'io');
    await prepareStdinDir(io);
    const run = relayed(io, ['sh', '-c', 'while read l; do echo "got $l"; done; echo eof']);
    const first = new FifoInput(io, { retryMs: 10 });
    expect(first.write('one\n')).toBe(true);
    await run.until(1);
    // The node process goes: its end closes without the marker; the command keeps waiting for input.
    first.detach();
    expect(first.write('lost\n')).toBe(false);
    const second = new FifoInput(io, { retryMs: 10 });
    second.write('two\n');
    await run.until(2);
    second.end();
    expect(second.write('late\n')).toBe(false);
    expect(await run.exited).toBe(0);
    expect(run.out()).toBe('got one\ngot two\neof\n');
    expect(existsSync(join(io, STDIN_EOF))).toBe(true);
    // A later process finds the input over.
    expect(new FifoInput(io).open).toBe(false);
  });

  it('input written and ended before the relay reads is delivered whole; no input at all ends at once', async () => {
    const io = join(dir, 'io');
    await prepareStdinDir(io);
    const early = new FifoInput(io, { retryMs: 10 });
    early.write('a\nb\n');
    early.end();
    const run = relayed(io, ['sh', '-c', 'cat; echo done']);
    expect(await run.exited).toBe(0);
    expect(run.out()).toBe('a\nb\ndone\n');

    const none = join(dir, 'none');
    await prepareStdinDir(none, { noInput: true });
    const empty = relayed(none, ['sh', '-c', 'cat; echo "rc $?"; exit 4']);
    expect(await empty.exited).toBe(4);
    expect(empty.out()).toBe('rc 0\n');
  });

  it('a command that ends without reading its input does not wait for the relay', async () => {
    const io = join(dir, 'io');
    await prepareStdinDir(io);
    const run = relayed(io, ['sh', '-c', 'echo quick; exit 3']);
    expect(await run.exited).toBe(3);
    expect(run.out()).toBe('quick\n');
  });

  it('a writer whose io dir is gone stops trying', async () => {
    const input = new FifoInput(join(dir, 'missing'), { retryMs: 10 });
    expect(input.open).toBe(false);
  });
});
