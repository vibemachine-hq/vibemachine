/**
 * Push-only mirror remotes (SPEC §17.33, task 335). A repo's `mirrors[]` receive branches from VibeMachine, never the
 * other way. A push is the `mirror_push` master job: fetch the branch from the repo's remote into a master-side cache
 * (`<data>/mirror-cache/<repo id>.git`) with the repo's credential (generic remotes) or the provider's own identity,
 * then push it to the mirror without force, with the mirror's credential.
 *
 * Gating like `push_public`: the owner pushes directly (`POST …/mirrors/:name/push`); mirrors with `auto` get a push
 * of `merge_to` after every merge VibeMachine did — through an approval item (gate `push_public`) when that gate is in
 * the project's effective `gates`, else straight away. One open approval per repo/mirror/branch; approving pushes the
 * branch as it is then.
 *
 * SSH sources (VM-964): a repo with an SSH remote is fetched over SSH with its key (its own vault key, else the
 * project's deploy key) and the pinned host keys on the master (`ssh-git.ts`); the mirror URL stays http(s).
 *
 * Failures (task VM-59): the job error names the step (fetch from the source or push to the mirror), keeps git's
 * `remote:` lines (GitHub push protection explains itself there) and adds a hint for the usual causes (credential,
 * token scope, non-fast-forward, branch protection, push protection). A mirror push that fails for good raises a
 * `health` item at once (key `mirror:<repo id>:<mirror>`); the mirror's next successful push resolves it.
 *
 * Refs pipelines write (VM-1389): a pipeline `git` step that merges into a branch or creates a tag reports it
 * ({@link MirrorTriggers.afterPipelineRef}); auto mirrors get that branch or tag the same way (a tag is the job's
 * `branch` param `refs/tags/<name>`), so a backup mirror also has `main` of the nightly promotion and the release tags.
 *
 * Pre-push scan (task VM-869, `mirror-scan.ts`): every push first scans the commits the mirror lacks (gitleaks, blob
 * size, denied paths). Findings fail the job at once and open a "mirror push blocked" item (gate `mirror_scan`, owner
 * only) with fix-and-retry / allow-once / false-positive actions. Under `push_public` an auto push is a scan-only job
 * first; the approval is asked after a clean scan and its card shows it.
 */
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  resolveConfig,
  type ConfigOverrides,
  type EventEnvelope,
  type GitProvider,
  type InboxItem,
  type Config,
  type Job,
  type JsonObject,
  type Repo,
  type RepoMirror,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { HealthItems } from '../inbox/health.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import {
  findingLine,
  hostGitleaks,
  scanRange,
  scanSummary,
  type GitleaksRunner,
  type MirrorScan,
} from './mirror-scan.js';
import { parseCredential } from './remote-creds.js';
import type { ProjectGit } from './providers.js';
import type { SshUpstream } from './ssh-bridge.js';
import { withSshGit, type SshGitOptions } from './ssh-git.js';
import { sshRemote } from './ssh.js';

export const MIRROR_PUSH_JOB = 'mirror_push';
/** The gate mirror pushes go through. */
export const MIRROR_GATE = 'push_public';
/** A mirror push of a tag names it `refs/tags/<name>` where others name a branch (VM-1389). */
export const TAG_REF = 'refs/tags/';

/** `refs/tags/v1.0.0` → `tag v1.0.0`, a branch stays as it is (messages and summaries). */
export const refLabel = (ref: string) => (ref.startsWith(TAG_REF) ? `tag ${ref.slice(TAG_REF.length)}` : ref);

const mirrorTitle = (repo: string, branch: string, mirror: string) => `Push ${repo} ${branch} to mirror ${mirror}`;
const MIRROR_TITLE = /^Push (\S+) (\S+) to mirror (\S+)$/;

export type Creds = { username: string; password: string } | null;

/** Runs git without the host's config, prompts or non-http transports; credentials only via env. */
export type GitExec = (args: readonly string[], env?: Record<string, string>) => Promise<string>;

