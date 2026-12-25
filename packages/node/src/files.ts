/**
 * Read-only file browser of a node (SPEC §14.1, task 167): tree, read, search and diff of a project repo at a ref
 * (the node's browse copy `<root>/<slug>/browse/<repo>.git`, refreshed after each push from this node; VM-955) or of a
 * live session worktree
 * (`<root>/<slug>/sessions/<id>/ws[/<path>]`, uncommitted and untracked files included).
 *
 * Git runs with hooks and fsmonitor off and `safe.directory=*` (session repos may belong to the session owner), in a
 * live worktree through a git dir of the node's own (worktree-git.ts, VM-2255): the session's git config is not used.
 * Worktree reads resolve symlinks and refuse anything outside the repo, so a run cannot point the browser at node
 * files. Content above {@link FILES_READ_MAX_BYTES} is not sent (`too_large` + a download hint); a `download` read
 * (VM-692, `GET /files/raw`) sends any file up to {@link FILES_DOWNLOAD_MAX_BYTES} as base64.
 */
import { execFile } from 'node:child_process';
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import type { FilesDiff, FilesRead, FilesRequest, FilesSearch, FilesTree } from '@vibem/shared';
import { gitEnv } from './git-env.js';
import { WorktreeGitError, withWorktreeGit } from './worktree-git.js';
import {
  FILES_DIFF_MAX_FILES,
  FILES_DOWNLOAD_MAX_BYTES,
  FILES_PATCH_MAX_BYTES,
  FILES_READ_MAX_BYTES,
  FILES_SEARCH_MAX,
  FILES_TREE_MAX,
} from '@vibem/shared/node';

const GIT_BASE = ['-c', 'safe.directory=*', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
/** Every diff: only git's own output, never a helper program; submodules by their commit, without looking inside. */
/** Names as they are, not `"b/\320\264…"` (VM-2810); only quotes, backslashes and control characters stay escaped. */
const RAW_NAMES = ['-c', 'core.quotePath=false'];
const DIFF = [...RAW_NAMES, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=dirty'];
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Runs git and returns stdout as bytes; `okCodes` are exit codes that are not errors (git grep: 1 = no match). A git
 * without an exit code (killed, or never started) is a {@link GitInterrupted}: what it printed is no answer (VM-2484).
 */
export type GitBytes = (
  args: readonly string[],
  cwd: string,
  okCodes?: readonly number[],
  env?: Readonly<Record<string, string>>,
) => Promise<Buffer>;

export const hostGitBytes: GitBytes = (args, cwd, okCodes = [0], env = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      [...GIT_BASE, ...args],
      {
        cwd,
        encoding: 'buffer',
        maxBuffer: GIT_MAX_BUFFER,
        timeout: 60_000,
        // Never an inherited GIT_DIR/GIT_WORK_TREE: git reads the repo in `cwd` (VM-1103).
        env: gitEnv({ GIT_TERMINAL_PROMPT: '0', ...env }),
      },
      (err, stdout, stderr) => {
        const code = (err as { code?: unknown } | null)?.code;
        // Over GIT_MAX_BUFFER the output is cut; the callers cap far below that and say `truncated`.
        if (!err || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') resolve(stdout);
        else if (typeof code !== 'number') reject(new GitInterrupted(interruption(err)));
        else if (!okCodes.includes(code)) {
          reject(
            new FilesError(
              'git_failed',
              String(stderr || err.message)
                .trim()
                .split('\n')[0] ?? 'git failed',
            ),
          );
        } else resolve(stdout);
      },
    );
  });

export class FilesError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid' | 'git_failed' | 'forbidden',
    message: string,
  ) {
    super(message);
  }
}

/** Git was killed or did not start: it answered nothing, neither yes nor no. */
export class GitInterrupted extends FilesError {
  constructor(message: string) {
    super('git_failed', message);
  }
}

function interruption(err: { message: string; killed?: boolean; signal?: string | null }): string {
  if (err.killed) return 'git took too long on the node and was stopped; try again';
  if (err.signal) return `git was killed on the node (${err.signal}), which may be short of memory; try again`;
  return `git could not start on the node: ${err.message}`;
}

