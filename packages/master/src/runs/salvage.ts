/**
 * Salvage of lost runs (task VM-155, owner decision 2026-11-30): a node that restarted while a run's session lived keeps
 * the run's checkout, commits what was uncommitted as `WIP from lost run <id>` and asks for git credentials with
 * `secrets.request` on the lost run. The master answers only for a run that is `lost` on that node and ended at most
 * {@link SALVAGE_WINDOW_MS} ago: fresh read + push tokens of the project's machine account named after the salvage
 * (never the run token, vault secrets or the account's credential). The node pushes the run branch (never forced),
 * removes the session dir and reports `run.salvaged`; the master then revokes the tokens, puts a note on top of the
 * run's open tasks' handoffs (the branch to continue from) and raises one inbox item listing the saved work — all by
 * code, no LLM.
 */
import type { JsonObject, NodeRunSalvagedMessage, NodeRunStartMessage, Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { runGitTokenNames, runStartRepo } from './dispatch.js';
import { runLabel } from './service.js';

/** How long after a run was lost its node may still salvage it. */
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
}

/** The salvage token name of a run (beside its own read/push pair, which was revoked when it was lost). */
export const salvageTokenName = (runId: string) => `${runGitTokenNames(runId).read}-salvage`;

export class RunSalvage {
  private readonly pending = new Map<string, Pending>();
  private readonly now: () => number;

  constructor(private readonly opts: RunSalvageOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Whether `nodeId` may salvage `runId` now: lost there, within the window. */
  private salvageable(runId: string, nodeId: string): Run | null {
    const run = this.opts.repos.runs.get(runId) as Run | undefined;
    if (!run || run.status !== 'lost' || run.node_id !== nodeId) return null;
    const ended = Date.parse(run.ended_at ?? run.created_at);
    return Number.isFinite(ended) && this.now() - ended <= SALVAGE_WINDOW_MS ? run : null;
  }

  /**
   * A `secrets.request` on a run id: when the run may be salvaged by this node, its git tokens are issued (once; a
   * provider failure leaves an empty env, so public repos still push and private ones fail visibly on the node).
   * Undefined when the request is not a salvage.
   */
  adopt(runId: string, nodeId: string): Promise<void> | undefined {
    const run = this.salvageable(runId, nodeId);
    if (!run) return undefined;
    if (this.pending.has(runId)) return Promise.resolve();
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
    return (this.opts.git?.issue(project.id, project.slug, repos, tokenName) ?? Promise.resolve(null)).then(
      (env) => {
        entry.env = env ?? {};
      },
      (err: unknown) => {
        this.opts.log?.('salvage git credentials could not be issued', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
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
   * the inbox item. Reports for other nodes' runs or runs that are not lost are ignored.
   */
  onSalvaged(nodeId: string, msg: NodeRunSalvagedMessage): void {
    const run = this.opts.repos.runs.get(msg.run_id) as Run | undefined;
    const pending = this.pending.get(msg.run_id);
    if (pending) {
      this.pending.delete(msg.run_id);
      void this.opts.git?.revoke(pending.slug, pending.tokenName).catch((err: unknown) =>
        this.opts.log?.('salvage git credentials could not be revoked', {
          run_id: msg.run_id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    if (!run || run.node_id !== nodeId || run.status !== 'lost' || msg.pushed.length === 0) return;
    const project = this.opts.repos.projects.get(run.project_id);
    const saved = msg.pushed.map(
      (p) => `${p.repo} → ${p.branch} (${p.commits.length} commit${p.commits.length === 1 ? '' : 's'})`,
    );
    const at = new Date(this.now()).toISOString();
    const note =
      `Salvaged from lost run ${run.id} at ${at}: its committed work (uncommitted changes as a "WIP from lost run" ` +
      `commit) is on ${saved.join(', ')}. Continue from that branch (fetch it and merge it into your run branch) ` +
      'instead of redoing the work.';
    const tasks: { key: string; title: string; status: string }[] = [];
    for (const id of run.task_ids) {
      const task = this.opts.repos.tasks.get(id);
      if (!task) continue;
      tasks.push({ key: task.key, title: task.title, status: task.status });
      if (!OPEN.has(task.status)) continue;
      const handoff = [note, task.handoff ?? ''].filter(Boolean).join('\n\n').slice(0, HANDOFF_MAX);
      this.opts.repos.tasks.update(task.id, { handoff });
    }
    const lines = [
      `Run ${run.id} (${run.mode}) was lost when its node restarted; the node saved its work and pushed it:`,
      ...msg.pushed.flatMap((p) => [
        `- ${p.repo}: branch ${p.branch}`,
        ...p.commits.slice(0, 20).map((c) => `  - ${c.sha.slice(0, 12)} ${c.message.split('\n')[0]!.slice(0, 160)}`),
        ...(p.commits.length > 20 ? [`  - … ${p.commits.length - 20} more`] : []),
      ]),
      tasks.length
        ? `Tasks: ${tasks.map((t) => `${t.key} ${t.title} (${t.status})`).join('; ')}. Open ones got a handoff note pointing at the branch; the next run continues from it.`
        : 'The run had no tasks.',
      'The branch is not merged automatically (a lost run was not finished): the next run on the task merges it, or merge it by hand.',
      ...(msg.errors.length ? ['Not saved:', ...msg.errors.map((e) => `- ${e}`)] : []),
    ];
    const title = `Work of lost ${runLabel(run)} saved on ${msg.pushed.map((p) => p.branch)[0]}`.slice(0, 200);
    const item = this.opts.repos.inbox.create({
      project_id: run.project_id,
      type: 'node',
      title,
      context: lines.join('\n').slice(0, 20_000),
      urgency: 'normal',
      created_by: 'system',
    } as never);
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      project_id: run.project_id,
      summary: title,
      data: item as unknown as JsonObject,
    } as never);
    this.opts.events?.publish({
      type: 'run.salvaged',
      actor: `node:${nodeId}`,
      project_id: run.project_id,
      run_id: run.id,
      node_id: nodeId,
      summary: `${runLabel(run)}: work saved after a node restart: ${saved.join(', ')}${project ? ` (${project.slug})` : ''}`,
      data: { pushed: msg.pushed, errors: msg.errors, inbox_id: item.id } as unknown as JsonObject,
    });
  }
}
