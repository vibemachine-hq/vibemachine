// VM-2222: hostGitBytes (the node's file browser) counts every git error without a numeric exit code as exit 0: a git
// killed by the kernel for memory, or one that could not start. The browser then shows an empty or cut result as
// complete. (Not affected: git's 60 s limit, the master gives up first with a 504; over 64 MB, shown as `truncated`.)
// Expected: files.ts: "`okCodes` are exit codes that are not errors": all else is `git_failed`.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FileBrowser, hostGitBytes } from '../../../../packages/node/src/files.js';

let tmp: string;
const path = process.env.PATH!;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-salv-files-'));
});
afterEach(() => {
  process.env.PATH = path;
  rmSync(tmp, { recursive: true, force: true });
});

const repo = { name: 'app', path: '.' };
/** A live session worktree with one committed file; `git <sub>` is then killed as by the kernel when memory is short (SIGKILL). */
function session(killed?: string): FileBrowser {
  const ws = join(tmp, 'root/shop/sessions/S1/ws');
  mkdirSync(ws, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: ws });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(ws, 'a.txt'), 'needle\n');
  git('add', '-A');
  git('commit', '-qm', 'a');
  writeFileSync(join(ws, 'a.txt'), 'needle changed\n');
  if (killed) {
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = ${killed} ] && kill -KILL $$; done\nPATH='${path}' exec git "$@"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}${delimiter}${path}`;
  }
  return new FileBrowser(join(tmp, 'root'));
}
const ask = (fb: FileBrowser, op: 'search' | 'diff') =>
  fb.handle({ op, project_slug: 'shop', repo, source: { session: 'S1' }, query: 'needle' } as never);

it('control: search and diff of the worktree', async () => {
  const fb = session();
  expect(await ask(fb, 'search')).toMatchObject({ matches: [{ path: 'a.txt', line: 1 }] });
  expect(await ask(fb, 'diff')).toMatchObject({ files: [{ path: 'a.txt', status: 'M' }] });
});

it('a search whose git grep was killed is an error, not "no matches"', async () => {
  await expect(ask(session('grep'), 'search')).rejects.toThrow();
});

it('a diff whose git was killed is an error, not "no changes"', async () => {
  await expect(ask(session('diff'), 'diff')).rejects.toThrow();
});

it('a git that cannot start is an error', async () => {
  await expect(hostGitBytes(['status'], join(tmp, 'gone'))).rejects.toThrow();
});
