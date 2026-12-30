/**
 * Periodic dependency vulnerability scan (task VM-1134, SPEC §17.33.1). With `security.vuln_scan` `daily` or `weekly`
 * (global/project, owner-only; default `off`) the master queues one `vuln_scan` job per project repo and period: it
 * fetches the repo's `merge_to` into `<data>/vuln-scan-cache/<repo id>.git`, copies the lockfiles of its tip into a
 * temp dir and runs `trivy fs --scanners vuln` over them (vulnerability DB in `<data>/trivy-cache`, about 1.8 GB after
 * the first download). Findings at or above `security.vuln_severity` are reported as one notice per scan
 * (`security.vuln_report: inbox`, nothing to answer) or one bug task per vulnerable package (`tasks`, an open task with
 * the same title is not filed again).
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import {
  resolveConfig,
  VULN_SEVERITIES,
  type Config,
  type ConfigOverrides,
  type GitProvider,
  type JsonObject,
  type Repo,
  type VulnSeverity,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import { credentialArgs, hostGitExec, type Creds, type GitExec } from '../git/mirrors.js';
import { repoGit, type ProjectGit } from '../git/providers.js';
import { repoCredential } from '../git/remote-creds.js';

export const VULN_SCAN_JOB = 'vuln_scan';
/** Projects put away: frozen, so they get no scans, notices or tasks. */
const NOT_SCANNED: ReadonlySet<string> = new Set(['archived', 'deleted']);

/** Lockfiles trivy reads (by file name, anywhere in the tree; `requirements*.txt` by pattern). */
export const LOCKFILES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'go.sum',
  'go.mod',
  'Cargo.lock',
  'poetry.lock',
  'Pipfile.lock',
  'uv.lock',
  'composer.lock',
  'Gemfile.lock',
];
const REQUIREMENTS = /^requirements[\w.-]*\.txt$/;
/** trivy reads only `requirements.txt` by itself; this names the others of {@link REQUIREMENTS} (VM-2450). */
const PIP_FILES = String.raw`pip:(^|/)requirements[\w.-]*\.txt$`;
/** Lockfiles copied per scan at most (a monorepo with many packages). */
const MAX_LOCKFILES = 200;

export function isLockfile(path: string): boolean {
  const name = posix.basename(path);
  return LOCKFILES.includes(name) || REQUIREMENTS.test(name);
}

/** `high` → `HIGH,CRITICAL`: the threshold and everything above it, as trivy names them. */
export function severitiesFrom(threshold: VulnSeverity): string[] {
  return VULN_SEVERITIES.slice(VULN_SEVERITIES.indexOf(threshold)).map((s) => s.toUpperCase());
}

export interface VulnFinding {
  /** The lockfile. */
  target: string;
  type: string;
  pkg: string;
  installed: string;
  fixed: string | null;
  id: string;
  severity: string;
  title: string;
  url: string | null;
}

