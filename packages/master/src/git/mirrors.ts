/**
 * Push-only mirror remotes (SPEC §17.33, task 335). A repo's `mirrors[]` receive branches from VibeMachine, never the
 * other way. A push is the `mirror_push` master job: fetch the branch from the repo's remote into a master-side cache
 * (`<data>/mirror-cache/<repo id>.git`) with the repo's credential (generic remotes) or the provider's own identity,
 * then push it to the mirror without force, with the mirror's credential. A diverged mirror branch is reset only on the
 * owner's word or for a one-way mirror (`force`), with a lease on the head checked (task VM-1561).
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
 *
 * Cards follow pushes made without them (VM-2933, VM-3017): once the branch reached the mirror another way, its open
 * "diverged", "blocked" and approval items close with a note.
 *
 * Git LFS (task VM-2967, `mirror-lfs.ts`): the contents the pushed commits point to are copied to the mirror's LFS server
 * before the push; a mirror without LFS refuses commits that bring such files.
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
import { gitFailure } from '@vibem/node';
import { envCredentialHelper } from '@vibem/shared/node';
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
import { LfsUpstream } from './lfs-upstream.js';
import {
  copyLfsContents,
  fetchLfsFile,
  MirrorWithoutLfs,
  planLfsCopy,
  rangePointers,
  type LfsCopy,
} from './mirror-lfs.js';
import { parseCredential, repoCredential } from './remote-creds.js';
import { repoGit, type ProjectGit } from './providers.js';
import { reviewMoves } from './ref-events.js';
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
export type GitExec = (args: readonly string[], env?: Record<string, string>, signal?: AbortSignal) => Promise<string>;

export const hostGitExec: GitExec = (args, env = {}, signal) =>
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
        ...(signal ? { signal } : {}),
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error(cutMiddle(gitFailure(args, String(stderr || err.message)), 2000)));
        else resolve(stdout);
      },
    );
  });

/** `text` in at most `max` characters: a long one loses its middle, as git and ssh say last what failed (VM-2877). */
export function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max / 4);
  return `${text.slice(0, head)} … ${text.slice(text.length - (max - head - 3))}`;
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
  args.push('-c', `credential.helper=${envCredentialHelper('VIBEM_GIT_USER', 'VIBEM_GIT_PASS')}`);
  return { args, env: { VIBEM_GIT_USER: creds.username, VIBEM_GIT_PASS: creds.password } };
}

export interface MirrorPushOptions {
  repos: Pick<Repositories, 'repos' | 'projects' | 'config'>;
  git: Pick<GitProvider, 'gitCredential'>;
  /** Providers per project (task 411); preferred over `git`. */
  gitFor?: Pick<ProjectGit, 'forProject' | 'forRepo'>;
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
  /** Git LFS servers of the source and the mirror (VM-2967); the default asks http(s) remotes only. */
  lfs?: LfsUpstream;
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

/** A commit a mirror reset drops (task VM-1561). */
export interface DroppedCommit {
  sha: string;
  author: string;
  date: string;
  subject: string;
}

/** At most this many dropped commits are listed (the count is always exact). */
export const DROPPED_LIST_MAX = 50;

/** The commits `mirrorSha` has that `sha` lacks, newest first (at most {@link DROPPED_LIST_MAX}) and their count. */
export async function droppedCommits(
  exec: GitExec,
  repoDir: string,
  sha: string,
  mirrorSha: string,
): Promise<{ dropped: DroppedCommit[]; count: number }> {
  const range = `${sha}..${mirrorSha}`;
  const count = Number((await exec(['-C', repoDir, 'rev-list', '--count', range])).trim()) || 0;
  const out = await exec([
    '-C',
    repoDir,
    'log',
    `--max-count=${DROPPED_LIST_MAX}`,
    '--format=%H%x1f%an%x1f%cI%x1f%s',
    range,
  ]);
  const dropped = out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [c = '', author = '', date = '', subject = ''] = line.split('\x1f');
      return { sha: c, author, date, subject: subject.slice(0, 200) };
    });
  return { dropped, count };
}