export const hostGitExec: GitExec = (args, env = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      [
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.http.allow=always',
        '-c',
        'protocol.https.allow=always',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? '/tmp',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          ...env,
        },
        // The first push of a long history to an empty mirror can take a while on a small host.
        timeout: 30 * 60_000,
        // `git log --name-only` over a long first-push history (VM-869 scan) is a few MiB.
        maxBuffer: 128 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              `git ${gitCommand(args)} failed: ${String(stderr || err.message)
                .trim()
                .slice(0, 2000)}`,
            ),
          );
        else resolve(stdout);
      },
    );
  });

/** The git subcommand of an argv (skips `-c k=v` / `-C dir` pairs and flags). */
function gitCommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' || args[i] === '-C') i++;
    else if (!args[i]!.startsWith('-')) return args[i]!;
  }
  return '';
}

/**
 * A hint for the usual reasons a mirror push fails (task VM-59), matched on git's message; null when none fits.
 * GitHub's messages are matched first; the generic ones cover Gitea, GitLab and plain smart-HTTP servers.
 */
export function mirrorPushHint(message: string, branch: string): string | null {
  if (/push protection|cannot contain secrets|secret scanning/i.test(message)) {
    return (
      'GitHub push protection found something that looks like a secret in the pushed commits. If it is a real ' +
      'secret, remove it from the history; if it is a fake test value, the owner can allow it with the unblock link ' +
      'in the message above (or change the fixture to an obviously fake format) and push again.'
    );
  }
  if (/GH006|protected branch|repository rule violations|pre-receive hook declined/i.test(message)) {
    return `A branch protection rule or ruleset on the mirror refuses the push: let the mirror's token push to ${branch}.`;
  }
  if (/non-fast-forward|fetch first|\[rejected\]|updates were rejected/i.test(message)) {
    return (
      `The mirror's ${branch} has commits the source does not have, and mirror pushes never force. Make the ` +
      `mirror's ${branch} an ancestor of the source's (or reset it there), then push again.`
    );
  }
  if (
    /could not read (username|password)|authentication failed|invalid username or password|HTTP 401|\b401\b/i.test(
      message,
    )
  ) {
    return (
      "The mirror refused the credential: check the mirror's secret (`user:token` or a bare token) and that the " +
      'token has not expired or been revoked.'
    );
  }
  if (/permission to \S+ denied|HTTP 403|\b403\b|write access to repository not granted/i.test(message)) {
    return (
      'The token may not write to this repo. A GitHub fine-grained token needs this repository selected and ' +
      'Contents: read and write; a GitLab token needs write_repository.'
    );
  }
  if (/repository not found|HTTP 404|\b404\b|does not appear to be a git repository/i.test(message)) {
    return "The mirror repo does not exist or the token cannot see it: check the URL and the token's repository access.";
  }
  return null;
}

/** Runs one step of the push; a failure says which step and what probably caused it. */
async function step<T>(what: string, branch: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const hint = mirrorPushHint(message, branch);
    throw new Error(`${what}: ${message}${hint ? `\n\nHint: ${hint}` : ''}`, { cause: err });
  }
}

/** Inline credential helper reading `$VIBEM_GIT_USER`/`$VIBEM_GIT_PASS` (nothing on argv or disk). */
export function credentialArgs(creds: Creds): { args: string[]; env: Record<string, string> } {
  const args = ['-c', 'credential.helper='];
  if (!creds) return { args, env: {} };
  args.push(
    '-c',
    'credential.helper=!f() { test "$1" = get || exit 0; echo "username=$VIBEM_GIT_USER"; echo "password=$VIBEM_GIT_PASS"; }; f',
  );
  return { args, env: { VIBEM_GIT_USER: creds.username, VIBEM_GIT_PASS: creds.password } };
}

export interface MirrorPushOptions {
  repos: Pick<Repositories, 'repos' | 'projects' | 'config'>;
  git: Pick<GitProvider, 'gitCredential'>;
  /** Providers per project (task 411); preferred over `git`. */
  gitFor?: Pick<ProjectGit, 'forProject'>;
  vault?: { reveal(name: string): string };
  /** Cache of fetched sources (`<data>/mirror-cache`). */
  cacheDir: string;
  events?: EventBus;
  exec?: GitExec;
  /** The pre-push scan's gitleaks (task VM-869); the host's by default. */
  gitleaks?: GitleaksRunner;
  /**
   * SSH sources (VM-964): the repo's SSH remote with its key and pinned host keys; the fetch from the source then runs
   * over SSH ({@link withSshGit}). Absent = http(s) sources only. Mirrors themselves stay http(s) URLs.
   */
  sshSource?: (repo: Repo) => SshUpstream;
  /** Key dirs and ssh program of SSH sources. */
  ssh?: SshGitOptions;
}

