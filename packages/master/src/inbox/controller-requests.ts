/**
 * Run → controller requests (task VM-244, VM-158 part 2): a run asks for an action it cannot do itself (cancel, merge
 * or reprioritise others' tasks, change settings). The request is always an inbox item of the project — a question
 * with Done / Declined, linked to the run and its tasks, so it never lives only in prose — and is sent to the project
 * controller's session, which does it when the project's rules and its own permissions allow and answers the item, or
 * leaves it open for the owner and says why. When the controller cannot take it (no session can start, the project
 * has none), the item stays with the owner and says so.
 */
import { CONTROLLER_REQUEST_CAUSE_LABELS } from '@vibem/shared';
import type { ControllerRequestCreate, ControllerRequestResult, InboxItem, Project, Run } from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import type { TaskActor } from '../tasks/index.js';
import type { ControllerDelivery } from '../runs/controller-queue.js';
import type { InboxService } from './service.js';

/** Options of the request's inbox item. */
export const REQUEST_OPTIONS = [
  { key: 'done', label: 'Done', description: 'The action was taken.' },
  { key: 'declined', label: 'Declined', description: 'Not done; the answer says why.' },
];

const ACTION_LABEL: Record<NonNullable<ControllerRequestCreate['action']>, string> = {
  cancel_task: 'cancel a task',
  reprioritise: 'reprioritise',
  merge: 'merge',
  settings: 'change settings',
  other: 'other',
};

export interface ControllerRequestsOptions {
  inbox: Pick<InboxService, 'create' | 'message'>;
  /** The stored item (with the notes the controller queue added; task VM-645). */
  reload?: (id: string) => InboxItem | undefined;
  /**
   * Sends a message about an inbox item to the project controller (`RunService.controllerSend`): its session, or held
   * for the controller's usage limit (task VM-645; the service notes the item itself).
   */
  send: (project: Project, text: string, actor: string, itemId: string) => Promise<ControllerDelivery>;
}

export const runShort = (run: Pick<Run, 'id' | 'mode'>) => `${run.mode} run ${run.id.slice(-6).toUpperCase()}`;

export class ControllerRequests {
  constructor(private readonly opts: ControllerRequestsOptions) {}

  async request(
    project: Project,
    run: Run,
    body: ControllerRequestCreate,
    grant: Grant | null,
    who: TaskActor,
  ): Promise<ControllerRequestResult> {
    if (run.project_id !== project.id) throw HttpError.notFound('run not found');
    const action = body.action ? ` (${ACTION_LABEL[body.action]})` : '';
    // Task VM-888: every request carries a cause; one sent without counts as `other`.
    const cause = body.cause ?? 'other';
    const causeText = `cause: ${CONTROLLER_REQUEST_CAUSE_LABELS[cause]}`;
    const context = [
      body.details?.trim() ?? '',
      `Requested by ${runShort(run)}${action}, ${causeText}. The controller does it when the project's rules allow, else the ` +
        'owner decides.',
    ]
      .filter(Boolean)
      .join('\n\n');
    let item: InboxItem = this.opts.inbox.create(
      {
        type: 'question',
        project_id: project.id,
        title: `Run request: ${body.summary}`.slice(0, 200),
        context,
        options: REQUEST_OPTIONS,
        ...(body.task_ids?.length ? { task_ids: body.task_ids } : {}),
        // Never applies on its own: a request is done or declined by someone.
        auto_resolve_after: null,
      },
      grant,
      who,
      { cause },
    );
    const message =
      `Request from ${runShort(run)} (inbox item ${item.id}, ${causeText}): ${body.summary}${action}\n\n` +
      (body.details?.trim() ? `${body.details.trim()}\n\n` : '') +
      'If the project rules and your permissions allow it, do it now and answer the item with what you did ' +
      `(\`vibem inbox answer ${item.id} done -m "<what you did>"\`). If not, leave it open for the owner and add why ` +
      `to its thread (\`vibem inbox say ${item.id} "<why>"\`).`;
    try {
      const sent = await this.opts.send(project, message, who.actor, item.id);
      if (sent.queued) {
        // Held for the controller's usage limit (task VM-645): its note is on the item already.
        return {
          item: this.opts.reload?.(item.id) ?? item,
          routed_to: 'controller_queued',
          controller_run_id: sent.run?.id ?? null,
          reason: sent.queued.note,
          queued_until: sent.queued.until,
        };
      }
      return { item, routed_to: 'controller', controller_run_id: sent.run?.id ?? null, reason: null };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      item = this.opts.inbox.message(
        item,
        `Not sent to the project controller: ${reason}. Owner: please decide.`,
        'system',
      );
      return { item, routed_to: 'owner', controller_run_id: null, reason };
    }
  }
}
