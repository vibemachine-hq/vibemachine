/**
 * Salvage of lost runs (task VM-155, owner decision 2026-11-30): a node that restarted while a run's session lived keeps
 * the run's checkout, commits what was uncommitted as `WIP from lost run <id>` and asks for git credentials with
 * `secrets.request` on the lost run. The master answers only for a run that is `lost` on that node and ended at most
 * {@link SALVAGE_WINDOW_MS} ago: fresh read + push tokens of the project's machine account named after the salvage
 * (never the run token, vault secrets or the account's credential). The node pushes the run branch (never forced),
 * removes the session dir and reports `run.salvaged`; the master then revokes the tokens, puts a note on top of the
 * run's open tasks' handoffs (the branch to continue from) and raises one inbox item listing the saved work — all by
 * code, no LLM. When the uncommitted work could not be committed (`kept`, VM-2256) the node keeps the dir and tries
 * again; the item says so, also when nothing was pushed. A run that ended otherwise is saved the same way when its node
 * said it keeps work it could not push (`stamps.work_kept`, VM-2283); when only the push came late, its branch is merged
 * as at the run's end, without a note, an item or a merge task (VM-3143).
 */
import { createHash } from 'node:crypto';
import { activeHolders, claimIds, superseded } from '../tasks/claims.js';
import {
  isStrayBranch,
  type JsonObject,
  type NodeRunSalvagedMessage,
  type NodeRunStartMessage,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { reopenedNote } from '../tasks/release.js';
import type { TaskService } from '../tasks/service.js';
import { runGitTokenNames, runStartRepo } from './dispatch.js';
import { pushedAfterExit } from './git-status.js';
import { MERGED_OUTCOMES, mergeTaskTitle, untrustedSources } from './merge.js';
import { ENDED_RUN_STATUSES, runLabel } from './service.js';
import { runSideRules } from './side-modes.js';

/** How long after a run ended its node may still salvage it. */
export const SALVAGE_WINDOW_MS = 7 * 24 * 60 * 60_000;

const HANDOFF_MAX = 65_536;
/** Task statuses whose handoff gets the salvage note (open work). */
const OPEN = new Set(['backlog', 'ready', 'in_progress', 'blocked', 'waiting']);

type StartRepo = NodeRunStartMessage['run']['repos'][number];

export interface RunSalvageOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'repos' | 'tasks' | 'inbox'> & Partial<Pick<Repositories, 'history'>>;
  /** Read + push tokens of the project's machine account under `tokenName` (null: the provider issues none). */
  git?: {
    issue(
      projectId: string,
      slug: string,
      repos: StartRepo[],
      tokenName: string,
    ): Promise<Record<string, string> | null>;
    revoke(slug: string, tokenName: string): Promise<void>;
  };
  /**
   * Creates the merge task of a salvaged branch (VM-528); without it the salvaged branch only gets the inbox item and
   * the handoff notes.
   */
  tasks?: Pick<TaskService, 'create'>;
  /** Queues the run-end merge of these repos of an ended run whose push came late (VM-3143); without it: a merge task. */
  merge?: (run: Run, repos: readonly string[]) => void;
  events?: Pick<EventBus, 'publish'>;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

interface Pending {
  id: string;
  project_id: string;
  node_id: string;
  slug: string;
  tokenName: string;
  env: Record<string, string>;
  /** The tokens are being issued: a second request meanwhile waits for them. */
  issuing?: Promise<void>;
}

/** The salvage token name of a run (beside its own read/push pair, which was revoked when it was lost). */
export const salvageTokenName = (runId: string) => `${runGitTokenNames(runId).read}-salvage`;

export class RunSalvage {
  private readonly pending = new Map<string, Pending>();
  private readonly now: () => number;

  constructor(private readonly opts: RunSalvageOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Whether `nodeId` may salvage `runId` now: lost there or ended with work the node keeps, within the window. */
  private salvageable(runId: string, nodeId: string): Run | null {
    const run = this.opts.repos.runs.get(runId) as Run | undefined;
    if (!run || run.node_id !== nodeId || !hasUnsavedWork(run)) return null;
    const ended = Date.parse(run.ended_at ?? run.created_at);
    return Number.isFinite(ended) && this.now() - ended <= SALVAGE_WINDOW_MS ? run : null;
  }

  /**
   * A `secrets.request` on a run id: when the run may be salvaged by this node, its git tokens are issued, again
   * for every try (VM-2283: the node tries every hour, an earlier answer may be empty or expired; the same names replace
   * the old pair). A provider failure leaves an empty env, so public repos still push and private ones fail visibly.
   * Undefined when the request is not a salvage.
   */
  adopt(runId: string, nodeId: string): Promise<void> | undefined {
    const run = this.salvageable(runId, nodeId);
    if (!run) return undefined;
    const issuing = this.pending.get(runId)?.issuing;
    if (issuing) return issuing;
    const project = this.opts.repos.projects.get(run.project_id);
    if (!project) return undefined;
    const tokenName = salvageTokenName(run.id);
    const entry: Pending = {
      id: run.id,
      project_id: project.id,
      node_id: nodeId,
      slug: project.slug,
      tokenName,
      env: {},
    };
    this.pending.set(run.id, entry);
    const repos = this.opts.repos.repos.list(project.id).map(runStartRepo);
    entry.issuing = (this.opts.git?.issue(project.id, project.slug, repos, tokenName) ?? Promise.resolve(null))
      .then(
        (env) => {
          entry.env = env ?? {};
        },
        (err: unknown) => {
          this.opts.log?.('salvage git credentials could not be issued', {
            run_id: run.id,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      )
      .finally(() => {
        delete entry.issuing;
      });
    return entry.issuing;
  }

  /** A run being salvaged by its node (`secrets.request` delivers only its git env), or null. */
  sessionTarget(runId: string): { id: string; project_id: string; node_id: string } | null {
    const p = this.pending.get(runId);
    return p && this.salvageable(runId, p.node_id) ? { id: p.id, project_id: p.project_id, node_id: p.node_id } : null;
  }

  /** The salvage's git env (read + push token, user, origin). */
  sessionEnv(runId: string): Record<string, string> {
    return { ...this.pending.get(runId)?.env };
  }

  /**
   * `run.salvaged` from the run's node: revokes the salvage tokens, notes the branch on the run's open tasks and raises
   * the inbox item. Reports for other nodes' runs or runs without unsaved work are ignored, and so is a report that repeats
   * an earlier one (a `kept` one on every start until the work is saved, VM-2256; an unconfirmed one, VM-2286).
   */
  onSalvaged(nodeId: string, report: NodeRunSalvagedMessage): void {
    let msg = report;
    const run = this.opts.repos.runs.get(msg.run_id) as Run | undefined;
    const pending = this.pending.get(msg.run_id);
    this.pending.delete(msg.run_id);
    // After a master restart nothing is pending although the tokens were issued (VM-2015): their names derive from the
    // run id, as for a run's own tokens (endGit), so they are revoked from the run row — for the run's own node only.
    const slug =
      pending?.slug ?? (run && run.node_id === nodeId ? this.opts.repos.projects.get(run.project_id)?.slug : undefined);
    if (slug) {
      void this.opts.git?.revoke(slug, pending?.tokenName ?? salvageTokenName(msg.run_id)).catch((err: unknown) =>
        this.opts.log?.('salvage git credentials could not be revoked', {
          run_id: msg.run_id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    if (!run || run.node_id !== nodeId || !hasUnsavedWork(run)) return;
    if (!msg.kept && run.stamps?.work_kept) this.opts.repos.runs.update(run.id, { unstamp: ['work_kept'] });
    if (msg.pushed.length === 0 && !msg.kept) return;
    const late = this.latePushes(run, msg);
    if (late.length) {
      this.mergeLate(run, late);
      msg = { ...msg, pushed: msg.pushed.filter((p) => !late.includes(p)) };
      if (msg.pushed.length === 0) {
        this.publishSalvaged(run, nodeId, report, { merging: late.map((p) => p.repo) });
        return;
      }
    }
    const key = reportKey(msg);
    if (this.opts.repos.inbox.list({ project_id: run.project_id }).some((i) => i.dedup_key === key)) return;
    const saved = msg.pushed.map(savedText);
    const at = new Date(this.now()).toISOString();
    const lost = run.status === 'lost';
    const name = lost ? `lost run ${run.id}` : `run ${run.id} (${run.status})`;
    const wip = msg.pushed.some((p) => p.commits.some(isWip));
    const keptNote = 'Its uncommitted changes could not be committed: they are still on the node, which tries again.';
    const note = saved.length
      ? `Salvaged from ${name} at ${at}: its committed work ` +
        `${wip ? '(uncommitted changes as a "WIP from lost run" commit) ' : ''}is on ${saved.join(', ')}. ` +
        'Continue from that branch (fetch it and merge it into your run branch) instead of redoing the work.' +
        (msg.kept ? ` ${keptNote}` : '')
      : `${lost ? 'Lost run' : 'Run'} ${run.id} left work that is not saved yet (${at}). ${keptNote}`;
    // Tasks the run had moved to review, put back to ready when it was lost (VM-632): with a merge task for the salvaged
    // branch they can wait in review again (decided before the salvage note goes on top of their handoff).
    const reopened = new Set(
      claimIds(run).filter((id) => {
        const t = this.opts.repos.tasks.get(id);
        return t?.status === 'ready' && (t.handoff ?? '').startsWith(reopenedNote(run.id));
      }),
    );
    const tasks: { key: string; title: string; status: string }[] = [];
    for (const id of claimIds(run)) {
      const task = this.opts.repos.tasks.get(id);
      if (!task || superseded(run, task) || this.heldByActiveRun(task.project_id, task.id)) continue;
      tasks.push({ key: task.key, title: task.title, status: task.status });
      if (!OPEN.has(task.status)) continue;
      const handoff = [note, task.handoff ?? ''].filter(Boolean).join('\n\n').slice(0, HANDOFF_MAX);
      this.opts.repos.tasks.update(task.id, { handoff });
    }
    // Commits made outside the run branch (VM-2422) may be a dropped try: saved and named, never merged by themselves.
    const own = { ...msg, pushed: msg.pushed.filter((p) => !isStrayBranch(p.branch)) };
    const merges = this.mergeTasks(run, own, tasks, reopened);
    const lines = [
      saved.length
        ? `Run ${run.id} (${run.mode}) ${endedHow(run)}; the node saved its ${msg.kept ? 'committed ' : ''}work and pushed it:`
        : `Run ${run.id} (${run.mode}) ${endedHow(run)}; the node could not save its uncommitted work and had no commits to push.`,
      ...msg.pushed.flatMap((p) => [
        `- ${p.repo}: branch ${p.branch}${isStrayBranch(p.branch) ? ' (made outside the run branch; not merged automatically)' : ''}`,
        ...p.commits.slice(0, 20).map((c) => `  - ${c.sha.slice(0, 12)} ${c.message.split('\n')[0]!.slice(0, 160)}`),
        ...(p.commits.length > 20 ? [`  - … ${p.commits.length - 20} more`] : []),
      ]),
      tasks.length
        ? `Tasks: ${tasks.map((t) => `${t.key} ${t.title} (${t.status})`).join('; ')}. Open ones got a handoff note${saved.length ? ' pointing at the branch; the next run continues from it' : ''}.`
        : 'The run had no tasks.',
      ...(saved.length ? [this.mergeLine(run, msg, merges)] : []),
      ...(late.length
        ? [`Also pushed, and merged as at the run's end: ${late.map((p) => `${p.repo} → ${p.branch}`).join(', ')}.`]
        : []),
      ...(msg.errors.length ? ['Not saved:', ...msg.errors.map((e) => `- ${e}`)] : []),
      ...(msg.kept
        ? [
            `The session dir with the uncommitted changes stays on the node, which tries again; ` +
              `${SALVAGE_WINDOW_MS / 86_400_000} days after the run ended the dir is removed.`,
          ]
        : []),
    ];
    const title = (
      saved.length
        ? `${msg.kept ? 'Only committed work' : 'Work'} of ${lost ? 'lost ' : ''}${runLabel(run)} saved on ${msg.pushed[0]!.branch}`
        : `Work of ${lost ? 'lost ' : ''}${runLabel(run)} not saved yet`
    ).slice(0, 200);
    const item = this.opts.repos.inbox.create({
      project_id: run.project_id,
      type: 'node',
      title,
      context: lines.join('\n').slice(0, 20_000),
      urgency: 'normal',
      created_by: 'system',
      dedup_key: key,
    } as never);
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      project_id: run.project_id,
      summary: title,
      data: item as unknown as JsonObject,
    } as never);
    this.publishSalvaged(run, nodeId, report, {
      inbox_id: item.id,
      ...(merges.length ? { merge_tasks: merges.map((m) => m.key) } : {}),
      ...(late.length ? { merging: late.map((p) => p.repo) } : {}),
    });
  }

  private publishSalvaged(run: Run, nodeId: string, msg: NodeRunSalvagedMessage, extra: JsonObject): void {
    const project = this.opts.repos.projects.get(run.project_id);
    const saved = msg.pushed.map(savedText);
    this.opts.events?.publish({
      type: 'run.salvaged',
      actor: `node:${nodeId}`,
      project_id: run.project_id,
      run_id: run.id,
      node_id: nodeId,
      summary: `${runLabel(run)}: ${saved.length ? `${msg.kept ? 'only committed ' : ''}work saved by its node: ${saved.join(', ')}` : 'uncommitted work not saved yet'}${project ? ` (${project.slug})` : ''}`,
      data: {
        pushed: msg.pushed,
        errors: msg.errors,
        ...(msg.kept ? { kept: true } : {}),
        ...extra,
      } as unknown as JsonObject,
    });
  }

  /**
   * The pushes that only came late (VM-3143): the run branch, as the run committed it, of a run whose end merges its work.
   * Not a branch the agent rewrote, nor one with a WIP commit or uncommitted work left behind (half-done), nor research
   * and design work (nobody checked its paths), nor a branch that already has its merge task.
   */
  private latePushes(run: Run, msg: NodeRunSalvagedMessage): NodeRunSalvagedMessage['pushed'] {
    const { repos } = this.opts;
    if (!this.opts.merge || msg.kept || !MERGED_OUTCOMES.has(run.status) || runSideRules(repos, run)) return [];
    const writable = new Map(
      repos.repos
        .list(run.project_id)
        .filter((r) => !r.readonly && r.role !== 'reference')
        .map((r) => [r.name, r]),
    );
    const titles = new Set(
      repos.tasks
        .list(run.project_id, { status: ['backlog', 'ready', 'in_progress', 'review', 'blocked'] })
        .filter((t) => t.type === 'merge')
        .map((t) => t.title),
    );
    return msg.pushed.filter((p) => {
      const repo = writable.get(p.repo);
      return (
        !!repo &&
        p.commits.length > 0 &&
        !SAVED_ASIDE.test(p.branch) &&
        !p.commits.some(isWip) &&
        !titles.has(mergeTaskTitle(p.branch, repo.merge_to, repo.name))
      );
    });
  }

  /** Puts the branches and commits on the run, as its exit does for a push that worked, and queues their merge. */
  private mergeLate(run: Run, late: NodeRunSalvagedMessage['pushed']): void {
    const names = late.map((p) => p.repo);
    const branches = Object.fromEntries(late.map((p) => [p.repo, p.branch]));
    const commits = late.flatMap((p) => p.commits.map((c) => ({ repo: p.repo, ...c })));
    const updated = this.opts.repos.runs.update(run.id, {
      branches: { ...run.branches, ...branches },
      commits: [...(run.commits ?? []).filter((c) => !names.includes(c.repo)), ...commits],
      pushed: pushedAfterExit(run.pushed, branches, commits, new Date(this.now()).toISOString()),
    }) as Run;
    this.opts.merge!(updated, names);
  }

  /** The inbox item's line about how the salvaged branches get merged. */
  private mergeLine(run: Run, msg: NodeRunSalvagedMessage, merges: readonly { key: string }[]): string {
    return merges.length
      ? `Merge task${merges.length === 1 ? '' : 's'} ${merges.map((m) => m.key).join(', ')} merge${merges.length === 1 ? 's' : ''} the salvaged branch (a merge run, like a conflict); the run's tasks in review wait for ${merges.length === 1 ? 'it' : 'them'} before a test run verifies them.${run.mode === 'merge' ? " The branch holds the merge run's resolution: the next merge run merges it instead of resolving the conflicts again." : ''}`
      : msg.pushed.every((p) => this.unmerged(run, p).commits.length === 0)
        ? "Its tasks' reviews merged this work already (per-task merge): nothing is left to merge."
        : `The branch is not merged automatically (${run.status === 'succeeded' ? 'its work needs a look first' : 'the run was not finished'}): the next run on the task merges it, or merge it by hand.`;
  }

  private heldByActiveRun(projectId: string, taskId: string): boolean {
    return activeHolders(this.opts.repos, { project_id: projectId, id: taskId }).some((r) => r.mode !== 'test');
  }

  /** The salvaged commits of `pushed` the run's reviews did not merge per task, and the tasks that merged (VM-1605). */
  private unmerged(
    run: Run,
    pushed: NodeRunSalvagedMessage['pushed'][number],
  ): { commits: NodeRunSalvagedMessage['pushed'][number]['commits']; mergedIds: Set<string> } {
    const merged = run.task_ids
      .map((id) => this.opts.repos.tasks.get(id))
      .filter((t): t is NonNullable<typeof t> => t?.merged?.[pushed.repo]?.run_id === run.id);
    return {
      commits: leftoverCommits(
        pushed.commits,
        merged.map((t) => t.merged![pushed.repo]!.sha),
      ),
      mergedIds: new Set(merged.map((t) => t.id)),
    };
  }

  /**
   * One merge task per salvaged branch with commits (VM-528): the work of a lost run is otherwise in no merge branch
   * while its tasks that reached `review` before the node restarted wait for a test run that cannot see their code.
   * Same title as a conflict's merge task (one open task per branch; the conflict-branch cleanup settles it once
   * `merge_to` contains the branch). The run's tasks in `review` get a dependency on it, so a test run verifies them
   * only after the merge (dependencies in `review` or `done` count).
   *
   * What a normal end does not merge gets no merge task here either (VM-2283): a failed run's branch, and research or
   * design work, whose changed paths nobody checked. The task of a run that worked on untrusted input is untrusted
   * itself and waits in the backlog for the owner, like a held merge (VM-856).
   */
  private mergeTasks(
    run: Run,
    msg: NodeRunSalvagedMessage,
    tasks: readonly { key: string; title: string; status: string }[],
    reopened: ReadonlySet<string> = new Set(),
  ): { key: string; id: string }[] {
    const { repos } = this.opts;
    const out: { key: string; id: string }[] = [];
    // A lost merge run (VM-632): its own open merge tasks take the salvaged branch, which already holds the
    // resolution — the next merge run merges that branch instead of redoing the conflicts; no second merge task.
    const ownMerges = claimIds(run)
      .map((id) => repos.tasks.get(id))
      .filter((t): t is NonNullable<typeof t> => !!t && t.type === 'merge' && OPEN.has(t.status));
    if (ownMerges.length > 0) {
      const branches = msg.pushed.filter((p) => p.commits.length > 0);
      if (branches.length === 0) return [];
      const note =
        `\n\n**Salvaged resolution.** Merge run ${run.id} was lost after working on this task; the node ` +
        `salvaged its branch ${branches.map((p) => `\`${p.branch}\` (${p.repo})`).join(', ')}, which holds its ` +
        `conflict resolution. Merge that branch into your run branch first (\`git fetch origin <branch>\` and ` +
        `\`git merge origin/<branch>\`), check the result and finish from there instead of resolving the conflicts ` +
        'again.';
      for (const t of ownMerges) {
        if (!t.description.includes(branches[0]!.branch)) {
          repos.tasks.update(t.id, { description: (t.description + note).slice(0, 65_536) });
        }
        out.push({ key: t.key, id: t.id });
      }
      return out;
    }
    const create = this.opts.tasks?.create.bind(this.opts.tasks);
    if (!create) return [];
    if (run.status !== 'lost' && (!MERGED_OUTCOMES.has(run.status) || runSideRules(repos, run))) return [];
    const untrusted = untrustedSources(repos, run);
    for (const pushed of msg.pushed) {
      const repo = repos.repos.list(run.project_id).find((r) => r.name === pushed.repo);
      if (!repo || repo.readonly || repo.role === 'reference') continue;
      // Only what the run's reviews did not merge (VM-1605): its tasks merged on review are test work at once.
      const { commits, mergedIds } = this.unmerged(run, pushed);
      const p = { ...pushed, commits };
      if (p.commits.length === 0) continue;
      const title = mergeTaskTitle(p.branch, repo.merge_to, repo.name);
      try {
        const open = repos.tasks
          .list(run.project_id, { status: ['backlog', 'ready', 'in_progress', 'review', 'blocked'] })
          .find((t) => t.type === 'merge' && t.title === title);
        const keys = tasks.map((t) => t.key);
        const task =
          open ??
          create(
            run.project_id,
            {
              title,
              type: 'merge',
              priority: 0,
              ...(untrusted.length ? { status: 'backlog' as const, untrusted: true } : {}),
              description:
                (untrusted.length
                  ? '**The run worked on untrusted input**: look at the branch before you make this task ready.\n' +
                    `${untrusted.map((s) => `- ${s}`).join('\n')}\n\n`
                  : '') +
                `Run ${run.id} (${run.mode}${keys.length ? `, ${keys.join(', ')}` : ''}) ${endedHow(run)}; ` +
                `the node salvaged its work to \`${p.branch}\` in repo \`${repo.name}\` ` +
                `(${p.commits.length} commit${p.commits.length === 1 ? '' : 's'}, ${msg.kept ? 'uncommitted changes could not be saved yet' : 'uncommitted changes, if it left any, as a "WIP from lost run" commit'}). ` +
                `It is not in \`${repo.merge_to}\` yet, so its tasks in review cannot be verified.\n\n` +
                `Commits:\n` +
                p.commits
                  .slice(0, 30)
                  .map((c) => `- ${c.sha.slice(0, 12)} ${c.message.split('\n')[0]!.slice(0, 160)}`)
                  .join('\n') +
                (p.commits.length > 30 ? `\n- … ${p.commits.length - 30} more` : '') +
                `\n\nThe branch is in your session repo as \`origin/${p.branch}\` (\`git fetch origin ${p.branch}\` ` +
                `refreshes it). In your run branch: \`git merge origin/${p.branch}\`; a WIP commit may hold half-done ` +
                `work — keep what builds, resolve conflicts following the project's merge rules, run the tests of the ` +
                `changed files and commit; VibeMachine merges your branch into \`${repo.merge_to}\` after the run.`,
              acceptance: [
                `\`${p.branch}\` is merged into the run branch (conflicts resolved, nothing half-done left broken)`,
                'the tests covering the merged changes pass',
              ],
              labels: ['merge', 'salvage', ...(untrusted.length ? ['untrusted'] : [])],
            },
            { kind: 'controller', actor: 'system' },
          );
        out.push({ key: task.key, id: task.id });
        // The run's tasks in review wait for the merge (VM-528); those put back to ready when the run was lost
        // (VM-632) return to review behind it — their work is on the salvaged branch, a test run verifies it after
        // the merge. Not when a run picked one up meanwhile.
        for (const id of claimIds(run)) {
          const t = repos.tasks.get(id);
          if (
            !t ||
            superseded(run, t) ||
            this.heldByActiveRun(t.project_id, t.id) ||
            t.depends_on.includes(task.id) ||
            mergedIds.has(t.id)
          )
            continue;
          if (t.status === 'review') {
            repos.tasks.update(t.id, { depends_on: [...t.depends_on, task.id] });
          } else if (reopened.has(t.id) && t.status === 'ready') {
            const back =
              `Back in review: the salvaged branch \`${p.branch}\` holds this task's work; merge task ${task.key} ` +
              'merges it, then a test run verifies this task.';
            repos.tasks.update(t.id, {
              status: 'review',
              depends_on: [...t.depends_on, task.id],
              handoff: [back, t.handoff ?? ''].filter(Boolean).join('\n\n').slice(0, HANDOFF_MAX),
            });
            this.opts.events?.publish({
              type: 'task.updated',
              actor: 'system',
              project_id: t.project_id,
              task_id: t.id,
              run_id: run.id,
              summary: `${t.key}: ready → review (work salvaged to ${p.branch}; waits for ${task.key})`,
              data: { action: 'salvaged', from: 'ready', to: 'review', merge_task: task.key } as unknown as JsonObject,
            } as never);
          }
        }
      } catch (err) {
        this.opts.log?.('salvage merge task could not be created', {
          run_id: run.id,
          branch: p.branch,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }
}

/** The node's commit of what a session left uncommitted. */
const isWip = (c: { message: string }) => c.message.startsWith('WIP from lost run');

/** A branch the node saved beside the run branch: rewritten after a push (`salvageBranch`) or stray (`strayBranch`). */
const SAVED_ASIDE = /-salvaged(-[0-9a-f]{8})?$/;

const savedText = (p: NodeRunSalvagedMessage['pushed'][number]) =>
  `${p.repo} → ${p.branch} (${p.commits.length} commit${p.commits.length === 1 ? '' : 's'})`;

/** Whether the run's node may still hold work of it that is nowhere else: lost, or it said so at the end (VM-2283). */
const hasUnsavedWork = (run: Run) =>
  run.status === 'lost' || (ENDED_RUN_STATUSES.has(run.status) && !!run.stamps?.work_kept);

const endedHow = (run: Run) =>
  run.status === 'lost'
    ? 'was lost when its node restarted or was cut off'
    : `ended (${run.status}) before all its work was pushed`;

/**
 * `dedup_key` of a report's inbox item: the same run and pushed commits. A `kept` report repeats on every try (VM-2256),
 * any report until the node knows that it arrived (VM-2286). Not the errors: their text may name a container.
 */
function reportKey(msg: NodeRunSalvagedMessage): string {
  const heads = msg.pushed.map((p) => [p.repo, p.branch, p.commits[0]?.sha ?? '']);
  const hash = createHash('sha256').update(JSON.stringify(heads)).digest('hex');
  return `salvage${msg.kept ? '-kept' : ''}:${msg.run_id}:${hash.slice(0, 16)}`;
}

/**
 * The salvaged commits (newest first, as the node lists them) after the newest one a review merged per task
 * (VM-1605): those before it are in `merge_to` already. All of them when no merged sha is among them.
 */
export function leftoverCommits<C extends { sha: string }>(commits: readonly C[], mergedShas: readonly string[]): C[] {
  const merged = new Set(mergedShas);
  const at = commits.findIndex((c) => merged.has(c.sha));
  return at === -1 ? [...commits] : commits.slice(0, at);
}
