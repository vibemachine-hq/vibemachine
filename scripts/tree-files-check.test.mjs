// Tree files check (task VM-678): core dumps (by name or ELF type) and oversized files fail; ordinary files pass.
// Generated-only files (VM-1742) fail when committed, and two settings branches that both regenerate docs/CONFIG.md
// merge without a conflict.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { caseCollisions, checkFiles, GENERATED, isElfCore } from './tree-files-check.mjs';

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

  it('flags a committed generated file (VM-1742)', () => {
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'CONFIG.md'), '# Configuration\n');
    writeFileSync(join(dir, 'docs', 'SPEC.md'), '# Spec\n');
    const problems = checkFiles(dir, [join(dir, 'docs', 'CONFIG.md'), join(dir, 'docs', 'SPEC.md')]);
    expect(problems).toEqual([
      { file: 'docs/CONFIG.md', reason: expect.stringMatching(/pnpm docs:config.*never committed/) },
    ]);
  });

  it('two branches that both regenerate docs/CONFIG.md merge without a conflict on it (VM-1742)', () => {
    const repo = mkdtempSync(join(tmpdir(), 'vibem-generated-merge-'));
    try {
      const git = (...args) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
          cwd: repo,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      git('init', '-q', '-b', 'develop');
      copyFileSync(fileURLToPath(new URL('../.gitignore', import.meta.url)), join(repo, '.gitignore'));
      mkdirSync(join(repo, 'docs'));
      mkdirSync(join(repo, 'src'));
      const settings = (...keys) => keys.map((k) => `export const ${k} = 1;\n`).join('');
      const config = (...keys) => `# Configuration\n\n${keys.map((k) => `| \`${k}\` |\n`).join('')}`;
      writeFileSync(join(repo, 'src', 'a.ts'), settings('base'));
      writeFileSync(join(repo, 'src', 'b.ts'), settings('base'));
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      // Each branch adds a setting and regenerates the reference next to the same line, then commits everything.
      for (const [branch, file, key] of [
        ['a', 'a.ts', 'alpha'],
        ['b', 'b.ts', 'beta'],
      ]) {
        git('checkout', '-q', '-b', branch, 'develop');
        writeFileSync(join(repo, 'src', file), settings('base', key));
        writeFileSync(join(repo, 'docs', 'CONFIG.md'), config('base', key));
        git('add', '-A');
        git('commit', '-q', '-m', `feat: ${key}`);
      }
      git('checkout', '-q', 'develop');
      git('merge', '-q', '--no-edit', 'a');
      git('merge', '-q', '--no-edit', 'b');
      expect(git('ls-files', '--', ...GENERATED.keys())).toBe('');
      expect(git('log', '--format=%s', '-3')).toMatch(/Merge branch 'b'/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('flags files attached to a task or message in any folder (VM-3018)', () => {
    const files = [
      'packages/web/src/attachments/task-VM-1/101500-shot.png',
      'attachments/2026-12-25/notes.txt',
      'src/attachments/index.ts',
      'src/attachments/task-list.ts',
    ];
    for (const f of files) {
      mkdirSync(join(dir, f, '..'), { recursive: true });
      writeFileSync(join(dir, f), 'x');
    }
    const problems = checkFiles(
      dir,
      files.map((f) => join(dir, f)),
    );
    expect(problems.map((p) => p.file)).toEqual(files.slice(0, 2));
  });

  it('passes on this repository', () => {
    const script = fileURLToPath(new URL('./tree-files-check.mjs', import.meta.url));
    const out = execFileSync('node', [script], { encoding: 'utf8' });
    expect(out).toMatch(/^Tree files check ok/);
  });

  it('flags paths and module names that differ only in letter case (VM-2173)', () => {
    const files = [
      'packages/web/src/ui/Composer.tsx',
      'packages/web/src/ui/composer.ts', // ./composer.js and ./Composer.js are one file on macOS
      'packages/web/src/ui/Composer.test.tsx',
      'packages/web/src/ui/Glossary.tsx',
      'packages/web/src/ui/glossary.json', // imported with its extension: no ambiguity
      'packages/web/src/ui/x.ts',
      'packages/web/src/ui/x.test.ts',
      'docs/README.md',
      'docs/readme.md',
      'Docs/other.md',
    ];
    const problems = caseCollisions(files);
    expect(problems.map((p) => p.file).sort()).toEqual(['Docs/', 'docs/README.md', 'packages/web/src/ui/Composer.tsx']);
    expect(problems.find((p) => p.file === 'packages/web/src/ui/Composer.tsx').reason).toContain('composer.ts');
    expect(caseCollisions(['a/x.ts', 'a/x.tsx', 'a/X.md'])).toEqual([]);
  });
});
