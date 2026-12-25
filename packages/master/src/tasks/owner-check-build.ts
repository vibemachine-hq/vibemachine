/**
 * The build an owner check is about (task VM-276): when a running run sends a task to `wait-owner`, the master asks
 * the run's node to push the run branch now (push on demand, VM-154; one retry after the rate limit) and writes a
 * "How to get this build" section into the owner-check item — per repo the branch and commit, and commands that test
 * it in a throwaway worktree without touching the owner's checkout. A failed push or a branch without commits says so
 * and the run is told to commit. When the run's branch is merged later, the section says "now in <base> at <sha>": repos
 * merge one by one, so it keeps one line per repo (VM-2462) and is read back from the item to change one of them.
 */
import type { InboxItem, JsonObject, Run, RunPushRepoResult, RunPushResult, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

export const BUILD_HEADING = '## How to get this build';
/** The answer hint `waitOwner` ends the context with; the build section goes before it. */
const HINT = '\n\nAnswer **Done**';

type Repos = Pick<Repositories, 'runs' | 'inbox' | 'repos' | 'tasks'>;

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
  /** The run's branch; null once merged. */
  branch: string | null;
  /** The branch tip, or the commit in `base` once merged. */
  sha: string | null;
  commits: number;
  /** The repo's merge branch (`merge_to`). */
  base: string;
  /** Why the branch could not be pushed. */
  error?: string | null;
  merged?: boolean;
}

/** What a build section says: the repos with work, and when their branches were pushed (`YYYY-MM-DD HH:MM`, UTC). */
export interface Build {
  repos: BuildRepo[];
  at: string | null;
}

const short = (sha: string | null) => (sha ? sha.slice(0, 12) : '?');
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
const oneLine = (error: string) => error.replace(/\s+/g, ' ').trim().slice(0, 300);
const pending = (r: BuildRepo) => !r.merged && !r.error && r.commits > 0 && !!r.sha;
const basesOf = (repos: readonly BuildRepo[]) => [...new Set(repos.map((r) => r.base))].join('`, `') || 'main';

function repoLine(r: BuildRepo): string {
  if (r.merged) return `- \`${r.repo}\`: now in \`${r.base}\`${r.sha ? ` at \`${short(r.sha)}\`` : ''}`;
  if (r.error)
    return `- \`${r.repo}\`: branch \`${r.branch}\` not pushed, the work is only in the run: ${oneLine(r.error)}`;
  return `- \`${r.repo}\`: branch \`${r.branch}\` at \`${short(r.sha)}\` (${r.commits} commit${r.commits === 1 ? '' : 's'})`;
}

/** The section: one line per repo with work (on its branch, not pushed, merged) and the commands for the branches. */
export function buildBlock(taskKey: string, build: Build): string {
  const branches = build.repos.filter(pending);
  const merged = build.repos.filter((r) => r.merged);
  const failed = build.repos.filter((r) => !r.merged && r.error);
  const shown = build.repos.filter((r) => r.merged || r.error || pending(r));
  if (shown.length === 0) return nothingBlock(build.repos);
  if (merged.length === 1 && shown.length === 1) return mergedBlock(merged[0]!);
  const pushed = build.at ? `, pushed ${build.at} UTC` : '';
  const lines = [BUILD_HEADING];
  if (merged.length === shown.length) {
    lines.push(
      `Now in \`${basesOf(merged)}\` (the run's branches were merged): the steps work on a plain checkout of it.`,
    );
  } else if (merged.length) {
    lines.push(
      `Partly merged: a plain \`${basesOf(merged)}\` is not the whole build yet, the rest is ` +
        `${branches.length ? `on the run branch${pushed}` : 'only in the run'}.`,
    );
  } else if (branches.length) {
    lines.push(`Not merged yet: the work is on the run branch${pushed}.`);
  } else {
    lines.push(`The run's work could not be pushed. ${UNTIL_PUSHED}`);
  }
  lines.push(...shown.map(repoLine));
  if (failed.length && branches.length) lines.push('', 'What is not pushed is missing in the branches below.');
  if (branches.length) {
    lines.push(
      '',
      'Test it without touching your checkout — in your clone of each repo:',
      '```sh',
      ...branches.flatMap((r) => {
        const dir = `/tmp/${slug(taskKey)}-${slug(r.repo)}`;
        return [
          `git fetch origin ${r.branch} && git worktree add --detach ${dir} FETCH_HEAD`,
          `cd ${dir}   # install, then the steps above; afterwards:`,
          `git worktree remove ${dir}`,
        ];
      }),
      '```',
    );
  }
  return lines.join('\n');
}

const UNTIL_PUSHED =
  'Until it is, the build is only in the run; the run was asked to commit and push (`vibem run push`).';

function nothingBlock(repos: readonly BuildRepo[]): string {
  return [
    BUILD_HEADING,
    `No new commits on the run branch: test \`${basesOf(repos)}\` as it is` +
      ' (if the work should be there, the run has not committed it yet; it was asked to).',
  ].join('\n');
}

/** The section when the push failed as a whole. */
export function failedBlock(error: string): string {
  return [BUILD_HEADING, `The run's work could not be pushed: ${oneLine(error)}. ${UNTIL_PUSHED}`].join('\n');
}

/** The section after the run's only branch was merged. */
function mergedBlock(r: BuildRepo): string {
  return [
    BUILD_HEADING,
    `Now in \`${r.base}\`${r.sha ? ` at \`${short(r.sha)}\`` : ''} (\`${r.repo}\`, the run's branch was merged): the steps work on a ` +
      `plain \`${r.base}\`.`,
  ].join('\n');
}

