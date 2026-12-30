/**
 * A project's git account on its provider (task VM-795): the machine account (`vibem-<slug>`) whose scoped tokens
 * runs, terminals and scripts get (task 238: issued at start, revoked at the end; no long-lived project token), and a
 * "re-issue" for a suspected leak: the account is deleted with every token it holds, and the next run creates it again
 * with fresh tokens. Gitea regular mode (VM-64) and hosted providers have no machine account (`regular`).
 */
import { RUN_STATUSES, type GitAccount, type GitAccountReissue, type Project } from '@vibem/shared';
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { GitProvider } from '../git/provider.js';
import type { ProjectGit } from '../git/providers.js';

export interface GitAccountServiceDeps {
  repos: Pick<Repositories, 'runs'>;
  gitFor: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  /** Name of the default provider (a project without `git_provider` uses it); absent = unknown. */
  defaultProvider?: () => string | null;
  /**
   * Runs a call in the per-principal queue of token calls (the run dispatcher's), so deleting the account never
   * interleaves with a token being issued (both reset the account's password on Gitea). Absent = called directly.
   */
  queue?: <T>(principal: string, fn: () => Promise<T>) => Promise<T>;
}

export class GitAccountService {
  constructor(private readonly deps: GitAccountServiceDeps) {}

  async get(project: Project): Promise<GitAccount> {
    const git = this.deps.gitFor.forProject(project.id);
    const base: GitAccount = {
      project_id: project.id,
      mode: 'none',
      provider: project.git_provider ?? this.deps.defaultProvider?.() ?? null,
      kind: git.name,
      user: null,
      exists: null,
      created_at: null,
      tokens: null,
      live_runs: this.liveRuns(project.id),
      error: null,
    };
    if (git.name === 'none' || !git.capabilities.repos) return base;
    if (!git.machineAccount) return { ...base, mode: 'regular' };
    try {
      const account = await git.machineAccount(project.slug);
      if (!account) return { ...base, mode: 'regular' };
      return {
        ...base,
        mode: 'machine',
        user: account.username,
        exists: account.exists,
        created_at: account.createdAt ?? null,
        tokens: account.tokens ?? null,
      };
    } catch (err) {
      // Unknown mode: report what the capabilities say, with the provider's message.
      return {
        ...base,
        mode: git.capabilities.scopedTokens ? 'machine' : 'regular',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Deletes the project's machine account and every token it holds; refused while runs of the project are live. */
  async reissue(project: Project): Promise<GitAccountReissue> {
    const live = this.liveRuns(project.id);
    if (live > 0) {
      throw HttpError.conflict(
        `${live} run${live === 1 ? '' : 's'} of this project ${live === 1 ? 'is' : 'are'} live and hold${live === 1 ? 's' : ''} tokens of the machine account: stop ${live === 1 ? 'it' : 'them'} or wait for the end, then re-issue`,
      );
    }
    const before = await this.get(project);
    if (before.mode !== 'machine') {
      throw HttpError.conflict(
        before.mode === 'regular'
          ? 'this project has no machine account: its git provider gives runs no scoped tokens (the node uses the provider token; rotate that one in Settings › Git)'
          : 'this project has no git provider',
      );
    }
    const git: GitProvider = this.deps.gitFor.forProject(project.id);
    const call = () => git.revokePrincipal(project.slug);
    const revoked = await (this.deps.queue ? this.deps.queue(project.slug, call) : call());
    return { ok: true, revoked, account: await this.get(project) };
  }

  private liveRuns(projectId: string): number {
    let n = 0;
    for (const status of RUN_STATUSES) {
      if (!TERMINAL_RUN_STATUSES.has(status)) n += this.deps.repos.runs.list({ project_id: projectId, status }).length;
    }
    return n;
  }
}
