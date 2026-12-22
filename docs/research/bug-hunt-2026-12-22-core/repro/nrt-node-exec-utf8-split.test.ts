// VM-2222 (core bug hunt 2026-12-22): the output of a command on a node (`vibem node exec`, SPEC §17.41; the same code
// serves `vibem test-machine exec`) and of a command of the provisioning probe (`vibem diag`) is turned into text one
// piece at a time, as it comes out of the pipe. A letter of two to four bytes that lies across the end of a piece is
// decoded as two broken halves and shows as replacement characters. Expected: the text the command wrote, as
// packages/node/src/lines.ts does for a session's output ("UTF-8 sequences split across chunks are decoded whole").
import { describe, expect, it } from 'vitest';
import {
  LineSink,
  NodeExecutor,
  type NodeExecInput,
  type NodeExecStream,
} from '../../../../packages/node/src/node-exec.js';
import { runAsProbe } from '../../../../packages/node/src/probe/client.js';

function collect(): { sink: LineSink; lines: () => string } {
  const got: string[] = [];
  const sink = new LineSink('stdout' as NodeExecStream, (_s, lines) => got.push(...lines), 1 << 20, (s) => s);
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
});