/** One line of a dropped commit. */
export const droppedLine = (c: DroppedCommit) =>
  `${c.sha.slice(0, 12)} ${c.date.slice(0, 16)} ${c.author}: ${c.subject}`;

/** The oid `ls-remote` lists for `ref`, else ''. */
function remoteOid(listing: string, ref: string): string {
  for (const line of listing.split('\n')) {
    const [oid, name] = line.trim().split(/\s+/);
    if (name === ref && oid && /^[0-9a-f]{40,64}$/.test(oid)) return oid;
  }
  return '';
}

/** A push that fails for good with what it found as its result (blocked by the scan, a diverged mirror). */
class PermanentFailure extends Error {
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
 *
 * A diverged mirror branch (task VM-1561: the mirror has commits the source lacks) fails the job at once with result
 * `status: diverged` (`mirror_sha`, `dropped`, `dropped_count`), before the scan; the trigger asks the owner (gate
 * `mirror_reset`). `reset_from` (the mirror head the owner saw) or the mirror's `force` setting overwrite it instead,
 * with a lease on that head: the result gets `reset {from, dropped, dropped_count}` and `repo.mirror_reset` is logged.
 *
 * A cancel stops it at any step before the push (VM-2451). A push that has begun is let finish, and the job's log says
 * that the commits went out.
 */
export function mirrorPushRunner(opts: MirrorPushOptions): JobRunner {
  const run = opts.exec ?? hostGitExec;
  const scanner = opts.gitleaks ?? hostGitleaks();
  const lfs = opts.lfs ?? new LfsUpstream();
  return async ({ job, params, log, signal }) => {
    // A cancel (or the master's shutdown) ends the git or gitleaks process at work and lets no further one start.
    const stopped = () => new Error(`stopped before the push to the mirror (${String(signal.reason)})`);
    const unlessStopped = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (signal.aborted) throw stopped();
      try {
        return await fn();
      } catch (err) {
        throw signal.aborted ? stopped() : err;
      }
    };
    const exec: GitExec = (args, env) => unlessStopped(() => run(args, env, signal));
    const gitleaks: GitleaksRunner = {
      version: () => scanner.version(),
      scan: (dir, logOpts, config) => unlessStopped(() => scanner.scan(dir, logOpts, config, signal)),
      scanDir: (dir, config) => unlessStopped(() => scanner.scanDir(dir, config, signal)),
    };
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
      return opts.vault.reveal(name);
    };
    // An SSH source's credential is its key (sshSource), not a username/password.
    const source: Creds = viaSsh
      ? null
      : await repoCredential(repo, {
          reveal,
          provider: () => (opts.gitFor ? repoGit(opts.gitFor, repo) : opts.git).gitCredential?.(),
        });
    const target: Creds = mirror.credential ? parseCredential(reveal(mirror.credential)) : null;

    await mkdir(opts.cacheDir, { recursive: true });
    const cache = join(opts.cacheDir, `${repo.id}.git`);
    await exec(['init', '--quiet', '--bare', cache]).catch(() => '');
    const src = credentialArgs(source);
    // A tag (VM-1389) travels as itself: `refs/tags/<name>` in the cache and on the mirror.
    const ref = branch.startsWith(TAG_REF) ? branch : `refs/heads/${branch}`;
    const sshSource = viaSsh ? opts.sshSource!(repo) : null;
    log(`fetch ${refLabel(branch)} from ${repo.remote}`);
    const refspec = `+${ref}:${ref}`;
    await step(`fetch of ${branch} from ${repo.remote} failed`, branch, () =>
      sshSource
        ? withSshGit(opts.ssh!, sshSource, ({ env, transport }) =>
            exec([...transport, '-C', cache, 'fetch', '--quiet', repo.remote, refspec], env),
          )
        : exec([...src.args, '-C', cache, 'fetch', '--quiet', repo.remote, refspec], src.env),
    );
    const sha = (await exec(['-C', cache, 'rev-parse', `${ref}^{commit}`])).trim();
    const dst = credentialArgs(target);
    const base = { repo: repo.name, mirror: mirror.name, branch, sha };
    const awaitApproval = params.await_approval === true;