/** trivy's JSON report → findings at or above the threshold, most severe first. */
export function parseTrivy(report: string, threshold: VulnSeverity): VulnFinding[] {
  const text = report.trim();
  if (!text) return [];
  const doc = JSON.parse(text) as {
    Results?: {
      Target?: string;
      Type?: string;
      Vulnerabilities?: {
        VulnerabilityID?: string;
        PkgName?: string;
        InstalledVersion?: string;
        FixedVersion?: string;
        Severity?: string;
        Title?: string;
        PrimaryURL?: string;
      }[];
    }[];
  };
  const wanted = new Set(severitiesFrom(threshold));
  const rank = (s: string) => -VULN_SEVERITIES.indexOf(s.toLowerCase() as VulnSeverity);
  const out: VulnFinding[] = [];
  for (const r of doc.Results ?? []) {
    for (const v of r.Vulnerabilities ?? []) {
      const severity = (v.Severity ?? 'UNKNOWN').toUpperCase();
      if (!wanted.has(severity) || !v.PkgName || !v.VulnerabilityID) continue;
      out.push({
        target: r.Target ?? '',
        type: r.Type ?? '',
        pkg: v.PkgName,
        installed: v.InstalledVersion ?? '',
        fixed: v.FixedVersion || null,
        id: v.VulnerabilityID,
        severity,
        title: (v.Title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
        url: v.PrimaryURL ?? null,
      });
    }
  }
  return out.sort(
    (a, b) => rank(a.severity) - rank(b.severity) || a.pkg.localeCompare(b.pkg) || a.id.localeCompare(b.id),
  );
}

/** Findings by package and installed version (one task / one paragraph each). */
export function byPackage(findings: readonly VulnFinding[]): { key: string; findings: VulnFinding[] }[] {
  const groups = new Map<string, VulnFinding[]>();
  for (const f of findings) {
    const key = `${f.pkg}@${f.installed} (${f.target})`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups].map(([key, list]) => ({ key, findings: list }));
}

/** The newest fixed version trivy names for a package's findings (`4.17.19`, `1.2.6, 0.2.4` → the first of each). */
function fixedIn(findings: readonly VulnFinding[]): string | null {
  const versions = [...new Set(findings.map((f) => f.fixed?.split(',')[0]?.trim()).filter(Boolean))] as string[];
  return versions.length ? versions.join(' / ') : null;
}

export interface TrivyRunner {
  version(): Promise<string | null>;
  /** trivy's JSON report of `dir` (vulnerabilities of the given severities only). */
  scan(dir: string, cacheDir: string, severities: readonly string[]): Promise<string>;
}

/** The host's trivy (`VIBEM_TRIVY` or `trivy` on PATH). */
export function hostTrivy(bin = process.env.VIBEM_TRIVY || 'trivy'): TrivyRunner {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' };
  const run = (args: string[]) =>
    new Promise<string>((resolve, reject) => {
      execFile(bin, args, { env, timeout: 30 * 60_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              String(stderr || err.message)
                .trim()
                .slice(-1000),
              { cause: err },
            ),
          );
        else resolve(stdout);
      });
    });
  return {
    async version() {
      try {
        const v = /Version:\s*(\S+)/.exec(await run(['--version']))?.[1];
        return v ? `trivy ${v}` : null;
      } catch {
        return null;
      }
    },
    scan: (dir, cacheDir, severities) =>
      run([
        'fs',
        '--cache-dir',
        cacheDir,
        '--scanners',
        'vuln',
        '--file-patterns',
        PIP_FILES,
        '--severity',
        severities.join(','),
        '--format',
        'json',
        '--quiet',
        '--skip-version-check',
        '--exit-code',
        '0',
        dir,
      ]),
  };
}

/** The project's `security` settings; defaults when the stored config is invalid. */
function security(repos: Pick<Repositories, 'projects' | 'config'>, projectId: string): Config['security'] {
  const project = repos.projects.get(projectId);
  try {
    return resolveConfig({
      global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
      ...(project ? { project: project.config_overrides as ConfigOverrides } : {}),
    }).config.security;
  } catch {
    return resolveConfig({}).config.security;
  }
}

export interface VulnScanOptions {
  repos: Pick<Repositories, 'repos' | 'projects' | 'config' | 'tasks'>;
  git: Pick<GitProvider, 'gitCredential'>;
  gitFor?: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  vault?: { reveal(name: string): string };
  /** `<data>/vuln-scan-cache` (fetched repos). */
  cacheDir: string;
  /** `<data>/trivy-cache` (the vulnerability DB). */
  trivyCache: string;
  exec?: GitExec;
  trivy?: TrivyRunner;
  /** One notice per scan (`vuln_report: inbox`); returns the item id. */
  notice: (projectId: string, text: string) => string | null;
  /** One bug task per package (`vuln_report: tasks`); returns the task key. */
  fileTask: (
    projectId: string,
    input: { title: string; description: string; priority: number; acceptance: string[] },
  ) => string | null;
}

/** Task title of a vulnerable package (an open task with this title is not filed again). */
export const vulnTaskTitle = (repo: string, pkg: string, installed: string, target: string) =>
  `Vulnerable dependency ${pkg} ${installed} in ${repo} ${target}`.slice(0, 200);

const PRIORITY: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