/** The pre-push scan settings of a project (task VM-869); defaults when the stored config is invalid. */
export function mirrorScanConfig(
  repos: Pick<Repositories, 'projects' | 'config'>,
  projectId: string,
): Config['mirrors'] {
  const project = repos.projects.get(projectId);
  try {
    return resolveConfig({
      global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
      ...(project ? { project: project.config_overrides as ConfigOverrides } : {}),
    }).config.mirrors;
  } catch {
    return resolveConfig({}).config.mirrors;
  }
}

/** A blocked push: the job fails at once (no retry) with the scan as its result. */
class ScanBlocked extends Error {
  readonly permanent = true;
  constructor(
    message: string,
    readonly result: JsonObject,
  ) {
    super(message);
  }
}

/**
 * The `mirror_push` job: params `{repo_id, mirror, branch, await_approval?, allow?}` (`branch` `refs/tags/<name>` = a
 * tag, VM-1389; never moved on the mirror: an existing different tag fails the push). It fetches the branch, scans the
 * commits the mirror lacks (task VM-869) and pushes; result `{status: pushed, repo, mirror, branch, sha, scan}`.
 * With `await_approval` (an auto push under `push_public`) a clean scan stops before the push with `status:
 * awaiting_approval` — the trigger then asks the owner. Findings fail the job at once (result `status: blocked` with
 * the scan); `allow` lists fingerprints the owner allowed for this one push.
 */
