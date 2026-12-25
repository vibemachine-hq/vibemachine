/**
 * The ReasonDialog's texts (task VM-931, design VM-928 artboards 06/07): one dialog for every negative option —
 * Decline, Reject, Failed, Change, Request changes, Discard. Pure, so the dialog and the tests share them.
 */
import { REASON_MIN, type InboxItem } from '@vibem/shared';
import { isDesignReview } from '../DesignScreens.js';

export { REASON_MIN };

type ReasonItem = Pick<InboxItem, 'type' | 'gate' | 'title' | 'options'> &
  Partial<Pick<InboxItem, 'tasks' | 'run_id' | 'created_by'>>;

export interface ReasonAction {
  /** "Reject", "Decline", "Failed", "Request changes" — the dialog title's lead. */
  verb: string;
  /** The send button: "Reject", "Send change" (VM-2813). */
  send: string;
  /** "Reject: Deploy shop 2.4.0 to prod". */
  title: string;
  /** "Approval · gate deploy · run 01M95K8". */
  subtitle: string;
  /** The textarea's label, "(required)" included. */
  label: string;
  placeholder: string;
  /** Quick reasons: a click puts the text into the field. */
  chips: string[];
  /** Reject and Failed send with a red button; the others with the accent. */
  danger: boolean;
  /** Owner checks and design reviews take screenshots (they go to the linked task with the reason). */
  attach: boolean;
}

const VERBS: Record<string, string> = {
  declined: 'Decline',
  reject: 'Reject',
  failed: 'Failed',
  change: 'Change',
  changes: 'Request changes',
  discard: 'Discard',
};

/** Send buttons whose verb does not say what a click does. */
const SENDS: Record<string, string> = { failed: 'Send as failed', change: 'Send change' };

/** The words `vibem task wait-owner` puts before the task in an owner check's title. */
const OWNER_CHECK_LEAD = /^Owner check needed:\s*/;

/**
 * An owner check's title without what stands beside it (VM-2813): the tag says "owner check" and the card names the
 * task's key, so the title is the task's own. `null` for another item or a title written by hand.
 */
export function ownerCheckTask(item: Pick<InboxItem, 'type' | 'title' | 'tasks'>): string | null {
  const key = item.tasks?.length === 1 ? item.tasks[0]!.key : null;
  if (item.type !== 'owner_task' || !key || !OWNER_CHECK_LEAD.test(item.title)) return null;
  const rest = item.title.replace(OWNER_CHECK_LEAD, '');
  return rest.startsWith(`${key} `) ? rest.slice(key.length + 1).trim() || null : null;
}

/** The title a card or dialog shows. */
export function itemTitle(item: Pick<InboxItem, 'type' | 'title' | 'tasks'>): string {
  return ownerCheckTask(item) ?? item.title;
}

/** "01M95K8" from a run id: the first 7 characters, as the run pills show it. */
export function shortRun(id: string): string {
  return id.slice(0, 7);
}

const typeName = (item: Pick<InboxItem, 'type' | 'gate' | 'options'>): string => {
  if (item.type === 'owner_task') return 'Owner check';
  if (item.type === 'assumption') return 'Agent decision';
  if (isDesignReview(item)) return 'Design review';
  if (isControllerRequest(item)) return 'Controller request';
  return item.type.charAt(0).toUpperCase() + item.type.slice(1).replace(/_/g, ' ');
};

/** A request a run filed for the controller (`vibem controller request`): its options are Done / Declined. */
export function isControllerRequest(item: Pick<InboxItem, 'type' | 'options'>): boolean {
  return item.type === 'question' && item.options.map((o) => o.key).join(',') === 'done,declined';
}