/** For a git whose failure is an answer (an unknown ref): `value` instead, but an interrupted git stays an error. */
const ifRefused =
  <T>(value: T) =>
  (err: unknown): T => {
    if (err instanceof GitInterrupted) throw err;
    return value;
  };

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.html': 'text/html',
  '.css': 'text/css',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.py': 'text/x-python',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
};
/** Binary formats the UI has a viewer for: sent as base64. */
const VIEWABLE_BINARY = /^(image\/(png|jpeg|gif|webp)|application\/pdf)$/;

/** MIME type and whether the bytes are text (no NUL in the first 8 KiB and valid UTF-8). */
export function sniff(path: string, bytes: Buffer): { mime: string; text: boolean } {
  const head = bytes.subarray(0, 8192);
  const byExt = MIME[extname(path).toLowerCase()];
  let text = !head.includes(0);
  if (text) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      text = false;
    }
  }
  if (byExt) return { mime: byExt, text: text && !VIEWABLE_BINARY.test(byExt) };
  return { mime: text ? 'text/plain' : 'application/octet-stream', text };
}

/** MIME type from the first bytes of a large file (a cut multi-byte UTF-8 character at the end is tolerated). */
function sniffHead(path: string, head: Buffer): string {
  const byExt = MIME[extname(path).toLowerCase()];
  if (byExt) return byExt;
  if (head.includes(0)) return 'application/octet-stream';
  return sniff(path, head.subarray(0, Math.max(0, head.length - 3))).mime;
}

function nulSplit(buf: Buffer): string[] {
  return buf.toString('utf8').split('\0').filter(Boolean);
}

interface Located {
  /** Directory git runs in (bare browse copy or worktree). */
  dir: string;
  /** Commit to read (ref mode) — null for a live worktree. */
  commit: string | null;
  /** Live worktree: the session's base commit of this repo (from the node's session state), if known. */
  sessionBase: string | null;
  /** Live worktree: the env of its git calls ({@link withWorktreeGit}). */
  env?: Readonly<Record<string, string>>;
}

export class FileBrowser {
  constructor(
    private readonly root: string,
    private readonly git: GitBytes = hostGitBytes,
  ) {}

  async handle(req: FilesRequest): Promise<FilesTree | FilesRead | FilesSearch | FilesDiff> {
    const at = await this.locate(req);
    if (at.commit) return this.answer(at, req);
    const legacyObjects = join(this.root, req.project_slug, 'mirrors', `${req.repo.name}.git`, 'objects');
    try {
      return await withWorktreeGit(at.dir, (env) => this.answer({ ...at, env }, req), { legacyObjects });
    } catch (err) {
      if (err instanceof WorktreeGitError) throw new FilesError('forbidden', err.message);
      throw err;
    }
  }

  private run(at: Located, args: readonly string[], okCodes?: readonly number[]): Promise<Buffer> {
    return this.git(args, at.dir, okCodes, at.env);
  }

  private async answer(at: Located, req: FilesRequest): Promise<FilesTree | FilesRead | FilesSearch | FilesDiff> {
    switch (req.op) {
      case 'tree':
        return this.tree(at, req.path ?? '');
      case 'read':
        if (!req.path) throw new FilesError('invalid', 'read needs a path');
        return req.download ? this.download(at, req.path) : this.read(at, req.path);
      case 'search':
        if (!req.query) throw new FilesError('invalid', 'search needs a query');
        return this.search(at, req.query, req.path ?? '');
      case 'diff':
        return this.diff(at, req.base ?? null);
    }
  }

