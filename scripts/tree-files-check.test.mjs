// Tree files check (task VM-678): core dumps (by name or ELF type) and oversized files fail; ordinary files pass.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { checkFiles, isElfCore } from './tree-files-check.mjs';

const dir = mkdtempSync(join(tmpdir(), 'vibem-tree-files-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function elf(type, bigEndian = false) {
  const b = Buffer.alloc(64);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, bigEndian ? 2 : 1, 1], 0);
  if (bigEndian) b.writeUInt16BE(type, 16);
  else b.writeUInt16LE(type, 16);
  return b;
}

describe('tree files check (VM-678)', () => {
  it('recognises ELF core dumps of either byte order, not executables', () => {
    expect(isElfCore(elf(4))).toBe(true);
    expect(isElfCore(elf(4, true))).toBe(true);
    expect(isElfCore(elf(2))).toBe(false); // ET_EXEC
    expect(isElfCore(elf(3))).toBe(false); // ET_DYN
    expect(isElfCore(Buffer.from('core dump notes'))).toBe(false);
    expect(isElfCore(Buffer.alloc(0))).toBe(false);
  });

  it('flags core dumps by name or content and files above the limit', () => {
    mkdirSync(join(dir, 'sub'), { recursive: true });
    const files = {
      'core.38601': 'x',
      'sub/core': 'x',
      'renamed.bin': elf(4),
      'big.txt': Buffer.alloc(2048, 'a'),
      'ok.ts': 'export const a = 1;\n',
      'core.ts': 'export {};\n',
      'tool.elf': elf(2),
      '__pycache__/tasks.cpython-311.pyc': 'x',
      'old.pyc': 'x',
      'tasks.py': 'print(1)\n',
    };
    mkdirSync(join(dir, '__pycache__'), { recursive: true });
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
    const problems = checkFiles(
      dir,
      [...Object.keys(files), 'missing.txt'].map((f) => join(dir, f)),
      1024,
    );
    expect(problems.map((p) => p.file).sort()).toEqual([
      '__pycache__/tasks.cpython-311.pyc',
      'big.txt',
      'core.38601',
      'old.pyc',
      'renamed.bin',
      'sub/core',
    ]);
    expect(problems.find((p) => p.file === 'old.pyc')?.reason).toMatch(/Python bytecode/);
    expect(problems.find((p) => p.file === 'core.38601')?.reason).toMatch(/core dump/);
    expect(problems.find((p) => p.file === 'big.txt')?.reason).toMatch(/above the/);
  });

  it('passes on this repository', () => {
    const script = fileURLToPath(new URL('./tree-files-check.mjs', import.meta.url));
    const out = execFileSync('node', [script], { encoding: 'utf8' });
    expect(out).toMatch(/^Tree files check ok/);
  });
});
