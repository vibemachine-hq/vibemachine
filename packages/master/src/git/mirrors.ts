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
 * Failures (task VM-59): the job error names the step (fetch from the source or push to the mirror), keeps git's
 * `remote:` lines (GitHub push protection explains itself there) and adds a hint for the usual causes (credential,
 * token scope, non-fast-forward, branch protection, push protection). A mirror push that fails for good raises a
 * `health` item at once (key `mirror:<repo id>:<mirror>`); the mirror's next successful push resolves it.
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
  type Job,
  type JsonObject,
  type Repo,
  type RepoMirror,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { HealthItems } from '../inbox/health.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import { parseCredential } from './remote-creds.js';
import type { ProjectGit } from './providers.js';

export const MIRROR_PUSH_JOB = 'mirror_push';
/** The gate mirror pushes go through. */
export const MIRROR_GATE = 'push_public';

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
        maxBuffer: 16 * 1024 * 1024,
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
  repos: Pick<Repositories, 'repos' | 'projects'>;
  git: Pick<GitProvider, 'gitCredential'>;
  /** Providers per project (task 411); preferred over `git`. */
  gitFor?: Pick<ProjectGit, 'forProject'>;
  vault?: { reveal(name: string): string };
  /** Cache of fetched sources (`<data>/mirror-cache`). */
  cacheDir: string;
  events?: EventBus;
  exec?: GitExec;
}

/** The `mirror_push` job: params `{repo_id, mirror, branch}`; result `{repo, mirror, branch, sha}`. */
export function mirrorPushRunner(opts: MirrorPushOptions): JobRunner {
  const exec = opts.exec ?? hostGitExec;
  return async ({ params, log }) => {
    const repo = opts.repos.repos.get(String(params.repo_id));
    if (!repo) throw new Error('repo not found');
    const mirror = repo.mirrors.find((m) => m.name === params.mirror);
    if (!mirror) throw new Error(`repo ${repo.name} has no mirror ${String(params.mirror)}`);
    const branch = String(params.branch || repo.merge_to);
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(branch) || branch.includes('..')) {
      throw new Error(`invalid branch ${branch}`);
    }
    if (!/^https?:\/\//i.test(repo.remote)) throw new Error(`repo ${repo.name} has no http(s) remote`);
    const reveal = (name: string) => {
      if (!opts.vault) throw new Error('the secrets vault is not available');
      return parseCredential(opts.vault.reveal(name));
    };
    const source: Creds = repo.credential
      ? reveal(repo.credential)
      : ((await (opts.gitFor?.forProject(repo.project_id) ?? opts.git).gitCredential?.()) ?? null);
    const target: Creds = mirror.credential ? reveal(mirror.credential) : null;

    await mkdir(opts.cacheDir, { recursive: true });
    const cache = join(opts.cacheDir, `${repo.id}.git`);
    await exec(['init', '--quiet', '--bare', cache]).catch(() => '');
    const src = credentialArgs(source);
    log(`fetch ${branch} from ${repo.remote}`);
    await step(`fetch of ${branch} from ${repo.remote} failed`, branch, () =>
      exec(
        [...src.args, '-C', cache, 'fetch', '--quiet', repo.remote, `+refs/heads/${branch}:refs/heads/${branch}`],
        src.env,
      ),
    );
    const sha = (await exec(['-C', cache, 'rev-parse', `refs/heads/${branch}`])).trim();
    const dst = credentialArgs(target);
    log(`push ${branch} (${sha.slice(0, 12)}) to mirror ${mirror.name} ${mirror.url}`);
    await step(`push of ${branch} to mirror ${mirror.name} (${mirror.url}) failed`, branch, () =>
      exec(
        [...dst.args, '-C', cache, 'push', '--quiet', mirror.url, `refs/heads/${branch}:refs/heads/${branch}`],
        dst.env,
      ),
    );
    opts.events?.publish({
      type: 'repo.mirrored',
      actor: 'system',
      project_id: repo.project_id,
      summary: `${repo.name} ${branch} pushed to mirror ${mirror.name} (${sha.slice(0, 12)})`,
      data: { repo_id: repo.id, repo: repo.name, mirror: mirror.name, branch, sha },
    });
    return { repo: repo.name, mirror: mirror.name, branch, sha } as JsonObject;
  };
}

/** Queues a mirror push (`reuseQueued` would match any queued push of the project, so none is reused). */
export function enqueueMirrorPush(
  jobs: Pick<JobService, 'enqueue'>,
  repo: Repo,
  mirror: RepoMirror,
  branch: string,
  createdBy: string,
) {
  return jobs.enqueue({
    kind: MIRROR_PUSH_JOB,
    scope: 'project',
    project_id: repo.project_id,
    runs_on: 'master',
    params: { repo_id: repo.id, mirror: mirror.name, branch },
    max_attempts: 2,
    created_by: createdBy,
  });
}

export interface MirrorTriggerOptions {
  repos: Pick<Repositories, 'repos' | 'projects' | 'config' | 'inbox'>;
  jobs: Pick<JobService, 'enqueue'>;
  /** Opens the approval item (InboxService.create as the system). */
  ask: (input: { project_id: string; title: string; context: string }) => void;
  /** Health items of failed mirror pushes (task VM-59); none without it. */
  health?: Pick<HealthItems, 'raise' | 'resolve'>;
  log?: (msg: string) => void;
}

/** Key of a mirror's "push failed" health item. */
export const mirrorHealthKey = (repoId: string, mirror: string) => `mirror:${repoId}:${mirror.toLowerCase()}`;

/**
 * Auto mirror pushes after merges (`run.merged` with a new `merge_to` head) and approved `push_public` items of
 * mirror pushes (`inbox.answered`); health items for mirror pushes that failed for good (`job.finished`), resolved by
 * the mirror's next `repo.mirrored`.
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

  private afterMerge(projectId: string, payload: unknown): void {
    const data = payload as { repo?: string; base?: string; result?: { status?: string } } | null;
    const status = data?.result?.status;
    if (!data?.repo || (status !== 'merged' && status !== 'fast_forward')) return;
    const repo = this.opts.repos.repos.getByName(projectId, data.repo);
    if (!repo || data.base !== repo.merge_to) return;
    const gated = this.gated(repo.project_id);
    for (const mirror of repo.mirrors.filter((m) => m.auto)) {
      if (!gated) {
        enqueueMirrorPush(this.opts.jobs, repo, mirror, repo.merge_to, 'system');
        continue;
      }
      const title = mirrorTitle(repo.name, repo.merge_to, mirror.name);
      const open = this.opts.repos.inbox
        .list({ status: 'open', type: 'approval' })
        .some((i) => i.project_id === repo.project_id && i.title === title);
      if (open) continue;
      this.opts.ask({
        project_id: repo.project_id,
        title,
        context:
          `VibeMachine merged into \`${repo.merge_to}\` of repo \`${repo.name}\`. Approve to push \`${repo.merge_to}\` ` +
          `(as it is when you approve) to the mirror \`${mirror.name}\` (${mirror.url}); reject to skip this time. ` +
          `Mirror pushes need approval because \`${MIRROR_GATE}\` is in the project's gates.`,
      });
    }
  }

  private afterAnswer(item: Partial<InboxItem>): void {
    if (item.type !== 'approval' || item.gate !== MIRROR_GATE || typeof item.project_id !== 'string') return;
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

  private afterJob(job: Job | undefined): void {
    if (!this.opts.health || job?.kind !== MIRROR_PUSH_JOB || job.status !== 'failed') return;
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
