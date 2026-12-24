/**
 * Pre-push scan of public mirror pushes (task VM-869, SPEC §17.33). Before a `mirror_push` sends a branch to a mirror,
 * the commits the mirror does not have yet — `<tip> --not <mirror heads we have>`, the whole history on the first
 * push — are checked:
 *
 * - gitleaks (`gitleaks git --log-opts=<range>`) with the repo's `.gitleaks.toml` at the tip, else its default rules;
 * - a blob-size limit (`mirrors.max_blob_mb`): blobs the range adds that are larger;
 * - denied path patterns (`mirrors.denied_paths`): files the range's commits add or change;
 * - the contents of Git LFS files the push copies along (VM-2973, `gitleaks dir`), up to the blob-size limit. Larger ones
 *   are what LFS is for: no finding, but the summary counts them as not scanned.
 *
 * Every finding has a fingerprint `<commit>:<file>:<rule>[:<line>]` (gitleaks' own for secrets); fingerprints in
 * `mirrors.scan_allow`, the repo's `.gitleaksignore` or the job's one-off allowance are dropped, and an allow entry
 * whose commit is `*` matches that file and rule in any commit. A secret whose source line carries an inline allow
 * marker ({@link SCAN_ALLOW_MARKERS}: `secret-scan: allow`, the gate's own marker, or gitleaks' `gitleaks:allow`;
 * VM-1310) is dropped too. Secrets never leave this module unredacted.
 * Without a gitleaks binary the scan fails closed with a `gitleaks-unavailable` finding.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { PointerFile } from './mirror-lfs.js';
import type { GitExec } from './mirrors.js';

export const RULE_BLOB_SIZE = 'max-blob-size';
export const RULE_DENIED_PATH = 'denied-path';
export const RULE_GITLEAKS_UNAVAILABLE = 'gitleaks-unavailable';

/**
 * Inline markers that allow a known-fake value on their line (VM-1310): the gate's `scripts/secret-scan.mjs` marker and
 * gitleaks' own. Put in a comment on the line that holds the value.
 */
export const SCAN_ALLOW_MARKERS = ['secret-scan: allow', 'gitleaks:allow'] as const;

/** Whether a source line carries an inline allow marker. */
export function hasAllowMarker(line: string): boolean {
  return SCAN_ALLOW_MARKERS.some((m) => line.includes(m));
}

export interface ScanFinding {
  kind: 'secret' | 'size' | 'path' | 'scanner';
  rule: string;
  commit: string;
  file: string;
  line: number | null;
  /** Redacted match (secrets), size (blobs) or the pattern (paths); never the secret. */
  match: string;
  fingerprint: string;
}

export interface MirrorScan {
  status: 'clean' | 'findings';
  /** Commits the mirror lacks (scanned). */
  commits: number;
  /** `<tip>` or `<tip> --not <head>…` as given to git. */
  range: string;
  /** `gitleaks vX.Y.Z`, or `unavailable`. */
  gitleaks: string;
  duration_ms: number;
  findings: ScanFinding[];
  /** Findings dropped by the allowlists or the one-off allowance. */
  allowed: number;
  /** Git LFS files the push copies (VM-2973): scanned ones, and those over the blob-size limit; absent = none. */
  lfs?: { scanned: number; skipped: number };
  at: string;
}

/** Runs gitleaks; null when there is no binary. */
export interface GitleaksRunner {
  version(): Promise<string | null>;
  /** `gitleaks git` over `repoDir` for `logOpts`; resolves with the JSON report (stdout). */
  scan(repoDir: string, logOpts: string, configPath: string | null, signal?: AbortSignal): Promise<string>;
  /** `gitleaks dir` over the files below `dir`; the same report. */
  scanDir(dir: string, configPath: string | null, signal?: AbortSignal): Promise<string>;
}