/** The `vuln_scan` job: params `{repo_id}` → `{repo, sha, lockfiles, findings, by_severity, report, items}` or `{repo, skipped}`. */
export function vulnScanRunner(opts: VulnScanOptions): JobRunner {
  const exec = opts.exec ?? hostGitExec;
  const trivy = opts.trivy ?? hostTrivy();
  return async ({ params, log, progress }) => {
    const repo = opts.repos.repos.get(String(params.repo_id));
    if (!repo) throw new Error('repo not found');
    // Its project may have gone to the archive or the trash since the job was queued, or during the scan (VM-2450).
    const closed = () => {
      const status = opts.repos.projects.get(repo.project_id)?.status;
      return status === undefined || NOT_SCANNED.has(status) ? `the project is ${status ?? 'gone'}` : null;
    };
    const skipped = (reason: string) => {
      log(`${reason}: nothing is scanned or reported`);
      return { repo: repo.name, skipped: reason } as JsonObject;
    };
    const before = closed();
    if (before) return skipped(before);
    const settings = security(opts.repos, repo.project_id);
    const branch = repo.merge_to;
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(branch) || branch.includes('..')) {
      throw new Error(`invalid branch ${branch}`);
    }
    if (!/^https?:\/\//i.test(repo.remote)) throw new Error(`repo ${repo.name} has no http(s) remote`);
    const version = await trivy.version();
    if (!version)
      throw Object.assign(new Error('trivy is not installed on the master (or VIBEM_TRIVY points nowhere)'), {
        permanent: true,
      });
    const source: Creds = await repoCredential(repo, {
      reveal: (name) => reveal(opts, name),
      provider: () => (opts.gitFor ? repoGit(opts.gitFor, repo) : opts.git).gitCredential?.(),
    });
    await mkdir(opts.cacheDir, { recursive: true });
    const cache = join(opts.cacheDir, `${repo.id}.git`);
    await exec(['init', '--quiet', '--bare', cache]).catch(() => '');
    const src = credentialArgs(source);
    log(`fetch ${branch} from ${repo.remote}`);
    await exec(
      [
        ...src.args,
        '-C',
        cache,
        'fetch',
        '--quiet',
        '--no-tags',
        '--depth',
        '1',
        repo.remote,
        `+refs/heads/${branch}:refs/heads/${branch}`,
      ],
      src.env,
    );
    const sha = (await exec(['-C', cache, 'rev-parse', `refs/heads/${branch}`])).trim();
    const files = (await exec(['-C', cache, 'ls-tree', '-r', '-z', '--name-only', sha]))
      .split('\0')
      .filter((p) => p && isLockfile(p) && !p.split('/').includes('node_modules'))
      .slice(0, MAX_LOCKFILES);
    const base = { repo: repo.name, branch, sha, lockfiles: files, scanner: version };
    if (files.length === 0) {
      log('no lockfiles: nothing to scan');
      return { ...base, findings: 0, by_severity: {}, report: null, items: [] } as unknown as JsonObject;
    }
    const tmp = await mkdtemp(join(tmpdir(), 'vibem-vuln-'));
    let report: string;
    try {
      for (const f of files) {
        await mkdir(join(tmp, dirname(f)), { recursive: true });
        await writeFile(join(tmp, f), await exec(['-C', cache, 'show', `${sha}:${f}`]), { mode: 0o600 });
      }
      progress(30, `${version} over ${files.length} lockfile(s)`);
      log(`${version} over ${files.join(', ')} (severity ${settings.vuln_severity} and above)`);
      await mkdir(opts.trivyCache, { recursive: true });
      report = await trivy.scan(tmp, opts.trivyCache, severitiesFrom(settings.vuln_severity));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    const after = closed();
    if (after) return skipped(after);
    const findings = parseTrivy(report, settings.vuln_severity);
    const bySeverity: Record<string, number> = {};
    for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    log(
      findings.length
        ? `${findings.length} vulnerabilit${findings.length === 1 ? 'y' : 'ies'}: ${Object.entries(bySeverity)
            .map(([s, n]) => `${n} ${s.toLowerCase()}`)
            .join(', ')}`
        : 'no vulnerabilities at or above the threshold',
    );
    const items: string[] = [];
    if (findings.length) {
      if (settings.vuln_report === 'tasks') {
        for (const g of byPackage(findings)) {
          const first = g.findings[0]!;
          const key = opts.fileTask(repo.project_id, {
            title: vulnTaskTitle(repo.name, first.pkg, first.installed, first.target),
            priority: PRIORITY[first.severity] ?? 2,
            description:
              `The vulnerability scan (${version}, \`${repo.name}\` \`${branch}\` at \`${sha.slice(0, 12)}\`) found ` +
              `${first.pkg} ${first.installed} in \`${first.target}\` with:\n\n` +
              g.findings
                .map((f) => `- ${f.severity.toLowerCase()} ${f.id}: ${f.title}${f.url ? ` (${f.url})` : ''}`)
                .join('\n') +
              `\n\nFixed in: ${fixedIn(g.findings) ?? 'no fixed version yet'}. Update it (or the dependency that pulls it in), ` +
              'regenerate the lockfile and run the tests.',
            acceptance: [`${first.pkg} is at a version without these vulnerabilities in ${first.target}`],
          });
          if (key) items.push(key);
        }
      } else {
        const id = opts.notice(repo.project_id, vulnNoticeText(repo, sha, version, findings));
        if (id) items.push(id);
      }
    }
    return {
      ...base,
      findings: findings.length,
      by_severity: bySeverity,
      report: settings.vuln_report,
      items,
    } as unknown as JsonObject;
  };
}

function reveal(opts: VulnScanOptions, name: string): string {
  if (!opts.vault) throw new Error('the secrets vault is not available');
  return opts.vault.reveal(name);
}

/** The notice of a scan with findings: first line = title, then one line per package (≤ 4000 chars). */
export function vulnNoticeText(
  repo: Pick<Repo, 'name' | 'merge_to'>,
  sha: string,
  scanner: string,
  findings: readonly VulnFinding[],
): string {
  const groups = byPackage(findings);
  const head =
    `Vulnerable dependencies in ${repo.name}: ${findings.length} finding(s) in ${groups.length} package(s)\n\n` +
    `${scanner} over the lockfiles of \`${repo.merge_to}\` at \`${sha.slice(0, 12)}\`:\n`;
  const lines = groups.map((g) => {
    const f = g.findings[0]!;
    const ids = g.findings.map((x) => `${x.severity.toLowerCase()} ${x.id}`).join(', ');
    return `- **${f.pkg} ${f.installed}** (\`${f.target}\`): ${ids}; fixed in ${fixedIn(g.findings) ?? 'no release yet'}`;
  });
  const tail = '\n\nSet `security.vuln_report` to `tasks` to get a bug task per package.';
  let text = head;
  let shown = 0;
  for (const l of lines) {
    if (text.length + l.length + tail.length + 40 > 4000) break;
    text += `${l}\n`;
    shown++;
  }
  if (shown < lines.length) text += `… and ${lines.length - shown} more package(s) in the job log.\n`;
  return text + tail;
}

/** Period key of a scan: the day (`daily`) or the ISO week's Monday (`weekly`), UTC. */
export function periodOf(mode: 'daily' | 'weekly', now: number): string {
  const d = new Date(now);
  if (mode === 'daily') return d.toISOString().slice(0, 10);
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)));
  return `w${monday.toISOString().slice(0, 10)}`;
}

