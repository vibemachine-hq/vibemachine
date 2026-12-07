// Diff previews (task VM-1000): a chat request kind. A controller or chat session shows a prepared change — a config
// value, a prompt, a lane order, a pipeline definition — as before/after, rendered unified or side by side, with Apply
// and Reject (a reason). With the prepared API call attached (`apply`), Apply is an owner action (VM-998): the master
// makes the call with the owner's rights. Without it, Apply approves and the session makes the change with its own
// rights, then reports the result into the window (`vibem chat result <id> change applied|failed`).
import { z } from 'zod';
import { BodyText, TitleText } from './common.js';
import { ApiPath, OWNER_ACTION_METHODS, OWNER_ACTION_RISKS } from './chat-request-owner-action.js';
import { PlanItemResult } from './chat-request-plan.js';
import { named } from './registry.js';

export const DIFF_TARGETS = ['config', 'prompt', 'lane', 'pipeline', 'other'] as const;
export type DiffTarget = (typeof DIFF_TARGETS)[number];
export const DIFF_TARGET_LABELS: Record<DiffTarget, string> = {
  config: 'Config',
  prompt: 'Prompt',
  lane: 'Lane',
  pipeline: 'Pipeline',
  other: 'Change',
};
export const DIFF_FORMATS = ['text', 'yaml', 'json', 'markdown'] as const;
/** Longest before/after text. */
export const DIFF_TEXT_MAX = 100_000;
/** The item id a diff's result is reported under. */
export const DIFF_RESULT_ITEM = 'change';

/** The spec of a `diff` request (VM-1000). */
export const ChatRequestDiffSpec = named(
  'ChatRequestDiffSpec',
  z.strictObject({
    title: TitleText,
    target: z.enum(DIFF_TARGETS),
    /** What is changed, e.g. `gates` of project demo, the dev prompt, lane R, pipeline deploy-web. */
    subject: z.string().trim().min(1).max(200),
    format: z.enum(DIFF_FORMATS).default('text'),
    before: z.string().max(DIFF_TEXT_MAX),
    after: z.string().max(DIFF_TEXT_MAX),
    /** What and why (markdown). */
    what: BodyText.optional(),
    risk: z.enum(OWNER_ACTION_RISKS).default('low'),
    /**
     * The prepared call for an owner-only change: Apply makes it with the owner's rights (VM-998). Without it the
     * session makes the change itself after the approval.
     */
    apply: z
      .strictObject({ method: z.enum(OWNER_ACTION_METHODS), path: ApiPath, body: z.unknown().optional() })
      .optional(),
  }),
);
export type ChatRequestDiffSpec = z.infer<typeof ChatRequestDiffSpec>;
export type ChatRequestDiffSpecInput = z.input<typeof ChatRequestDiffSpec>;

/** The owner's submit: apply, or reject with a reason. */
export const ChatRequestDiffInput = named(
  'ChatRequestDiffInput',
  z.discriminatedUnion('decision', [
    z.strictObject({ decision: z.literal('apply') }),
    z.strictObject({ decision: z.literal('reject'), reason: z.string().trim().min(1).max(1000) }),
  ]),
);
export type ChatRequestDiffInput = z.infer<typeof ChatRequestDiffInput>;

/**
 * What the session gets: `approved` (make the change yourself, then report), `applied` / `failed` (the master made the
 * owner-only call: status, result, error) or `rejected` with the reason; `results` = what the session reported.
 */
export const ChatRequestDiffAnswer = named(
  'ChatRequestDiffAnswer',
  z.strictObject({
    decision: z.enum(['approved', 'applied', 'failed', 'rejected']),
    status: z.int().optional(),
    result: z.unknown().optional(),
    error: z.strictObject({ code: z.string(), message: z.string(), reason: z.string().optional() }).optional(),
    reason: z.string().optional(),
    results: z.array(PlanItemResult).optional(),
  }),
);
export type ChatRequestDiffAnswer = z.infer<typeof ChatRequestDiffAnswer>;

/** `approved — apply it`, `applied: PATCH /config → 200`, `rejected: …`, then `· applied VM-12` once reported. */
export function diffSummary(a: ChatRequestDiffAnswer, spec?: ChatRequestDiffSpec): string {
  const call = spec?.apply ? `${spec.apply.method} ${spec.apply.path}` : 'the change';
  let out: string;
  if (a.decision === 'rejected') out = `rejected: ${a.reason ?? 'no reason'}`;
  else if (a.decision === 'applied') out = `applied: ${call} → ${a.status ?? 'ok'}`;
  else if (a.decision === 'failed') {
    out = `failed: ${call} → ${a.status ?? 'error'}${a.error ? ` ${a.error.code}: ${a.error.message}` : ''}`;
  } else out = 'approved';
  const r = a.results?.[0];
  if (r) out += ` · ${r.status}${r.ref ? ` ${r.ref}` : ''}${r.note ? `: ${r.note}` : ''}`;
  return out;
}
