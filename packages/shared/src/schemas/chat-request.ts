// Chat requests (task VM-994): a structured request a controller or chat session sends into its chat, rendered as an
// inline window; the owner's answer goes back to the session as a structured message. The widgets (secret, questions,
// apply as owner: VM-995, VM-996, VM-998) are kinds of this one mechanism.
import { z } from 'zod';
import { BodyText, NonEmptyString, TitleText, Timestamp, Ulid } from './common.js';
import { SECRET_VALUE_MAX, SecretName } from './misc.js';
import { named } from './registry.js';
import {
  ChatRequestFormAnswer,
  ChatRequestFormInput,
  ChatRequestFormSpec,
  ChatRequestQuestionsAnswer,
  ChatRequestQuestionsSpec,
  formAnswerLines,
  formSummary,
  questionsSummary,
} from './chat-request-forms.js';

import {
  ChatRequestOwnerActionAnswer,
  ChatRequestOwnerActionInput,
  ChatRequestOwnerActionSpec,
  ownerActionSummary,
} from './chat-request-owner-action.js';

export * from './chat-request-forms.js';
import {
  ChatRequestPlanAnswer,
  ChatRequestPlanInput,
  ChatRequestPlanSpec,
  planSummary,
  type PlanItemResult,
} from './chat-request-plan.js';

export * from './chat-request-owner-action.js';
import {
  ChatRequestDiffAnswer,
  ChatRequestDiffInput,
  ChatRequestDiffSpec,
  DIFF_RESULT_ITEM,
  diffSummary,
} from './chat-request-diff.js';

import {
  ChatRequestProgressAnswer,
  ChatRequestProgressSpec,
  progressSummary,
  progressTitle,
} from './chat-request-progress.js';

import {
  ChatRequestFollowUpAnswer,
  ChatRequestFollowUpSpec,
  followUpSummary,
  followUpTitle,
} from './chat-request-follow-up.js';

import { ChatRequestFilesSpec, filesSummary, filesTitle } from './chat-request-files.js';

import {
  ChatRequestChartSpec,
  ChatRequestShownAnswer,
  ChatRequestTableSpec,
  dataSummary,
} from './chat-request-data.js';

import {
  ChatRequestLoginAnswer,
  ChatRequestLoginInput,
  ChatRequestLoginSpec,
  loginSummary,
  loginTitle,
} from './chat-request-login.js';

export * from './chat-request-plan.js';
export * from './chat-request-login.js';
export * from './chat-request-data.js';
export * from './chat-request-diff.js';
export * from './chat-request-progress.js';
export * from './chat-request-follow-up.js';
export * from './chat-request-files.js';

/**
 * Kinds of request. `text`: a prompt with a free answer and optional quick picks. `secret` (VM-995): the owner creates,
 * generates (SSH key pair) or picks a vault secret; the session gets only its name, scope and type. `questions` (VM-996):
 * several questions with options, a recommended option and a free "Other" answer, submitted at once. `form` (VM-996):
 * typed fields (text, number, select, toggle, pickers, a file that arrives as an attachment). `owner_action` (VM-998):
 * an owner-only API call the session prepared; the owner applies it with their own rights or rejects it. `plan`
 * (VM-999): several proposed items with checkboxes and editable fields; the session applies the approved ones and
 * reports a result per item. `diff` (VM-1000): a prepared change as before/after with Apply and Reject. `progress`
 * (VM-1001): a live card of a job or run; nobody answers it, the master does with the outcome when it ends.
 * `follow_up` (VM-1002): a condition (an event or a time) and an instruction; the master answers it when the condition
 * holds and the instruction wakes the session. `table` and `chart` (VM-1003): rows or a known dataset shown inline as a
 * sortable table or a line/bar/stacked chart; nobody answers them (stored answered at once, `{shown: true}`).
 * `login` (VM-1005): an account sign-in the owner completes in the chat (Codex device code, Claude setup-token) with
 * the URL, the code and the live status; the session gets the account and node, never a credential.
 * `files` (VM-1414): files the session hands to the owner (artifacts of the session) as one card with Download and a
 * preview; nobody answers it (stored answered at once).
 */
