/**
 * Live answers (task VM-141, VM-113 items 7 and 8b): when the owner answers an inbox item, the sessions working on it
 * hear about it now instead of at their next start.
 *
 * - A running work run (dev, test, merge) that holds a linked task (`run.task_ids`), asked the item itself
 *   (`item.run_id`) or — a test run — has a linked task in its review queue is **steered** with the answer (the node
 *   writes it to the CLI's input: live for Claude, queued for Codex; recorded in the transcript as an owner event).
 * - An item a controller created (`created_by` `controller:<project id>` / `controller:global`) posts the answer into
 *   that controller's open session (running: next turn; idle: resumed; queued or starting: once it runs), global items
 *   without a project too. The global controller hears it in its main chat (VM-2120: a card names no chat). No session
 *   open: nothing is started — the answer is in the inbox and the next session's context.
 *
 * Only the owner's own answers travel (auto-resolved defaults and controllers answering on the owner's behalf do
 * not); approvals of gated actions are left out (the asking run polls `approve-request`).
 */
import type { InboxItem, Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { ENDED_RUN_STATUSES, refreshPending } from '../runs/service.js';
import { answerSummary } from './service.js';

export interface LiveAnswersDeps {
  repos: Pick<Repositories, 'runs' | 'tasks' | 'projects' | 'inbox'>;
  /** Steers a running work run (`RunService.steer`). */
  steer: (run: Run, text: string) => Promise<unknown>;
  /**
   * Sends a message into a controller session (`RunService.controllerInput`: delivered or resumed; held for the reset
   * while the controller is at its usage limit, VM-659, or until a session runs that cannot take it yet, VM-2353). `itemId`: the answered item (gets the queued note).
   */
  input: (run: Run, text: string, itemId: string) => Promise<unknown>;
  /** The global controller's internal project, if any. */
  globalProject?: () => { id: string } | undefined;
  onError?: (err: unknown, run: Run) => void;
}

const WORK_MODES = new Set(['dev', 'test', 'merge']);

/**
 * The message a session gets: which item, which tasks, what the owner said; for a question group (task VM-927) how
 * many of its questions are answered and which are still open (`group`: every item of the group, this one included).
 */
export function answerMessage(item: InboxItem, keys: readonly string[], group: readonly InboxItem[] = []): string {
  const said = item.answer ? answerSummary(item, item.answer) : '';
  const lines = [
    `The owner answered inbox item ${item.id} "${item.title}"${keys.length ? ` (task ${keys.join(', ')})` : ''}:`,
    said || '(no text)',
    'Take it into account now; no need to ask again.',
  ];
  if (item.group_key && group.length > 1) {
    const open = group.filter((i) => i.status === 'open');
    lines.push(
      open.length === 0
        ? `That was the last open question of group ${item.group_key}: all ${group.length} are answered, continue.`
        : `Group ${item.group_key}: ${group.length - open.length} of ${group.length} answered; still open: ` +
            `${open.map((i) => `${i.id} "${i.title}"`).join(', ')}. Go on with what this answer settles; ` +
            `\`vibem inbox wait --group ${item.group_key}\` waits for the rest.`,
    );
  }
  return lines.join('\n');
}

export class LiveAnswers {
  constructor(private readonly deps: LiveAnswersDeps) {}

  /** Who should hear about this answer now (pure selection, for tests and the handler). */
  targets(item: InboxItem): { steer: Run[]; controller: Run | null } {
    if (!item.answer || item.status === 'expired') return { steer: [], controller: null };
    if (item.type === 'approval' && item.gate) return { steer: [], controller: null };
    const { repos } = this.deps;
    const linked = new Set(item.task_ids);
    const inReview = new Set(item.task_ids.filter((id) => repos.tasks.get(id)?.status === 'review'));
    // A global item has no work runs, but its controller waits for the answer like any other (VM-2353).
    const working = item.project_id
      ? (repos.runs.list({ project_id: item.project_id, status: 'running' }) as Run[])
      : [];
    const steer = working.filter(
      (r) =>
        WORK_MODES.has(r.mode) &&
        (r.id === item.run_id || r.task_ids.some((id) => linked.has(id)) || (r.mode === 'test' && inReview.size > 0)),
    );
    let controller: Run | null = null;
    const by = item.created_by;
    if (by.startsWith('controller:')) {
      const ref = by.slice('controller:'.length);
      const projectId = ref === 'global' ? this.deps.globalProject?.()?.id : ref;
      if (projectId) controller = this.mainSession(projectId);
    }
    return { steer, controller };
  }

  /**
   * The open session of a controller's main chat, or null: chosen like `RunService.controllerOf` (the newest one not
   * over; one being refreshed only when there is no other), side chats of the global controller left out (VM-2353).
   */
  private mainSession(projectId: string): Run | null {
    const open = (this.deps.repos.runs.list({ project_id: projectId }) as Run[])
      .filter((r) => r.mode === 'controller' && !ENDED_RUN_STATUSES.has(r.status) && !r.chat_id)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return open.find((r) => !refreshPending(r)) ?? open[0] ?? null;
  }

  /** `inbox.answered` by the owner: steer the runs and tell the controller. */
  async onAnswered(item: InboxItem): Promise<{ steered: string[]; told: string | null }> {
    if (item.answer?.by !== 'owner') return { steered: [], told: null };
    const { steer, controller } = this.targets(item);
    const keys = item.task_ids.map((id) => this.deps.repos.tasks.get(id)?.key).filter((k): k is string => Boolean(k));
    const group = item.group_key
      ? this.deps.repos.inbox.list({ project_id: item.project_id, group_key: item.group_key })
      : [];
    const text = answerMessage(item, keys, group);
    const steered: string[] = [];
    for (const run of steer) {
      try {
        await this.deps.steer(run, text);
        steered.push(run.id);
      } catch (err) {
        this.deps.onError?.(err, run);
      }
    }
    let told: string | null = null;
    if (controller && !steered.includes(controller.id)) {
      try {
        await this.deps.input(controller, text, item.id);
        told = controller.id;
      } catch (err) {
        this.deps.onError?.(err, controller);
      }
    }
    return { steered, told };
  }
}
