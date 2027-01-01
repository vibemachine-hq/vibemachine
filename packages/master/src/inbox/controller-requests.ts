/**
 * Run → controller requests (task VM-244, VM-158 part 2): a run asks for an action it cannot do itself (cancel, merge
 * or reprioritise others' tasks, change settings). The request is always an inbox item of the project — a question
 * with Done / Declined, linked to the run and its tasks, so it never lives only in prose — and is sent to the project
 * controller's session, which does it when the project's rules and its own permissions allow and answers the item, or
 * leaves it open for the owner and says why. When the controller cannot take it (no session can start, the project
 * has none), the item stays with the owner and says so.
 */
import { CONTROLLER_REQUEST_CAUSE_LABELS } from '@vibem/shared';
import type {
  ControllerRequestCreate,
  ControllerRequestResult,
  InboxItem,
  Project,
  Run,
  TaskLane,
} from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import type { TaskActor } from '../tasks/index.js';
import type { ControllerDelivery } from '../runs/controller-queue.js';
import { projectController } from './owner-check-router.js';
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
  inbox: Pick<InboxService, 'create' | 'message' | 'handBack'>;
  /** The stored item (with the notes the controller queue added; task VM-645). */
  reload?: (id: string) => InboxItem | undefined;
  /**
   * Sends the request to the project controller as a card of its chat (`ControllerEvents.open`, task VM-3159): into its
   * session, or waiting for it or its usage limit (task VM-645; the service notes the item itself).
   */
  send: (
    project: Project,
    request: {
      source: string;
      source_run_id: string;
      title: string;
      text: string;
      urgent: boolean;
      inbox_item_id: string;
    },
  ) => Promise<ControllerDelivery>;
  /**
   * The open lane of a task by key or ULID, null when none or unknown (VM-1046, `LaneService.placement`): a request to
   * place tasks in a lane they are already in is refused before it reaches the controller.
   */
  laneOf?: (project: Project, taskRef: string) => { task_key: string; lane: TaskLane } | null;
}

/** One task in a placement sentence: a key, a pronoun or "the task(s)". */
const TASK_TERM = String.raw`(?:[A-Z][A-Z0-9]{0,9}-\d+|it|them|both|this(?:\s+task)?|these(?:\s+tasks)?|those(?:\s+tasks)?|the\s+tasks?)`;
/**
 * A plain placement and nothing else (VM-1046, VM-1139): "place VM-1 in lane U", "put … into the lane U", "add VM-1,
 * VM-2 and VM-3 to lane U", "move it back to lane U". The whole text must be that one sentence: anything around it —
 * a reorder ("behind VM-2", "ahead of", "above"), a negation ("do not place"), a second step ("then start it"), a
 * move out of or between lanes — makes it a real request that goes to the controller. Refusing a real request drops
 * it, forwarding a no-op only costs an inbox item, so the match is a whitelist, not a list of words that break it.
 */
const PLACEMENT_RE = new RegExp(
  String.raw`^\s*(?:please\s+)?(?:place|put|add|move|assign)\s+(?:back\s+)?(?:tasks?\s+)?${TASK_TERM}` +
    String.raw`(?:\s*(?:,\s*(?:and\s+)?|&\s*|\s+and\s+)${TASK_TERM})*` +
    String.raw`\s+(?:back\s+)?(?:in|into|to|onto)\s+(?:the\s+)?lane\s+([A-Za-z]{1,3})(?:\s+(?:again|too|as\s+well))?\s*[.!]?\s*$`,
  'i',
);
const MENTIONS_LANE_RE = /\blane\s+[A-Za-z]{1,3}\b/i;

