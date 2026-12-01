/**
 * The build an owner check is about (task VM-276): when a running run sends a task to `wait-owner`, the master asks
 * the run's node to push the run branch now (push on demand, VM-154; one retry after the rate limit) and writes a
 * "How to get this build" section into the owner-check item — per repo the branch and commit, and commands that test
 * it in a throwaway worktree without touching the owner's checkout. A failed push or a branch without commits says so
 * and the run is told to commit. When the run's branch is merged later, the section says "now in <base> at <sha>".
 */
import type { InboxItem, JsonObject, Run, RunPushRepoResult, RunPushResult, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

export const BUILD_HEADING = '## How to get this build';
/** The answer hint `waitOwner` ends the context with; the build section goes before it. */
const HINT = '\n\nAnswer **Done**';

type Repos = Pick<Repositories, 'runs' | 'inbox' | 'repos'>;

export interface OwnerCheckBuildsOptions {
  repos: Repos;
  /** Push on demand (`RunService.push`): 429 `rate_limited` with `details.retry_after_s` when too soon. */
  push: (run: Run) => Promise<RunPushResult>;
  /** A note into the running session (`RunService.steer`), for "commit first". */
  steer?: (run: Run, text: string) => Promise<unknown>;
  events?: {
    publish(e: { type: string; actor: string; project_id?: string; summary: string; data: JsonObject }): void;
  };
  now?: () => number;
  /** Waits before the one retry (tests: immediate). */
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** One repo of the build: where the work is. */
export interface BuildRepo {
  repo: string;
  branch: string;
  sha: string | null;
  commits: number;
  /** The repo's merge branch (`merge_to`). */
  base: string;
}

const short = (sha: string | null) => (sha ? sha.slice(0, 12) : '?');
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');

/** The section for work pushed to the run branch (not merged yet). */
export function branchBlock(task: Pick<Task, 'key'>, repos: readonly BuildRepo[], at: string): string {
  const withWork = repos.filter((r) => r.commits > 0 && r.sha);
  if (withWork.length === 0) return nothingBlock(repos);
  const lines = [
    BUILD_HEADING,
    `Not merged yet: the work is on the run branch, pushed ${at.slice(0, 16).replace('T', ' ')} UTC.`,
    ...withWork.map(
      (r) =>
        `- \`${r.repo}\`: branch \`${r.branch}\` at \`${short(r.sha)}\` (${r.commits} commit${r.commits === 1 ? '' : 's'})`,
    ),
    '',
    'Test it without touching your checkout — in your clone of each repo:',
    '```sh',
    ...withWork.flatMap((r) => {
      const dir = `/tmp/${slug(task.key)}-${slug(r.repo)}`;
      return [
        `git fetch origin ${r.branch} && git worktree add --detach ${dir} FETCH_HEAD`,
        `cd ${dir}   # install, then the steps above; afterwards:`,
        `git worktree remove ${dir}`,
      ];
    }),
    '```',
  ];
  return lines.join('\n');
}

function nothingBlock(repos: readonly BuildRepo[]): string {
  const bases = [...new Set(repos.map((r) => r.base))];
  return [
    BUILD_HEADING,
    `No new commits on the run branch: test \`${bases.join('`, `') || 'main'}\` as it is` +
      ' (if the work should be there, the run has not committed it yet; it was asked to).',
  ].join('\n');
}

/** The section when the push failed. */
export function failedBlock(error: string): string {
  return [
    BUILD_HEADING,
    `The run's work could not be pushed: ${error.replace(/\s+/g, ' ').slice(0, 300)}. Until it is, the build is only in ` +
      'the run; the run was asked to commit and push (`vibem run push`).',
  ].join('\n');
}

/** The section after the run's branch was merged. */
export function mergedBlock(repo: string, base: string, sha: string | null): string {
  return [
    BUILD_HEADING,
    `Now in \`${base}\`${sha ? ` at \`${short(sha)}\`` : ''} (\`${repo}\`, the run's branch was merged): the steps work on a ` +
      `plain \`${base}\`.`,
  ].join('\n');
}

/** The context with `block` as its build section (replacing an earlier one), before the answer hint. */
export function withBuildBlock(context: string, block: string): string {
  const hintAt = context.lastIndexOf(HINT);
  const head = hintAt >= 0 ? context.slice(0, hintAt) : context;
  const tail = hintAt >= 0 ? context.slice(hintAt) : '';
  const start = head.indexOf(BUILD_HEADING);
  const kept = (start >= 0 ? head.slice(0, start) : head).trimEnd();
  return `${kept}\n\n${block}${tail}`;
}

export class OwnerCheckBuilds {
  constructor(private readonly opts: OwnerCheckBuildsOptions) {}

  private iso(): string {
    return new Date((this.opts.now ?? Date.now)()).toISOString();
  }

  /**
   * After `wait-owner` from a run (`runId`): push its branch and write the build section into the item. Never throws;
   * a run that is not running gets no section (nothing to push).
   */
  async afterWaitOwner(task: Task, itemId: string, runId: string): Promise<InboxItem | null> {
    const run = this.opts.repos.runs.get(runId) as Run | undefined;
    if (!run || run.status !== 'running') return null;
    let block: string;
    let commitFirst: boolean;
    try {
      const result = await this.pushOnce(run);
      const repos = result.repos.map((r) => this.buildRepo(run, r));
      const failed = result.repos.filter((r) => r.status === 'error');
      if (failed.length && !repos.some((r) => r.commits > 0 && r.sha)) {
        block = failedBlock(failed.map((r) => `${r.repo}: ${r.error ?? 'error'}`).join('; '));
        commitFirst = true;
      } else {
        block = branchBlock(task, repos, result.at);
        commitFirst = !repos.some((r) => r.commits > 0);
      }
    } catch (err) {
      block = failedBlock(err instanceof Error ? err.message : String(err));
      commitFirst = true;
    }
    const item = this.update(itemId, block);
    if (commitFirst && this.opts.steer) {
      await this.opts
        .steer(
          run,
          `[VibeMachine] The owner check of ${task.key} has no pushed build: commit your work and run \`vibem run push\`` +
            ' so the owner can test it.',
        )
        .catch(() => undefined);
    }
    return item;
  }

  /** `run.merged` of a run: its open owner-check items say the work is in the base branch now. */
  onMerged(e: { run_id?: string | null; data: unknown }): void {
    if (!e.run_id) return;
    const d = e.data as { repo?: string; base?: string; result?: { status?: string; sha?: string | null } };
    if (!d.repo || !d.base) return;
    const sha = d.result && 'sha' in d.result ? (d.result.sha ?? null) : null;
    for (const item of this.opts.repos.inbox.list({ status: 'open' })) {
      if (item.type !== 'owner_task' || item.run_id !== e.run_id || !item.context.includes(BUILD_HEADING)) continue;
      this.update(item.id, mergedBlock(d.repo, d.base, sha));
    }
  }

  private async pushOnce(run: Run): Promise<RunPushResult> {
    try {
      return await this.opts.push(run);
    } catch (err) {
      const retry = (err as { details?: { retry_after_s?: unknown } }).details?.retry_after_s;
      if (typeof retry !== 'number') throw err;
      await (this.opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(Math.min(retry, 60) * 1000);
      return this.opts.push(run);
    }
  }

  private buildRepo(run: Run, r: RunPushRepoResult): BuildRepo {
    const repo = this.opts.repos.repos.list(run.project_id).find((x) => x.name === r.repo);
    return { repo: r.repo, branch: r.branch, sha: r.sha, commits: r.commits, base: repo?.merge_to ?? 'main' };
  }

  private update(itemId: string, block: string): InboxItem | null {
    const item = this.opts.repos.inbox.get(itemId);
    if (!item) return null;
    const updated = this.opts.repos.inbox.update(item.id, { context: withBuildBlock(item.context, block) }) ?? item;
    this.opts.events?.publish({
      type: 'inbox.updated',
      actor: 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      summary: `${item.title}: ${block.split('\n')[1]?.slice(0, 160) ?? 'build updated'}`,
      data: updated as unknown as JsonObject,
    });
    return updated;
  }
}
