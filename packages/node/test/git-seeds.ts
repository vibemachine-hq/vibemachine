/**
 * Seed repos for real-git node tests (VM-1496): a bare "remote" with one commit on `main` and the work clone that
 * pushed it, built once per file and content, then copied into each test's directory. A copy costs a few ms; building
 * one (git init twice, add, commit, push) costs about ten times that, and these files build one per test.
 *
 * One instance per test file (`const seeds = gitSeeds(); afterAll(() => seeds.cleanup());`): with reused workers
 * (vitest `isolate: false`) a module-level cache would outlive the file that removed its directory.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface GitSeeds {
  /**
   * Copies the seed of `files` to `<dir>/<name>.git` (bare, `main` holds one commit "seed" with the files) and
   * `<dir>/<name>-seed` (the work clone it was pushed from, no remote configured); returns the bare repo's path.
   */
  copy(dir: string, name: string, files: Record<string, string>): string;
  /** Removes the built seeds. */
  cleanup(): void;
}

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

export function gitSeeds(): GitSeeds {
  let root: string | null = null;
  const built = new Map<string, string>();
  const build = (files: Record<string, string>): string => {
    const key = JSON.stringify(Object.entries(files));
    const have = built.get(key);
    if (have) return have;
    root ??= mkdtempSync(join(tmpdir(), 'vibem-git-seeds-'));
    const at = join(root, String(built.size));
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, stdio: 'ignore' });
    const bare = join(at, 'bare');
    const work = join(at, 'seed');
    mkdirSync(at, { recursive: true });
    git(at, 'init', '--quiet', '--bare', '-b', 'main', bare);
    git(at, 'init', '--quiet', '-b', 'main', work);
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(dirname(join(work, f)), { recursive: true });
      writeFileSync(join(work, f), c);
    }
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
    git(work, 'push', '--quiet', bare, 'main');
    built.set(key, at);
    return at;
  };
  return {
    copy(dir, name, files) {
      const at = build(files);
      const bare = join(dir, `${name}.git`);
      cpSync(join(at, 'bare'), bare, { recursive: true });
      cpSync(join(at, 'seed'), join(dir, `${name}-seed`), { recursive: true });
      return bare;
    },
    cleanup() {
      if (root) rmSync(root, { recursive: true, force: true });
      root = null;
      built.clear();
    },
  };
}
