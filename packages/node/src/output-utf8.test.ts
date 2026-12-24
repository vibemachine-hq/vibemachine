// Output read piece by piece keeps its characters (VM-2326, found by VM-2222): a letter of two to four bytes that lies
// across the end of a piece is decoded whole, as lines.ts does for a session's output. Commands on nodes and in test
// machines (`LineSink`, SPEC §17.41), the provisioning probe, the host runtimes' commands and image build logs.
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LineSink, NodeExecutor, type NodeExecInput, type NodeExecStream } from './node-exec.js';
import { DockerEngine } from './docker/engine.js';
import { darwinCommands } from './host/darwin.js';
import { hostCommands } from './host/runtime.js';
import { runAsProbe } from './probe/client.js';

function collect(max = 1 << 20): { sink: LineSink; lines: () => string } {
  const got: string[] = [];
  const sink = new LineSink(
    'stdout' as NodeExecStream,
    (_s, lines) => got.push(...lines),
    max,
    (s) => s,
  );
  return { sink, lines: () => got.join('\n') };
}
/** Characters, and how many of them are replacement characters. */
const count = (text: string) => ({ length: text.length, broken: text.split('\uFFFD').length - 1 });

describe('node-exec LineSink UTF-8 across chunks', () => {
  it('control: a whole multi-byte line is intact', () => {
    const { sink, lines } = collect();
    sink.write(Buffer.from('héllo—世界\n', 'utf8'));
    sink.end();
    expect(lines()).toBe('héllo—世界');
  });

  it('a multi-byte character split across two chunks survives', () => {
    const { sink, lines } = collect();
    const full = Buffer.from('世界\n', 'utf8'); // 世 = E4 B8 96, 界 = E7 95 8C
    sink.write(full.subarray(0, 2)); // E4 B8 — first char cut mid-sequence
    sink.write(full.subarray(2)); // 96 E7 95 8C 0A
    sink.end();
    expect(lines(), 'the split character was corrupted to U+FFFD').toBe('世界');
  });

  it('a character the limit cuts is left out; the limit counts bytes', () => {
    const { sink, lines } = collect(4);
    sink.write(Buffer.from('世界\n', 'utf8'));
    sink.end();
    expect(lines()).toBe('世\n… output cut at 4 bytes');
    expect(sink).toMatchObject({ bytes: 7, kept: 4, truncated: true });
  });

  it("half a character at the end of the output is the command's own: shown as broken", () => {
    const { sink, lines } = collect();
    sink.write(Buffer.from('世界', 'utf8').subarray(0, 4));
    sink.end();
    expect(lines()).toBe('世\uFFFD');
  });

  it.each(['', '\n'])('a very long line is not split inside an emoji (line end %j)', (end) => {
    const got: string[] = [];
    const sink = new LineSink(
      'stdout',
      (_s, lines) => got.push(...lines),
      1 << 20,
      (s) => s,
    );
    const text = 'x' + '😀'.repeat(3000);
    sink.write(Buffer.from(text + end, 'utf8'));
    sink.end();
    expect(got.map((l) => l.length)).toEqual([3999, 2002]);
    expect(got.join('')).toBe(text);
  });
});

describe('real commands whose output is longer than one read of the pipe', () => {
  // 180 KB of three-byte letters; the pipe hands over at most 64 KB at a time.
  const LETTERS = 60_000;
  const command = `'${process.execPath}' -e 'process.stdout.write("\\u4e16".repeat(${LETTERS}))'`;

  it('a command on a node arrives as it was written', async () => {
    const got: string[] = [];
    const r = await new NodeExecutor({
      uid: () => 1000,
      self: { name: 'node', home: '/tmp' },
      host: { kind: 'none', why: 'test' },
    }).run({ command, as: 'node', timeout_s: 20, memory_mb: 512 } as NodeExecInput, (_s, lines) => got.push(...lines));
    expect({ exit: r.exit_code, bytes: r.stdout_bytes }).toEqual({ exit: 0, bytes: LETTERS * 3 });
    expect(count(got.join(''))).toEqual({ length: LETTERS, broken: 0 });
  });

  it('so does a command of the provisioning probe', async () => {
    let got = '';
    const r = await runAsProbe({ script: command }, 20, (_s, text) => (got += text));
    expect(r.exit_code).toBe(0);
    expect(count(got)).toEqual({ length: LETTERS, broken: 0 });
  });

  it.each([
    ['host', hostCommands],
    ['macOS', darwinCommands],
  ])('so does a system command of the %s runtime', async (_name, commands) => {
    const r = await commands().run(['sh', '-c', `${command}; ${command} >&2`]);
    expect(r.code).toBe(0);
    expect([count(r.stdout), count(r.stderr)]).toEqual([
      { length: LETTERS, broken: 0 },
      { length: LETTERS, broken: 0 },
    ]);
  });
});

it('an image build log line whose character is split across two chunks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-utf8-'));
  const log = Buffer.from('{"stream":"世界"}\n', 'utf8');
  const cut = log.indexOf(Buffer.from('界')) + 1;
  const daemon = createServer((req, res) => {
    req.resume();
    res.write(log.subarray(0, cut));
    res.end(log.subarray(cut));
  });
  await new Promise<void>((resolve) => daemon.listen(join(dir, 'd.sock'), resolve));
  try {
    const lines: string[] = [];
    const engine = new DockerEngine({ socketPath: join(dir, 'd.sock') });
    await engine.buildImage(Buffer.from('tar'), 't=x', 10_000, (l) => lines.push(l));
    expect(lines).toEqual(['世界']);
  } finally {
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