export function mirrorPushRunner(opts: MirrorPushOptions): JobRunner {
  const exec = opts.exec ?? hostGitExec;
  const gitleaks = opts.gitleaks ?? hostGitleaks();
  return async ({ params, log }) => {
    const repo = opts.repos.repos.get(String(params.repo_id));
    if (!repo) throw new Error('repo not found');
    const mirror = repo.mirrors.find((m) => m.name === params.mirror);
    if (!mirror) throw new Error(`repo ${repo.name} has no mirror ${String(params.mirror)}`);
    const branch = String(params.branch || repo.merge_to);
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(branch) || branch.includes('..')) {
      throw new Error(`invalid branch ${branch}`);
    }
    const viaSsh = !!sshRemote(repo.remote);
    if (viaSsh && !(opts.sshSource && opts.ssh)) {
      throw new Error(`repo ${repo.name} has an SSH remote, and this master has no deploy key to fetch it with`);
    }
    if (!viaSsh && !/^https?:\/\//i.test(repo.remote)) {
      throw new Error(`repo ${repo.name} has neither an http(s) nor an SSH remote`);
    }
    const reveal = (name: string) => {
      if (!opts.vault) throw new Error('the secrets vault is not available');
      return parseCredential(opts.vault.reveal(name));
    };
    // An SSH source's credential is its key (sshSource), not a username/password.
    const source: Creds = viaSsh
      ? null
      : repo.credential
        ? reveal(repo.credential)
        : // The provider's credential only for a repo it hosts for the project (VM-1364); others are fetched anonymously.
          repo.provider_access
          ? ((await (opts.gitFor?.forProject(repo.project_id) ?? opts.git).gitCredential?.()) ?? null)
          : null;
    const target: Creds = mirror.credential ? reveal(mirror.credential) : null;

    await mkdir(opts.cacheDir, { recursive: true });
    const cache = join(opts.cacheDir, `${repo.id}.git`);
    await exec(['init', '--quiet', '--bare', cache]).catch(() => '');
    const src = credentialArgs(source);
    // A tag (VM-1389) travels as itself: `refs/tags/<name>` in the cache and on the mirror.
    const ref = branch.startsWith(TAG_REF) ? branch : `refs/heads/${branch}`;
    log(`fetch ${refLabel(branch)} from ${repo.remote}`);
    const refspec = `+${ref}:${ref}`;
    await step(`fetch of ${branch} from ${repo.remote} failed`, branch, () =>
      viaSsh
        ? withSshGit(opts.ssh!, opts.sshSource!(repo), ({ env, transport }) =>
            exec([...transport, '-C', cache, 'fetch', '--quiet', repo.remote, refspec], env),
          )
        : exec([...src.args, '-C', cache, 'fetch', '--quiet', repo.remote, refspec], src.env),
    );
    const sha = (await exec(['-C', cache, 'rev-parse', `${ref}^{commit}`])).trim();
    const dst = credentialArgs(target);
    const base = { repo: repo.name, mirror: mirror.name, branch, sha };

    // Pre-push scan (task VM-869): what the mirror lacks = the tip minus every mirror head we have.
    const heads = await step(`listing the branches of mirror ${mirror.name} (${mirror.url}) failed`, branch, () =>
      exec([...dst.args, 'ls-remote', '--heads', mirror.url], dst.env),
    );
    const exclude: string[] = [];
    for (const oid of new Set(heads.split('\n').map((l) => l.split(/\s+/)[0] ?? ''))) {
      if (!/^[0-9a-f]{40,64}$/.test(oid) || exclude.length >= 100) continue;
      const known = await exec(['-C', cache, 'cat-file', '-e', `${oid}^{commit}`]).then(
        () => true,
        () => false,
      );
      if (known) exclude.push(oid);
    }
    const settings = mirrorScanConfig(opts.repos, repo.project_id);
    const once = Array.isArray(params.allow) ? params.allow.map(String) : [];
    log(
      `scan ${exclude.length ? `${sha.slice(0, 12)} --not ${exclude.map((x) => x.slice(0, 12)).join(' ')}` : `${sha.slice(0, 12)} (full history: the mirror has none of it)`}`,
    );
    const scan = await scanRange({
      exec,
      gitleaks,
      repoDir: cache,
      tip: sha,
      exclude,
      maxBlobBytes: settings.max_blob_mb * 1024 * 1024,
      deniedPaths: settings.denied_paths,
      allow: [...settings.scan_allow, ...once],
      log,
    });
    for (const f of scan.findings) log(`finding: ${findingLine(f)} [${f.fingerprint}]`);
    if (scan.allowed)
      log(
        `${scan.allowed} finding(s) allowed (scan_allow, .gitleaksignore${once.length ? ', allowed once by the owner' : ''})`,
      );
    log(scanSummary(scan));
    const scanJson = scan as unknown as JsonObject;
    if (scan.status === 'findings') {
      throw new ScanBlocked(
        `push of ${branch} to mirror ${mirror.name} blocked by the pre-push scan: ${scan.findings.length} ` +
          `finding(s) in ${scan.commits} new commit(s):\n` +
          scan.findings
            .slice(0, 20)
            .map((f) => `- ${findingLine(f)}`)
            .join('\n') +
          '\n\nThe inbox item lists the actions: fix and retry, allow this once (owner), mark false positive.',
        { status: 'blocked', ...base, scan: scanJson },
      );
    }
    if (params.await_approval === true) {
      log(`clean: waiting for the owner's approval (${MIRROR_GATE})`);
      return { status: 'awaiting_approval', ...base, scan: scanJson };
    }
    log(`push ${refLabel(branch)} (${sha.slice(0, 12)}) to mirror ${mirror.name} ${mirror.url}`);
    await step(`push of ${refLabel(branch)} to mirror ${mirror.name} (${mirror.url}) failed`, branch, () =>
      exec([...dst.args, '-C', cache, 'push', '--quiet', mirror.url, `${ref}:${ref}`], dst.env),
    );
    opts.events?.publish({
      type: 'repo.mirrored',
      actor: 'system',
      project_id: repo.project_id,
      summary: `${repo.name} ${refLabel(branch)} pushed to mirror ${mirror.name} (${sha.slice(0, 12)}; ${scanSummary(scan)})`,
      data: { repo_id: repo.id, repo: repo.name, mirror: mirror.name, branch, sha, scan: scanJson },
    });
    return { status: 'pushed', ...base, scan: scanJson };
  };
}

