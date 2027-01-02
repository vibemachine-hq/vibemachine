/**
 * Secret scan before every platform merge (task VM-1133, SPEC §6.5): with `security.secret_scan` on, the master
 * fetches the repo's merge branch and the run branch into a master-side cache (`<data>/merge-scan-cache/<repo id>.git`)
 * and runs gitleaks over the branch's commits the merge branch lacks (`scanRange` of the mirror pre-push scan,
 * VM-869; no size or path checks here). Accepted: `security.secret_scan_allow`, a `.gitleaksignore` at the branch tip and
 * secrets on a line with an inline `secret-scan: allow` / `gitleaks:allow` marker (VM-1310).
 *
 * - `warn`: the merge goes ahead; findings open an owner inbox item (type `health`, one per run and repo) listing them
 *   with redacted matches.
 * - `block`: the branch is not merged (merge status `blocked`, `run.merge_failed`) and an owner-only approval (gate
 *   {@link MERGE_SCAN_GATE}) lists the findings: **Allow this once** merges with exactly these findings accepted,
 *   **Mark false positive** adds them to the project's `security.secret_scan_allow` and merges, **Leave unmerged**
 *   keeps the branch as it is. What an answer accepts is the `run.merge_scan_blocked` event stored with the item, never
 *   its text (VM-2351).
 * - The scan cannot run (no gitleaks on the master, no key for an SSH remote, a failed fetch): `warn` merges with a
 *   note in the run log, `block` fails closed like a finding. The item then lists one fingerprint for "not scanned"
 *   ({@link notScannedFingerprint}); allowing it merges this run's repo without a scan as long as none can run
 *   (VM-2314). It never covers a finding.
 *
 * A remote without the merge branch (the first merge into an empty repo, VM-3180): every commit of the run branch is
 * scanned, and diffs are against the empty tree.
 *
 * SSH remotes are fetched with the repo's key and the pinned host keys, like the master's SSH merges (VM-963).
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type GitProvider,
  type InboxItem,
  type Repo,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import {
  hostGitleaks,
  RULE_GITLEAKS_UNAVAILABLE,
  scanRange,
  scanSummary,
  type GitleaksRunner,
  type MirrorScan,
  type ScanFinding,
} from './mirror-scan.js';
import { credentialArgs, cutMiddle, hostGitExec, type Creds, type GitExec } from './mirrors.js';
import { repoGit, type ProjectGit } from './providers.js';
import { repoCredential } from './remote-creds.js';
import type { SshUpstream } from './ssh-bridge.js';
import { withSshGit, type SshGitOptions } from './ssh-git.js';
import { sshRemote } from './ssh.js';

/** Gate of the "merge blocked by the secret scan" items: raised by the master only, answered by the owner only. */
export const MERGE_SCAN_GATE = 'merge_scan';
export const MERGE_SCAN_ALLOW_ONCE = 'allow_once';
export const MERGE_SCAN_FALSE_POSITIVE = 'false_positive';
export const MERGE_SCAN_DISMISS = 'dismiss';
export const MERGE_SCAN_OPTIONS = [
  {
    key: MERGE_SCAN_ALLOW_ONCE,
    label: 'Allow this once',
    description: 'Merge now with exactly these findings accepted (recorded in the activity log).',
  },
  {
    key: MERGE_SCAN_FALSE_POSITIVE,
    label: 'Mark false positive',
    description: "Add these findings to the project's security.secret_scan_allow and merge.",
  },
  { key: MERGE_SCAN_DISMISS, label: 'Leave unmerged', description: 'Do nothing; the branch stays unmerged.' },
];

/** git's empty tree: what a branch is compared with while its merge branch does not exist (VM-3180). */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Largest blob the scan's size check passes: effectively off (gitleaks only here). */
const NO_SIZE_LIMIT = 2 ** 50;

export const blockedTitle = (repo: string, branch: string) => `Merge blocked by the secret scan: ${repo} ${branch}`;
const BLOCKED_TITLE = /^Merge blocked by the secret scan: (\S+) (\S+)$/;
const RUN_MARKER = /\(run ([0-9A-HJKMNP-TV-Z]{26})\)/;
/** Findings an item lists, and so the most one answer accepts. */
const LISTED_MAX = 50;
/** What a "merge blocked" item is about, stored with it: the answer takes the run, repo and findings from here. */
const BLOCKED_EVENT = 'run.merge_scan_blocked';
/** Rule of the "the scan could not run" entry of a blocked item (VM-2314). */
export const RULE_NOT_SCANNED = 'not-scanned';
/** What the owner allows when the scan could not run: this run's repo, whatever its commits (they are unknown). */
export const notScannedFingerprint = (runId: string, repo: string) => `${runId}:${repo}:${RULE_NOT_SCANNED}`;
/** Key of the warn item of a run's repo. */
export const warnKey = (runId: string, repo: string) => `secret-scan:${runId}:${repo}`;