  private async locate(req: FilesRequest): Promise<Located> {
    const { project_slug: slug, repo } = req;
    if (!SAFE_NAME.test(slug) || !SAFE_NAME.test(repo.name))
      throw new FilesError('invalid', 'invalid project or repo name');
    const project = join(this.root, slug);
    if ('ref' in req.source) {
      const refName = req.source.ref;
      const dir = join(project, 'browse', `${repo.name}.git`);
      if (!(await stat(dir).catch(() => null))?.isDirectory()) {
        throw new FilesError(
          'not_found',
          `this node has no copy of ${repo.name} yet (it appears after the first push of a run here)`,
        );
      }
      const commit = await this.resolveCopyRef(dir, refName);
      if (!commit) throw new FilesError('not_found', `unknown ref ${refName}`);
      return { dir, commit, sessionBase: null };
    }
    const session = req.source.session;
    if (!SAFE_NAME.test(session)) throw new FilesError('invalid', 'invalid session id');
    const sessionDir = join(project, 'sessions', session);
    const state = await readFile(join(sessionDir, 'state.json'), 'utf8')
      .then((s) => JSON.parse(s) as { repos?: { name: string; base: string; path?: string }[] })
      .catch(() => null);
    const kept = state?.repos?.find((r) => r.name === repo.name);
    // Where the session cloned it, also after the repo's folder changed in the project (VM-2474).
    const path = kept?.path ?? repo.path;
    const rel = path.split('/').filter((x) => x && x !== '.');
    if (rel.includes('..')) throw new FilesError('invalid', 'invalid repo path');
    const dir = join(sessionDir, 'ws', ...rel);
    if (!(await stat(join(dir, '.git')).catch(() => null))) {
      throw new FilesError('not_found', 'the session worktree is gone (the run ended and its workspace was released)');
    }
    // The run owns everything below ws: a repo path it turned into a symlink would lead elsewhere on the node.
    if ((await realpath(dir)) !== join(await realpath(join(sessionDir, 'ws')), ...rel)) {
      throw new FilesError('forbidden', `${path} points outside the session workspace`);
    }
    return { dir, commit: null, sessionBase: kept?.base ?? null };
  }