/** Queues a mirror push (`reuseQueued` would match any queued push of the project, so none is reused). */
export function enqueueMirrorPush(
  jobs: Pick<JobService, 'enqueue'>,
  repo: Repo,
  mirror: RepoMirror,
  branch: string,
  createdBy: string,
  extra: { await_approval?: boolean; allow?: string[] } = {},
) {
  return jobs.enqueue({
    kind: MIRROR_PUSH_JOB,
    scope: 'project',
    project_id: repo.project_id,
    runs_on: 'master',
    params: {
      repo_id: repo.id,
      mirror: mirror.name,
      branch,
      ...(extra.await_approval ? { await_approval: true } : {}),
      ...(extra.allow?.length ? { allow: extra.allow } : {}),
    },
    max_attempts: 2,
    created_by: createdBy,
  });
}

/** Gate of the "mirror push blocked" items (task VM-869): raised by the master only, answered by the owner only. */
export const MIRROR_SCAN_GATE = 'mirror_scan';
export const SCAN_FIX = 'fix';
export const SCAN_ALLOW_ONCE = 'allow_once';
export const SCAN_FALSE_POSITIVE = 'false_positive';
export const SCAN_DISMISS = 'dismiss';
export const MIRROR_SCAN_OPTIONS = [
  {
    key: SCAN_FIX,
    label: 'Fix and retry',
    description: 'File a task for a dev run to remove what was found; the next push (after a merge) scans again.',
  },
  {
    key: SCAN_ALLOW_ONCE,
    label: 'Allow this once',
    description: 'Push now with exactly these findings accepted (owner only, recorded in the activity log).',
  },
  {
    key: SCAN_FALSE_POSITIVE,
    label: 'Mark false positive',
    description: 'Add these findings to the project setting mirrors.scan_allow and push again.',
  },
  { key: SCAN_DISMISS, label: 'Leave blocked', description: 'Do nothing; the mirror stays behind.' },
];
const scanTitle = (repo: string, branch: string, mirror: string) =>
  `Mirror push blocked: ${repo} ${branch} to ${mirror}`;
const SCAN_TITLE = /^Mirror push blocked: (\S+) (\S+) to (\S+)$/;
const JOB_MARKER = /\(job ([0-9A-HJKMNP-TV-Z]{26})\)/;

export interface MirrorTriggerOptions {
  repos: Pick<Repositories, 'repos' | 'projects' | 'config' | 'inbox' | 'jobs'>;
  jobs: Pick<JobService, 'enqueue'>;
  /** Opens the approval item (InboxService.create as the system). */
  ask: (input: { project_id: string; title: string; context: string }) => void;
  /** Opens a "mirror push blocked" item (gate {@link MIRROR_SCAN_GATE}, {@link MIRROR_SCAN_OPTIONS}; VM-869). */
  block?: (input: { project_id: string; title: string; context: string }) => void;
  /** "Fix and retry": files the prefilled task. */
  fileTask?: (projectId: string, input: { title: string; description: string; acceptance: string[] }) => string;
  /** "Mark false positive": adds the fingerprints to the project's `mirrors.scan_allow` (as the owner). */
  allowFindings?: (projectId: string, fingerprints: string[]) => void;
  /** Audit trail of the owner's one-off allowances. */
  events?: Pick<EventBus, 'publish'>;
  /** Health items of failed mirror pushes (task VM-59); none without it. */
  health?: Pick<HealthItems, 'raise' | 'resolve'>;
  log?: (msg: string) => void;
}

/** Key of a mirror's "push failed" health item. */
export const mirrorHealthKey = (repoId: string, mirror: string) => `mirror:${repoId}:${mirror.toLowerCase()}`;

type ScanResult = { status?: string; sha?: string; scan?: MirrorScan };

/**
 * Auto mirror pushes after merges (`run.merged` with a new `merge_to` head) and approved `push_public` items of
 * mirror pushes (`inbox.answered`); health items for mirror pushes that failed for good (`job.finished`), resolved by
 * the mirror's next `repo.mirrored`. Task VM-869: under `push_public` an auto push first runs as a scan-only job and
 * the approval is asked once it comes back clean (its card shows the scan); a push blocked by the scan opens a
 * "mirror push blocked" item instead of a health item, and its answers act (fix task, allow once, false positive).
 */