    // Pre-push scan (task VM-869): what the mirror lacks = the tip minus every mirror head we have.
    const heads = await step(`listing the branches of mirror ${mirror.name} (${mirror.url}) failed`, branch, () =>
      exec([...dst.args, 'ls-remote', '--heads', mirror.url], dst.env),
    );
    // A diverged mirror branch (VM-1561): reset only on the owner's word (`reset_from`) or a one-way mirror (`force`).
    const mirrorSha = branch.startsWith(TAG_REF) ? '' : remoteOid(heads, ref);
    if (awaitApproval && mirrorSha === sha) {
      // Pushed another way meanwhile (VM-3017): there is nothing to ask the owner for.
      log(`mirror ${mirror.name} ${branch} is already at ${sha.slice(0, 12)}: nothing to push`);
      return { status: 'up_to_date', ...base };
    }
    let reset: { from: string; dropped: DroppedCommit[]; dropped_count: number } | null = null;
    const behind =
      !!mirrorSha &&
      mirrorSha !== sha &&
      !(await exec(['-C', cache, 'merge-base', '--is-ancestor', mirrorSha, sha]).then(
        () => true,
        () => false,
      ));
    if (behind) {
      await step(`fetch of ${branch} from mirror ${mirror.name} (${mirror.url}) failed`, branch, () =>
        exec(
          [
            ...dst.args,
            '-C',
            cache,
            'fetch',
            '--quiet',
            mirror.url,
            `+${ref}:refs/vibem-mirror/${mirror.name}/${branch}`,
          ],
          dst.env,
        ),
      );
      const { dropped, count } = await droppedCommits(exec, cache, sha, mirrorSha);
      const resetFrom = typeof params.reset_from === 'string' ? params.reset_from : '';
      const list = dropped.map((c) => `- ${droppedLine(c)}`).join('\n');
      const more = count > dropped.length ? `\n- … ${count - dropped.length} more` : '';
      const diverged = {
        ...base,
        mirror_sha: mirrorSha,
        dropped: dropped as unknown as JsonObject[],
        dropped_count: count,
      };
      if (resetFrom && resetFrom !== mirrorSha) {
        throw new PermanentFailure(
          `reset of ${branch} on mirror ${mirror.name} refused: the mirror moved to ${mirrorSha.slice(0, 12)} since ` +
            `${resetFrom.slice(0, 12)} was shown; it would now drop ${count} commit(s):\n${list}${more}\n\nCheck them ` +
            `and reset from ${mirrorSha}.`,
          { status: 'diverged', ...diverged },
        );
      }
      if (!resetFrom && mirror.force !== true) {
        throw new PermanentFailure(
          `mirror ${mirror.name} ${branch} has diverged: it is at ${mirrorSha.slice(0, 12)}, which has ${count} ` +
            `commit(s) the source's ${sha.slice(0, 12)} lacks:\n${list}${more}\n\nMirror pushes never force on ` +
            'their own. The inbox item resets the mirror to the source (dropping these commits) with your approval; ' +
            `or \`vibem repo push-mirror ${repo.name} ${mirror.name}${branch === repo.merge_to ? '' : ` --branch ${branch}`} ` +
            `--reset ${mirrorSha}\`; a one-way mirror can always force (\`vibem repo mirror set ${repo.name} ` +
            `${mirror.name} --force\`).`,
          { status: 'diverged', ...diverged },
        );
      }
      reset = { from: mirrorSha, dropped, dropped_count: count };
      log(
        `mirror ${mirror.name} ${branch} diverged at ${mirrorSha.slice(0, 12)}: resetting it to the source ` +
          `(${resetFrom ? "the owner's reset" : 'one-way mirror'}) drops ${count} commit(s):`,
      );
      for (const c of dropped) log(`dropped: ${droppedLine(c)}`);
      if (more) log(`dropped: … ${count - dropped.length} more`);
    }

