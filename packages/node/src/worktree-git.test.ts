// The node's reads of a session worktree use nothing of the session's git config (VM-2255).
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FilesDiff, FilesRequest, FilesTree } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorktreeContext } from './context.js';
import { FileBrowser } from './files.js';
import { gitEnv } from './git-env.js';
import { hostGit } from './workspace.js';
import { plainConfig, withWorktreeGit } from './worktree-git.js';

const SESSION = '01M8SESSION000000000000000';
let root: string;
let ws: string;
let marker: string;
let script: string;

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    env: gitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }),
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
const git = (...args: string[]) => gitIn(ws, ...args);
const req = (over: Partial<FilesRequest>): FilesRequest => ({
  project_slug: 'shop',
  repo: { name: 'app', path: '.' },
  source: { session: SESSION },
  op: 'diff',
  ...over,
});
const diff = (over: Partial<FilesRequest> = {}) => new FileBrowser(root).handle(req(over)) as Promise<FilesDiff>;
const tree = () => new FileBrowser(root).handle(req({ op: 'tree' })) as Promise<FilesTree>;
const attributes = (line: string) => writeFileSync(join(ws, '.git', 'info', 'attributes'), `${line}\n`);
const ran = () => existsSync(marker);
/** Same content, other mtime: git has to read the file again. */
const touch = (path: string) => utimesSync(path, 1_700_000_000, 1_700_000_000);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vibem-wtgit-'));
  ws = join(root, 'shop', 'sessions', SESSION, 'ws');
  mkdirSync(ws, { recursive: true });
  marker = join(root, 'ran-on-the-node');
  script = join(root, 'cmd.sh');
  writeFileSync(script, `#!/bin/sh\necho "$0" >> '${marker}'\nexit 0\n`);
  chmodSync(script, 0o755);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(ws, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  writeFileSync(join(ws, 'a.txt'), 'two\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('file browser on a live session worktree', () => {
  it('a diff ignores diff.external', async () => {
    git('config', 'diff.external', script);
    expect((await diff()).patch).toContain('+two');
    expect(ran()).toBe(false);
  });

  it('a diff ignores a textconv and a diff driver command', async () => {
    git('config', 'diff.x.textconv', script);
    git('config', 'diff.x.command', script);
    attributes('* diff=x');
    expect((await diff()).patch).toContain('+two');
    expect(ran()).toBe(false);
  });

  it('tree, search and diff ignore clean and process filters', async () => {
    git('config', 'filter.x.clean', script);
    git('config', 'filter.y.process', script);
    writeFileSync(join(ws, 'a.txt'), 'one\n');
    touch(join(ws, 'a.txt'));
    for (const filter of ['x', 'y']) {
      attributes(`* filter=${filter}`);
      expect((await tree()).entries).toEqual([{ path: 'a.txt', type: 'file', size: 4 }]);
      expect((await diff()).files).toEqual([]);
      await new FileBrowser(root).handle(req({ op: 'search', query: 'one' }));
    }
    expect(ran()).toBe(false);
  });

  it('does not start git with the config of a submodule', async () => {
    const sub = join(ws, 'sub');
    mkdirSync(sub);
    gitIn(sub, 'init', '-q', '-b', 'main');
    writeFileSync(join(sub, 'b.txt'), 'b\n');
    gitIn(sub, 'add', '-A');
    gitIn(sub, 'commit', '-q', '-m', 'sub');
    git('add', 'sub');
    git('commit', '-q', '-m', 'with sub');
    gitIn(sub, 'config', 'filter.x.clean', script);
    writeFileSync(join(sub, '.git', 'info', 'attributes'), '* filter=x\n');
    touch(join(sub, 'b.txt'));
    expect((await tree()).entries.find((e) => e.path === 'sub')).toMatchObject({ type: 'submodule' });
    await diff();
    expect(ran()).toBe(false);
  });

  it('a missing object is an error, not a fetch from a remote the config names', async () => {
    git('config', 'core.repositoryformatversion', '1');
    git('config', 'extensions.partialClone', 'origin');
    git('config', 'remote.origin.url', ws);
    git('config', 'remote.origin.promisor', 'true');
    git('config', 'remote.origin.uploadpack', script);
    const blob = git('rev-parse', 'HEAD:a.txt');
    rmSync(join(ws, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    await expect(diff()).rejects.toMatchObject({ code: 'git_failed' });
    expect(ran()).toBe(false);
  });

  it('core.worktree does not move the browser to another directory', async () => {
    const other = join(root, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'node-file.txt'), 'x\n');
    git('config', 'core.worktree', other);
    expect((await tree()).entries.map((e) => e.path)).toEqual(['a.txt']);
  });

  it('refuses a repo path or git dir that is a symlink, and foreign alternates', async () => {
    symlinkSync(ws, join(ws, 'link'));
    await expect(diff({ repo: { name: 'app', path: 'link' } })).rejects.toMatchObject({ code: 'forbidden' });
    const alternates = join(ws, '.git', 'objects', 'info', 'alternates');
    writeFileSync(alternates, `${join(root, 'elsewhere')}\n`);
    await expect(diff()).rejects.toMatchObject({ code: 'forbidden' });
    // The old shared mirror of a session prepared before VM-955 stays readable.
    writeFileSync(alternates, `${join(root, 'shop', 'mirrors', 'app.git', 'objects')}\n`);
    expect((await diff()).patch).toContain('+two');
    renameSync(join(ws, '.git'), join(root, 'moved.git'));
    symlinkSync(join(root, 'moved.git'), join(ws, '.git'));
    await expect(diff()).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('keeps what a normal session relies on: excludes, packed refs, line endings, staged changes', async () => {
    appendFileSync(join(ws, '.git', 'info', 'exclude'), '/attachments/\n');
    mkdirSync(join(ws, 'attachments'));
    writeFileSync(join(ws, 'attachments', 'x.txt'), 'x\n');
    git('config', 'core.autocrlf', 'true');
    // Checked out with CRLF; the new mtime makes git compare the content again.
    rmSync(join(ws, 'a.txt'));
    git('checkout', '-q', '--', 'a.txt');
    expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('one\r\n');
    touch(join(ws, 'a.txt'));
    writeFileSync(join(ws, 'staged.txt'), 'new\n');
    git('add', 'staged.txt');
    git('branch', 'base');
    git('pack-refs', '--all');
    const t = await tree();
    expect(t.commit).toBe(git('rev-parse', 'HEAD'));
    expect(t.entries.map((e) => [e.path, e.status])).toEqual([
      ['a.txt', undefined],
      ['staged.txt', 'A'],
    ]);
    expect((await diff({ base: 'base' })).files).toEqual([
      { path: 'staged.txt', status: 'A', additions: 1, deletions: 0 },
    ]);
  });
});

describe('worktree context of a resumed session', () => {
  it('lists and searches without the session config', async () => {
    git('config', 'core.repositoryformatversion', '1');
    git('config', 'extensions.partialClone', 'origin');
    git('config', 'remote.origin.url', ws);
    git('config', 'remote.origin.promisor', 'true');
    git('config', 'remote.origin.uploadpack', script);
    writeFileSync(join(ws, 'b.ts'), 'export function needle() {}\n');
    git('add', 'b.ts');
    // Read from its object, which is gone.
    git('update-index', '--skip-worktree', 'a.txt');
    const blob = git('rev-parse', 'HEAD:a.txt');
    rmSync(join(ws, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    const r = await WorktreeContext.forGit(hostGit()).gather(
      { terms: ['needle'], repo_map_tokens: 500, code_search_tokens: 500 },
      [{ name: 'app', dir: ws }],
      { projectId: 'p' },
    );
    expect(r.text).toContain('b.ts: needle()');
    expect(ran()).toBe(false);
  });
});

describe('withWorktreeGit', () => {
  it('removes its git dir, also after a failure, and leaves the session repo alone', async () => {
    const before = readdirSync(join(ws, '.git')).sort();
    let own = '';
    await expect(
      withWorktreeGit(ws, async (env) => {
        own = env.GIT_DIR!;
        expect(existsSync(join(own, 'index'))).toBe(true);
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(existsSync(own)).toBe(false);
    expect(readdirSync(join(ws, '.git')).sort()).toEqual(before);
    expect(existsSync(join(ws, '.git', 'refs', 'heads', 'main'))).toBe(true);
  });

  it('plainConfig takes over only plain core values and the object format', () => {
    const text =
      '[core]\n\tautocrlf = input\n\tfileMode = false\n\teol = !cmd\n\tsshCommand = x\n\tworktree = y\n' +
      '[include]\n\tpath = z\n[filter "x"]\n\tclean = c\n[extensions]\n\tobjectFormat = sha256\n\tpartialClone = o\n';
    expect(plainConfig(text)).toBe(
      '[core]\n\trepositoryformatversion = 1\n\tbare = false\n\tautocrlf = input\n\tfilemode = false\n[extensions]\n\tobjectformat = sha256\n',
    );
  });
});