/** Queues the due `vuln_scan` jobs (one per repo and period; a failed one is not retried in the same period). */
export function queueVulnScans(
  deps: { repos: Pick<Repositories, 'repos' | 'projects' | 'config' | 'jobs'>; jobs: Pick<JobService, 'enqueue'> },
  now: number,
): string[] {
  const queued: string[] = [];
  for (const project of deps.repos.projects.list()) {
    if (NOT_SCANNED.has(project.status) || project.internal) continue;
    const mode = security(deps.repos, project.id).vuln_scan;
    if (mode === 'off') continue;
    for (const repo of deps.repos.repos.list(project.id)) {
      if (repo.role === 'reference' || !/^https?:\/\//i.test(repo.remote)) continue;
      const key = `vuln:${repo.id}:${periodOf(mode, now)}`;
      if (deps.repos.jobs.findByKey(VULN_SCAN_JOB, key, ['queued', 'running', 'succeeded', 'failed', 'cancelled']))
        continue;
      const { job, created } = deps.jobs.enqueue({
        kind: VULN_SCAN_JOB,
        scope: 'project',
        project_id: project.id,
        params: { repo_id: repo.id },
        key,
        max_attempts: 2,
        created_by: 'system',
      });
      if (created) queued.push(job.id);
    }
  }
  return queued;
}