/** The host's gitleaks: `$VIBEM_GITLEAKS` or `gitleaks` on PATH. */
export function hostGitleaks(bin = process.env.VIBEM_GITLEAKS || 'gitleaks'): GitleaksRunner {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
  const run = (args: string[], signal?: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        bin,
        args,
        { env, timeout: 30 * 60_000, maxBuffer: 64 * 1024 * 1024, ...(signal ? { signal } : {}) },
        (err, stdout, stderr) => {
          // stderr never carries findings (no --verbose); cut it anyway.
          if (err)
            reject(
              Object.assign(
                new Error(
                  String(stderr || err.message)
                    .trim()
                    .slice(0, 1000),
                ),
                { cause: err },
              ),
            );
          else resolve(stdout);
        },
      );
    });
  const report = (configPath: string | null) => [
    '--report-format',
    'json',
    '--report-path',
    '-',
    '--no-banner',
    '--log-level',
    'error',
    '--exit-code',
    '0',
    ...(configPath ? ['--config', configPath] : []),
  ];
  return {
    async version() {
      try {
        const v = (await run(['version'])).trim();
        return v ? `gitleaks ${v.startsWith('v') ? v : `v${v}`}` : null;
      } catch {
        return null;
      }
    },
    scan: (repoDir, logOpts, configPath, signal) =>
      run(['git', repoDir, `--log-opts=${logOpts}`, ...report(configPath)], signal),
    scanDir: (dir, configPath, signal) => run(['dir', dir, ...report(configPath)], signal),
  };
}

/** A secret shown in an inbox item or log: its first 4 characters (long ones only) and its length. */
export function redactSecret(secret: string): string {
  const s = secret.trim();
  if (!s) return '(empty)';
  return s.length >= 16 ? `${s.slice(0, 4)}…(${s.length} chars)` : `…(${s.length} chars)`;
}

/** A glob as a RegExp: `*` within a path segment, `**` across them, `?` one character, `[…]` a class. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end > i + 1) {
        let cls = glob.slice(i + 1, end).replace(/\\/g, '\\\\');
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
        out += `[${cls}]`;
        i = end;
      } else out += '\\[';
    } else out += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** The first pattern a path matches (no `/` in the pattern = the file name anywhere), else null. */
export function deniedPattern(path: string, patterns: readonly string[]): string | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  for (const p of patterns) {
    const anchored = p.replace(/^\//, '');
    const re = globToRegExp(anchored);
    if (anchored.includes('/') ? re.test(path) : re.test(base)) return p;
  }
  return null;
}

/** Whether an allow entry covers a fingerprint (exact, or `*` as the commit). */
export function allowed(fingerprint: string, allow: ReadonlySet<string>): boolean {
  if (allow.has(fingerprint)) return true;
  const i = fingerprint.indexOf(':');
  return i > 0 && allow.has(`*${fingerprint.slice(i)}`);
}

export interface ScanOptions {
  exec: GitExec;
  gitleaks: GitleaksRunner;
  /** The (bare) repo holding the tip and the mirror's heads. */
  repoDir: string;
  tip: string;
  /** Commits the mirror already has (its heads that exist here). */
  exclude: readonly string[];
  maxBlobBytes: number;
  deniedPaths: readonly string[];
  /** `mirrors.scan_allow` plus a one-off allowance. */
  allow: readonly string[];
  /** Git LFS files the push copies along; `fetch` writes the contents of one to a new file. */
  lfs?: { files: readonly PointerFile[]; fetch: (file: PointerFile, dest: string) => Promise<void> };
  now?: () => Date;
  log?: (line: string) => void;
}

const HEX = /^[0-9a-f]{40,64}$/;

/**
 * `git log -z --format=%x01%H` with `--name-only` or `--raw`: each commit with its NUL-separated fields. `-z` keeps every
 * path as it is (VM-2282). A commit without parents or with one has a newline before its first field.
 */
function logFields(out: string): { commit: string; fields: string[] }[] {
  const commits: { commit: string; fields: string[] }[] = [];
  let first = false;
  for (const token of out.split('\0')) {
    // eslint-disable-next-line no-control-regex
    const head = /^\u0001([0-9a-f]{40,64})$/.exec(token);
    if (head) commits.push({ commit: head[1]!, fields: [] });
    else {
      const field = first ? token.replace(/^\n/, '') : token;
      if (field) commits.at(-1)?.fields.push(field);
    }
    first = head !== null;
  }
  return commits;
}