/** What {@link MergeSecretScan.probeBuild} found (VM-1954). */
export type BuildProbe = 'contains' | 'lacks' | 'has_commit' | 'foreign';

/** What the merge does after the scan. */
export type MergeScanVerdict =
  /** `scanned: false` = merged although the scan could not run (VM-3180: a warning in the run log). */
  { merge: true; note?: string; scanned?: false } | { merge: false; message: string; findings: number };

export interface MergeSecretScanOptions {
  repos: Pick<Repositories, 'projects' | 'config' | 'inbox'> & Partial<Pick<Repositories, 'events'>>;
  git: Pick<GitProvider, 'gitCredential'>;
  gitFor?: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  vault?: { reveal(name: string): string };
  /** `<data>/merge-scan-cache`. */
  cacheDir: string;
  /** SSH remotes: the repo's remote with its key and pinned host keys. Absent = they cannot be scanned. */
  sshSource?: (repo: Repo) => SshUpstream;
  /** Key dirs and ssh program of SSH remotes. */
  ssh?: SshGitOptions;
  exec?: GitExec;
  gitleaks?: GitleaksRunner;
  /** Opens the owner-only approval (gate {@link MERGE_SCAN_GATE}, {@link MERGE_SCAN_OPTIONS}). */
  block: (
    input: { project_id: string; title: string; context: string },
    /** Call with the new item's id, in its transaction: stores what the item is about. */
    raised: (itemId: string) => void,
  ) => void;
  /** Opens (or updates) the warn item: an owner `health` item with this dedup key. */
  warn: (input: { project_id: string; key: string; title: string; context: string }) => void;
  /** "Mark false positive": adds fingerprints to the project's `security.secret_scan_allow` (as the owner). */
  allowFindings?: (projectId: string, fingerprints: string[]) => void;
  /** Merges the repo of the run again with these findings accepted (MergeService.mergeAgain). */
  mergeAgain?: (runId: string, repo: string, allow: string[]) => void;
  events?: Pick<EventBus, 'publish'>;
  log?: (msg: string) => void;
}