  /**
   * Resolves a branch/tag/sha in a node's browse copy. It tracks the remote's branches as `refs/remotes/origin/<b>`
   * (workspace.ts syncBrowseCopy). So a plain branch name is tried as the
   * remote branch first, then as a local head, then as given (sha, tag, `origin/<b>`).
   */
  private async resolveCopyRef(dir: string, name: string): Promise<string | null> {
    const candidates = name.startsWith('refs/') ? [name] : [`refs/remotes/origin/${name}`, `refs/heads/${name}`, name];
    for (const c of candidates) {
      const out = await this.git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${c}^{commit}`], dir).catch(
        ifRefused(null),
      );
      if (out && out.toString().trim()) return out.toString().trim();
    }
    return null;
  }

  private async tree(at: Located, path: string): Promise<FilesTree> {
    const prefix = path.replace(/\/+$/, '');
    const under = (p: string) => !prefix || p === prefix || p.startsWith(`${prefix}/`);
    if (at.commit) {
      const out = await this.run(at, ['ls-tree', '-r', '-t', '-l', '-z', at.commit]);
      const entries: FilesTree['entries'] = [];
      for (const line of nulSplit(out)) {
        const m = /^(\d+) (\w+) [0-9a-f]+ +(-|\d+)\t(.*)$/s.exec(line);
        if (!m || !under(m[4]!) || m[4] === prefix) continue;
        const [, mode, kind, size, p] = m as unknown as [string, string, string, string, string];
        entries.push({
          path: p,
          type: kind === 'tree' ? 'dir' : kind === 'commit' ? 'submodule' : mode === '120000' ? 'link' : 'file',
          size: size === '-' ? null : Number(size),
        });
      }
      return { commit: at.commit, ...cap(entries, FILES_TREE_MAX) };
    }
    const head = (await this.run(at, ['rev-parse', 'HEAD']).catch(ifRefused(Buffer.from('')))).toString().trim();
    const tracked = nulSplit(await this.run(at, ['ls-files', '-z']));
    const untracked = nulSplit(await this.run(at, ['ls-files', '-z', '--others', '--exclude-standard']));
    const status = new Map<string, 'A' | 'M' | 'D' | 'R' | '?'>();
    const porcelain = nulSplit(
      await this.run(at, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty']),
    );
    for (let i = 0; i < porcelain.length; i++) {
      const rec = porcelain[i]!;
      const xy = rec.slice(0, 2);
      const p = rec.slice(3);
      if (xy[0] === 'R' || xy[0] === 'C') i++; // the source path follows
      const s = xy === '??' ? '?' : xy.includes('D') ? 'D' : xy.includes('A') ? 'A' : xy.includes('R') ? 'R' : 'M';
      status.set(p, s);
    }
    const files = [...new Set([...tracked, ...untracked])].filter(under).sort();
    const dirs = new Set<string>();
    for (const f of files) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    }
    const entries: FilesTree['entries'] = [];
    for (const d of [...dirs].sort()) if (under(d) && d !== prefix) entries.push({ path: d, type: 'dir', size: null });
    for (const f of files.slice(0, FILES_TREE_MAX)) {
      const st = await lstat(join(at.dir, f)).catch(() => null);
      const s = status.get(f);
      entries.push({
        path: f,
        type: st?.isSymbolicLink() ? 'link' : st?.isDirectory() ? 'submodule' : 'file',
        size: st?.isFile() ? st.size : null,
        ...(s ? { status: s } : {}),
      });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { commit: head, ...cap(entries, FILES_TREE_MAX) };
  }

  /** The file's bytes for `GET /files/raw` (VM-692): base64 whatever the kind; above the download limit no content. */
  private async download(at: Located, path: string): Promise<FilesRead> {
    const { size, load } = await this.locateFile(at, path);
    if (size > FILES_DOWNLOAD_MAX_BYTES) {
      const mime = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
      return { path, size, mime, encoding: null, content: null, too_large: true, hint: tooLargeHint(size) };
    }
    const bytes = await load();
    return {
      path,
      size,
      mime: sniff(path, bytes).mime,
      encoding: 'base64',
      content: bytes.toString('base64'),
      too_large: false,
      hint: null,
    };
  }

  private async read(at: Located, path: string): Promise<FilesRead> {
    const { size, load, head } = await this.locateFile(at, path);
    if (size > FILES_READ_MAX_BYTES) {
      const first = await head().catch(() => null);
      return {
        path,
        size,
        mime: first ? sniffHead(path, first) : (MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'),
        encoding: null,
        content: null,
        too_large: true,
        hint: tooLargeHint(size),
      };
    }
    const bytes = await load();
    const { mime, text } = sniff(path, bytes);
    if (text)
      return { path, size, mime, encoding: 'utf8', content: bytes.toString('utf8'), too_large: false, hint: null };
    if (VIEWABLE_BINARY.test(mime)) {
      return { path, size, mime, encoding: 'base64', content: bytes.toString('base64'), too_large: false, hint: null };
    }
    return {
      path,
      size,
      mime,
      encoding: null,
      content: null,
      too_large: false,
      hint: `Binary file (${formatBytes(size)}): use Download to open it.`,
    };
  }

  /** Size and loaders of a file at a commit or in the worktree (symlinks out of the repo refused). */
  private async locateFile(
    at: Located,
    path: string,
  ): Promise<{ size: number; load: () => Promise<Buffer>; head: () => Promise<Buffer | null> }> {
    let size: number;
    let load: () => Promise<Buffer>;
    /** First bytes for MIME sniffing of files too large to load (worktree only; blobs fall back to the extension). */
    let head: () => Promise<Buffer | null> = async () => null;
    if (at.commit) {
      const spec = `${at.commit}:${path}`;
      const type = (await this.run(at, ['cat-file', '-t', spec]).catch(ifRefused(Buffer.from('')))).toString().trim();
      if (type !== 'blob') throw new FilesError('not_found', `no file ${path}`);
      size = Number((await this.run(at, ['cat-file', '-s', spec])).toString().trim());
      load = () => this.run(at, ['cat-file', 'blob', spec]);
    } else {
      const base = await realpath(at.dir);
      const real = await realpath(join(at.dir, path)).catch(() => null);
      if (!real) throw new FilesError('not_found', `no file ${path}`);
      if (real !== base && !real.startsWith(base + sep)) {
        throw new FilesError('forbidden', `${path} points outside the repo`);
      }
      const st = await stat(real);
      if (!st.isFile()) throw new FilesError('not_found', `${path} is not a file`);
      size = st.size;
      load = () => readFile(real);
      head = async () => {
        const fh = await open(real, 'r');
        try {
          const buf = Buffer.alloc(8192);
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          return buf.subarray(0, bytesRead);
        } finally {
          await fh.close();
        }
      };
    }
    return { size, load, head };
  }

  private async search(at: Located, query: string, path: string): Promise<FilesSearch> {
    const tree = await this.tree(at, path);
    const q = query.toLowerCase();
    const names = tree.entries
      .filter((e) => e.type === 'file' && e.path.toLowerCase().split('/').pop()!.includes(q))
      .map((e) => e.path);
    // -z: names as they are, also with quotes, tabs, colons or line breaks.
    const args = ['grep', '-n', '-z', '-I', '-i', '-F', '--no-color', '--full-name', '-e', query];
    if (at.commit) args.push(at.commit);
    else args.push('--untracked');
    args.push('--');
    if (path) args.push(path);
    const out = (await this.run(at, args, [0, 1])).toString('utf8');
    const matches: FilesSearch['matches'] = [];
    const lead = at.commit ? `${at.commit}:` : '';
    let truncated = names.length > FILES_SEARCH_MAX;
    // `<path> NUL <line> NUL <text> LF`; a colon after the line number is read as well.
    const hit = /([^\0]+)\0(\d+)[\0:]([^\n]*)\n/y;
    let read = 0;
    for (let m = hit.exec(out); m; m = hit.exec(out)) {
      read = hit.lastIndex;
      if (matches.length >= FILES_SEARCH_MAX) {
        truncated = true;
        break;
      }
      const text = m[3]!.trim();
      const file = lead && m[1]!.startsWith(lead) ? m[1]!.slice(lead.length) : m[1]!;
      matches.push({ path: file, line: Number(m[2]), text: text.length > 300 ? `${text.slice(0, 300)}…` : text });
    }
    if (read < out.length) truncated = true; // the output was cut
    return { names: names.slice(0, FILES_SEARCH_MAX), matches, truncated };
  }

  private async diff(at: Located, baseRef: string | null): Promise<FilesDiff> {
    let base: string;
    let range: string[];
    let head: string;
    if (at.commit) {
      const ref = baseRef ?? 'HEAD';
      const baseCommit = await this.resolveCopyRef(at.dir, ref);
      if (!baseCommit) throw new FilesError('not_found', `unknown base ${ref}`);
      const b = await this.run(at, ['merge-base', '--end-of-options', baseCommit, at.commit]).catch((err: unknown) => {
        if (err instanceof GitInterrupted) throw err;
        throw new FilesError('not_found', `no common history between ${ref} and the browsed ref`);
      });
      base = b.toString().trim();
      head = at.commit;
      range = [base, at.commit];
    } else {
      const resolved = baseRef
        ? await this.run(at, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]).catch(
            ifRefused(null),
          )
        : null;
      base =
        resolved?.toString().trim() ?? at.sessionBase ?? (await this.run(at, ['rev-parse', 'HEAD'])).toString().trim();
      head = 'worktree';
      range = [base];
    }
    const names = nulSplit(await this.run(at, [...DIFF, '--name-status', '-z', ...range, '--']));
    const numstat = nulSplit(await this.run(at, [...DIFF, '--numstat', '-z', ...range, '--']));
    const counts = new Map<string, [number | null, number | null]>();
    for (const rec of numstat) {
      const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec);
      if (m) counts.set(m[3]!, [m[1] === '-' ? null : Number(m[1]), m[2] === '-' ? null : Number(m[2])]);
    }
    const files: FilesDiff['files'] = [];
    for (let i = 0; i + 1 < names.length; i += 2) {
      const s = names[i]!.charAt(0);
      const p = names[i + 1]!;
      const [additions, deletions] = counts.get(p) ?? [null, null];
      files.push({ path: p, status: s === 'A' || s === 'D' ? s : 'M', additions, deletions });
    }
    if (!at.commit) {
      for (const p of nulSplit(await this.run(at, ['ls-files', '-z', '--others', '--exclude-standard']))) {
        files.push({ path: p, status: '?', additions: null, deletions: null });
      }
    }
    let patch = (await this.run(at, [...DIFF, '--no-color', ...range, '--'])).toString('utf8');
    let truncated = files.length > FILES_DIFF_MAX_FILES;
    if (Buffer.byteLength(patch) > FILES_PATCH_MAX_BYTES) {
      patch = Buffer.from(patch).subarray(0, FILES_PATCH_MAX_BYTES).toString('utf8');
      truncated = true;
    }
    return { base, head, files: files.slice(0, FILES_DIFF_MAX_FILES), patch, truncated };
  }
}

function cap<T>(entries: T[], max: number): { entries: T[]; truncated: boolean } {
  return { entries: entries.slice(0, max), truncated: entries.length > max };
}

/** What a file the viewer does not show offers (VM-692): the Download button up to the download limit. */
function tooLargeHint(size: number): string {
  const shown = `${formatBytes(size)} is more than the ${formatBytes(FILES_READ_MAX_BYTES)} the viewer shows`;
  return size > FILES_DOWNLOAD_MAX_BYTES
    ? `${shown} and more than the ${formatBytes(FILES_DOWNLOAD_MAX_BYTES)} a download carries: clone the repo to get it.`
    : `${shown}: use Download to get it.`;
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
}