/** A path for a finding: as it is, as a JSON string when it holds control characters (one line, nothing hidden). */
// eslint-disable-next-line no-control-regex
const shownPath = (path: string) => (/[\u0000-\u001f\u007f-\u009f]/.test(path) ? JSON.stringify(path) : path);

/** Blobs looked up with one `git log` call. */
const BLOBS_PER_LOG = 500;

/** The newest commit of the range that touches each blob, and the blob's path there (its id when no path shows). */
async function blobPlaces(
  exec: GitExec,
  repoDir: string,
  revs: readonly string[],
  blobs: readonly string[],
): Promise<Map<string, { commit: string; file: string }>> {
  const places = new Map<string, { commit: string; file: string }>();
  const log = async (oids: readonly string[]) =>
    logFields(
      await exec([
        '-C',
        repoDir,
        'log',
        '-z',
        '-c',
        '--no-renames',
        '--raw',
        '--no-abbrev',
        '--format=%x01%H',
        ...oids.map((oid) => `--find-object=${oid}`),
        ...revs,
      ]),
    );
  for (let i = 0; i < blobs.length; i += BLOBS_PER_LOG) {
    const wanted = new Set(blobs.slice(i, i + BLOBS_PER_LOG));
    for (const { commit, fields } of await log([...wanted])) {
      // `:<modes and ids> <status>`, then the path.
      for (let f = 0; f + 1 < fields.length; f += 2) {
        for (const oid of fields[f]!.split(' ')) {
          if (wanted.delete(oid)) places.set(oid, { commit, file: shownPath(fields[f + 1]!) || oid });
        }
      }
    }
    // Shown without a path: its oldest commit.
    for (const oid of wanted) places.set(oid, { commit: (await log([oid])).at(-1)?.commit ?? '', file: oid });
  }
  return places;
}

