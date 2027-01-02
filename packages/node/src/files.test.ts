// Node file browser (task 167): tree/read/search/diff at a ref of the node's browse copy and in a live worktree.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { FilesDiff, FilesRead, FilesRequest, FilesSearch, FilesTree } from '@vibem/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FileBrowser, hostGitBytes, sniff } from './files.js';
import { type OpenFile, withFileInside } from './open-inside.js';

let root: string;
let src: string;
let ws: string;
const SESSION = '01M8000000000000000000RUN1';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
let mainSha = '';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' })
    .toString()
    .trim();

/** Browse copy laid out exactly like the node's WorkspaceManager.syncBrowseCopy: remote branches only as refs/remotes/origin/*. */
function browseCopy(from: string, dir: string): void {
  git(root, 'init', '-q', '--bare', dir);
  git(dir, 'remote', 'add', 'origin', from);
  git(dir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(dir, 'fetch', '-q', '--prune', '--no-tags', 'origin');
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'vibem-files-'));
  src = join(root, 'src-repo');
  mkdirSync(join(src, 'src'), { recursive: true });
  writeFileSync(join(src, 'README.md'), '# Shop\nCart totals include tax.\n');
  writeFileSync(join(src, 'src', 'cart.ts'), 'export function computeTotals() {\n  return 1;\n}\n');
  writeFileSync(join(src, 'logo.png'), PNG);
  writeFileSync(join(src, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 1));
  writeFileSync(join(src, 'font.woff2'), Buffer.from([0, 1, 2, 3, 255]));
  git(src, 'init', '-q', '-b', 'main');
  git(src, 'add', '-A');
  git(src, 'commit', '-q', '-m', 'init');
  mainSha = git(src, 'rev-parse', 'HEAD');
  git(src, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(src, 'src', 'cart.ts'), 'export function computeTotals() {\n  return 2; // tax\n}\n');
  writeFileSync(join(src, 'NEW.md'), 'new file\n');
  git(src, 'add', '-A');
  git(src, 'commit', '-q', '-m', 'feature');
  git(src, 'checkout', '-q', 'main');
  // A pushed run branch (vibem/run-<id>) is a remote branch like any other.
  git(src, 'branch', 'vibem/run-r1', 'feature');
  // Browse copy and a session worktree as the workspace manager lays them out.
  mkdirSync(join(root, 'nodews', 'shop', 'browse'), { recursive: true });
  browseCopy(src, join(root, 'nodews', 'shop', 'browse', 'app.git'));
  const session = join(root, 'nodews', 'shop', 'sessions', SESSION);
  mkdirSync(session, { recursive: true });
  ws = join(session, 'ws');
  git(root, 'clone', '-q', src, ws);
  writeFileSync(join(session, 'state.json'), JSON.stringify({ branch: 'b', repos: [{ name: 'app', base: mainSha }] }));
  // Uncommitted changes in the live worktree: a modified file, a new untracked one, a symlink out of the repo.
  writeFileSync(join(ws, 'README.md'), '# Shop\nCart totals include tax.\nUNCOMMITTED line\n');
  writeFileSync(join(ws, 'notes.txt'), 'scratch tax notes\n');
  writeFileSync(join(root, 'secret.txt'), 'node secret');
  symlinkSync(join(root, 'secret.txt'), join(ws, 'leak.txt'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const browser = () => new FileBrowser(join(root, 'nodews'));
const ref = (over: Partial<FilesRequest>): FilesRequest => ({
  op: 'tree',
  project_slug: 'shop',
  repo: { name: 'app', path: '.' },
  source: { ref: 'main' },
  ...over,
});
const live = (over: Partial<FilesRequest>): FilesRequest => ref({ source: { session: SESSION }, ...over });

describe('an inherited GIT_DIR / GIT_WORK_TREE (VM-1103)', () => {
  it('the browse copy and the live worktree are read, not the repository the node env points at', async () => {
    const decoy = join(root, 'decoy');
    mkdirSync(decoy, { recursive: true });
    git(decoy, 'init', '-q', '-b', 'main');
    writeFileSync(join(decoy, 'DECOY.md'), 'wrong repo\n');
    git(decoy, 'add', '-A');
    git(decoy, 'commit', '-q', '-m', 'decoy');
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE, index: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = join(decoy, '.git');
    process.env.GIT_WORK_TREE = decoy;
    process.env.GIT_INDEX_FILE = join(decoy, '.git', 'index');
    try {
      const atRef = (await browser().handle(ref({}))) as FilesTree;
      expect(atRef.commit).toBe(mainSha);
      expect(atRef.entries.map((e) => e.path)).not.toContain('DECOY.md');
      const inWorktree = (await browser().handle(live({ op: 'read', path: 'README.md' }))) as FilesRead;
      expect(inWorktree.content).toContain('UNCOMMITTED line');
      const found = (await browser().handle(live({ op: 'search', query: 'tax' }))) as FilesSearch;
      expect(found.matches.map((m) => m.path)).toContain('notes.txt');
      const diff = (await browser().handle(live({ op: 'diff' }))) as FilesDiff;
      expect(JSON.stringify(diff)).toContain('README.md');
    } finally {
      for (const [k, v] of [
        ['GIT_DIR', saved.dir],
        ['GIT_WORK_TREE', saved.tree],
        ['GIT_INDEX_FILE', saved.index],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('FileBrowser at a ref (browse copy)', () => {
  it('tree lists files and dirs with sizes; a path narrows it', async () => {
    const t = (await browser().handle(ref({}))) as FilesTree;
    expect(t.commit).toBe(mainSha);
    expect(t.entries).toContainEqual({ path: 'src', type: 'dir', size: null });
    expect(t.entries).toContainEqual({ path: 'src/cart.ts', type: 'file', size: 48 });
    const sub = (await browser().handle(ref({ path: 'src' }))) as FilesTree;
    expect(sub.entries.map((e) => e.path)).toEqual(['src/cart.ts']);
    const feature = (await browser().handle(ref({ source: { ref: 'feature' } }))) as FilesTree;
    expect(feature.entries.map((e) => e.path)).toContain('NEW.md');
  });

  it('download: any file as base64 up to the download limit, binaries without a viewer too (VM-692)', async () => {
    const big = (await browser().handle(ref({ op: 'read', path: 'big.bin', download: true }))) as FilesRead;
    expect(big).toMatchObject({ too_large: false, encoding: 'base64', size: 3 * 1024 * 1024 });
    expect(Buffer.from(big.content!, 'base64').equals(Buffer.alloc(3 * 1024 * 1024, 1))).toBe(true);
    const font = (await browser().handle(ref({ op: 'read', path: 'font.woff2' }))) as FilesRead;
    expect(font).toMatchObject({ content: null, hint: 'Binary file (5 B): use Download to open it.' });
    const raw = (await browser().handle(ref({ op: 'read', path: 'font.woff2', download: true }))) as FilesRead;
    expect(Buffer.from(raw.content!, 'base64')).toEqual(Buffer.from([0, 1, 2, 3, 255]));
    const md = (await browser().handle(live({ op: 'read', path: 'README.md', download: true }))) as FilesRead;
    expect(Buffer.from(md.content!, 'base64').toString()).toContain('UNCOMMITTED line');
    await expect(browser().handle(live({ op: 'read', path: 'leak.txt', download: true }))).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('resolves names like the real copy: remote branches, run branches, origin/<b>, shas (test session 28)', async () => {
    const tree = (r: string) => browser().handle(ref({ source: { ref: r } })) as Promise<FilesTree>;
    expect((await tree('main')).commit).toBe(mainSha);
    expect((await tree('origin/main')).commit).toBe(mainSha);
    expect((await tree('refs/remotes/origin/main')).commit).toBe(mainSha);
    expect((await tree(mainSha)).commit).toBe(mainSha);
    expect((await tree('vibem/run-r1')).entries.map((e) => e.path)).toContain('NEW.md');
    const d = (await browser().handle(ref({ op: 'diff', source: { ref: 'vibem/run-r1' }, base: 'main' }))) as FilesDiff;
    expect(d.base).toBe(mainSha);
    expect(d.files.map((f) => f.path)).toEqual(['NEW.md', 'src/cart.ts']);
    await expect(browser().handle(ref({ op: 'diff', source: { ref: 'feature' }, base: 'nope' }))).rejects.toMatchObject(
      { code: 'not_found', message: 'unknown base nope' },
    );
  });

  it('read: text as utf8, images as base64 with their mime, big files only a download hint', async () => {
    const md = (await browser().handle(ref({ op: 'read', path: 'README.md' }))) as FilesRead;
    expect(md).toMatchObject({ mime: 'text/markdown', encoding: 'utf8', too_large: false });
    expect(md.content).toContain('Cart totals');
    const png = (await browser().handle(ref({ op: 'read', path: 'logo.png' }))) as FilesRead;
    expect(png).toMatchObject({ mime: 'image/png', encoding: 'base64', content: PNG.toString('base64') });
    const big = (await browser().handle(ref({ op: 'read', path: 'big.bin' }))) as FilesRead;
    expect(big).toMatchObject({ too_large: true, content: null, encoding: null });
    expect(big.hint).toBe('3.0 MB is more than the 2.0 MB the viewer shows: use Download to get it.');
    await expect(browser().handle(ref({ op: 'read', path: 'nope.txt' }))).rejects.toMatchObject({ code: 'not_found' });
    await expect(browser().handle(ref({ source: { ref: 'no-such-branch' } }))).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('search finds names and content; diff vs a base matches git', async () => {
    const s = (await browser().handle(ref({ op: 'search', query: 'TAX', source: { ref: 'feature' } }))) as FilesSearch;
    expect(s.matches).toEqual([
      { path: 'README.md', line: 2, text: 'Cart totals include tax.' },
      { path: 'src/cart.ts', line: 2, text: 'return 2; // tax' },
    ]);
    const names = (await browser().handle(ref({ op: 'search', query: 'cart' }))) as FilesSearch;
    expect(names.names).toEqual(['src/cart.ts']);
    const d = (await browser().handle(ref({ op: 'diff', source: { ref: 'feature' }, base: 'main' }))) as FilesDiff;
    expect(d.base).toBe(mainSha);
    expect(d.files).toEqual([
      { path: 'NEW.md', status: 'A', additions: 1, deletions: 0 },
      { path: 'src/cart.ts', status: 'M', additions: 1, deletions: 1 },
    ]);
    expect(d.patch).toContain('+  return 2; // tax');
  });
});

describe('FileBrowser in a live worktree', () => {
  it('a too-large file is still typed by its first bytes (text without a known extension)', async () => {
    writeFileSync(join(ws, 'big.txt'), 'aGVsbG8gd29ybGQ='.repeat(200_000) + 'é');
    const r = (await browser().handle(live({ op: 'read', path: 'big.txt' }))) as FilesRead;
    expect(r).toMatchObject({ too_large: true, mime: 'text/plain', content: null });
    rmSync(join(ws, 'big.txt'));
  });

  it('shows uncommitted and untracked files with their status; reads the working copy', async () => {
    const t = (await browser().handle(live({}))) as FilesTree;
    expect(t.entries.find((e) => e.path === 'README.md')?.status).toBe('M');
    expect(t.entries.find((e) => e.path === 'notes.txt')?.status).toBe('?');
    const md = (await browser().handle(live({ op: 'read', path: 'README.md' }))) as FilesRead;
    expect(md.content).toContain('UNCOMMITTED line');
    const s = (await browser().handle(live({ op: 'search', query: 'tax notes' }))) as FilesSearch;
    expect(s.matches).toEqual([{ path: 'notes.txt', line: 1, text: 'scratch tax notes' }]);
  });

  it('names outside ASCII come as they are in the patch and the search hits (VM-2810, VM-2484)', async () => {
    const name = 'довга папка/файл № 1.md';
    mkdirSync(join(ws, 'довга папка'));
    writeFileSync(join(ws, name), 'cyrillic needle\n');
    git(ws, 'add', '-N', '--', name);
    const d = (await browser().handle(live({ op: 'diff' }))) as FilesDiff;
    expect(d.files).toContainEqual({ path: name, status: 'A', additions: 1, deletions: 0 });
    expect(d.patch).toContain(`diff --git a/${name} b/${name}\n`);
    const s = (await browser().handle(live({ op: 'search', query: 'cyrillic needle' }))) as FilesSearch;
    expect(s.matches).toEqual([{ path: name, line: 1, text: 'cyrillic needle' }]);
    git(ws, 'rm', '-q', '-r', '-f', '--', 'довга папка');
  });

  it('a search hit names a file that opens, whatever its name (VM-2484)', async () => {
    const names = ['Übersicht.md', 'a "b"\t:7:c\\d.md', 'two\nlines.md'];
    for (const n of names) writeFileSync(join(ws, n), 'first\nodd needle: 2:3\n');
    git(ws, 'add', '-A');
    git(ws, 'commit', '-q', '-m', 'odd names');
    git(ws, 'push', '-q', 'origin', 'HEAD:refs/heads/odd');
    git(join(root, 'nodews', 'shop', 'browse', 'app.git'), 'fetch', '-q', 'origin');
    try {
      for (const source of [{ session: SESSION }, { ref: 'odd' }]) {
        const s = (await browser().handle(ref({ op: 'search', query: 'odd needle', source }))) as FilesSearch;
        expect(s.truncated).toBe(false);
        expect(s.matches.map((m) => m.path).sort()).toEqual([...names].sort());
        for (const m of s.matches) {
          expect(m).toMatchObject({ line: 2, text: 'odd needle: 2:3' });
          const file = (await browser().handle(ref({ op: 'read', path: m.path, source }))) as FilesRead;
          expect(file.content).toContain('odd needle');
        }
      }
    } finally {
      git(ws, 'reset', '-q', '--mixed', mainSha);
      for (const n of names) rmSync(join(ws, n));
      git(src, 'branch', '-q', '-D', 'odd');
    }
  });

  it('diff vs the session base includes uncommitted and untracked changes', async () => {
    const d = (await browser().handle(live({ op: 'diff' }))) as FilesDiff;
    expect(d).toMatchObject({ base: mainSha, head: 'worktree' });
    expect(d.files).toContainEqual({ path: 'README.md', status: 'M', additions: 1, deletions: 0 });
    expect(d.files).toContainEqual({ path: 'notes.txt', status: '?', additions: null, deletions: null });
    expect(d.patch).toContain('+UNCOMMITTED line');
  });

  it('never reads outside the repo (symlinks), refuses bad names, reports a gone worktree', async () => {
    await expect(browser().handle(live({ op: 'read', path: 'leak.txt' }))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(browser().handle(ref({ project_slug: '../x' }))).rejects.toMatchObject({ code: 'invalid' });
    await expect(browser().handle(ref({ source: { session: '01M8000000000000000000GONE' } }))).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('a worktree that changes while a file is read (VM-2854)', () => {
  const OTHER = 'not of this repo';
  let repo: string;
  let other: string;
  beforeEach(() => {
    repo = join(root, 'nodews', 'shop', 'sessions', SESSION, 'ws', 'sub');
    other = join(root, 'other');
    for (const [dir, text] of [
      [repo, 'of the repo'],
      [other, OTHER],
    ] as const) {
      mkdirSync(join(dir, 'd'), { recursive: true });
      writeFileSync(join(dir, 'd', 'f.txt'), text);
    }
    git(repo, 'init', '-q', '-b', 'main');
    mkdirSync(join(other, '.git'));
  });
  afterEach(() => {
    for (const d of [repo, `${repo}.old`, other]) rmSync(d, { recursive: true, force: true });
  });

  /** Reads d/f.txt with `before` / `after` run around the open. */
  const read = (o: { before?: () => void; after?: () => void; download?: boolean }) =>
    new FileBrowser(join(root, 'nodews'), hostGitBytes, async (path, flags) => {
      o.before?.();
      const fh = await open(path, flags);
      o.after?.();
      return fh;
    }).handle(
      live({
        op: 'read',
        path: 'd/f.txt',
        repo: { name: 'sub', path: 'sub' },
        ...(o.download ? { download: true } : {}),
      }),
    ) as Promise<FilesRead>;
  const swap = (path: string, target: string) => () => {
    renameSync(path, `${repo}.old`);
    symlinkSync(target, path);
  };

  it.each([false, true])(
    'the file, its directory or the repo replaced by a link: refused (download: %s)',
    async (d) => {
      for (const rel of ['d/f.txt', 'd', '.']) {
        const at = join(repo, rel);
        const before = swap(at, join(other, rel));
        await expect(read({ before, download: d }), rel).rejects.toMatchObject({ code: 'forbidden' });
        rmSync(at);
        renameSync(`${repo}.old`, at);
      }
      expect((await read({ download: d })).size).toBe('of the repo'.length);
    },
  );

  it('replaced once it is open: still the file that was checked', async () => {
    const after = () => {
      renameSync(join(repo, 'd'), join(repo, 'moved'));
      symlinkSync(join(other, 'd'), join(repo, 'd'));
    };
    const r = await read({ after });
    expect(r).toMatchObject({ content: 'of the repo', size: 'of the repo'.length });
  });

  it('without /proc (macOS): a replaced name is refused, an unchanged one is read', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const base = realpathSync(repo);
    const asDarwin = (openFile: typeof open) =>
      withFileInside(base, 'd/f.txt', async (f) => (await f.read()).toString(), openFile as OpenFile);
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try {
      expect(await asDarwin(open)).toBe('of the repo');
      const replaced = asDarwin((async (path: string, flags: number) => {
        swap(join(repo, 'd'), join(other, 'd'))();
        return open(path, flags);
      }) as typeof open);
      await expect(replaced).rejects.toMatchObject({ reason: 'outside' });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('grown once it is open: no more than the size that was checked', async () => {
    const file = join(repo, 'd', 'f.txt');
    const fh = async (path: string, flags: number) => {
      const h = await open(path, flags);
      const stat = h.stat.bind(h);
      h.stat = (async (...a: []) => {
        const st = await stat(...a);
        writeFileSync(file, 'x'.repeat(5000));
        return st;
      }) as typeof h.stat;
      return h;
    };
    const req = live({ op: 'read', path: 'd/f.txt', repo: { name: 'sub', path: 'sub' } });
    const r = (await new FileBrowser(join(root, 'nodews'), hostGitBytes, fh).handle(req)) as FilesRead;
    expect(r.content).toBe('x'.repeat('of the repo'.length));
  });

  it('a link inside the repo is followed, a pipe and a directory are no files', async () => {
    const at = (path: string) =>
      browser().handle(live({ op: 'read', path, repo: { name: 'sub', path: 'sub' } })) as Promise<FilesRead>;
    symlinkSync('d/f.txt', join(repo, 'link'));
    expect((await at('link')).content).toBe('of the repo');
    execFileSync('mkfifo', [join(repo, 'pipe')]);
    for (const p of ['pipe', 'd']) await expect(at(p), p).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('a git that did not finish (VM-2484)', () => {
  /** Runs `fn` with a `git` first in PATH that runs `script` and then the real git. */
  async function withGit<T>(script: string, fn: () => Promise<T>): Promise<T> {
    const path = process.env.PATH!;
    const bin = mkdtempSync(join(root, 'bin-'));
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script}\nPATH='${path}' exec git "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}${delimiter}${path}`;
    try {
      return await fn();
    } finally {
      process.env.PATH = path;
    }
  }
  /** As the kernel does when memory is short. */
  const killed = (sub: string) => `for a in "$@"; do [ "$a" = ${sub} ] && kill -KILL $$; done`;

  it.each([
    ['grep', live({ op: 'search', query: 'tax' })],
    ['ls-files', live({})],
    ['diff', live({ op: 'diff' })],
    // Their refusal is an answer (unknown ref, no such file, no common history); a killed git is none.
    ['rev-parse', ref({})],
    ['rev-parse', live({ op: 'diff', base: 'main' })],
    ['cat-file', ref({ op: 'read', path: 'README.md' })],
    ['merge-base', ref({ op: 'diff', source: { ref: 'feature' }, base: 'main' })],
  ])('killed git %s: an error with the reason, no empty answer', async (sub, req) => {
    await withGit(killed(sub), () =>
      expect(browser().handle(req)).rejects.toMatchObject({
        code: 'git_failed',
        message: expect.stringContaining('SIGKILL') as string,
      }),
    );
  });

  it('a git that cannot start is an error', async () => {
    await expect(hostGitBytes(['status'], join(root, 'gone'))).rejects.toMatchObject({
      code: 'git_failed',
      message: expect.stringContaining('could not start') as string,
    });
  });

  it('output over the size limit is cut, not refused', async () => {
    const out = await withGit('exec head -c 70000000 /dev/zero', () => hostGitBytes(['ls-files'], root));
    expect(out.length).toBe(64 * 1024 * 1024);
  });
});

describe('sniff', () => {
  it('text vs binary by content, mime by extension', () => {
    expect(sniff('a.ts', Buffer.from('const a = 1;'))).toEqual({ mime: 'text/typescript', text: true });
    expect(sniff('a', Buffer.from([0, 1, 2]))).toEqual({ mime: 'application/octet-stream', text: false });
    expect(sniff('x.svg', Buffer.from('<svg/>'))).toEqual({ mime: 'image/svg+xml', text: true });
    expect(sniff('x.txt', Buffer.from([0xff, 0xfe, 0x41]))).toEqual({ mime: 'application/octet-stream', text: false });
  });
});
