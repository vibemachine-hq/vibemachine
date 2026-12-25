/**
 * `@vibem/shared/import-folder`: the folder import of `vibem project import-folder` (task 330, SPEC §17.34) and of an
 * uploaded archive on the master (`POST /projects/import-folder`, VM-2833), an entry of its own because it runs git
 * (the web never loads it). It turns a plain folder into a workshop's first commit without
 * touching the folder. git runs with its own temporary `--git-dir` and the folder as `--work-tree`, so the folder's
 * `.gitignore` applies, its own `.git` (if any) is never read or written, and nothing is copied twice. Files over the
 * size cap and secret-looking files (keystores, private keys, `.env`) are skipped with a reason; the plan is printed
 * on `--dry-run`. The commit goes to a fresh `vibem/import-…` branch with an owner push token and the master merges it
 * into the protected `merge_to`; the master pushes to the workspace it is just creating instead.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { DEFAULT_GIT_IDENTITY, gitIdentityEnv } from './git-identity.js';

export interface PlannedFile {
  path: string;
  size: number;
}
export interface SkippedFile {
  path: string;
  reason: string;
}
/** How git runs: the master passes a bare environment (no host config) and a time limit, the CLI the user's own. */
export interface ImportGit {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}
export interface PlanOptions {
  maxFileMb: number;
  git?: ImportGit;
  /** Parent of the temporary git dir (default the OS temp dir). */
  tmpDir?: string;
  /** Also list what `.gitignore` leaves out (whole folders as one `dir/` entry). */
  listIgnored?: boolean;
}
export interface ImportPlan {
  /** The folder (absolute). */
  source: string;
  /** Temporary git dir (removed by {@link disposePlan}). */
  gitDir: string;
  included: PlannedFile[];
  skipped: SkippedFile[];
  bytes: number;
  git?: ImportGit;
}

/** File names that usually hold credentials: never imported (the owner copies them by hand if needed). */
const SECRET_NAMES: readonly RegExp[] = [
  /\.(keystore|jks|p12|pfx|pem|key|kdbx|ppk|asc|gpg)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /(^|\/)\.env$/,
  /(^|\/)\.env\.(?!example$|sample$|template$|dist$)[\w.-]+$/,
  /(^|[/_.-])(credentials|secrets?|service-account)[\w.-]*\.json$/i,
  /(^|\/)\.(netrc|npmrc|pypirc)$/,
];

export function secretLooking(path: string): boolean {
  return SECRET_NAMES.some((r) => r.test(path));
}