export const CHAT_REQUEST_KINDS = [
  'text',
  'secret',
  'questions',
  'form',
  'owner_action',
  'plan',
  'diff',
  'progress',
  'follow_up',
  'table',
  'chart',
  'login',
  'files',
] as const;
/**
 * Kinds the owner does not answer: the master answers them (a progress card's outcome, a follow-up that fired; a table
 * or chart is shown, answered at once).
 */
export const CHAT_REQUEST_UNANSWERABLE: readonly ChatRequestKind[] = [
  'progress',
  'follow_up',
  'table',
  'chart',
  'files',
];
/** Kinds that only show something (VM-1003): stored answered when sent, nothing delivered to the session. */
export const CHAT_REQUEST_DISPLAY: readonly ChatRequestKind[] = ['table', 'chart', 'files'];
export type ChatRequestKind = (typeof CHAT_REQUEST_KINDS)[number];

export const CHAT_REQUEST_STATES = ['pending', 'answered', 'cancelled', 'expired'] as const;
export type ChatRequestState = (typeof CHAT_REQUEST_STATES)[number];

/**
 * How far an owner's answer got (task VM-3158): `waiting` for the session (stored, sent as soon as it takes it),
 * `delivered` into it, `read` by it.
 */
export const CHAT_ANSWER_DELIVERIES = ['waiting', 'delivered', 'read'] as const;
export type ChatAnswerDelivery = (typeof CHAT_ANSWER_DELIVERIES)[number];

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

/** What a requested secret holds (VM-995); the window's hints and the generate button follow it. */
export const CHAT_SECRET_TYPES = ['ssh_private_key', 'token', 'user_password', 'text'] as const;
export type ChatSecretType = (typeof CHAT_SECRET_TYPES)[number];
export const CHAT_SECRET_TYPE_LABELS: Record<ChatSecretType, string> = {
  ssh_private_key: 'SSH private key',
  token: 'Token',
  user_password: 'user:password',
  text: 'Free text',
};
/** `global`: no project may use it (privileged jobs only); `project`: scoped to one project (SPEC §12). */
export const CHAT_SECRET_SCOPES = ['global', 'project'] as const;
export type ChatSecretScope = (typeof CHAT_SECRET_SCOPES)[number];

/** The spec of a `secret` request (VM-995): what the session needs, never a value. */
export const ChatRequestSecretSpec = named(
  'ChatRequestSecretSpec',
  z.strictObject({
    /** Suggested vault name (= env var name); the owner may change it. */
    name: SecretName,
    /** Default `project`. */
    scope: z.enum(CHAT_SECRET_SCOPES).default('project'),
    type: z.enum(CHAT_SECRET_TYPES),
    /** What it is for (markdown), e.g. "SSH key for deploys to web-1". */
    description: BodyText.optional(),
    /** Where the public key of a generated key pair goes, e.g. "~/.ssh/authorized_keys of deploy@web-1". */
    public_key_hint: z.string().trim().max(500).optional(),
    /** Project id or slug for `project` scope; default the session's project (the global controller must name one). */
    project: NonEmptyString.max(128).optional(),
    /** One-line window title; default "Secret <name>". */
    title: TitleText.optional(),
  }),
);
export type ChatRequestSecretSpec = z.infer<typeof ChatRequestSecretSpec>;

/**
 * The owner's submit of a `secret` window (VM-995): a value to store, an SSH key pair the master generates, or an
 * existing secret. Only the master sees it: the stored and delivered answer is {@link ChatRequestSecretAnswer}.
 */
