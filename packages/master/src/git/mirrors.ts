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
  type JsonObject,
  type Repo,
  type RepoMirror,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import { parseCredential } from './remote-creds.js';
import type { ProjectGit } from './providers.js';

export const MIRROR_PUSH_JOB = 'mirror_push';
/** The gate mirror pushes go through. */
export const MIRROR_GATE = 'push_public';

const mirrorTitle = (repo: string, branch: string, mirror: string) => `Push ${repo} ${branch} to mirror ${mirror}`;
const MIRROR_TITLE = /^Push (\S+) (\S+) to mirror (\S+)$/;

type Creds = { username: string; password: string } | null;

/** Runs git without the host's config, prompts or non-http transports; credentials only via env. */
export type GitExec = (args: readonly string[], env?: Record<string, string>) => Promise<string>;

const hostGitExec: GitExec = (args, env = {}) =>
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
        timeout: 10 * 60_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              `git ${args.find((a) => !a.startsWith('-')) ?? ''} failed: ${String(stderr || err.message)
                .trim()
                .slice(0, 500)}`,
            ),
          );
        else resolve(stdout);
      },
    );
  });

/** Inline credential helper reading `$VIBEM_GIT_USER`/`$VIBEM_GIT_PASS` (nothing on argv or disk). */
function credentialArgs(creds: Creds): { args: string[]; env: Record<string, string> } {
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
    await exec(
      [...src.args, '-C', cache, 'fetch', '--quiet', repo.remote, `+refs/heads/${branch}:refs/heads/${branch}`],
      src.env,
    );
    const sha = (await exec(['-C', cache, 'rev-parse', `refs/heads/${branch}`])).trim();
    const dst = credentialArgs(target);
    log(`push ${branch} (${sha.slice(0, 12)}) to mirror ${mirror.name} ${mirror.url}`);
    await exec(
      [...dst.args, '-C', cache, 'push', '--quiet', mirror.url, `refs/heads/${branch}:refs/heads/${branch}`],
      dst.env,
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
  log?: (msg: string) => void;
}

/**
 * Auto mirror pushes after merges (`run.merged` with a new `merge_to` head) and approved `push_public` items of
 * mirror pushes (`inbox.answered`).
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