function git(
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; git?: ImportGit } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      'git',
      args as string[],
      {
        cwd: opts.cwd,
        env: { ...(opts.git?.env ?? process.env), GIT_TERMINAL_PROMPT: '0', ...opts.env },
        ...(opts.git?.timeoutMs ? { timeout: opts.git.timeoutMs } : {}),
        maxBuffer: 256 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              `git ${args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? ''}: ${String(stderr).trim() || err.message}`,
            ),
          );
        else resolve(String(stdout));
      },
    );
    // git may exit before it read the input: its exit code reports that.
    child.stdin?.on('error', () => undefined);
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** Lists what an import of `source` would commit (git's view: `.gitignore` applies) and what it skips, and why. */
export async function planImport(source: string, opts: PlanOptions): Promise<ImportPlan> {
  const st = await lstat(source).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`${source} is not a folder`);
  const gitDir = await mkdtemp(join(opts.tmpDir ?? tmpdir(), 'vibem-import-'));
  const g = (args: string[]) =>
    git(['--git-dir', gitDir, '--work-tree', source, ...args], { cwd: source, git: opts.git });
  try {
    await git(['init', '--quiet', '--bare', gitDir], { git: opts.git });
    // A bare repo has no work tree by default; the explicit --work-tree above provides it.
    await git(['--git-dir', gitDir, 'config', 'core.bare', 'false'], { git: opts.git });
    const out = await g(['ls-files', '--others', '--exclude-standard', '-z']);
    const entries = out.split('\0').filter(Boolean);
    const included: PlannedFile[] = [];
    const skipped: SkippedFile[] = [];
    const cap = opts.maxFileMb * 1024 * 1024;
    for (const path of entries) {
      if (path.endsWith('/')) {
        // git does not descend into a nested repository and reports it as one `dir/` entry: not imported.
        skipped.push({ path, reason: 'nested git repository' });
        continue;
      }
      const s = await lstat(join(source, path)).catch(() => null);
      if (!s) continue;
      if (s.isSymbolicLink()) {
        skipped.push({ path, reason: 'symlink' });
      } else if (!s.isFile()) {
        skipped.push({ path, reason: 'not a regular file' });
      } else if (secretLooking(path)) {
        skipped.push({ path, reason: 'looks like a secret' });
      } else if (s.size > cap) {
        skipped.push({ path, reason: `larger than ${opts.maxFileMb} MB (${(s.size / 1048576).toFixed(1)} MB)` });
      } else {
        included.push({ path, size: s.size });
      }
    }
    if (opts.listIgnored) {
      const ignored = await g(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
      for (const path of ignored.split('\0').filter(Boolean)) skipped.push({ path, reason: 'ignored by .gitignore' });
    }
    const bytes = included.reduce((n, f) => n + f.size, 0);
    return { source, gitDir, included, skipped, bytes, ...(opts.git ? { git: opts.git } : {}) };
  } catch (err) {
    await rm(gitDir, { recursive: true, force: true });
    throw err;
  }
}

export async function disposePlan(plan: ImportPlan): Promise<void> {
  await rm(plan.gitDir, { recursive: true, force: true });
}

export interface PushTarget {
  remote: string;
  username: string;
  token: string;
  /** The branch the workspace already has (its seeded commit is the parent). */
  base: string;
  /** Where to push. */
  branch: string;
  /** Author and committer (VM-1337: the project's `git.identity` from the push token); default {@link DEFAULT_GIT_IDENTITY}. */
  identity?: { name: string; email: string };
}

/**
 * Commits the planned files on top of the remote's `base` (its seeded files stay unless the folder replaces them) and
 * pushes the commit to `branch`. The token goes in an HTTP header (`http.extraHeader` via env), never in a URL.
 */
export async function commitAndPush(plan: ImportPlan, target: PushTarget, message: string): Promise<string> {
  const auth = Buffer.from(`${target.username}:${target.token}`).toString('base64');
  const env = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}`,
    // The project's commit identity from the push token (VM-1337); an older master sends none.
    ...gitIdentityEnv(target.identity ?? DEFAULT_GIT_IDENTITY),
    // File names are names, not patterns: a file called `*` must not add the files the plan left out.
    GIT_LITERAL_PATHSPECS: '1',
  };
  const base = ['--git-dir', plan.gitDir, '--work-tree', plan.source];
  const g = (args: string[], input?: string) =>
    git([...base, ...args], { cwd: plan.source, env, git: plan.git, ...(input !== undefined ? { input } : {}) });
  let parent: string | null;
  try {
    await g(['fetch', '--quiet', '--no-tags', target.remote, `+refs/heads/${target.base}:refs/remotes/origin/base`]);
    parent = (await g(['rev-parse', 'refs/remotes/origin/base'])).trim();
    await g(['read-tree', parent]);
  } catch {
    parent = null; // an empty repo: the import is the first commit
  }
  // `-f`: the plan already applied .gitignore; adding by explicit path must not trip over it again.
  await g(['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], plan.included.map((f) => f.path).join('\0'));
  const tree = (await g(['write-tree'])).trim();
  const commit = (await g(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message])).trim();
  await g(['push', '--quiet', target.remote, `${commit}:refs/heads/${target.branch}`]);
  return commit;
}

/** Hints about tools and devices from the files (recorded in the workshop's memory). */
export function hintsOf(files: readonly PlannedFile[]): string[] {
  const has = (re: RegExp) => files.some((f) => re.test(f.path));
  const hints: string[] = [];
  if (has(/\.apk$/i) || has(/(^|\/)adb[\w-]*\.(sh|bat|txt)$/i)) hints.push('Android device work (APKs; adb)');
  if (has(/\.ino$/i) || has(/(^|\/)platformio\.ini$/)) hints.push('Microcontroller firmware (Arduino / PlatformIO)');
  if (has(/(^|\/)Dockerfile$|(^|\/)(docker-)?compose\.ya?ml$/)) hints.push('Docker');
  if (has(/(^|\/)package\.json$/)) hints.push('Node.js');
  if (has(/(^|\/)(requirements\.txt|pyproject\.toml|setup\.py)$/) || has(/\.py$/)) hints.push('Python');
  if (has(/\.(sh|bash)$/)) hints.push('Shell scripts');
  if (has(/\.(ps1|bat|cmd)$/i)) hints.push('Windows scripts');
  if (has(/(^|\/)\.taskmaster\//)) hints.push('A Task Master backlog (.taskmaster/)');
  return hints;
}

/** Markdown memory summary: the README's start, the top-level layout, what was skipped, hints. */
export async function summaryOf(plan: ImportPlan, name = basename(plan.source)): Promise<string> {
  const readme = plan.included.find((f) => /^readme(\.md|\.txt)?$/i.test(f.path));
  const notes = plan.included.filter((f) => /^(notes?|todo|howto)[\w.-]*\.(md|txt)$/i.test(f.path)).slice(0, 3);
  const top = new Map<string, { files: number; bytes: number }>();
  for (const f of plan.included) {
    const key = f.path.includes('/') ? `${f.path.split('/')[0]}/` : f.path;
    const t = top.get(key) ?? { files: 0, bytes: 0 };
    t.files++;
    t.bytes += f.size;
    top.set(key, t);
  }
  const exts = new Map<string, number>();
  for (const f of plan.included) {
    const e = extname(f.path).toLowerCase() || '(none)';
    exts.set(e, (exts.get(e) ?? 0) + 1);
  }
  const lines = [
    `Imported from the folder \`${name}\`: ${plan.included.length} files, ${(plan.bytes / 1048576).toFixed(1)} MB` +
      (plan.skipped.length ? `; ${plan.skipped.length} skipped.` : '.'),
    '',
  ];
  for (const f of [readme, ...notes].filter((x): x is PlannedFile => !!x)) {
    const text = (await readFile(join(plan.source, f.path), 'utf8').catch(() => '')).split('\n').slice(0, 30);
    lines.push(`## ${f.path} (start)`, '', ...text.map((l) => l.slice(0, 200)), '');
  }
  lines.push('## Layout', '');
  for (const [k, v] of [...top.entries()].sort((a, b) => b[1].files - a[1].files).slice(0, 25)) {
    lines.push(`- \`${k}\` — ${v.files} file${v.files === 1 ? '' : 's'}, ${(v.bytes / 1024).toFixed(0)} KB`);
  }
  lines.push(
    '',
    `File types: ${[...exts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([e, n]) => `${e} ${n}`)
      .join(', ')}`,
  );
  const hints = hintsOf(plan.included);
  if (hints.length) lines.push('', '## Hints', '', ...hints.map((h) => `- ${h}`));
  if (plan.skipped.length) {
    lines.push('', '## Not imported', '');
    for (const s of plan.skipped.slice(0, 30)) lines.push(`- \`${s.path}\` — ${s.reason}`);
    if (plan.skipped.length > 30) lines.push(`- … and ${plan.skipped.length - 30} more`);
  }
  return lines.join('\n').slice(0, 19_000);
}