/** Reads back what the build section of an item's context says (also one written before VM-2462). */
export function parseBuild(context: string, baseOf: (repo: string) => string): Build {
  const start = context.indexOf(BUILD_HEADING);
  const repos: BuildRepo[] = [];
  let at: string | null = null;
  for (const line of start < 0 ? [] : context.slice(start).split('\n')) {
    at ??= /, pushed (\d{4}-\d\d-\d\d \d\d:\d\d) UTC\.$/.exec(line)?.[1] ?? null;
    let m = /^- `([^`]+)`: branch `([^`]+)` at `([^`]+)` \((\d+) commits?\)$/.exec(line);
    if (m) {
      repos.push({ repo: m[1]!, branch: m[2]!, sha: m[3]!, commits: Number(m[4]), base: baseOf(m[1]!) });
      continue;
    }
    m = /^- `([^`]+)`: branch `([^`]+)` not pushed, the work is only in the run: (.*)$/.exec(line);
    if (m) {
      const error = m[3] || 'error';
      repos.push({ repo: m[1]!, branch: m[2]!, sha: null, commits: 0, base: baseOf(m[1]!), error });
      continue;
    }
    m = /^- `([^`]+)`: now in `([^`]+)`(?: at `([^`]+)`)?$/.exec(line);
    if (m) {
      repos.push({ repo: m[1]!, branch: null, sha: m[3] ?? null, commits: 0, base: m[2]!, merged: true });
      continue;
    }
    m = /^Now in `([^`]+)`(?: at `([^`]+)`)? \(`([^`]+)`, the run's branch was merged\)/.exec(line);
    if (m) repos.push({ repo: m[3]!, branch: null, sha: m[2] ?? null, commits: 0, base: m[1]!, merged: true });
  }
  return { repos, at };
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
    /** What the run is told to fix, if anything. */
    let missing: string | null = null;
    const nothing = `The owner check of ${task.key} has no pushed build`;
    try {
      const result = await this.pushOnce(run);
      const repos = result.repos.map((r) => this.buildRepo(run, r));
      block = buildBlock(task.key, { repos, at: result.at.slice(0, 16).replace('T', ' ') });
      const failed = repos.filter((r) => r.error);
      if (!repos.some(pending)) missing = nothing;
      else if (failed.length) {
        missing = `The owner check of ${task.key} lacks the work of ${failed.map((r) => r.repo).join(', ')} (push failed)`;
      }
    } catch (err) {
      block = failedBlock(err instanceof Error ? err.message : String(err));
      missing = nothing;
    }
    const item = this.update(itemId, block);
    if (missing && this.opts.steer) {
      await this.opts
        .steer(run, `[VibeMachine] ${missing}: commit your work and run \`vibem run push\` so the owner can test it.`)
        .catch(() => undefined);
    }
    return item;
  }

  /**
   * `run.merged`, one per repo: the open owner checks of the run say that this repo's work is in the base branch now,
   * the other repos keep their line. `branch_deleted` (the clean-up after a merge) comes from any later run and names
   * the branch it removed: only a check that still sends the owner to that branch changes.
   */
  onMerged(e: { run_id?: string | null; project_id?: string | null; data: unknown }): void {
    if (!e.run_id) return;
    const d = e.data as {
      repo?: string;
      branch?: string;
      base?: string;
      result?: { status?: string; sha?: string | null };
    };
    if (!d.repo || !d.base) return;
    const status = d.result?.status;
    const sha = d.result?.sha ?? null;
    for (const item of this.opts.repos.inbox.list({ status: 'open' })) {
      if (item.type !== 'owner_task' || !item.context.includes(BUILD_HEADING)) continue;
      if (e.project_id && item.project_id && e.project_id !== item.project_id) continue;
      const build = parseBuild(item.context, (repo) => this.baseOf(item.project_id, repo));
      const at = build.repos.findIndex((r) => r.repo === d.repo);
      const known = build.repos[at];
      if (status === 'branch_deleted') {
        if (!known || !d.branch || known.branch !== d.branch) continue;
      } else if (item.run_id !== e.run_id || (status === 'up_to_date' && !known && build.repos.length > 0)) {
        continue; // another run's, or a repo the run left alone
      }
      const merged: BuildRepo = {
        repo: d.repo,
        branch: null,
        // A second event without a commit (already in the base branch) keeps the one of the first.
        sha: sha ?? (known?.merged ? known.sha : null),
        commits: 0,
        base: d.base,
        merged: true,
      };
      const repos = known ? build.repos.with(at, merged) : [...build.repos, merged];
      const key = this.opts.repos.tasks.get(item.task_ids[0] ?? '')?.key ?? item.id;
      this.update(item.id, buildBlock(key, { ...build, repos }));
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

  private baseOf(projectId: string | null, repo: string): string {
    const row = projectId ? this.opts.repos.repos.list(projectId).find((x) => x.name === repo) : undefined;
    return row?.merge_to ?? 'main';
  }

  private buildRepo(run: Run, r: RunPushRepoResult): BuildRepo {
    return {
      repo: r.repo,
      branch: r.branch,
      sha: r.sha,
      commits: r.commits,
      base: this.baseOf(run.project_id, r.repo),
      ...(r.status === 'error' ? { error: r.error?.trim() || 'error' } : {}),
    };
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
