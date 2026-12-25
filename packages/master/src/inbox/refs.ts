/**
 * Inbox items that name other inbox items (task VM-1074). A run once asked the owner to "answer inbox item
 * 01M96CYM1…" although that item had been answered an hour before: it copied the state from a handoff instead of
 * reading the item. So:
 *
 * - every item read through the API carries `refs`: the items its title and context name by id (a full id, or a
 *   prefix of at least 10 characters followed by `…`/`...` that names one item of the same project), with their
 *   **live** status and answer — the card shows them as chips, `vibem inbox show` as lines;
 * - an item a run or controller creates that asks the owner to answer an item which is already answered is refused
 *   (409 `already_answered`) with that answer, so the run uses it instead of asking again.
 */
import type { InboxItem, InboxItemRef } from '@vibem/shared';
import { HttpError } from '../errors.js';

/** Crockford base32 ULIDs: a full id, or a prefix (≥ 10 characters) cut with an ellipsis. */
const ID_RE = /\b(01[0-9A-HJKMNP-TV-Z]{24})\b|\b(01[0-9A-HJKMNP-TV-Z]{8,23})(?:…|\.\.\.)/g;

/** What resolves ids: a full id, and an id prefix within a project (null = ambiguous or none). */
export interface InboxRefLookup {
  get(id: string): InboxItem | undefined;
  byPrefix(prefix: string, projectId: string | null): InboxItem | undefined;
}

/** Every id (or prefix) the text names, in order, each once, with where it stands. */
export function idsIn(text: string): { ref: string; full: boolean; at: number }[] {
  const out: { ref: string; full: boolean; at: number }[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(ID_RE)) {
    const ref = m[1] ?? m[2]!;
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push({ ref, full: m[1] !== undefined, at: m.index });
  }
  return out;
}

export function itemRef(item: InboxItem): InboxItemRef {
  const a = item.answer;
  // `b (One shared secret: with a note)`; a text-only answer is its text.
  const label = a?.option ? (item.options.find((o) => o.key === a.option)?.label ?? null) : null;
  const said = [label, a?.text?.slice(0, 200)].filter(Boolean).join(': ');
  return {
    id: item.id,
    title: item.title,
    type: item.type,
    status: item.status,
    answer: a ? (a.option ? `${a.option}${said ? ` (${said})` : ''}` : said || null) : null,
    answered_by: item.answer?.by ?? null,
    answered_at: item.answer?.at ?? null,
  };
}

/**
 * The items `text` names (not `self`), resolved against the lookup; unknown ids are left out. `confined`: the reader is
 * a run or a project controller, which gets items of its project only.
 */
export function resolveRefs(
  text: string,
  projectId: string | null,
  lookup: InboxRefLookup,
  { confined, self = null }: { confined: boolean; self?: string | null },
): { ref: InboxItemRef; at: number }[] {
  const out: { ref: InboxItemRef; at: number }[] = [];
  const seen = new Set<string>();
  for (const { ref, full, at } of idsIn(text)) {
    const item = full ? lookup.get(ref) : lookup.byPrefix(ref, projectId);
    if (!item || item.id === self || seen.has(item.id)) continue;
    // Another project's item is not this one's business (and not this token's to read).
    if (item.project_id !== projectId && (confined || (item.project_id !== null && projectId !== null))) continue;
    seen.add(item.id);
    out.push({ ref: itemRef(item), at });
  }
  return out;
}

/** One line of a reference: `01M96CYM1QX…: answered b (One shared secret) by owner 2026-12-06 20:24`. */
export function refLine(r: InboxItemRef): string {
  const when = r.answered_at ? ` ${r.answered_at.slice(0, 16).replace('T', ' ')}` : '';
  if (r.status === 'open') return `${r.id}: open — "${r.title}"`;
  return `${r.id}: ${r.status}${r.answer ? ` ${r.answer}` : ''}${r.answered_by ? ` by ${r.answered_by}` : ''}${when} — "${r.title}"`;
}

/** An imperative to answer something, right next to an id mention. */
const ASKS_TO_ANSWER = /\b(?:answer|reply to|respond to)\s+(?:that|this|the|it|its|inbox|item|question|01[0-9A-Z])/i;
const NEAR = 200;

/**
 * Refuses (409 `already_answered`) a new item whose text asks the owner to answer an item that is no longer open —
 * the answer is in the error, so the asker can use it. Items that only mention an answered item pass (their card
 * shows its live status).
 */
export function refuseAnsweredAsk(
  text: string,
  projectId: string | null,
  lookup: InboxRefLookup,
  confined: boolean,
): void {
  for (const { ref, at } of resolveRefs(text, projectId, lookup, { confined })) {
    if (ref.status === 'open') continue;
    const around = text.slice(Math.max(0, at - NEAR), at + ref.id.length + NEAR);
    if (!ASKS_TO_ANSWER.test(around)) continue;
    throw new HttpError(
      409,
      'already_answered',
      `inbox item ${refLine(ref)}: it is no longer open, so do not ask the owner to answer it — use its answer ` +
        `(vibem inbox show ${ref.id}) and ask only what is still open`,
      { item: ref.id, status: ref.status, answer: ref.answer },
    );
  }
}