export const ChatRequestSecretInput = named(
  'ChatRequestSecretInput',
  z.discriminatedUnion('source', [
    z.strictObject({
      source: z.literal('value'),
      name: SecretName,
      /** `{value}` like every pasted secret input (SecretInput): the master's body redaction exempts exactly this. */
      secret: z.strictObject({ value: z.string().min(1).max(SECRET_VALUE_MAX) }),
      scope: z.enum(CHAT_SECRET_SCOPES).optional(),
    }),
    z.strictObject({
      source: z.literal('generate'),
      name: SecretName,
      scope: z.enum(CHAT_SECRET_SCOPES).optional(),
    }),
    z.strictObject({ source: z.literal('existing'), name: SecretName }),
  ]),
);
export type ChatRequestSecretInput = z.infer<typeof ChatRequestSecretInput>;

/** What the session receives for a `secret` request: the name and how to use it, never the value. */
export const ChatRequestSecretAnswer = named(
  'ChatRequestSecretAnswer',
  z.strictObject({
    name: SecretName,
    scope: z.enum(CHAT_SECRET_SCOPES),
    type: z.enum(CHAT_SECRET_TYPES),
    /** Slug of the project a `project`-scoped secret belongs to. */
    project: z.string().optional(),
    /** OpenSSH public key line of a generated key pair, to install on the server. */
    public_key: z.string().max(2000).optional(),
  }),
);
export type ChatRequestSecretAnswer = z.infer<typeof ChatRequestSecretAnswer>;

/** The title of a secret request. */
export const chatSecretTitle = (spec: ChatRequestSecretSpec): string => spec.title ?? `Secret ${spec.name}`;

/**
 * Per kind: the spec and answer schemas, `input` when the owner submits something else than the answer the session
 * gets (the master turns it into the answer: `secret` stores the value in the vault first), and the one-line summary of an answer the session reads first. */
export const CHAT_REQUEST_KIND_RULES: Record<
  ChatRequestKind,
  {
    spec: z.ZodType;
    answer: z.ZodType;
    input?: z.ZodType;
    /** The answer in one line; `spec` (the stored one) gives labels and order. */
    summary: (answer: unknown, spec?: unknown) => string;
    title: (spec: unknown) => string;
  }
