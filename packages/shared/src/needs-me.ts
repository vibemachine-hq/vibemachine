/**
 * The 'Needs me' queue (task VM-1752): which open inbox items and chat requests wait for the owner, how the queue is
 * ordered and what *Accept all recommended* takes. Pure, so the master (`GET /needs-me`), the web screen and the tests
 * agree.
 *
 * Safety rule: *Accept all recommended* takes exactly what the inbox's bulk *Accept recommended* takes
 * (`bulkStep(…, 'accept_recommended')`): never approvals (gated or not), owner checks, proposals, blocked items,
 * secrets or re-logins, nor a recommendation that says no. Chat requests are answered in their own window.
 */
import { bulkRecommended, bulkStep } from './inbox-bulk.js';
import { CHAT_REQUEST_UNANSWERABLE, type ChatRequest } from './schemas/chat-request.js';
import type { InboxItem, InboxType, Urgency } from './schemas/inbox.js';
import type { NeedsMeItem } from './schemas/needs-me.js';

/**
 * Inbox types that wait for the owner. Left out: notices, the morning digest and update digests (information nobody
 * has to answer).
 */
export const NEEDS_ME_INBOX_TYPES = [
  'question',
  'decision',
  'approval',
  'blocked',
  'owner_task',
  'health',
  'proposal',
  'assumption',
  'limit',
  'node',
] as const satisfies readonly InboxType[];

/** The one list of kind names: Needs me's chips and filters, a chat's requests panel. */
export const NEEDS_ME_KIND_LABELS: Record<string, string> = {
  question: 'Question',
  decision: 'Decision',
  approval: 'Approval',
  blocked: 'Blocked',
  owner_task: 'Owner check',
  health: 'Health',
  proposal: 'Proposal',
  // The Inbox's word for it (VM-2511).
  assumption: 'Agent decision',
  limit: 'Limit',
  node: 'Node',
  'chat:text': 'Chat question',
  'chat:secret': 'Secret',
  'chat:questions': 'Chat questions',
  'chat:form': 'Form',
  'chat:owner_action': 'Owner action',
  'chat:plan': 'Plan',
  'chat:diff': 'Change',
  'chat:login': 'Sign-in',
};

export function needsMeKindLabel(kind: string): string {
  return NEEDS_ME_KIND_LABELS[kind] ?? kind.replace(/^chat:/, '').replace(/_/g, ' ');
}

/**
 * Whether an inbox item is an open owner action: open, a type that waits, not stale, not a muted health check, not an
 * owner check the controller is doing.
 */
export function inboxNeedsMe(
  item: Pick<InboxItem, 'status' | 'type'> & Partial<Pick<InboxItem, 'stale_reason' | 'muted_until' | 'handled_by'>>,
  now = Date.now(),
): boolean {
  if (item.status !== 'open') return false;
  if (!(NEEDS_ME_INBOX_TYPES as readonly string[]).includes(item.type)) return false;
  if (item.stale_reason) return false;
  if (item.muted_until && Date.parse(item.muted_until) > now) return false;
  // An owner check the controller is doing (task VM-1761) comes back only when the controller hands it back.
  if (item.handled_by) return false;
  return true;
}

/** Whether a chat request waits for the owner: pending and a kind the owner answers (not progress, follow-ups, tables). */
export function chatRequestNeedsMe(req: Pick<ChatRequest, 'state' | 'kind'>): boolean {
  return req.state === 'pending' && !CHAT_REQUEST_UNANSWERABLE.includes(req.kind);
}

/** The recommended answer of an inbox item (the asker's recommendation, else the default) with its label. */
export function inboxRecommended(item: Parameters<typeof bulkRecommended>[0]): { key: string; label: string } | null {
  const key = bulkRecommended(item);
  if (!key) return null;
  const option = item.options.find((o) => o.key === key);
  return option ? { key, label: option.label } : null;
}

/** Whether *Accept all recommended* answers an inbox item, else why not (the bulk rules, see the module doc). */
export function inboxAccept(item: Parameters<typeof bulkStep>[0]): { accept: boolean; skip: string | null } {
  const step = bulkStep(item, 'accept_recommended');
  return step.outcome === 'apply' ? { accept: true, skip: null } : { accept: false, skip: step.why };
}

const URGENCY_RANK: Record<Urgency, number> = { urgent: 0, normal: 1, low: 2 };

/** The queue's order: blocking first, then most urgent, then newest (ties by id, newest first). */
export function compareNeedsMe(
  a: Pick<NeedsMeItem, 'blocking' | 'urgency' | 'created_at' | 'id'>,
  b: Pick<NeedsMeItem, 'blocking' | 'urgency' | 'created_at' | 'id'>,
): number {
  if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
  const u = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
  if (u !== 0) return u;
  return b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);
}

/** The inbox ids *Accept all recommended* sends to `POST /inbox/bulk` (action `accept_recommended`). */
export function acceptAllIds(items: readonly Pick<NeedsMeItem, 'source' | 'accept' | 'id'>[]): string[] {
  return items.filter((i) => i.source === 'inbox' && i.accept).map((i) => i.id);
}