export function reasonAction(item: ReasonItem, key: string): ReasonAction {
  const option = item.options.find((o) => o.key === key);
  const verb = VERBS[key] ?? (option?.label.replace(/…$/, '') || key);
  const task = item.tasks?.[0];
  const parts = [typeName(item)];
  if (item.gate && !isDesignReview(item)) parts.push(`gate ${item.gate}`);
  const own = ownerCheckTask(item);
  if (task) parts.push(own ? task.key : `${task.key} ${task.title}`);
  else if (item.run_id) parts.push(`from run ${shortRun(item.run_id)}`);
  const base = {
    verb,
    send: SENDS[key] ?? verb,
    title: `${verb}: ${own ?? item.title}`,
    subtitle: parts.join(' · '),
    danger: key === 'reject' || key === 'failed',
    attach: item.type === 'owner_task' || isDesignReview(item),
  };
  if (item.type === 'owner_task') {
    return {
      ...base,
      label: 'What you saw (required)',
      placeholder: "e.g. step 2 printed 'connection refused'; the device and browser",
      chips: [],
    };
  }
  if (key === 'declined') {
    return {
      ...base,
      label: 'Why not (required)',
      placeholder: 'What should the run do instead? It reads this as written.',
      chips: ['Not a duplicate', 'Keep it for later', 'I will do it myself'],
    };
  }
  if (key === 'change') {
    return {
      ...base,
      label: 'What should it be instead? (required)',
      placeholder: 'Say what to do instead…',
      chips: [],
    };
  }
  if (key === 'changes' || key.startsWith('changes:')) {
    return { ...base, label: 'What should change (required)', placeholder: 'What to change in the design…', chips: [] };
  }
  return {
    ...base,
    label: 'Why (required)',
    placeholder: 'Say why; it goes to the thread and the waiting run…',
    chips:
      item.type === 'approval'
        ? ['Wait for the freeze to end', 'Tests are not enough', 'Wrong target']
        : key === 'discard'
          ? ['Not needed', 'Already done elsewhere']
          : [],
  };
}

/** "0 of at least 20 characters" until the minimum, then "142 chars". */
export function reasonCount(text: string): { ok: boolean; text: string } {
  const n = text.trim().length;
  return n >= REASON_MIN
    ? { ok: true, text: `${n} chars` }
    : { ok: false, text: `${n} of at least ${REASON_MIN} characters` };
}

/** The error under a reason that is too short (shown after a send attempt). */
export const REASON_SHORT = `Say a bit more — at least ${REASON_MIN} characters, so the run can act on it.`;

/** A quick reason into the field: the field's text stays, the chip's text is added on its own line. */
export function withChip(text: string, chip: string): string {
  const t = text.trimEnd();
  if (!t) return `${chip}: `;
  return t.includes(chip) ? text : `${t}\n${chip}: `;
}

/** "Where it goes": who reads the reason, one line each (design VM-928 `ReasonDialog`). */
export function whereItGoes(
  item: ReasonItem & Partial<Pick<InboxItem, 'project'>>,
  key: string,
  run: { status: string } | null,
  files = 0,
): string[] {
  const lines = [files ? 'the item’s thread (the screenshots go to the task)' : 'the item’s thread'];
  const task = item.tasks?.[0];
  const design = isDesignReview(item);
  if (item.created_by?.startsWith('controller:')) {
    lines.push('the controller that asked reads it at its next turn');
  } else if (item.run_id && run && (run.status === 'running' || run.status === 'idle')) {
    lines.push(
      item.type === 'approval' && item.gate && !design
        ? `run ${shortRun(item.run_id)} (waiting in vibem approve-request): exit 1 with your reason`
        : `run ${shortRun(item.run_id)} is still waiting: it gets the reason as a steer note`,
    );
  }
  if (design && task) {
    lines.push(`the design task ${task.key} goes back to ready; your text heads its handoff`);
  } else if (item.type === 'owner_task' && task && key === 'failed') {
    lines.push(`a note on ${task.key}; the task goes back to ready`);
  } else if (item.type === 'assumption' && key === 'change') {
    lines.push(`a Revisit assumption task with your text${task ? `, linked to ${task.key}` : ''}`);
  } else if (task) {
    lines.push(`a note on ${task.key}`);
  }
  return lines;
}