> = {
  text: {
    spec: ChatRequestTextSpec,
    answer: ChatRequestTextAnswer,
    summary: (a) => (a as ChatRequestTextAnswer).text,
    title: (s) => (s as ChatRequestTextSpec).title,
  },
  secret: {
    spec: ChatRequestSecretSpec,
    answer: ChatRequestSecretAnswer,
    input: ChatRequestSecretInput,
    summary: (a) => {
      const s = a as ChatRequestSecretAnswer;
      return `${s.name} (${s.scope === 'project' && s.project ? `project ${s.project}` : s.scope}, ${CHAT_SECRET_TYPE_LABELS[s.type]}${s.public_key ? ', key pair generated' : ''})`;
    },
    title: (s) => chatSecretTitle(s as ChatRequestSecretSpec),
  },
  questions: {
    spec: ChatRequestQuestionsSpec,
    answer: ChatRequestQuestionsAnswer,
    summary: (a, s) => questionsSummary(a as ChatRequestQuestionsAnswer, s as ChatRequestQuestionsSpec | undefined),
    title: (s) => (s as ChatRequestQuestionsSpec).title,
  },
  form: {
    spec: ChatRequestFormSpec,
    answer: ChatRequestFormAnswer,
    input: ChatRequestFormInput,
    summary: (a, s) => formSummary(a as ChatRequestFormAnswer, s as ChatRequestFormSpec | undefined),
    title: (s) => (s as ChatRequestFormSpec).title,
  },
  owner_action: {
    spec: ChatRequestOwnerActionSpec,
    answer: ChatRequestOwnerActionAnswer,
    input: ChatRequestOwnerActionInput,
    summary: (a, s) =>
      ownerActionSummary(a as ChatRequestOwnerActionAnswer, s as ChatRequestOwnerActionSpec | undefined),
    title: (s) => (s as ChatRequestOwnerActionSpec).title,
  },
  plan: {
    spec: ChatRequestPlanSpec,
    answer: ChatRequestPlanAnswer,
    input: ChatRequestPlanInput,
    summary: (a) => planSummary(a as ChatRequestPlanAnswer),
    title: (s) => (s as ChatRequestPlanSpec).title,
  },
  diff: {
    spec: ChatRequestDiffSpec,
    answer: ChatRequestDiffAnswer,
    input: ChatRequestDiffInput,
    summary: (a, s) => diffSummary(a as ChatRequestDiffAnswer, s as ChatRequestDiffSpec | undefined),
    title: (s) => (s as ChatRequestDiffSpec).title,
  },
  progress: {
    spec: ChatRequestProgressSpec,
    answer: ChatRequestProgressAnswer,
    summary: (a) => progressSummary(a as ChatRequestProgressAnswer),
    title: (s) => progressTitle(s as ChatRequestProgressSpec),
  },
  follow_up: {
    spec: ChatRequestFollowUpSpec,
    answer: ChatRequestFollowUpAnswer,
    summary: (a) => followUpSummary(a as ChatRequestFollowUpAnswer),
    title: (s) => followUpTitle(s as ChatRequestFollowUpSpec),
  },
  table: {
    spec: ChatRequestTableSpec,
    answer: ChatRequestShownAnswer,
    summary: (_a, s) => dataSummary(s as ChatRequestTableSpec | undefined),
    title: (s) => (s as ChatRequestTableSpec).title,
  },
  chart: {
    spec: ChatRequestChartSpec,
    answer: ChatRequestShownAnswer,
    summary: (_a, s) => dataSummary(s as ChatRequestChartSpec | undefined),
    title: (s) => (s as ChatRequestChartSpec).title,
  },
  login: {
    spec: ChatRequestLoginSpec,
    answer: ChatRequestLoginAnswer,
    input: ChatRequestLoginInput,
    summary: (a) => loginSummary(a as ChatRequestLoginAnswer),
    title: (s) => loginTitle(s as ChatRequestLoginSpec),
  },
  files: {
    spec: ChatRequestFilesSpec,
    answer: ChatRequestShownAnswer,
    summary: (_a, s) => filesSummary(s as ChatRequestFilesSpec | undefined),
    title: (s) => filesTitle(s as ChatRequestFilesSpec),
  },
};

export const ChatRequestCreate = named(
  'ChatRequestCreate',
  z.object({
    kind: z.enum(CHAT_REQUEST_KINDS),
    /**
     * What the window shows; its shape depends on the kind (`text`: ChatRequestTextSpec, `secret`:
     * ChatRequestSecretSpec, `questions`: ChatRequestQuestionsSpec, `form`: ChatRequestFormSpec, `owner_action`:
     * ChatRequestOwnerActionSpec, `plan`: ChatRequestPlanSpec, `diff`: ChatRequestDiffSpec, `progress`:
     * ChatRequestProgressSpec, `follow_up`: ChatRequestFollowUpSpec, `table`: ChatRequestTableSpec, `chart`:
     * ChatRequestChartSpec, `login`: ChatRequestLoginSpec, `files`: ChatRequestFilesSpec — or `POST
     * /runs/:id/chat-files` with the files themselves).
     */
    spec: z.record(z.string(), z.unknown()),
    /** Seconds until it expires unanswered (default 7 days, at most 30). */
    expires_in_s: z.number().int().min(60).max(CHAT_REQUEST_EXPIRY_MAX_S).optional(),
  }),
);
export type ChatRequestCreate = z.input<typeof ChatRequestCreate>;