export class MirrorTriggers {
  constructor(private readonly opts: MirrorTriggerOptions) {}

  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    try {
      // Activity rows without a WS type (such as `run.merged`) travel as `activity` with the row as data.
      const row =
        event.type === 'activity'
          ? (event.data as { type?: string; project_id?: string | null; data?: unknown })
          : null;
      if (row?.type === 'run.merged' && row.project_id) this.afterMerge(row.project_id, row.data);
      else if (row?.type === 'repo.mirrored') this.afterMirrored(row.data);
      else if (event.type === 'job.finished') this.afterJob((event.data as { job?: Job } | undefined)?.job);
      else if (event.type === 'inbox.answered') this.afterAnswer(event.data as Partial<InboxItem>);
    } catch (err) {
      this.opts.log?.(`mirror trigger failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private openItem(projectId: string, title: string): boolean {
    return this.opts.repos.inbox
      .list({ status: 'open', type: 'approval' })
      .some((i) => i.project_id === projectId && i.title === title);
  }

  private afterMerge(projectId: string, payload: unknown): void {
    const data = payload as { repo?: string; base?: string; result?: { status?: string } } | null;
    const status = data?.result?.status;
    if (!data?.repo || (status !== 'merged' && status !== 'fast_forward')) return;
    const repo = this.opts.repos.repos.getByName(projectId, data.repo);
    if (!repo || data.base !== repo.merge_to) return;
    this.pushAuto(repo, repo.merge_to);
  }

  /**
   * A pipeline `git` step wrote a ref of a project repo (VM-1389): merged into `branch` or created `tag`. Auto mirrors
   * get it like a run merge into `merge_to` (same scan, same `push_public` rule: private mirrors without asking).
   */
  afterPipelineRef(projectId: string, repoName: string, ref: { branch: string } | { tag: string }): void {
    try {
      const repo = this.opts.repos.repos.getByName(projectId, repoName);
      if (!repo) return;
      this.pushAuto(repo, 'tag' in ref ? `${TAG_REF}${ref.tag}` : ref.branch);
    } catch (err) {
      this.opts.log?.(`mirror trigger failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private pushAuto(repo: Repo, branch: string): void {
    const gated = this.gated(repo.project_id);
    for (const mirror of repo.mirrors.filter((m) => m.auto)) {
      // A private mirror (VM-1365) is no publication: pushed without the gate, still scanned.
      if (!gated || mirror.public === false) {
        enqueueMirrorPush(this.opts.jobs, repo, mirror, branch, 'system');
        continue;
      }
      // An open approval already pushes the branch as it is when approved; the scan runs again then.
      if (this.openItem(repo.project_id, mirrorTitle(repo.name, branch, mirror.name))) continue;
      enqueueMirrorPush(this.opts.jobs, repo, mirror, branch, 'system', { await_approval: true });
    }
  }

  /** The approval of a clean scan-only job (task VM-869): the card shows the scan. */
  private askApproval(job: Job, result: ScanResult): void {
    const repo = this.opts.repos.repos.get(String(job.params.repo_id));
    const mirror = repo?.mirrors.find((m) => m.name === job.params.mirror);
    if (!repo || !mirror) return;
    const branch = String(job.params.branch || repo.merge_to);
    const title = mirrorTitle(repo.name, branch, mirror.name);
    if (this.openItem(repo.project_id, title)) return;
    const scan = result.scan;
    this.opts.ask({
      project_id: repo.project_id,
      title,
      context:
        (scan ? `**${scanSummary(scan)}** at \`${(result.sha ?? '').slice(0, 12)}\` (job ${job.id}).\n\n` : '') +
        (branch.startsWith(TAG_REF)
          ? `A pipeline tagged \`${branch.slice(TAG_REF.length)}\` in repo \`${repo.name}\`. Approve to push the tag `
          : `VibeMachine merged into \`${branch}\` of repo \`${repo.name}\`. Approve to push \`${branch}\` `) +
        `(as it is when you approve; new commits are scanned again) to the mirror \`${mirror.name}\` ` +
        `(${mirror.url}); reject to skip this time. Mirror pushes need approval because \`${MIRROR_GATE}\` is in ` +
        "the project's gates.",
    });
  }

  /** A push blocked by its scan (task VM-869): one open item per repo/mirror/branch. */
  private blocked(job: Job, result: ScanResult): void {
    const repo = this.opts.repos.repos.get(String(job.params.repo_id));
    if (!repo || !result.scan || !this.opts.block) return;
    const mirror = String(job.params.mirror);
    const branch = String(job.params.branch || repo.merge_to);
    const title = scanTitle(repo.name, branch, mirror);
    if (this.openItem(repo.project_id, title)) return;
    const scan = result.scan;
    // A list, not a table: long paths and matches stay readable on a phone.
    const rows = scan.findings
      .slice(0, 50)
      .map(
        (f) =>
          `- **${f.rule}** in ${f.file ? `\`${f.file}\`${f.line ? ` line ${f.line}` : ''}` : 'the repo'}, commit ` +
          `\`${f.commit.slice(0, 12)}\`: ${f.match}`,
      );
    this.opts.block({
      project_id: repo.project_id,
      title,
      context:
        `The pre-push scan stopped the push of \`${repo.name}\` \`${branch}\` (\`${(result.sha ?? '').slice(0, 12)}\`) ` +
        `to the public mirror \`${mirror}\`: **${scanSummary(scan)}** (job ${job.id}).\n\n` +
        'Findings (matches redacted):\n\n' +
        rows.join('\n') +
        (scan.findings.length > rows.length ? `\n\n… ${scan.findings.length - rows.length} more in the job log.` : '') +
        '\n\nA real secret must be revoked, and the commits that carry it must leave the history before any push ' +
        '(a new commit that deletes it is not enough). **Fix and retry** files a task for a dev run; **Allow this ' +
        'once** pushes now with exactly these findings accepted; **Mark false positive** adds them to ' +
        '`mirrors.scan_allow` and pushes again.',
    });
  }

  private afterAnswer(item: Partial<InboxItem>): void {
    if (item.type !== 'approval' || typeof item.project_id !== 'string') return;
    if (item.gate === MIRROR_SCAN_GATE) return this.afterScanAnswer(item);
    if (item.gate !== MIRROR_GATE) return;
    if (item.answer?.option !== 'approve' || item.answer.by !== 'owner') return;
    const m = MIRROR_TITLE.exec(item.title ?? '');
    if (!m) return;
    const repo = this.opts.repos.repos.getByName(item.project_id, m[1]!);
    const mirror = repo?.mirrors.find((x) => x.name === m[3]);
    if (!repo || !mirror) {
      this.opts.log?.(`approved mirror push ${item.title ?? ''}: repo or mirror is gone`);
      return;
    }
    enqueueMirrorPush(this.opts.jobs, repo, mirror, m[2]!, 'owner');
  }

  /** Answers of a "mirror push blocked" item (owner only: the inbox refuses anyone else on this gate). */
  private afterScanAnswer(item: Partial<InboxItem>): void {
    const option = item.answer?.option;
    if (item.answer?.by !== 'owner' || !option || option === SCAN_DISMISS) return;
    const m = SCAN_TITLE.exec(item.title ?? '');
    const jobId = JOB_MARKER.exec(item.context ?? '')?.[1];
    const projectId = item.project_id!;
    const repo = m ? this.opts.repos.repos.getByName(projectId, m[1]!) : undefined;
    const mirror = repo?.mirrors.find((x) => x.name === m![3]);
    const job = jobId ? this.opts.repos.jobs.get(jobId) : undefined;
    const scan = (job?.result as ScanResult | null | undefined)?.scan;
    if (!m || !repo || !mirror || !scan) {
      this.opts.log?.(`mirror scan item ${item.title ?? ''}: repo, mirror or scan is gone`);
      return;
    }
    const branch = m[2]!;
    const fingerprints = scan.findings.map((f) => f.fingerprint);
    if (option === SCAN_FIX) {
      const list = scan.findings
        .slice(0, 50)
        .map((f) => `- ${findingLine(f)} (fingerprint \`${f.fingerprint}\`)`)
        .join('\n');
      const key = this.opts.fileTask?.(projectId, {
        title: `Remove what blocks the mirror push of ${repo.name} ${branch} to ${mirror.name}`.slice(0, 200),
        description:
          `The pre-push scan of the public mirror \`${mirror.name}\` (${mirror.url}) found ${scan.findings.length} ` +
          `problem(s) in the commits of \`${repo.name}\` \`${branch}\` the mirror does not have yet (job ${job!.id}, ` +
          `\`vibem job logs ${job!.id}\`):\n\n${list}\n\nFor each finding: a real secret is revoked/rotated first ` +
          '(file a controller request for the owner), then removed from the code; files that must never be public ' +
          '(core dumps, keys, large binaries) are removed and ignored. The commits are already merged, so the history ' +
          'that reaches the mirror still carries them: prepare the history rewrite (the owner pushes it, like VM-58) ' +
          'or, for a fake test value, add a `.gitleaksignore` entry with its fingerprint or change it to an obviously ' +
          'fake format. The next merge pushes the mirror again and scans the new range.',
        acceptance: [
          'every listed finding is fixed, rewritten out of the history (owner step) or allowed with a reason',
          'a mirror push of the branch passes the scan',
        ],
      });
      this.opts.log?.(`mirror scan fix task ${key ?? '(not filed)'} for ${repo.name} ${mirror.name}`);
      return;
    }
    if (option === SCAN_ALLOW_ONCE) {
      this.opts.events?.publish({
        type: 'repo.mirror_scan_allowed',
        actor: 'owner',
        project_id: projectId,
        summary: `owner allowed ${fingerprints.length} mirror scan finding(s) once for ${repo.name} ${branch} → ${mirror.name}`,
        data: { repo_id: repo.id, repo: repo.name, mirror: mirror.name, branch, job_id: job!.id, fingerprints },
      });
      enqueueMirrorPush(this.opts.jobs, repo, mirror, branch, 'owner', { allow: fingerprints });
      return;
    }
    if (option === SCAN_FALSE_POSITIVE) {
      // A denied path is accepted for the file, not one commit: later edits of the same file do not block again.
      const entries = scan.findings.map((f) =>
        f.kind === 'path' ? `*${f.fingerprint.slice(f.fingerprint.indexOf(':'))}` : f.fingerprint,
      );
      this.opts.allowFindings?.(projectId, entries);
      enqueueMirrorPush(this.opts.jobs, repo, mirror, branch, 'owner', {
        await_approval: mirror.public !== false && this.gated(projectId),
      });
    }
  }

  private afterJob(job: Job | undefined): void {
    if (job?.kind !== MIRROR_PUSH_JOB) return;
    const result = (job.result ?? {}) as ScanResult;
    if (job.status === 'succeeded' && result.status === 'awaiting_approval') return this.askApproval(job, result);
    if (job.status !== 'failed') return;
    if (result.status === 'blocked') return this.blocked(job, result);
    if (!this.opts.health) return;
    const repo = this.opts.repos.repos.get(String(job.params.repo_id));
    if (!repo) return;
    const mirror = String(job.params.mirror);
    const branch = String(job.params.branch || repo.merge_to);
    const project = this.opts.repos.projects.get(repo.project_id)?.name ?? repo.project_id;
    this.opts.health.raise({
      key: mirrorHealthKey(repo.id, mirror),
      project_id: repo.project_id,
      title: `${project}: push of ${repo.name} ${branch} to mirror ${mirror} failed`,
      context:
        `The mirror push job ${job.id} failed, so the mirror ${mirror} is behind ${repo.name} ${branch}.\n\n` +
        '```\n' +
        `${(job.error ?? 'no error recorded').slice(0, 3000)}\n` +
        '```\n\n' +
        `Push again after fixing it: \`vibem repo push-mirror ${repo.name} ${mirror}\` (or the next merge does it ` +
        'for an auto mirror). This item resolves itself when a push to this mirror succeeds.',
    });
  }

  private afterMirrored(payload: unknown): void {
    const data = payload as { repo_id?: string; mirror?: string; branch?: string; sha?: string } | null;
    if (!this.opts.health || !data?.repo_id || !data.mirror) return;
    this.opts.health.resolve(
      mirrorHealthKey(data.repo_id, data.mirror),
      `pushed ${data.branch ?? ''} ${data.sha?.slice(0, 12) ?? ''}`.trim(),
    );
  }

  private gated(projectId: string): boolean {
    const project = this.opts.repos.projects.get(projectId);
    if (!project) return true;
    try {
      return resolveConfig({
        global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides,
        project: project.config_overrides as ConfigOverrides,
      }).config.gates.includes(MIRROR_GATE);
    } catch {
      return true; // an invalid config never skips the gate
    }
  }
}
