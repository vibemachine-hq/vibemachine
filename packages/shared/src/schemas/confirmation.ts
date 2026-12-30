import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { InboxStatus } from './inbox.js';
import { described, named } from './registry.js';

/**
 * Owner confirmations of a controller's (or a run's `ask`) call (task 147, VM-1035): the master stores the exact
 * pending request and executes it as the caller once, when the owner approves — the caller never repeats it.
 */
export const CONFIRMATION_STATES = ['pending', 'running', 'done', 'failed', 'rejected', 'expired', 'invalid'] as const;
export const ConfirmationState = z.enum(CONFIRMATION_STATES);
export type ConfirmationState = z.infer<typeof ConfirmationState>;

/** States after which nothing more happens to a confirmation (the call ran, or never will). */
export const CONFIRMATION_FINAL: ReadonlySet<ConfirmationState> = new Set([
  'done',
  'failed',
  'rejected',
  'expired',
  'invalid',
]);

/**
 * How long a pending request may wait for the owner's approval (task VM-1035). Calls of a controller or chat session
 * wait `inbox.confirmation_minutes` instead: their card stands in the chat (VM-3111).
 */
export const CONFIRMATION_TTL_MS = 30 * 60 * 1000;
/** Longest server-side wait of one `GET /confirmations/:id?wait=` call. */
export const CONFIRMATION_WAIT_MAX_S = 60;
/** How long the CLI of a controller blocks on a call that needs the owner's approval by default. */
export const CONFIRMATION_CLI_WAIT_S = 120;

/** The stored request (internal: the master replays it as the caller). */
export interface ConfirmationRequest {
  method: string;
  /** Path and query below the API root, e.g. `/api/v1/nodes/pi/exec`. */
  url: string;
  params: unknown;
  query: unknown;
  body: unknown;
  /** The call's `If-Match` (e.g. `"3"`), sent again when it runs: a stale version then answers 409 (VM-2297). */
  if_match?: string;
  /** What the caller said about the call (`X-Vibem-Call-Context`), sent again when it runs. */
  call_context?: string;
  /** The caller's API token when the call was made (audit; the call runs as the caller's role, not this token). */
  token_id: string | null;
  /** The session run that made the call (its token is replaced with every turn); absent for a token of no run. */
  run_id?: string;
  /** Not executed after this (made + TTL, by the master's clock). */
  expires_at: string;
  /** The minutes it could wait (`inbox.confirmation_minutes` for a session's call); absent on older rows: 30. */
  ttl_minutes?: number;
}

/** The executed call's answer; `exit_code`/`output_tail` once a job it started (node exec) ended. */
export const ConfirmationResult = named(
  'ConfirmationResult',
  z.object({
    status: described(z.number().int(), 'HTTP status of the executed call'),
    body: described(z.unknown(), 'its response body (an error body on failures; large bodies cut)'),
    job_id: z.string().nullable().optional(),
    job_status: z.string().nullable().optional(),
    exit_code: z.number().int().nullable().optional(),
    output_tail: z.string().nullable().optional(),
  }),
);
export type ConfirmationResult = z.infer<typeof ConfirmationResult>;

/** `GET /confirmations/:id` (task VM-1035): the state of an approval item's pending call and its result. */
export const Confirmation = named(
  'Confirmation',
  z.object({
    id: described(Ulid, 'the approval inbox item'),
    actor: z.string(),
    operation: z.string(),
    method: z.string().nullable(),
    path: z.string().nullable(),
    /** First 12 hex digits of the request fingerprint, shown on the card. */
    hash: z.string(),
    state: ConfirmationState,
    created_at: Timestamp,
    expires_at: Timestamp,
    finished_at: Timestamp.nullable(),
    result: ConfirmationResult.nullable(),
    /** Why it did not run (expired, changed, declined with the owner's reason) or has no result (a master restart). */
    reason: z.string().nullable(),
  }),
);
export type Confirmation = z.infer<typeof Confirmation>;

export const ConfirmationQuery = z.object({
  wait: described(
    z.coerce.number().int().min(0).max(CONFIRMATION_WAIT_MAX_S).optional(),
    `seconds to wait while the call is still pending or running (max ${CONFIRMATION_WAIT_MAX_S})`,
  ),
});

/**
 * A confirmation as the card in the chat of the session that made the call (`GET /runs/:id/confirmations`, task
 * VM-3111). It is the inbox item itself (`id`): the owner answers it with `POST /inbox/:id/answer` in either place.
 */
export const ConfirmationCard = named(
  'ConfirmationCard',
  Confirmation.extend({
    run_id: described(Ulid.nullable(), 'the session that made the call; its chat shows the card'),
    title: z.string(),
    context: described(z.string(), 'the inbox card (markdown): the exact call, its hash, expiry and result'),
    item_status: InboxStatus,
    why: described(z.string().nullable(), 'why the session makes the call, in its words (`--why`)'),
    exec: described(
      z.object({ command: z.string(), node: z.string(), as: z.enum(['node', 'host']) }).nullable(),
      'a node command (`execNode`): the full command, the node by name, and the user (`host` = root on the machine)',
    ),
    answer: z.object({ option: z.string().nullable(), text: z.string().nullable(), at: Timestamp }).nullable(),
    asked_again_at: described(Timestamp.nullable(), 'when the owner had the session asked for an expired call again'),
    group: described(
      z.string().nullable(),
      'the batch it is shown in (`group_key` of its inbox item, task VM-3125); null = a card of its own',
    ),
  }),
);
export type ConfirmationCard = z.infer<typeof ConfirmationCard>;