/** Scans the commits `tip --not exclude` (see the module comment). */
export async function scanRange(opts: ScanOptions): Promise<MirrorScan> {
  const started = Date.now();
  const now = opts.now ?? (() => new Date());
  const { exec, repoDir, tip } = opts;
  if (!HEX.test(tip)) throw new Error(`invalid tip ${tip}`);
  const exclude = opts.exclude.filter((x) => HEX.test(x));
  const revs = [tip, ...(exclude.length ? ['--not', ...exclude] : [])];
  const range = revs.join(' ');
  const commits = Number((await exec(['-C', repoDir, 'rev-list', '--count', ...revs])).trim()) || 0;
  const findings: ScanFinding[] = [];
  /** Secrets on lines with an inline allow marker (counted as allowed). */
  let marked = 0;
  let gitleaks = 'not run (nothing new)';
  let lfs: MirrorScan['lfs'];

  if (commits > 0) {
    // Denied paths: files added or changed by the new commits (renames count as added).
    if (opts.deniedPaths.length) {
      const out = await exec([
        '-C',
        repoDir,
        'log',
        '-z',
        '-c', // merge commits: the files that differ from every parent
        '--no-renames',
        '--diff-filter=AMT',
        '--name-only',
        '--format=%x01%H',
        ...revs,
      ]);
      const seen = new Set<string>();
      for (const { commit, fields } of logFields(out)) {
        for (const path of fields) {
          const pattern = seen.has(path) ? null : deniedPattern(path, opts.deniedPaths);
          if (!pattern) continue;
          // git log lists the newest commit first: the finding names the latest commit touching the file.
          seen.add(path);
          const file = shownPath(path);
          findings.push({
            kind: 'path',
            rule: RULE_DENIED_PATH,
            commit,
            file,
            line: null,
            match: pattern,
            fingerprint: `${commit}:${file}:${RULE_DENIED_PATH}`,
          });
        }
      }
    }

    // Blob sizes: blobs of the range at or over the limit, found by git's own object filter.
    const omitted = await exec([
      '-C',
      repoDir,
      'rev-list',
      '--objects',
      `--filter=blob:limit=${opts.maxBlobBytes + 1}`,
      '--filter-print-omitted',
      ...revs,
    ]);
    const big = omitted
      .split('\n')
      .filter((l) => l.startsWith('~'))
      .map((l) => l.slice(1).trim())
      .filter((oid) => HEX.test(oid));
    // Every one gets a finding: what is accepted later is exactly what was named.
    const places = await blobPlaces(exec, repoDir, revs, big);
    for (const oid of big) {
      const size = Number((await exec(['-C', repoDir, 'cat-file', '-s', oid])).trim());
      const { commit, file } = places.get(oid) ?? { commit: '', file: oid };
      findings.push({
        kind: 'size',
        rule: RULE_BLOB_SIZE,
        commit,
        file,
        line: null,
        match: `${(size / 1024 / 1024).toFixed(1)} MiB (limit ${Math.round(opts.maxBlobBytes / 1024 / 1024)} MiB)`,
        fingerprint: `${commit}:${file}:${RULE_BLOB_SIZE}`,
      });
    }

    // Secrets: gitleaks over the same range, with the repo's config at the tip when it has one.
    const version = await opts.gitleaks.version();
    if (!version) {
      gitleaks = 'unavailable';
      findings.push({
        kind: 'scanner',
        rule: RULE_GITLEAKS_UNAVAILABLE,
        commit: tip,
        file: '',
        line: null,
        match: 'gitleaks is not installed on the master (or VIBEM_GITLEAKS points nowhere)',
        fingerprint: `${tip}::${RULE_GITLEAKS_UNAVAILABLE}`,
      });
    } else {
      gitleaks = version;
      const tmp = await mkdtemp(join(tmpdir(), 'vibem-scan-'));
      try {
        const config = await exec(['-C', repoDir, 'show', `${tip}:.gitleaks.toml`]).catch(() => null);
        let configPath: string | null = null;
        if (config !== null) {
          configPath = join(tmp, 'gitleaks.toml');
          await writeFile(configPath, config, { mode: 0o600 });
          opts.log?.('gitleaks: using the repo’s .gitleaks.toml');
        }
        const linesOf = sourceLines(exec, repoDir);
        const rows = reportRows(await opts.gitleaks.scan(repoDir, range, configPath));
        rows.push(...(await mergeRows(opts, revs, configPath, linesOf)));
        for (const { finding, line } of rows) {
          // gitleaks reports the line (`Line`); older versions do not, so read it from the commit's blob.
          const source =
            line || (finding.line ? (await linesOf(finding.commit, finding.file))[finding.line - 1] : '') || '';
          if (hasAllowMarker(source)) marked++;
          else findings.push(finding);
        }
        if (opts.lfs?.files.length) {
          const found = await lfsFindings(opts, opts.lfs, revs, configPath, tmp);
          findings.push(...found.findings);
          marked += found.marked;
          lfs = found.lfs;
        }
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    }
  }

  const ignore = await exec(['-C', repoDir, 'show', `${tip}:.gitleaksignore`]).catch(() => '');
  const allow = new Set(
    [...opts.allow, ...ignore.split('\n')].map((l) => l.trim()).filter((l) => l && !l.startsWith('#')),
  );
  const kept = findings.filter((f) => !allowed(f.fingerprint, allow));
  return {
    status: kept.length ? 'findings' : 'clean',
    commits,
    range,
    gitleaks,
    duration_ms: Date.now() - started,
    findings: kept,
    allowed: findings.length - kept.length + marked,
    ...(lfs ? { lfs } : {}),
    at: now().toISOString(),
  };
}

/** LFS contents on the master's disk at a time while they are scanned. */
const LFS_BATCH_BYTES = 256 * 1024 * 1024;
const LFS_BATCH_FILES = 500;

/** Secrets in the contents of Git LFS files, as findings at the commit and path of their pointers. */
async function lfsFindings(
  opts: ScanOptions,
  { files, fetch }: NonNullable<ScanOptions['lfs']>,
  revs: readonly string[],
  configPath: string | null,
  tmp: string,
): Promise<{ findings: ScanFinding[]; marked: number; lfs: NonNullable<MirrorScan['lfs']> }> {
  const small = files.filter((f) => f.size <= opts.maxBlobBytes);
  for (const f of files)
    if (f.size > opts.maxBlobBytes)
      opts.log?.(`not scanned: Git LFS file ${shownPath(f.path)} (${(f.size / 1024 / 1024).toFixed(1)} MiB)`);
  const places = await blobPlaces(
    opts.exec,
    opts.repoDir,
    revs,
    small.map((f) => f.blob),
  );
  const findings: ScanFinding[] = [];
  let marked = 0;
  for (let next = 0; next < small.length;) {
    const dir = await mkdtemp(join(tmp, 'lfs-'));
    /** Each file in a directory of its own, below its path in the repo, which gitleaks' rules look at. */
    const batch: PointerFile[] = [];
    for (let bytes = 0; next < small.length && batch.length < LFS_BATCH_FILES; next++) {
      const file = small[next]!;
      if (batch.length && bytes + file.size > LFS_BATCH_BYTES) break;
      bytes += file.size;
      await fetch(file, await lfsScanPath(join(dir, String(batch.length)), file.path));
      batch.push(file);
    }
    for (const { finding, line } of reportRows(await opts.gitleaks.scanDir(dir, configPath))) {
      const file = batch[Number(relative(dir, finding.file).split(sep)[0])];
      if (!file) throw new Error('gitleaks reported a file it was not given');
      const source =
        line || (finding.line ? (await readFile(finding.file, 'utf8')).split('\n')[finding.line - 1] : '') || '';
      if (hasAllowMarker(source)) {
        marked++;
        continue;
      }
      const at = places.get(file.blob) ?? { commit: '', file: shownPath(file.path) };
      findings.push({
        ...finding,
        ...at,
        fingerprint: `${at.commit}:${at.file}:${finding.rule}:${finding.line ?? 0}`,
      });
    }
    await rm(dir, { recursive: true, force: true });
  }
  return { findings, marked, lfs: { scanned: small.length, skipped: files.length - small.length } };
}

/** Where a file of the repo is put below `root`; a path that would leave it or cannot be made here loses its name. */
async function lfsScanPath(root: string, path: string): Promise<string> {
  await mkdir(root);
  const parts = path.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || Buffer.byteLength(p) > 255) || path.length > 2000)
    return join(root, 'file');
  const at = join(root, ...parts);
  await mkdir(dirname(at), { recursive: true });
  return at;
}

