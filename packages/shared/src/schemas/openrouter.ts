/**
 * OpenRouter routing (task VM-1314): the openrouter integration's settings and the `run.start.openrouter` the node gets.
 * Its own module so that `@vibem/shared/node` (VM-762) loads it without the integration schemas.
 */
import { z } from 'zod';
import { named } from './registry.js';

/**
 * OpenRouter routing of an `openrouter` integration (VM-1314, VM-823 proposal §3): `provider_order` (OpenRouter
 * provider slugs tried in that order) or `preset` (an OpenRouter preset slug, its routing kept on OpenRouter), and
 * `data_collection` (`deny` = only providers that do not store or train on prompts; default `deny`). The node writes
 * them into opencode's `provider.openrouter.options`, which sends them as the request's `provider` object and `preset`.
 */
export const OPENROUTER_DATA_COLLECTION = ['allow', 'deny'] as const;
/** An OpenRouter provider slug, optionally with its variant (`anthropic`, `google-vertex`, `deepinfra/fp8`). */
export const OpenrouterProviderSlug = z
  .string()
  .max(100)
  .regex(/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9._-]+)?$/, {
    message: 'expected an OpenRouter provider slug such as anthropic or google-vertex',
  });
/** An OpenRouter preset slug (the `<slug>` of `@preset/<slug>`). */
export const OpenrouterPresetSlug = z
  .string()
  .max(100)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, { message: 'expected an OpenRouter preset slug (lowercase, digits, - and _)' });
/** The routing a run on an openrouter account carries (`run.start.openrouter`, protocol 45). */
export const OpenrouterRouting = named(
  'OpenrouterRouting',
  z
    .strictObject({
      order: z.array(OpenrouterProviderSlug).min(1).max(20).optional(),
      preset: OpenrouterPresetSlug.optional(),
      data_collection: z.enum(OPENROUTER_DATA_COLLECTION),
    })
    .refine((r) => !(r.order && r.preset), { message: 'order and preset exclude each other' }),
);
export type OpenrouterRouting = z.infer<typeof OpenrouterRouting>;

/**
 * Settings of an `openrouter` integration (VM-1314): the routing above plus `account_kind` (the account mirror's,
 * VM-819). Unknown keys and a `provider_order` together with a `preset` are refused (400).
 */
export const OpenrouterSettings = z
  .strictObject({
    account_kind: z.enum(['api_key', 'subscription']).optional(),
    provider_order: z
      .array(OpenrouterProviderSlug)
      .min(1)
      .max(20)
      .refine((a) => new Set(a).size === a.length, { message: 'a provider is listed twice' })
      .optional()
      .describe('OpenRouter provider slugs tried in this order, e.g. ["anthropic","google-vertex"]'),
    preset: OpenrouterPresetSlug.optional().describe(
      'OpenRouter preset slug whose routing the requests use; not together with provider_order',
    ),
    data_collection: z
      .enum(OPENROUTER_DATA_COLLECTION)
      .optional()
      .describe('deny (default) = only providers that do not store or train on prompts; allow = any'),
  })
  .superRefine((s, ctx) => {
    if (s.provider_order && s.preset) {
      ctx.addIssue({
        code: 'custom',
        path: ['preset'],
        message: 'provider_order and preset exclude each other: set one of them',
      });
    }
  });
export type OpenrouterSettings = z.infer<typeof OpenrouterSettings>;

/** A run's routing from its openrouter integration's settings (unvalidated rows fall back to `deny` only). */
export function openrouterRouting(settings: Readonly<Record<string, unknown>> | undefined): OpenrouterRouting {
  const parsed = OpenrouterSettings.safeParse(settings ?? {});
  if (!parsed.success) return { data_collection: 'deny' };
  const s = parsed.data;
  return {
    ...(s.provider_order ? { order: [...s.provider_order] } : {}),
    ...(s.preset ? { preset: s.preset } : {}),
    data_collection: s.data_collection ?? 'deny',
  };
}