/** The target lane of a placement sentence, null when the text is not a plain placement into one lane. */
function placementLane(text: string): string | null {
  const m = PLACEMENT_RE.exec(text);
  return m ? m[1]!.toUpperCase() : null;
}
const TASK_KEY_RE = /\b[A-Z][A-Z0-9]{0,9}-\d+\b/g;
/** A summary that is only a title for a placement in the details ("Lane placement", "VM-1: lane"), VM-1139. */
const PLACEMENT_TITLE_RE = /^(?:(?:lane|placement|place|placing|in|into|the|a|for|of|tasks?|and)(?:\s+|$))+$/i;

/**
 * A lane-placement request whose tasks all are in the named lane already (VM-1046): the refusal, else null. The tasks
 * are the request's `task_ids` plus the task keys its summary names.
 */
export function alreadyPlaced(
  project: Project,
  body: Pick<ControllerRequestCreate, 'summary' | 'details' | 'task_ids'>,
  laneOf: NonNullable<ControllerRequestsOptions['laneOf']>,
): string | null {
  // The summary decides when it reads as a placement; the details only when the summary does not mention a lane.
  const inSummary = MENTIONS_LANE_RE.test(body.summary);
  const details = body.details?.trim() ?? '';
  const wanted = placementLane(inSummary ? body.summary : details);
  if (!wanted) return null;
  // Whatever else the request says makes it a real one (VM-1139): details beside a summary placement must repeat
  // that placement, and a summary beside a placement in the details must be a bare title ("Lane placement").
  if (inSummary && details && placementLane(details) !== wanted) return null;
  if (!inSummary) {
    const bare = body.summary
      .replace(TASK_KEY_RE, ' ')
      .replace(/[\s,.:;!&()/-]+/g, ' ')
      .trim();
    if (bare && !PLACEMENT_TITLE_RE.test(bare)) return null;
  }
  const refs = new Set([...(body.task_ids ?? []), ...(body.summary.match(TASK_KEY_RE) ?? [])]);
  if (refs.size === 0) return null;
  const placed: string[] = [];
  for (const ref of refs) {
    const found = laneOf(project, ref);
    if (!found || found.lane.key !== wanted) return null;
    const { lane } = found;
    placed.push(`${found.task_key}${lane.position !== null ? ` (position ${lane.position} of ${lane.total})` : ''}`);
  }
  const lane = laneOf(project, [...refs][0]!)!.lane;
  return (
    `already in lane ${lane.key} (${lane.name}${lane.ordered ? ', ordered' : ''}): ${placed.join(', ')} — nothing to ` +
    "place. Subtasks join their parent's lane on their own; check with vibem task show <KEY> or vibem lane show " +
    `${lane.key}.`
  );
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
    const placed = this.opts.laneOf ? alreadyPlaced(project, body, this.opts.laneOf) : null;
    if (placed) throw HttpError.conflict(placed, { reason: 'already_in_lane' });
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
      // The controller's until it hands it to the owner (VM-3159): it pushes nothing and is not in "Needs you".
      { cause, handled_by: projectController(project.id) },
    );
    const message =
      `Request from ${runShort(run)} (inbox item ${item.id}, ${causeText}): ${body.summary}${action}\n\n` +
      (body.details?.trim() ? `${body.details.trim()}\n\n` : '') +
      'If the project rules and your permissions allow it, do it now and answer the item with what you did ' +
      `(\`vibem inbox answer ${item.id} done -m "<what you did>"\`). If not, leave it open for the owner and add why ` +
      `to its thread (\`vibem inbox say ${item.id} "<why>"\`).`;
    try {
      const sent = await this.opts.send(project, {
        source: runShort(run),
        source_run_id: run.id,
        title: body.summary,
        text: message,
        urgent: body.urgent ?? false,
        inbox_item_id: item.id,
      });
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
        this.opts.inbox.handBack(this.opts.reload?.(item.id) ?? item, 'system', 'it could not take the request'),
        `Not sent to the project controller: ${reason}. Owner: please decide.`,
        'system',
      );
      return { item, routed_to: 'owner', controller_run_id: null, reason };
    }
  }
}