/** The project's `security` settings; defaults when the stored config is invalid. */
export function securityConfig(
  repos: Pick<Repositories, 'projects' | 'config'>,
  projectId: string,
): Config['security'] {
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

/** Text of the scanned branch as inline code: a file name cannot end the code span or the line. */
const code = (text: string) => `\`${text.replaceAll('`', "'").replace(/\p{Cc}/gu, '?')}\``;

/** One finding as a list line with its fingerprint, for reading only. */
function findingRow(f: ScanFinding): string {
  return (
    `- **${f.rule}** in ${f.file ? `${code(f.file)}${f.line ? ` line ${f.line}` : ''}` : 'the repo'}, commit ` +
    `\`${f.commit.slice(0, 12)}\`: ${f.match} (fingerprint ${code(f.fingerprint)})`
  );
}

export class MergeSecretScan {
  private readonly exec: GitExec;
  private readonly gitleaks: GitleaksRunner;

  constructor(private readonly opts: MergeSecretScanOptions) {
    this.exec = opts.exec ?? hostGitExec;
    this.gitleaks = opts.gitleaks ?? hostGitleaks();
  }

  /**
   * Scans `branch` of `repo` against its merge branch before the merge. `allowOnce` = fingerprints the owner allowed
   * for this merge. Never throws: a scan that cannot run is a note (warn) or a block.
   */
  async check(run: Run, repo: Repo, branch: string, allowOnce: readonly string[] = []): Promise<MergeScanVerdict> {
    const settings = securityConfig(this.opts.repos, repo.project_id);
    if (settings.secret_scan === 'off') return { merge: true };
    const block = settings.secret_scan === 'block';
    const allow = [...allowOnce, ...this.allowedOnce(run.id, repo.name)];
    let scan: MirrorScan | null = null;
    let failure: string | null = null;
    try {
      scan = await this.scan(repo, branch, [...settings.secret_scan_allow, ...allow]);
      const missing = scan.findings.find((f) => f.rule === RULE_GITLEAKS_UNAVAILABLE);
      if (missing) failure = missing.match;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    if (!scan || failure !== null) {
      // One line: it stands in bold in the item.
      const why = cutMiddle(
        `secret scan could not run: ${(failure ?? 'unknown error').trim().replace(/\s+/g, ' ')}`,
        500,
      );
      this.opts.log?.(`${repo.name} ${branch}: ${why}`);
      if (!block) return { merge: true, note: why, scanned: false };
      if (allow.includes(notScannedFingerprint(run.id, repo.name))) {
        return { merge: true, note: `${why}; merged without a scan, as the owner allowed`, scanned: false };
      }
      return this.notScanned(run, repo, branch, why);
    }
    if (scan.status === 'clean') return { merge: true, note: scanSummary(scan) };
    if (!block) {
      this.warned(run, repo, branch, scan);
      return { merge: true, note: scanSummary(scan) };
    }
    return this.blocked(run, repo, branch, scan, scanSummary(scan));
  }

  /**
   * Fingerprints the owner allowed once for this run's repo (VM-1635): an allowance answered while the run was active
   * (a per-task merge's block, VM-1603) holds for the run's later merges of the same commits — its next reviews and
   * the run-end merge — instead of raising a second card. Read from the `run.merge_scan_allowed` events.
   */
  private allowedOnce(runId: string, repo: string): string[] {
    const events = this.opts.repos.events?.list({ type: 'run.merge_scan_allowed', run_id: runId }) ?? [];
    return events.flatMap((e) => {
      const data = (e.data ?? {}) as { repo?: unknown; fingerprints?: unknown };
      return data.repo === repo && Array.isArray(data.fingerprints)
        ? data.fingerprints.filter((f): f is string => typeof f === 'string')
        : [];
    });
  }

  /**
   * `git diff --stat` of `branch` against the merge base with its merge branch (task VM-856: the held merge's card),
   * from the same cache; null when it cannot be read (fetch failed).
   */
  async diffStat(repo: Repo, branch: string): Promise<string | null> {
    try {
      const { cache, hasBase } = await this.fetchPair(repo, branch);
      const out = await this.exec([
        '-C',
        cache,
        'diff',
        '--stat=120',
        '--stat-count=60',
        ...this.sinceBase(repo, `refs/heads/${branch}`, hasBase),
      ]);
      return out.trim() || null;
    } catch (err) {
      this.opts.log?.(`${repo.name} ${branch}: diff stat failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * The paths commit `sha` of `branch` changes against its merge base with the merge branch (task VM-1603, per-task
   * merge record), from the same cache; null when they cannot be read (fetch failed, unknown commit).
   */
  async changedPaths(repo: Repo, branch: string, sha: string): Promise<string[] | null> {
    if (!/^[0-9a-f]{7,64}$/.test(sha)) return null;
    try {
      const { cache, hasBase } = await this.fetchPair(repo, branch);
      return await this.diffPaths(cache, this.sinceBase(repo, sha, hasBase));
    } catch (err) {
      this.opts.log?.(
        `${repo.name} ${branch}: changed paths failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * The paths the whole `branch` changes against its merge base with the merge branch (VM-1702: the pre-merge gate of
   * a run-end merge), from the same cache; null when they cannot be read.
   */
  async branchPaths(repo: Repo, branch: string): Promise<string[] | null> {
    try {
      const { cache, hasBase } = await this.fetchPair(repo, branch);
      return await this.diffPaths(cache, this.sinceBase(repo, `refs/heads/${branch}`, hasBase));
    } catch (err) {
      this.opts.log?.(
        `${repo.name} ${branch}: branch paths failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /** What `git diff` compares for the changes of `rev`: since its merge base, or all of it without a merge branch. */
  private sinceBase(repo: Repo, rev: string, hasBase: boolean): string[] {
    return hasBase ? [`refs/heads/${repo.merge_to}...${rev}`] : [EMPTY_TREE, rev];
  }

  /**
   * Every path of a diff: a renamed file counts at its old path too (VM-2736, VM-2470), names stay as they are (`-z`:
   * git quotes none). Never cut here: the pre-merge gate judges the whole list, who stores one shortens it.
   */
  private async diffPaths(cache: string, revs: readonly string[]): Promise<string[]> {
    const out = await this.exec(['-C', cache, 'diff', '-z', '--name-only', '--no-renames', ...revs]);
    return out.split('\0').filter(Boolean);
  }

  /**
   * Whether the build of commit `commit` contains `sha` (VM-1954: `deployed:<KEY>` follow-ups wait for the master's
   * build), from the same cache: the merge branch is fetched, and `commit` itself when the merge branch lacks it (a
   * build of `main`). `contains` / `lacks`; with `sha` null only whether the repo has `commit` (`has_commit`).
   * `foreign` = `commit` is not a commit of this repo (the master is not built from it) or the remote cannot be read
   * from here (SSH); null = cannot tell now (the fetch of the merge branch failed).
   */
  async probeBuild(repo: Repo, commit: string, sha: string | null): Promise<BuildProbe | null> {
    const hex = /^[0-9a-f]{7,64}$/;
    if (!hex.test(commit) || (sha !== null && !hex.test(sha))) return null;
    if (!/^https?:\/\//i.test(repo.remote)) return 'foreign';
    let cache: string;
    try {
      ({ cache } = await this.fetchPair(repo, repo.merge_to));
    } catch (err) {
      this.opts.log?.(`${repo.name}: build probe fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    const has = (rev: string) =>
      this.exec(['-C', cache, 'cat-file', '-e', `${rev}^{commit}`]).then(
        () => true,
        () => false,
      );
    if (!(await has(commit))) {
      const source = await this.credentials(repo).catch(() => null);
      const src = credentialArgs(source);
      await this.exec([...src.args, '-C', cache, 'fetch', '--quiet', '--no-tags', repo.remote, commit], src.env).catch(
        () => '',
      );
      if (!(await has(commit))) return 'foreign';
    }
    if (sha === null) return 'has_commit';
    // The task's commit is on the merge branch (fetched above); an unknown one cannot be in the build either.
    if (!(await has(sha))) return 'lacks';
    return this.exec(['-C', cache, 'merge-base', '--is-ancestor', sha, commit]).then(
      () => 'contains' as const,
      () => 'lacks' as const,
    );
  }

  private async credentials(repo: Repo): Promise<Creds> {
    return repoCredential(repo, {
      reveal: (name) => this.reveal(name),
      provider: () => (this.opts.gitFor ? repoGit(this.opts.gitFor, repo) : this.opts.git).gitCredential?.(),
    });
  }

  /**
   * Fetches the merge branch and `branch` into the repo's cache. `hasBase: false` = the remote answered that it has no
   * merge branch (VM-3180); any other failure throws.
   */
  private async fetchPair(repo: Repo, branch: string): Promise<{ cache: string; hasBase: boolean }> {
    const { ssh, sshSource } = this.opts;
    const viaSsh = sshRemote(repo.remote) !== null;
    if (viaSsh && !(ssh && sshSource)) throw new Error('this master has no deploy key to fetch the SSH remote with');
    if (!viaSsh && !/^https?:\/\//i.test(repo.remote)) {
      throw new Error('only http(s) and SSH remotes are scanned before merges');
    }
    const valid = (b: string) => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(b) && !b.includes('..');
    if (!valid(branch) || !valid(repo.merge_to)) throw new Error(`invalid branch ${branch} or ${repo.merge_to}`);
    await mkdir(this.opts.cacheDir, { recursive: true });
    const cache = join(this.opts.cacheDir, `${repo.id}.git`);
    await this.exec(['init', '--quiet', '--bare', cache]).catch(() => '');
    const baseRef = `refs/heads/${repo.merge_to}`;
    const fetch = async (args: readonly string[], env?: Record<string, string>): Promise<boolean> => {
      const refs = (...names: string[]) =>
        this.exec(
          [...args, '-C', cache, 'fetch', '--quiet', '--no-tags', repo.remote, ...names.map((ref) => `+${ref}:${ref}`)],
          env,
        );
      try {
        await refs(baseRef, `refs/heads/${branch}`);
        return true;
      } catch (err) {
        // Ask the remote instead of reading git's message; no answer = the fetch's own error stands.
        const heads = await this.exec([...args, 'ls-remote', '--heads', repo.remote, baseRef], env).catch(() => null);
        if (heads === null || heads.split('\n').some((line) => line.split('\t')[1] === baseRef)) throw err;
        if (branch === repo.merge_to) throw err;
        await refs(`refs/heads/${branch}`);
        // One cached from before the remote lost it would hide its commits from the scan.
        await this.exec(['-C', cache, 'update-ref', '-d', baseRef]);
        return false;
      }
    };
    let hasBase: boolean;
    if (viaSsh) {
      // An SSH repo's credential is its key (sshSource), not a username/password.
      hasBase = await withSshGit(ssh!, sshSource!(repo), ({ env, transport }) => fetch(transport, env));
    } else {
      const src = credentialArgs(await this.credentials(repo));
      hasBase = await fetch(src.args, src.env);
    }
    return { cache, hasBase };
  }

  /** Fetches the merge branch and the run branch and scans `branch --not merge_to` (all of it without a merge branch). */
  private async scan(repo: Repo, branch: string, allow: readonly string[]): Promise<MirrorScan> {
    const { cache, hasBase } = await this.fetchPair(repo, branch);
    const rev = async (ref: string) => (await this.exec(['-C', cache, 'rev-parse', `refs/heads/${ref}`])).trim();
    return scanRange({
      exec: this.exec,
      gitleaks: this.gitleaks,
      repoDir: cache,
      tip: await rev(branch),
      exclude: hasBase ? [await rev(repo.merge_to)] : [],
      maxBlobBytes: NO_SIZE_LIMIT,
      deniedPaths: [],
      allow,
    });
  }

  private reveal(name: string): string {
    if (!this.opts.vault) throw new Error('the secrets vault is not available');
    return this.opts.vault.reveal(name);
  }

  private warned(run: Run, repo: Repo, branch: string, scan: MirrorScan): void {
    const rows = scan.findings.slice(0, LISTED_MAX).map(findingRow);
    this.opts.warn({
      project_id: repo.project_id,
      key: warnKey(run.id, repo.name),
      title: `Secret scan: ${scan.findings.length} finding(s) merged from ${repo.name} ${branch}`.slice(0, 200),
      context:
        `The secret scan before the merge of \`${repo.name}\` \`${branch}\` into \`${repo.merge_to}\` (run ${run.id}) ` +
        `found: **${scanSummary(scan)}**. \`security.secret_scan\` is \`warn\`, so the branch was merged.\n\n` +
        'Findings (matches redacted):\n\n' +
        rows.join('\n') +
        (scan.findings.length > rows.length ? `\n\n… ${scan.findings.length - rows.length} more.` : '') +
        '\n\nA real secret must be revoked and rotated. A false positive goes into `security.secret_scan_allow` ' +
        "(project settings), the repo's `.gitleaksignore` or a `secret-scan: allow` comment on its line. Set `security.secret_scan` to `block` to stop such " +
        'merges.',
    });
  }

  private blocked(run: Run, repo: Repo, branch: string, scan: MirrorScan, summary: string): MergeScanVerdict {
    const rows = scan.findings.slice(0, LISTED_MAX).map(findingRow);
    const listed = scan.findings.slice(0, LISTED_MAX).map((f) => f.fingerprint);
    this.raise(run, repo, branch, listed, {
      project_id: repo.project_id,
      title: blockedTitle(repo.name, branch),
      context:
        `The secret scan stopped the merge of \`${repo.name}\` \`${branch}\` into \`${repo.merge_to}\` ` +
        `(run ${run.id}): **${summary}**.\n\n` +
        'Findings (matches redacted):\n\n' +
        rows.join('\n') +
        (scan.findings.length > rows.length ? `\n\n… ${scan.findings.length - rows.length} more.` : '') +
        '\n\n' +
        'A real secret must be revoked, and the commits that carry it must leave the branch before it is merged ' +
        '(a new commit that deletes it is not enough). **Allow this once** merges now with exactly these findings ' +
        'accepted; **Mark false positive** adds them to `security.secret_scan_allow` and merges; **Leave unmerged** ' +
        'keeps the branch as it is.',
    });
    return { merge: false, message: `blocked by the secret scan: ${summary}`, findings: scan.findings.length };
  }

  /** `block` and the scan could not run: fails closed; the item says so and how to go on (VM-2314). */
  private notScanned(run: Run, repo: Repo, branch: string, why: string): MergeScanVerdict {
    this.raise(run, repo, branch, [notScannedFingerprint(run.id, repo.name)], {
      project_id: repo.project_id,
      title: blockedTitle(repo.name, branch),
      context:
        `The merge of \`${repo.name}\` \`${branch}\` into \`${repo.merge_to}\` (run ${run.id}) was stopped: ` +
        `**${why.replaceAll('`', "'")}**. \`security.secret_scan\` is \`block\`, so nothing is merged unscanned.\n\n` +
        `- **${RULE_NOT_SCANNED}**: the commits of this branch were not checked for secrets ` +
        `(fingerprint \`${notScannedFingerprint(run.id, repo.name)}\`)\n\n` +
        "**Allow this once** scans again and, if the scan still cannot run, merges this run's work in the repo without " +
        'it; secrets that a scan does find still stop the merge. **Mark false positive** does the same here: there is ' +
        'no finding to add to the allowlist. **Leave unmerged** keeps the branch as it is.\n\n' +
        'If this keeps happening, fix the cause above, or set `security.secret_scan` to `warn` or `off` in the project ' +
        'settings. You can also merge the branch by hand on the remote.',
    });
    return { merge: false, message: `blocked by the secret scan: ${why}`, findings: 0 };
  }

  /** Opens the item and stores with it what its answer accepts (VM-2351). */
  private raise(
    run: Run,
    repo: Repo,
    branch: string,
    fingerprints: string[],
    input: { project_id: string; title: string; context: string },
  ): void {
    this.opts.block(input, (itemId) => {
      this.opts.events?.publish({
        type: BLOCKED_EVENT,
        actor: 'system',
        project_id: repo.project_id,
        run_id: run.id,
        summary: `the secret scan stopped the merge of ${repo.name} ${branch}`,
        data: { inbox_id: itemId, repo: repo.name, branch, fingerprints },
      });
    });
  }

  /** What the item `itemId` of the run is about, as stored when it was raised. */
  private raised(runId: string, itemId: string | undefined) {
    const events = this.opts.repos.events?.list({ type: BLOCKED_EVENT, run_id: runId, limit: 1000 }) ?? [];
    for (const e of events) {
      const data = (e.data ?? {}) as { inbox_id?: unknown; repo?: unknown; branch?: unknown; fingerprints?: unknown };
      if (!itemId || data.inbox_id !== itemId) continue;
      if (typeof data.repo !== 'string' || typeof data.branch !== 'string' || !Array.isArray(data.fingerprints)) break;
      const fingerprints = data.fingerprints.filter((f): f is string => typeof f === 'string');
      return { repo: data.repo, branch: data.branch, fingerprints };
    }
    return null;
  }

  /** Answers of a "merge blocked" item (owner only: the inbox refuses anyone else on this gate). */
  afterAnswer(item: Partial<InboxItem>): void {
    if (item.type !== 'approval' || item.gate !== MERGE_SCAN_GATE || typeof item.project_id !== 'string') return;
    const option = item.answer?.option;
    if (item.answer?.by !== 'owner' || !option || option === MERGE_SCAN_DISMISS) return;
    const m = BLOCKED_TITLE.exec(item.title ?? '');
    const runId = RUN_MARKER.exec(item.context ?? '')?.[1];
    if (!m || !runId) {
      this.opts.log?.(`merge scan item ${item.title ?? ''}: no repo or run in it`);
      return;
    }
    const stored = this.raised(runId, item.id);
    if (!stored) {
      // Raised before its findings were stored with it: the text is no source for them, so scan again and ask anew.
      this.opts.log?.(`merge scan item ${item.title ?? ''}: no stored findings, the branch is scanned again`);
      this.opts.mergeAgain?.(runId, m[1]!, []);
      return;
    }
    const { repo, branch, fingerprints } = stored;
    const notScanned = fingerprints.includes(notScannedFingerprint(runId, repo));
    if (option === MERGE_SCAN_FALSE_POSITIVE && fingerprints.length && !notScanned) {
      this.opts.allowFindings?.(item.project_id, fingerprints);
    }
    if (option === MERGE_SCAN_ALLOW_ONCE || option === MERGE_SCAN_FALSE_POSITIVE) {
      this.opts.events?.publish({
        type: 'run.merge_scan_allowed',
        actor: 'owner',
        project_id: item.project_id,
        run_id: runId,
        summary: notScanned
          ? `owner allowed merging ${repo} ${branch} without a secret scan`
          : `owner ${option === MERGE_SCAN_ALLOW_ONCE ? 'allowed once' : 'marked as false positives'} ` +
            `${fingerprints.length} secret scan finding(s) of ${repo} ${branch}`,
        data: { repo, branch, fingerprints, option },
      });
      this.opts.mergeAgain?.(runId, repo, fingerprints);
    }
  }
}
