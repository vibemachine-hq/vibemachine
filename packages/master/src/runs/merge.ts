/**
 * Post-run merge (SPEC §6.5, task 52): after a run ended with work (succeeded, stopped, limited), every project repo
 * with commits on the run branch the node pushed is merged into its `merge_to` on the git provider — fast-forward,
 * else a merge commit — and the run branch is deleted. A conflict changes nothing on `merge_to` and becomes a
 * **merge task** (type `merge`, priority 0), which makes the next run a merge run (§6.2) that gets the project's
 * agent-editable `merge-rules` prompt. Merges of one project run one after another.
 */
import type { GitProvider, JsonObject, MergeBranchResult, Repo, Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { PromptService } from '../prompts/index.js';
import type { TaskService } from '../tasks/service.js';

/** Project prompt merge runs get (agent-editable: merge runs refine it, every edit is a version). */
export const MERGE_RULES_PROMPT = 'merge-rules';

export const MERGE_RULES_DEFAULT = `# Merge rules of this project
- Keep the intent of both sides; when two changes do the same thing, keep the newer, more complete one.
- Generated files (lockfiles, snapshots, built assets): take the target branch's version, then regenerate them.
- Never drop tests from either side; run the tests covering every file that had a conflict.
- Edit these rules (\`vibem prompt edit ${MERGE_RULES_PROMPT}\`) when you learn something that would have made this
  merge easier.
`;

/** Run outcomes whose commits are merged (a failed run's partial work stays on its branch). */
const MERGED_OUTCOMES = new Set(['succeeded', 'stopped', 'limited']);

export interface RepoMerge {
  repo: string;
  branch: string;
  base: string;
  result: MergeBranchResult | { status: 'error'; message: string };
  /** The merge task a conflict created (or the open one for this branch). */
  task?: string;
}

export interface MergeServiceOptions {
  repos: Pick<Repositories, 'runs' | 'repos' | 'tasks' | 'projects'>;
  git: Pick<GitProvider, 'capabilities' | 'mergeBranch'>;
  tasks: Pick<TaskService, 'create'>;
  prompts?: Pick<PromptService, 'list' | 'put'>;
  events?: EventBus;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export class MergeService {
  private readonly queue = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: MergeServiceOptions) {}

  /** Queues the merge of an ended run (one project at a time); resolves with what happened per repo. */
  afterRun(run: Run): Promise<RepoMerge[]> {
    const prev = this.queue.get(run.project_id) ?? Promise.resolve();
    const next = prev.then(() => this.merge(run));
    const settled = next.catch(() => undefined);
    this.queue.set(run.project_id, settled);
    void settled.then(() => {
      if (this.queue.get(run.project_id) === settled) this.queue.delete(run.project_id);
    });
    return next;
  }

  /** Waits for queued merges (tests). */
  async settled(): Promise<void> {
    await Promise.all([...this.queue.values()]);
  }

  private async merge(run: Run): Promise<RepoMerge[]> {
    const { repos, git } = this.opts;
    if (!MERGED_OUTCOMES.has(run.status) || !git.capabilities.merge || !git.mergeBranch) return [];
    const fresh = (repos.runs.get(run.id) as Run | undefined) ?? run;
    const project = repos.projects.get(run.project_id);
    if (!project) return [];
    const out: RepoMerge[] = [];
    for (const repo of repos.repos.list(project.id)) {
      const branch = fresh.branches?.[repo.name];
      const commits = (fresh.commits ?? []).filter((c) => c.repo === repo.name);
      const remote = remoteName(repo);
      if (!branch || commits.length === 0 || !remote || repo.readonly || repo.role === 'reference') continue;
      const keys = fresh.task_ids.map((id) => repos.tasks.get(id)?.key).filter(Boolean);
      const title = `Merge ${branch} into ${repo.merge_to}${keys.length ? ` (${keys.join(', ')})` : ''}`;
      let result: RepoMerge['result'];
      try {
        result = await git.mergeBranch({ repo: remote, head: branch, base: repo.merge_to, title, deleteHead: true });
      } catch (err) {
        result = { status: 'error', message: err instanceof Error ? err.message : String(err) };
      }
      const merge: RepoMerge = { repo: repo.name, branch, base: repo.merge_to, result };
      if (result.status === 'conflict') merge.task = this.conflictTask(fresh, repo, branch, result.files, keys);
      this.publish(fresh, merge);
      out.push(merge);
    }
    return out;
  }

  /** The merge task for a conflicting branch (one per branch while open) and the project's merge rules. */
  private conflictTask(run: Run, repo: Repo, branch: string, files: string[], keys: (string | undefined)[]): string {
    const { repos } = this.opts;
    const title = `Merge ${branch} into ${repo.merge_to} (${repo.name})`;
    const open = repos.tasks
      .list(run.project_id, { status: ['backlog', 'ready', 'in_progress', 'review', 'blocked'] })
      .find((t) => t.type === 'merge' && t.title === title);
    if (open) return open.key;
    this.ensureRules(run.project_id);
    const task = this.opts.tasks.create(
      run.project_id,
      {
        title,
        type: 'merge',
        priority: 0,
        description:
          `Run ${run.id} (${run.mode}${keys.length ? `, ${keys.join(', ')}` : ''}) pushed \`${branch}\` to repo ` +
          `\`${repo.name}\`, which does not merge cleanly into \`${repo.merge_to}\`; \`${repo.merge_to}\` is unchanged.\n\n` +
          `Files the branch changes (the conflicts are among them):\n` +
          files
            .slice(0, 50)
            .map((f) => `- ${f}`)
            .join('\n') +
          (files.length > 50 ? `\n- … ${files.length - 50} more` : '') +
          `\n\nIn your run branch: \`git fetch origin ${branch} && git merge origin/${branch}\`, resolve the ` +
          `conflicts following the project's merge rules, run the tests and commit; VibeMachine merges your branch ` +
          `into \`${repo.merge_to}\` after the run.`,
        acceptance: [
          `\`${branch}\` is merged into the run branch with every conflict resolved`,
          'the tests covering the conflicting files pass',
        ],
        labels: ['merge'],
      },
      { kind: 'controller', actor: 'system' },
    );
    return task.key;
  }

  /** Seeds the agent-editable `merge-rules` prompt of a project on its first conflict. */
  private ensureRules(projectId: string): void {
    const prompts = this.opts.prompts;
    if (!prompts || prompts.list(projectId).some((p) => p.name === MERGE_RULES_PROMPT)) return;
    prompts.put(
      projectId,
      MERGE_RULES_PROMPT,
      { body: MERGE_RULES_DEFAULT, agent_editable: true },
      { kind: 'controller', actor: 'system' },
    );
  }

  private publish(run: Run, m: RepoMerge): void {
    const r = m.result;
    const what =
      r.status === 'fast_forward' || r.status === 'merged'
        ? `merged into ${m.base}${r.status === 'fast_forward' ? ' (fast-forward)' : ''}`
        : r.status === 'up_to_date'
          ? `already in ${m.base}`
          : r.status === 'conflict'
            ? `conflicts with ${m.base}: merge task ${m.task}`
            : `could not be merged into ${m.base}: ${'message' in r ? r.message : r.status}`;
    if (r.status === 'error' || r.status === 'missing') this.opts.log?.('run merge failed', { run_id: run.id, ...m });
    this.opts.events?.publish({
      type:
        r.status === 'conflict'
          ? 'run.merge_conflict'
          : r.status === 'error' || r.status === 'missing'
            ? 'run.merge_failed'
            : 'run.merged',
      actor: 'system',
      project_id: run.project_id,
      run_id: run.id,
      summary: `${m.branch} (${m.repo}) ${what}`,
      data: m as unknown as JsonObject,
    });
  }
}

/** Repo name on the git provider: the last path segment of an http(s) remote (as for run credentials). */
function remoteName(repo: Repo): string | null {
  if (!/^https?:\/\//.test(repo.remote)) return null;
  try {
    return (
      new URL(repo.remote).pathname
        .split('/')
        .pop()
        ?.replace(/\.git$/, '') || null
    );
  } catch {
    return null;
  }
}