    const exclude: string[] = [];
    for (const oid of new Set(heads.split('\n').map((l) => l.split(/\s+/)[0] ?? ''))) {
      if (!/^[0-9a-f]{40,64}$/.test(oid) || exclude.length >= 100) continue;
      const known = await exec(['-C', cache, 'cat-file', '-e', `${oid}^{commit}`]).then(
        () => true,
        () => false,
      );
      if (known) exclude.push(oid);
    }
    // Git LFS contents the push takes along (VM-2967); the scan reads them too (VM-2973).
    const upstream = (url: string, creds: Creds) => ({
      url,
      project: repo.project_id,
      ...(creds
        ? { authorization: `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}` }
        : {}),
    });
    const copy: LfsCopy = {
      lfs,
      source: sshSource ? { ssh: sshSource, project: repo.project_id } : upstream(repo.remote, source),
      mirror: upstream(mirror.url, target),
      signal,
      log,
    };
    const lfsStep = `Git LFS files of ${refLabel(branch)} for mirror ${mirror.name} (${mirror.url}) failed`;
    const pointers = await unlessStopped(() => rangePointers(exec, cache, sha, exclude, signal));
    const files = await step(lfsStep, branch, () => unlessStopped(() => planLfsCopy(copy, pointers))).catch(
      (err: Error) => {
        // Trying again changes nothing.
        if (err.cause instanceof MirrorWithoutLfs)
          throw new PermanentFailure(err.message, { status: 'no_lfs', ...base });
        throw err;
      },
    );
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
      lfs: {
        files,
        fetch: (file, dest) => step(lfsStep, branch, () => unlessStopped(() => fetchLfsFile(copy, file, dest))),
      },
      log,
    });
    if (signal.aborted) throw stopped();
    for (const f of scan.findings) log(`finding: ${findingLine(f)} [${f.fingerprint}]`);
    if (scan.allowed)
      log(
        `${scan.allowed} finding(s) allowed (scan_allow, .gitleaksignore${once.length ? ', allowed once by the owner' : ''})`,
      );
    log(scanSummary(scan));
    const scanJson = scan as unknown as JsonObject;
    if (scan.status === 'findings') {
      throw new PermanentFailure(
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
    if (awaitApproval) {
      log(`clean: waiting for the owner's approval (${MIRROR_GATE})`);
      return { status: 'awaiting_approval', ...base, scan: scanJson };
    }
    // Before the refs (VM-2967): the mirror never holds a pointer whose contents are still on their way.
    await step(lfsStep, branch, () => unlessStopped(() => copyLfsContents(copy, files)));
    log(`push ${refLabel(branch)} (${sha.slice(0, 12)}) to mirror ${mirror.name} ${mirror.url}`);
    // Without the signal: a push that is cut off may have arrived or not, one that ends says so.
    if (signal.aborted) throw stopped();
    await step(`push of ${refLabel(branch)} to mirror ${mirror.name} (${mirror.url}) failed`, branch, () =>
      run(
        [
          ...dst.args,
          '-C',
          cache,
          'push',
          '--quiet',
          // A reset leases the head that was checked: a mirror that moved again since is not overwritten.
          ...(reset ? [`--force-with-lease=${ref}:${reset.from}`] : []),
          mirror.url,
          `${ref}:${ref}`,
        ],
        dst.env,
      ),
    ).catch((err: unknown) => {
      if (signal.aborted) log(`the push had begun and failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    });
    if (signal.aborted) {
      log(`stopped too late (${String(signal.reason)}): the push had begun, ${sha} is on mirror ${mirror.name}`);
    }
    const resetJson = reset ? { reset: reset as unknown as JsonObject } : {};
    if (reset) {
      opts.events?.publish({
        type: 'repo.mirror_reset',
        actor: job.created_by === 'owner' ? 'owner' : 'system',
        project_id: repo.project_id,
        summary:
          `${repo.name} ${branch} on mirror ${mirror.name} reset from ${reset.from.slice(0, 12)} to ` +
          `${sha.slice(0, 12)}: ${reset.dropped_count} commit(s) dropped`,
        data: {
          repo_id: repo.id,
          repo: repo.name,
          mirror: mirror.name,
          branch,
          sha,
          from: reset.from,
          dropped_count: reset.dropped_count,
          dropped: reset.dropped as unknown as JsonObject[],
          job_id: job.id,
        },
      });
    }
    opts.events?.publish({
      type: 'repo.mirrored',
      actor: 'system',
      project_id: repo.project_id,
      summary: `${repo.name} ${refLabel(branch)} pushed to mirror ${mirror.name} (${sha.slice(0, 12)}; ${scanSummary(scan)})`,
      data: { repo_id: repo.id, repo: repo.name, mirror: mirror.name, branch, sha, scan: scanJson },
    });
    return { status: 'pushed', ...base, scan: scanJson, ...resetJson };
  };
}

/** Queues a mirror push (`reuseQueued` would match any queued push of the project, so none is reused). */
export function enqueueMirrorPush(
  jobs: Pick<JobService, 'enqueue'>,
  repo: Repo,
  mirror: RepoMirror,
  branch: string,
  createdBy: string,
  extra: { await_approval?: boolean; allow?: string[]; reset_from?: string } = {},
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
      ...(extra.reset_from ? { reset_from: extra.reset_from } : {}),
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
/** Gate of the "mirror diverged" items (task VM-1561): raised by the master only, answered by the owner only. */
export const MIRROR_RESET_GATE = 'mirror_reset';
export const RESET_MIRROR = 'reset';
export const RESET_LEAVE = 'leave';
export const MIRROR_RESET_OPTIONS = [
  {
    key: RESET_MIRROR,
    label: 'Reset mirror to source',
    description:
      "Force-push the source's branch to the mirror, dropping the listed commits (only while the mirror is still at " +
      'the head shown; recorded in the activity log).',
  },
  { key: RESET_LEAVE, label: 'Leave diverged', description: 'Do nothing; the mirror stays behind until it is fixed.' },
];
const resetTitle = (repo: string, branch: string, mirror: string) => `Mirror diverged: ${repo} ${branch} on ${mirror}`;
const RESET_TITLE = /^Mirror diverged: (\S+) (\S+) on (\S+)$/;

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
  /** Opens a "mirror diverged" item (gate {@link MIRROR_RESET_GATE}, {@link MIRROR_RESET_OPTIONS}; VM-1561). */
  askReset?: (input: { project_id: string; title: string; context: string }) => void;
  /** "Fix and retry": files the prefilled task. */
  fileTask?: (projectId: string, input: { title: string; description: string; acceptance: string[] }) => string;
  /** "Mark false positive": adds the fingerprints to the project's `mirrors.scan_allow` (as the owner). */
  allowFindings?: (projectId: string, fingerprints: string[]) => void;
  /** Audit trail of the owner's one-off allowances; tells the UI about cards that closed on their own. */
  events?: Pick<EventBus, 'publish'>;
  /** Health items of failed mirror pushes (task VM-59); none without it. */
  health?: Pick<HealthItems, 'raise' | 'resolve'>;
  log?: (msg: string) => void;
}

/** Key of a mirror's "push failed" health item. */
export const mirrorHealthKey = (repoId: string, mirror: string) => `mirror:${repoId}:${mirror.toLowerCase()}`;

type ScanResult = {
  status?: string;
  sha?: string;
  scan?: MirrorScan;
  mirror_sha?: string;
  dropped?: DroppedCommit[];
  dropped_count?: number;
};

/** The findings of a scan as one comparable text; undefined without a scan. */
const fingerprintsOf = (scan: MirrorScan | undefined): string | undefined =>
  scan &&
  scan.findings
    .map((f) => f.fingerprint)
    .sort()
    .join('\n');

/**
 * Auto mirror pushes after merges (`run.merged` and `task.merged` with a new `merge_to` head) and approved `push_public` items of
 * mirror pushes (`inbox.answered`); health items for mirror pushes that failed for good (`job.finished`), resolved by
 * the mirror's next `repo.mirrored`. Task VM-869: under `push_public` an auto push first runs as a scan-only job and
 * the approval is asked once it comes back clean (its card shows the scan); a push blocked by the scan opens a
 * "mirror push blocked" item instead of a health item, and its answers act (fix task, allow once, false positive).
 * A "mirror diverged" or "mirror push blocked" item closes on the next `repo.mirrored` of its branch too (VM-2933,
 * VM-3017), an approval once a check finds the mirror at the branch's head.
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
      if (row?.type === 'run.merged' && row.project_id) this.afterRunMerge(row.project_id, row.data);
      else if (row?.type === 'task.merged' && row.project_id) this.afterReviewMerge(row.project_id, row.data);
      else if (row?.type === 'repo.mirrored') this.afterMirrored(row.data);
      else if (event.type === 'job.finished') this.afterJob((event.data as { job?: Job } | undefined)?.job);
      else if (event.type === 'inbox.answered') this.afterAnswer(event.data as Partial<InboxItem>);
    } catch (err) {
      this.opts.log?.(`mirror trigger failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Whether the master's own card `title` of `gate` is open: anyone may file an item under the same title. */
  private openItem(projectId: string, gate: string, title: string): boolean {
    return this.openCards(projectId, gate, title).length > 0;
  }

  private openCards(projectId: string, gate: string, title: string): InboxItem[] {
    return this.opts.repos.inbox
      .list({ status: 'open', type: 'approval' })
      .filter((i) => i.project_id === projectId && i.title === title && i.gate === gate && i.created_by === 'system');
  }

  /** Resolves a card of the master that needs no answer anymore; the note at its end says why. */
  private closeCard(card: InboxItem, note: string): void {
    const closed = this.opts.repos.inbox.update(card.id, {
      status: 'resolved',
      context: `${card.context}\n\nNo longer needed: ${note}.`.slice(0, 65_536),
    });
    this.opts.events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      ...(card.project_id ? { project_id: card.project_id } : {}),
      summary: `${card.title} (no longer needed)`,
      data: (closed ?? card) as unknown as JsonObject,
    });
  }

  /** The result of the job a card was opened for; undefined when the job is gone. */
  private cardResult(card: Partial<InboxItem>): ScanResult | undefined {
    const jobId = JOB_MARKER.exec(card.context ?? '')?.[1];
    return ((jobId && this.opts.repos.jobs.get(jobId)?.result) || undefined) as ScanResult | undefined;
  }

  private afterRunMerge(projectId: string, payload: unknown): void {
    const data = payload as { repo?: string; base?: string; result?: { status?: string } } | null;
    const status = data?.result?.status;
    if (!data?.repo || (status !== 'merged' && status !== 'fast_forward')) return;
    this.afterMove(projectId, data.repo, data.base);
  }

  /** A task's work merged when it went to review (VM-2291): the end of its run finds nothing left to merge. */
  private afterReviewMerge(projectId: string, payload: unknown): void {
    for (const move of reviewMoves(payload)) this.afterMove(projectId, move.repo, move.base);
  }

  private afterMove(projectId: string, repoName: string, base: string | undefined): void {
    const repo = this.opts.repos.repos.getByName(projectId, repoName);
    if (repo && base === repo.merge_to) this.pushAuto(repo, repo.merge_to);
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
      // A check at work may have fetched the branch before this merge and close that approval (VM-3017): scan then too.
      if (
        this.openItem(repo.project_id, MIRROR_GATE, mirrorTitle(repo.name, branch, mirror.name)) &&
        !this.jobAtWork(repo, mirror.name, branch)
      )
        continue;
      enqueueMirrorPush(this.opts.jobs, repo, mirror, branch, 'system', { await_approval: true });
    }
  }

  private jobAtWork(repo: Repo, mirror: string, branch: string): boolean {
    return this.opts.repos.jobs
      .list({ project_id: repo.project_id, kind: MIRROR_PUSH_JOB, status: 'running' })
      .some(
        (j) =>
          j.params.repo_id === repo.id &&
          j.params.mirror === mirror &&
          String(j.params.branch || repo.merge_to) === branch,
      );
  }

  /** The approval of a clean scan-only job (task VM-869): the card shows the scan. */
  private askApproval(job: Job, result: ScanResult): void {
    const repo = this.opts.repos.repos.get(String(job.params.repo_id));
    const mirror = repo?.mirrors.find((m) => m.name === job.params.mirror);
    if (!repo || !mirror) return;
    const branch = String(job.params.branch || repo.merge_to);
    const title = mirrorTitle(repo.name, branch, mirror.name);
    if (this.openItem(repo.project_id, MIRROR_GATE, title)) return;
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

  /**
   * A push blocked by its scan (task VM-869): one open item per repo/mirror/branch. Other findings than the open item
   * lists get a new one (VM-3017): "Allow this once" and "Mark false positive" act on the findings the owner saw.
   */
  private blocked(job: Job, result: ScanResult): void {
    const repo = this.opts.repos.repos.get(String(job.params.repo_id));
    if (!repo || !result.scan || !this.opts.block) return;
    const mirror = String(job.params.mirror);
    const branch = String(job.params.branch || repo.merge_to);
    const title = scanTitle(repo.name, branch, mirror);
    const scan = result.scan;
    const found = fingerprintsOf(scan);
    const open = this.openCards(repo.project_id, MIRROR_SCAN_GATE, title);
    const same = (card: InboxItem) =>
      card.context.includes(`(job ${job.id})`) || fingerprintsOf(this.cardResult(card)?.scan) === found;
    if (open.some(same)) return;
    for (const old of open)
      this.closeCard(old, `a later push (job ${job.id}) was blocked by other findings, a new item lists them`);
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
    if (item.gate === MIRROR_RESET_GATE) return this.afterResetAnswer(item);
    // Runs may file approvals of this gate too: only the master's own card pushes.
    if (item.gate !== MIRROR_GATE || item.created_by !== 'system') return;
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

  /**
   * A mirror branch that diverged (task VM-1561): one open owner-only item per repo/mirror/branch listing the commits
   * a reset drops. Answered "reset", the push runs again with `reset_from` = the head shown. A mirror that moved since
   * gets a new item (VM-2933): changing the open one would let an answer to the old list drop commits it never showed.
   */
  private diverged(job: Job, result: ScanResult): void {
    const repo = this.opts.repos.repos.get(String(job.params.repo_id));
    if (!repo || !result.mirror_sha || !this.opts.askReset) return;
    const mirror = String(job.params.mirror);
    const branch = String(job.params.branch || repo.merge_to);
    const title = resetTitle(repo.name, branch, mirror);
    const head = `Mirror head: \`${result.mirror_sha}\`.`;
    const open = this.openCards(repo.project_id, MIRROR_RESET_GATE, title);
    if (open.some((i) => i.context.includes(head))) return;
    for (const old of open)
      this.closeCard(old, `the mirror moved to \`${result.mirror_sha.slice(0, 12)}\`, a new item lists its commits`);
    const dropped = result.dropped ?? [];
    const count = result.dropped_count ?? dropped.length;
    const url = repo.mirrors.find((m) => m.name === mirror)?.url ?? '';
    this.opts.askReset({
      project_id: repo.project_id,
      title,
      context:
        `The push of \`${repo.name}\` \`${branch}\` (\`${(result.sha ?? '').slice(0, 12)}\`) to the mirror ` +
        `\`${mirror}\`${url ? ` (${url})` : ''} was rejected: the mirror's \`${branch}\` is at ` +
        `\`${result.mirror_sha.slice(0, 12)}\`, which has **${count} commit(s)** the source lacks (job ${job.id}). ` +
        'Mirror pushes never force on their own, so the mirror stays behind.\n\n' +
        'A reset drops these commits from the mirror:\n\n' +
        dropped
          .map(
            (c) => `- \`${c.sha.slice(0, 12)}\` ${c.date.slice(0, 10)} ${c.author ? `${c.author}: ` : ''}${c.subject}`,
          )
          .join('\n') +
        (count > dropped.length ? `\n- … ${count - dropped.length} more (\`vibem job logs ${job.id}\`)` : '') +
        `\n\n${head}\n\n` +
        '**Reset mirror to source** force-pushes the source branch while the mirror is still at that head ' +
        '(recorded in Activity); **Leave diverged** does nothing. Whoever wrote these commits to the mirror should ' +
        'push to the source instead; a one-way mirror can always force: ' +
        `\`vibem repo mirror set ${repo.name} ${mirror} --force\`.`,
    });
  }

  /** Answers of a "mirror diverged" item (owner only: the inbox refuses anyone else on this gate). */
  private afterResetAnswer(item: Partial<InboxItem>): void {
    if (item.answer?.by !== 'owner' || item.answer.option !== RESET_MIRROR) return;
    const m = RESET_TITLE.exec(item.title ?? '');
    const repo = m ? this.opts.repos.repos.getByName(item.project_id!, m[1]!) : undefined;
    const mirror = repo?.mirrors.find((x) => x.name === m![3]);
    const from = this.cardResult(item)?.mirror_sha;
    if (!m || !repo || !mirror || !from) {
      this.opts.log?.(`mirror reset item ${item.title ?? ''}: repo, mirror or job is gone`);
      return;
    }
    enqueueMirrorPush(this.opts.jobs, repo, mirror, m[2]!, 'owner', { reset_from: from });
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
          'that reaches the mirror still carries them: prepare the history rewrite (the owner pushes it) ' +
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
    if (job.status === 'succeeded' && result.status === 'awaiting_approval') {
      this.closeCards(job, MIRROR_SCAN_GATE, scanTitle, 'a later scan of the branch came back clean');
      return this.askApproval(job, result);
    }
    if (job.status === 'succeeded' && result.status === 'up_to_date') {
      const note = `the mirror already has the branch as it is now (\`${result.sha?.slice(0, 12) ?? ''}\`)`;
      this.closeCards(job, MIRROR_GATE, mirrorTitle, note);
      this.closeCards(job, MIRROR_SCAN_GATE, scanTitle, note);
      return;
    }
    if (job.status !== 'failed') return;
    if (result.status === 'blocked') return this.blocked(job, result);
    if (result.status === 'diverged' && this.opts.askReset) return this.diverged(job, result);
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
    if (!data?.repo_id || !data.mirror) return;
    this.opts.health?.resolve(
      mirrorHealthKey(data.repo_id, data.mirror),
      `pushed ${data.branch ?? ''} ${data.sha?.slice(0, 12) ?? ''}`.trim(),
    );
    // The branch went out, so it no longer diverges and nothing blocks it: reset or pushed on the Repos page or the CLI,
    // or fixed by hand (VM-2933, VM-3017). One push at a time (the job queue), so this one is newer than its cards.
    const repo = this.opts.repos.repos.get(data.repo_id);
    if (!repo || !data.branch) return;
    const { branch, mirror: name } = data;
    const pushed = `\`${branch}\` was pushed to the mirror (\`${data.sha?.slice(0, 12) ?? ''}\`)`;
    const about = { params: { repo_id: repo.id, mirror: name, branch } };
    this.closeCards(about, MIRROR_RESET_GATE, resetTitle, pushed);
    this.closeCards(about, MIRROR_SCAN_GATE, scanTitle, pushed);
    if (!this.openItem(repo.project_id, MIRROR_GATE, mirrorTitle(repo.name, branch, name))) return;
    // A tag never moves. A branch may have: merges ask for no scan while its approval is open, so a check compares the
    // heads and closes the approval only when the mirror is not behind.
    if (branch.startsWith(TAG_REF)) return this.closeCards(about, MIRROR_GATE, mirrorTitle, pushed);
    const mirror = repo.mirrors.find((m) => m.name === name);
    if (mirror) enqueueMirrorPush(this.opts.jobs, repo, mirror, branch, 'system', { await_approval: true });
  }

  /** Closes the master's open cards of one kind about the repo, mirror and branch of a push. */
  private closeCards(
    { params }: Pick<Job, 'params'>,
    gate: string,
    titleOf: (repo: string, branch: string, mirror: string) => string,
    note: string,
  ): void {
    const repo = this.opts.repos.repos.get(String(params.repo_id));
    if (!repo) return;
    const title = titleOf(repo.name, String(params.branch || repo.merge_to), String(params.mirror));
    for (const card of this.openCards(repo.project_id, gate, title)) this.closeCard(card, note);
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
