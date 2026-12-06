// Chat requests (task VM-994): a structured request a controller or chat session sends into its chat, rendered as an
// inline window; the owner's answer goes back to the session as a structured message. The widgets (secret, questions,
// apply as owner: VM-995, VM-996, VM-998) are kinds of this one mechanism.
import { z } from 'zod';
import { BodyText, TitleText, Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

/** Kinds of request. `text`: a prompt with a free answer and optional quick picks. */
export const CHAT_REQUEST_KINDS = ['text'] as const;
export type ChatRequestKind = (typeof CHAT_REQUEST_KINDS)[number];

export const CHAT_REQUEST_STATES = ['pending', 'answered', 'cancelled', 'expired'] as const;
export type ChatRequestState = (typeof CHAT_REQUEST_STATES)[number];

/** How long a request waits for the owner by default, and at most (seconds). */
export const CHAT_REQUEST_EXPIRY_S = 7 * 24 * 3600;
export const CHAT_REQUEST_EXPIRY_MAX_S = 30 * 24 * 3600;

/** The spec of a `text` request: what the window shows. */
export const ChatRequestTextSpec = named(
  'ChatRequestTextSpec',
  z.strictObject({
    /** The question or request, one line. */
    title: TitleText,
    /** More context (markdown). */
    text: BodyText.optional(),
    /** Placeholder of the answer field. */
    placeholder: z.string().max(200).optional(),
    /** Quick picks: one tap answers with that text. */
    options: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
  }),
);
export type ChatRequestTextSpec = z.infer<typeof ChatRequestTextSpec>;

export const ChatRequestTextAnswer = named(
  'ChatRequestTextAnswer',
  z.strictObject({ text: z.string().trim().min(1).max(10_000) }),
);
export type ChatRequestTextAnswer = z.infer<typeof ChatRequestTextAnswer>;

/** Per kind: the spec and answer schemas, and the one-line summary of an answer the session reads first. */
export const CHAT_REQUEST_KIND_RULES: Record<
  ChatRequestKind,
  { spec: z.ZodType; answer: z.ZodType; summary: (answer: unknown) => string; title: (spec: unknown) => string }
> = {
  text: {
    spec: ChatRequestTextSpec,
    answer: ChatRequestTextAnswer,
    summary: (a) => (a as ChatRequestTextAnswer).text,
    title: (s) => (s as ChatRequestTextSpec).title,
  },
};

export const ChatRequestCreate = named(
  'ChatRequestCreate',
  z.object({
    kind: z.enum(CHAT_REQUEST_KINDS),
    /** What the window shows; its shape depends on the kind (`text`: ChatRequestTextSpec). */
    spec: z.record(z.string(), z.unknown()),
    /** Seconds until it expires unanswered (default 7 days, at most 30). */
    expires_in_s: z.number().int().min(60).max(CHAT_REQUEST_EXPIRY_MAX_S).optional(),
  }),
);
export type ChatRequestCreate = z.input<typeof ChatRequestCreate>;

export const ChatRequestAnswerBody = named(
  'ChatRequestAnswerBody',
  z.object({
    /** The owner's answer; its shape depends on the kind (`text`: ChatRequestTextAnswer). */
    answer: z.record(z.string(), z.unknown()),
  }),
);
export type ChatRequestAnswerBody = z.input<typeof ChatRequestAnswerBody>;

export const ChatRequest = named(
  'ChatRequest',
  z.object({
    id: Ulid,
    project_id: Ulid,
    /** The session that sent it. */
    run_id: Ulid,
    kind: z.enum(CHAT_REQUEST_KINDS),
    spec: z.record(z.string(), z.unknown()),
    state: z.enum(CHAT_REQUEST_STATES),
    /** The owner's answer once answered. */
    answer: z.record(z.string(), z.unknown()).nullable(),
    /** One line: the answer, or why it was cancelled or expired. */
    summary: z.string().nullable(),
    /** Who answered or cancelled it. */
    resolved_by: z.string().nullable(),
    /** The session the answer went to (a refreshed controller's answer goes to its current session). */
    delivered_to: z.string().nullable(),
    created_by: z.string(),
    created_at: Timestamp,
    resolved_at: Timestamp.nullable(),
    expires_at: Timestamp,
  }),
);
export type ChatRequest = z.infer<typeof ChatRequest>;

export const ChatRequestListQuery = named(
  'ChatRequestListQuery',
  z.object({
    /** Only these states (comma-separated). */
    state: z
      .string()
      .regex(/^[a-z,]+$/)
      .optional(),
  }),
);
export type ChatRequestListQuery = z.infer<typeof ChatRequestListQuery>;

export const ChatRequestCancelBody = named(
  'ChatRequestCancelBody',
  z.object({ reason: z.string().trim().max(500).optional() }),
);
export type ChatRequestCancelBody = z.input<typeof ChatRequestCancelBody>;

/**
 * The message an answer becomes in the session: a one-line summary first, then the answer as JSON (task VM-994).
 */
export function chatRequestMessage(req: Pick<ChatRequest, 'id' | 'kind' | 'spec'>, answer: unknown): string {
  const rules = CHAT_REQUEST_KIND_RULES[req.kind];
  const summary = oneLine(rules.summary(answer), 300);
  return (
    `[chat request ${req.id} answered] ${oneLine(rules.title(req.spec), 120)} → ${summary}\n` +
    '```json\n' +
    JSON.stringify({ request_id: req.id, kind: req.kind, answer }, null, 2) +
    '\n```'
  );
}

/** The message a request the owner dismissed becomes in the session. */
export function chatRequestDismissedMessage(req: Pick<ChatRequest, 'id' | 'kind' | 'spec'>, reason?: string): string {
  const rules = CHAT_REQUEST_KIND_RULES[req.kind];
  return (
    `[chat request ${req.id} dismissed] ${oneLine(rules.title(req.spec), 120)} — the owner dismissed it` +
    (reason ? `: ${oneLine(reason, 300)}` : ' without an answer')
  );
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