/** gitleaks' JSON report → findings with redacted matches. */
export function parseReport(report: string): ScanFinding[] {
  return reportRows(report).map((r) => r.finding);
}

type LinesOf = (commit: string, file: string) => Promise<string[]>;

/** Merge commits given to one gitleaks call (one argument of a process holds at most 128 KiB). */
const MERGES_PER_SCAN = 500;

/**
 * Secrets the merge commits of the range bring themselves. `git log -p` prints no patch for a merge, so gitleaks reads
 * the merges holding a file that differs from every parent once more, as a diff against each parent (`-m`). That diff
 * also shows what a merge took over from its parents: a finding a parent has in the same file belongs to that parent's
 * history and is dropped. (`--remerge-diff` skips merges of more than two parents and needs git 2.35.)
 */
async function mergeRows(
  opts: ScanOptions,
  revs: readonly string[],
  configPath: string | null,
  linesOf: LinesOf,
): Promise<ReportRow[]> {
  const out = await opts.exec([
    '-C',
    opts.repoDir,
    'log',
    '--merges',
    '-c',
    '--no-renames',
    '--diff-filter=AMT',
    '--name-only',
    '--format=%x01%H %P',
    ...revs,
  ]);
  /** Merge commit → its parents. */
  const merges = new Map<string, string[]>();
  for (const entry of out.split('\x01').slice(1)) {
    const [head = '', ...files] = entry.trim().split('\n');
    const [commit = '', ...parents] = head.split(' ');
    if (files.length) merges.set(commit, parents);
  }
  const rows: ReportRow[] = [];
  const commits = [...merges.keys()];
  for (let i = 0; i < commits.length; i += MERGES_PER_SCAN) {
    const logOpts = `-m --no-walk ${commits.slice(i, i + MERGES_PER_SCAN).join(' ')}`;
    rows.push(...reportRows(await opts.gitleaks.scan(opts.repoDir, logOpts, configPath)));
  }
  /** One row per finding: the diffs against several parents repeat it. */
  const added = new Map<string, ReportRow>();
  for (const row of rows) {
    const { commit, file, line } = row.finding;
    // The whole lines too: gitleaks reports an encoded secret decoded, which no parent's text holds.
    const source = line ? (await linesOf(commit, file)).slice(line - 1, row.endLine ?? line).join('\n') : '';
    let known = false;
    for (const parent of merges.get(commit) ?? []) {
      const text = (await linesOf(parent, file)).join('\n');
      known ||=
        (row.secret !== '' && text.includes(row.secret)) || (source !== '' && `\n${text}\n`.includes(`\n${source}\n`));
    }
    if (!known) added.set(row.finding.fingerprint, row);
  }
  return [...added.values()];
}

