// Tree files check (task VM-678): fails the gate when the repo tree holds a file that must never be committed — a
// process core dump (a 2.3 GB core.38601 reached main with VM-666), Python bytecode (`__pycache__`, VM-636) or any
// file above the size limit (default 5 MiB; the largest legitimate file is ~0.5 MB). Scans every tracked and untracked-not-ignored file, like the public-tree
// check, so a dump in the working tree fails before it is committed.
// Usage: node scripts/tree-files-check.mjs [paths...]   (VIBEM_TREE_MAX_MB overrides the limit)
import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
/** File names the kernel uses for core dumps with the default `core_pattern` (`core`, `core.<pid>`). */
const CORE_NAME = /^core(\.\d+)?$/;
/** Python bytecode (`__pycache__/x.cpython-311.pyc`, VM-636): build output, never source. */
const BYTECODE = /(^|\/)__pycache__\/|\.py[co]$/;
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const ET_CORE = 4;

/** True when the first bytes are an ELF header of type ET_CORE (a core dump, whatever its name). */
export function isElfCore(head) {
  if (head.length < 18 || !head.subarray(0, 4).equals(ELF_MAGIC)) return false;
  const type = head[5] === 2 ? head.readUInt16BE(16) : head.readUInt16LE(16);
  return type === ET_CORE;
}

function readHead(path) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(18);
    const n = readSync(fd, buf, 0, 18, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/**
 * Checks files (absolute paths) and returns the problems, paths relative to root.
 * @returns {{ file: string, reason: string }[]}
 */
export function checkFiles(root, files, maxBytes = DEFAULT_MAX_BYTES) {
  const problems = [];
  for (const path of files) {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      continue; // deleted in the working tree
    }
    if (!st.isFile()) continue;
    const file = relative(root, path).split(sep).join('/');
    const mb = (st.size / 1024 / 1024).toFixed(1);
    if (CORE_NAME.test(basename(path)) || (st.size > 0 && isElfCore(readHead(path)))) {
      problems.push({ file, reason: `core dump (${mb} MiB): may hold secrets from process memory` });
    } else if (BYTECODE.test(file)) {
      problems.push({ file, reason: 'Python bytecode: build output (ignored via __pycache__/ in .gitignore)' });
    } else if (st.size > maxBytes) {
      problems.push({ file, reason: `${mb} MiB is above the ${(maxBytes / 1024 / 1024).toFixed(0)} MiB limit` });
    }
  }
  return problems;
}

function repoFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(out.split('\0').filter(Boolean))].map((f) => join(root, f));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const files = args.length > 0 ? args.map((p) => resolve(p)) : repoFiles(root);
  const envMax = Number(process.env.VIBEM_TREE_MAX_MB);
  const maxBytes = envMax > 0 ? envMax * 1024 * 1024 : DEFAULT_MAX_BYTES;
  const problems = checkFiles(root, files, maxBytes);
  if (problems.length > 0) {
    console.error(`Tree files check failed — ${problems.length} file(s) must not be committed:`);
    for (const p of problems) console.error(`  ${p.file}  ${p.reason}`);
    console.error(
      'Remove them (git rm --cached <file>) and ignore them; a large asset needs a decision in docs/DECISIONS.md and a ' +
        'higher VIBEM_TREE_MAX_MB in scripts/gate.sh.',
    );
    process.exit(1);
  }
  console.log(`Tree files check ok: ${files.length} file(s), none above ${(maxBytes / 1024 / 1024).toFixed(0)} MiB.`);
}
