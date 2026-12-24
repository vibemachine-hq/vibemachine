// "Apply as owner" (task VM-998): a chat request kind. A controller or chat session prepares an owner-only API call —
// method, path, body, what it does, why, the risk and a diff of the effect — and the owner applies it with one click
// (or rejects it with a reason). The call runs through the API with the owner's own session and rights; the session
// gets the result, never the right to make the call itself.
import { z } from 'zod';
import { BodyText, TitleText } from './common.js';
import { named } from './registry.js';

export const OWNER_ACTION_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type OwnerActionMethod = (typeof OWNER_ACTION_METHODS)[number];
export const OWNER_ACTION_RISKS = ['low', 'medium', 'high'] as const;
export type OwnerActionRisk = (typeof OWNER_ACTION_RISKS)[number];

/** Longest diff preview, and longest result body kept in the answer (characters of JSON). */
export const OWNER_ACTION_DIFF_MAX = 20_000;
export const OWNER_ACTION_RESULT_MAX = 4000;

/** An API path relative to `/api/v1` (the prefix is accepted and dropped), with an optional query. */
export const ApiPath = z
  .string()
  .trim()
  .max(500)
  .transform((p) => (p.startsWith('/api/v1/') ? p.slice('/api/v1'.length) : p))
  .pipe(
    z.string().regex(/^\/[A-Za-z0-9._~:@!$&'()*+,;=%/-]*(\?[^\s#]*)?$/, 'an API path like /config or /projects/demo'),
  );

/** The spec of an `owner_action` request (VM-998). */
export const ChatRequestOwnerActionSpec = named(
  'ChatRequestOwnerActionSpec',
  z.strictObject({
    /** One line: what the owner applies, e.g. "Remove push_public from gates". */
    title: TitleText,
    method: z.enum(OWNER_ACTION_METHODS),
    /** The API path, relative to `/api/v1` (e.g. `/projects/demo/config`). */
    path: ApiPath,
    /** The JSON body of the call. */
    body: z.unknown().optional(),
    /** The call's `If-Match`, e.g. `"3"`: applied only while the entity is at that version, else 409 (VM-2297). */
    if_match: z
      .string()
      .max(200)
      .regex(/^"\d{1,15}"(, "\d{1,15}")*$/, 'entity versions like "3"')
      .optional(),
    /** What it changes (markdown). */
    what: BodyText.pipe(z.string().trim().min(1)),
    /** Why (markdown). */
    why: BodyText.optional(),
    /** How risky it is (default medium). */
    risk: z.enum(OWNER_ACTION_RISKS).default('medium'),
    /** A preview of the effect: a unified diff (`-`/`+` lines) or before/after text. */
    diff: z.string().max(OWNER_ACTION_DIFF_MAX).optional(),
  }),
);
export type ChatRequestOwnerActionSpec = z.infer<typeof ChatRequestOwnerActionSpec>;
export type ChatRequestOwnerActionSpecInput = z.input<typeof ChatRequestOwnerActionSpec>;

/** The owner's submit: apply the call, or reject it with a reason. */
export const ChatRequestOwnerActionInput = named(
  'ChatRequestOwnerActionInput',
  z.discriminatedUnion('decision', [
    z.strictObject({ decision: z.literal('apply') }),
    z.strictObject({ decision: z.literal('reject'), reason: z.string().trim().min(1).max(1000) }),
  ]),
);
export type ChatRequestOwnerActionInput = z.infer<typeof ChatRequestOwnerActionInput>;

/**
 * What the session gets: `applied` (the call answered 2xx; its status and the start of its JSON result), `failed` (it
 * answered with an error: status and the API's error), or `rejected` with the owner's reason.
 */
export const ChatRequestOwnerActionAnswer = named(
  'ChatRequestOwnerActionAnswer',
  z.strictObject({
    decision: z.enum(['applied', 'failed', 'rejected']),
    status: z.int().optional(),
    /** The call's JSON answer, cut to {@link OWNER_ACTION_RESULT_MAX} characters (then a string). */
    result: z.unknown().optional(),
    error: z.strictObject({ code: z.string(), message: z.string(), reason: z.string().optional() }).optional(),
    reason: z.string().optional(),
  }),
);
export type ChatRequestOwnerActionAnswer = z.infer<typeof ChatRequestOwnerActionAnswer>;

/** `applied: PATCH /config → 200`, `failed: 409 conflict — …`, `rejected: not now`. */
export function ownerActionSummary(a: ChatRequestOwnerActionAnswer, spec?: ChatRequestOwnerActionSpec): string {
  const call = spec ? `${spec.method} ${spec.path}` : 'the call';
  if (a.decision === 'rejected') return `rejected: ${a.reason ?? 'no reason'}`;
  if (a.decision === 'applied') return `applied: ${call} → ${a.status ?? 'ok'}`;
  return `failed: ${call} → ${a.status ?? 'error'}${a.error ? ` ${a.error.code}: ${a.error.message}` : ''}`;
}

/** The call's JSON answer for the session: as it is when short, else its start as a string. */
export function ownerActionResult(body: unknown): unknown {
  if (body === undefined || body === null || body === '') return undefined;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return text.length <= OWNER_ACTION_RESULT_MAX ? body : `${text.slice(0, OWNER_ACTION_RESULT_MAX - 1)}…`;
}