/** Reads a file's lines at a commit ([] when it cannot be read); blobs are read once per commit and file. */
function sourceLines(exec: GitExec, repoDir: string): LinesOf {
  const blobs = new Map<string, Promise<string[]>>();
  return (commit, file) => {
    if (!file || !HEX.test(commit)) return Promise.resolve([]);
    const key = `${commit}:${file}`;
    let lines = blobs.get(key);
    if (!lines) {
      lines = exec(['-C', repoDir, 'show', key]).then(
        (t) => t.split('\n'),
        () => [],
      );
      blobs.set(key, lines);
    }
    return lines;
  };
}

interface ReportRow {
  finding: ScanFinding;
  /** The reported source line (`Line`, null when absent). */
  line: string | null;
  endLine: number | null;
  /** Unredacted: never leaves this module. */
  secret: string;
}

/** gitleaks' JSON report → findings with what the scan needs to judge them; internal only. */
function reportRows(report: string): ReportRow[] {
  const text = report.trim();
  if (!text) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new Error('gitleaks wrote no readable JSON report');
  }
  if (!Array.isArray(rows)) throw new Error('gitleaks wrote no readable JSON report');
  return rows.map((r: Record<string, unknown>) => {
    const commit = String(r.Commit ?? '');
    const file = String(r.File ?? '');
    const rule = String(r.RuleID ?? 'secret');
    const line = typeof r.StartLine === 'number' ? r.StartLine : null;
    const finding: ScanFinding = {
      kind: 'secret',
      rule,
      commit,
      file,
      line,
      match: redactSecret(String(r.Secret ?? r.Match ?? '')),
      fingerprint:
        typeof r.Fingerprint === 'string' && r.Fingerprint ? r.Fingerprint : `${commit}:${file}:${rule}:${line ?? 0}`,
    };
    return {
      finding,
      line: typeof r.Line === 'string' ? r.Line : null,
      endLine: typeof r.EndLine === 'number' ? r.EndLine : null,
      secret: typeof r.Secret === 'string' ? r.Secret : '',
    };
  });
}

/** One log/inbox line per finding. */
export function findingLine(f: ScanFinding): string {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '(repo)';
  return `${f.rule} in ${where} @ ${f.commit.slice(0, 12)}: ${f.match}`;
}

/** `scan: clean (N commits, gitleaks vX)` / `scan: 3 findings (…)`. */
export function scanSummary(
  s: Pick<MirrorScan, 'status' | 'commits' | 'gitleaks' | 'findings' | 'duration_ms' | 'lfs'>,
): string {
  const lfs = s.lfs
    ? `, ${s.lfs.scanned} Git LFS file${s.lfs.scanned === 1 ? '' : 's'}${s.lfs.skipped ? ` (${s.lfs.skipped} larger not scanned)` : ''}`
    : '';
  const n = `${s.commits} commit${s.commits === 1 ? '' : 's'}${lfs}, ${s.gitleaks}, ${(s.duration_ms / 1000).toFixed(1)} s`;
  return s.status === 'clean'
    ? `scan: clean (${n})`
    : `scan: ${s.findings.length} finding${s.findings.length === 1 ? '' : 's'} (${n})`;
}