/** Longest owner's note with a chat request answer (task VM-1417). */
export const CHAT_ANSWER_NOTE_MAX = 4000;
/**
 * Kinds whose owner's answer takes a note (task VM-1417); not a secret or a login (their value or code must not travel
 * with free text), nor the kinds the master answers itself.
 */
export const CHAT_ANSWER_NOTE_KINDS: readonly string[] = ['text', 'questions', 'form', 'owner_action', 'plan', 'diff'];

/** The owner's note stored in an answer (task VM-1417), else null. */
export function answerNoteOf(answer: unknown): string | null {
  const note = answer && typeof answer === 'object' ? (answer as { note?: unknown }).note : undefined;
  return typeof note === 'string' && note.trim() ? note.trim() : null;
}

export const ChatRequestAnswerBody = named(
  'ChatRequestAnswerBody',
  z.object({
    /**
     * The owner's answer; its shape depends on the kind (`text`: ChatRequestTextAnswer, `secret`:
     * ChatRequestSecretInput — the master stores a value and keeps only the name; `questions`:
     * ChatRequestQuestionsAnswer; `form`: ChatRequestFormInput — uploads become attachments of the answer message;
     * `owner_action` and `diff`: `{decision: apply}` | `{decision: reject, reason}`; `plan`: ChatRequestPlanInput;
     * `login` (a started setup-token): `{code}` — it goes to the node, the token into the vault, neither is stored).
     */
    answer: z.record(z.string(), z.unknown()),
    /**
     * The owner's note with the answer (task VM-1417): what was typed in the chat's composer when the widget was
     * answered. Stored in the answer as `note` and delivered with it; ignored for kinds outside CHAT_ANSWER_NOTE_KINDS.
     */
    note: z.string().trim().min(1).max(CHAT_ANSWER_NOTE_MAX).optional(),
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
    /** Where the owner's answer (or dismissal) is on its way to the session (task VM-3158); null = nothing to deliver. */
    delivery: z.enum(CHAT_ANSWER_DELIVERIES).nullable().optional(),
    delivered_at: Timestamp.nullable().optional(),
    /** When the session read it: it went on after the message, or fetched the answer itself. */
    read_at: Timestamp.nullable().optional(),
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
  if (req.kind === 'follow_up') return followUpMessage(req, answer as ChatRequestFollowUpAnswer);
  const rules = CHAT_REQUEST_KIND_RULES[req.kind];
  const note = answerNoteOf(answer);
  const summary =
    oneLine(rules.summary(answer, req.spec), 300) + (note ? ` · owner's note: ${oneLine(note, 300)}` : '');
  return (
    `[chat request ${req.id} ${req.kind === 'progress' ? 'finished' : 'answered'}] ${oneLine(rules.title(req.spec), 120)} → ${summary}\n` +
    '```json\n' +
    JSON.stringify({ request_id: req.id, kind: req.kind, answer }, null, 2) +
    '\n```'
  );
}

/** The one item of the result a session reports on an answer that has no items of its own (task VM-3158). */
export const ANSWER_RESULT_ITEM = 'result';

/** What the session's reported result of an answer is, if any (task VM-3158; plans have one per item). */
export function answerResultsOf(answer: unknown): PlanItemResult[] {
  const results = answer && typeof answer === 'object' ? (answer as { results?: unknown }).results : undefined;
  return Array.isArray(results) ? (results as PlanItemResult[]) : [];
}

/** Tells the session how to show the owner, on the answered widget, what came of the answer (task VM-3158). */
export function answerResultHint(req: Pick<ChatRequest, 'id' | 'kind' | 'answer'>): string {
  const a = req.answer as { decision?: string; approved?: unknown[] } | null;
  // Nothing is left to do: the master applied it, or the owner said no.
  if (req.kind === 'login' || a?.decision === 'applied' || a?.decision === 'rejected' || a?.approved?.length === 0) {
    return '';
  }
  const item = req.kind === 'plan' ? '<item id>' : req.kind === 'diff' ? DIFF_RESULT_ITEM : ANSWER_RESULT_ITEM;
  return (
    `When it is done, show the owner on this widget what came of it${req.kind === 'plan' ? ', per item' : ''}: ` +
    `vibem chat result ${req.id} ${item} applied|failed|skipped -m "<one line>"`
  );
}

/**
 * The message a follow-up that fired becomes in the session (VM-1002): what happened, the instruction, and how to
 * record the result on its card.
 */
export function followUpMessage(req: Pick<ChatRequest, 'id' | 'spec'>, answer: ChatRequestFollowUpAnswer): string {
  const spec = req.spec as ChatRequestFollowUpSpec;
  return (
    `[follow-up ${req.id} ${answer.met ? 'fired' : 'cannot happen'}] ${oneLine(followUpTitle(spec), 120)} → ${oneLine(answer.note, 300)}\n` +
    `${answer.met ? 'Do now' : 'You asked to do this then; decide what to do instead'}:\n${spec.instruction.trim()}\n\n` +
    `Post the result in this chat and on the follow-up's card: vibem chat follow-up result ${req.id} "<one line>" ` +
    '(--failed when it did not work).'
  );
}

/** The message a follow-up whose condition never held before it expired becomes in the session (VM-1002). */
export function followUpExpiredMessage(req: Pick<ChatRequest, 'id' | 'spec' | 'expires_at'>): string {
  const spec = req.spec as ChatRequestFollowUpSpec;
  return (
    `[follow-up ${req.id} expired] ${oneLine(followUpTitle(spec), 120)} — the condition did not hold before ` +
    `${req.expires_at}; it no longer waits. The instruction was:\n${spec.instruction.trim()}`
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

/** What a chat-request delivery message says happened (the `[chat request <id> <verb>]` / `[follow-up …]` prefix). */
export const CHAT_REQUEST_MESSAGE_VERBS = [
  'answered',
  'finished',
  'dismissed',
  'fired',
  'cannot happen',
  'expired',
] as const;
export type ChatRequestMessageVerb = (typeof CHAT_REQUEST_MESSAGE_VERBS)[number];

/** A delivery message read back (VM-1150): the chat shows it as an answer row instead of the raw text. */
export interface ParsedChatRequestMessage {
  request_id: string;
  /** From the JSON block; `follow_up` for a follow-up's message; null when the text does not tell. */
  kind: ChatRequestKind | null;
  verb: ChatRequestMessageVerb;
  /** The request's title as the message names it. */
  title: string;
  /** The one-line answer (after `→`), or what happened (dismissed, expired). */
  summary: string;
  /** The answer from the JSON block, or null (follow-ups, dismissals, a block that does not parse). */
  answer: unknown;
  /** Text before the prefix line (e.g. notes the master put in front), trimmed; empty when none. */
  before: string;
}

const MESSAGE_HEAD = new RegExp(
  `^\\[(chat request|follow-up) ([0-9A-Za-z_-]{1,64}) (${CHAT_REQUEST_MESSAGE_VERBS.join('|')})\\] (.*)$`,
  'm',
);

/**
 * Reads a message built by {@link chatRequestMessage}, {@link followUpMessage}, {@link followUpExpiredMessage} or
 * {@link chatRequestDismissedMessage} back (VM-1150); null for any other text.
 */
export function parseChatRequestMessage(text: string): ParsedChatRequestMessage | null {
  const m = MESSAGE_HEAD.exec(text);
  if (!m) return null;
  const [, what, id, verb, rest] = m as unknown as [string, string, string, ChatRequestMessageVerb, string];
  const arrow = rest.indexOf(' → ');
  const dash = rest.indexOf(' — ');
  const cut = verb === 'dismissed' || verb === 'expired' ? dash : arrow;
  const title = cut >= 0 ? rest.slice(0, cut) : rest;
  const summary = cut >= 0 ? rest.slice(cut + 3) : '';
  let kind: ChatRequestKind | null = what === 'follow-up' ? 'follow_up' : null;
  let answer: unknown = null;
  const json = /```json\n([\s\S]*?)\n```/.exec(text.slice(m.index + m[0].length));
  if (json) {
    try {
      const body = JSON.parse(json[1]!) as { kind?: unknown; answer?: unknown };
      if (typeof body.kind === 'string' && (CHAT_REQUEST_KINDS as readonly string[]).includes(body.kind)) {
        kind = body.kind as ChatRequestKind;
      }
      answer = body.answer ?? null;
    } catch {
      // Not ours after all: the summary line still says what happened.
    }
  }
  return { request_id: id, kind, verb, title, summary, answer, before: text.slice(0, m.index).trim() };
}

/** One readable line of an answer: a label (question, field, item; empty for a single-line answer) and its value. */
export interface ChatRequestAnswerLine {
  label: string;
  value: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * An answer as readable lines for the chat (VM-1150): per question its picks, per form field its value, per plan item
 * approved or declined; other kinds (and anything that does not have the expected shape) one line with the summary.
 * `spec` (the stored request's) gives the questions', fields' and items' labels; without it their ids are used.
 */
export function chatRequestAnswerLines(
  kind: ChatRequestKind | null,
  answer: unknown,
  spec?: unknown,
  fallback = '',
): ChatRequestAnswerLine[] {
  // The owner's note with the answer (task VM-1417) is its last line.
  const note = answerNoteOf(answer);
  const lines = answerLinesOf(kind, answer, spec, fallback);
  return note ? [...lines, { label: 'Note', value: note }] : lines;
}

function answerLinesOf(
  kind: ChatRequestKind | null,
  answer: unknown,
  spec: unknown,
  fallback: string,
): ChatRequestAnswerLine[] {
  const single = (value: string): ChatRequestAnswerLine[] => (value ? [{ label: '', value }] : []);
  if (!kind || !isObj(answer)) return single(fallback);
  try {
    if (kind === 'questions' && isObj(answer.answers)) {
      const a = answer as ChatRequestQuestionsAnswer;
      const s = isObj(spec) && Array.isArray(spec.questions) ? (spec as ChatRequestQuestionsSpec) : undefined;
      const ids = s ? s.questions.map((q) => q.id) : Object.keys(a.answers);
      const label = new Map(s?.questions.map((q) => [q.id, q.question]) ?? []);
      return ids.map((id) => {
        const got = a.answers[id];
        const picks = got ? [...(got.selected ?? []), ...(got.other !== undefined ? [`Other: ${got.other}`] : [])] : [];
        return { label: label.get(id) ?? id, value: picks.length ? picks.join(', ') : 'unanswered' };
      });
    }
    if (kind === 'form' && isObj(answer.values)) {
      const s = isObj(spec) && Array.isArray(spec.fields) ? (spec as ChatRequestFormSpec) : undefined;
      return formAnswerLines(answer as ChatRequestFormAnswer, s);
    }
    if (kind === 'plan' && Array.isArray(answer.approved) && Array.isArray(answer.declined)) {
      const a = answer as ChatRequestPlanAnswer;
      const s = isObj(spec) && Array.isArray(spec.items) ? (spec as ChatRequestPlanSpec) : undefined;
      const title = new Map(s?.items.map((i) => [i.id, i.title]) ?? []);
      return [
        ...a.approved.map((i) => ({
          label: i.title || title.get(i.id) || i.id,
          value: i.edited.length ? 'approved (edited)' : 'approved',
        })),
        ...a.declined.map((id) => ({ label: title.get(id) ?? id, value: 'declined' })),
      ];
    }
    const rules = CHAT_REQUEST_KIND_RULES[kind];
    return single(oneLine(rules.summary(answer, spec), 300) || fallback);
  } catch {
    return single(fallback);
  }
}
