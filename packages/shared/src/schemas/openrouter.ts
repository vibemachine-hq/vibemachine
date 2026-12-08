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
 * Harnesses an openrouter integration may run (VM-823 §5.1, VM-1316): opencode (default, any model) or Claude Code for
 * `anthropic/*` models (OpenRouter's Anthropic-compatible API at {@link OPENROUTER_ANTHROPIC_BASE_URL}).
 */
export const OPENROUTER_HARNESSES = ['opencode', 'claude'] as const;
/** OpenRouter's Anthropic-compatible API (`/v1/messages`) as Claude Code's `ANTHROPIC_BASE_URL` (VM-1316). */
export const OPENROUTER_ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';

/** An OpenRouter model id of an Anthropic model: `openrouter/anthropic/<model>` or `anthropic/<model>` (VM-1316). */
export function isOpenrouterAnthropicModel(model: string): boolean {
  return /^(openrouter\/)?anthropic\/[^/]+$/.test(model);
}

/**
 * Settings of an `openrouter` integration (VM-1314): the routing above plus `account_kind` (the account mirror's,
 * VM-819) and `harness` (VM-1316). Unknown keys and a `provider_order` together with a `preset` are refused (400).
 * `harness: claude` (Claude Code for `anthropic/*` models; other models stay on opencode) cannot send OpenRouter's
 * per-request routing, so it takes no `provider_order`/`preset` and needs `data_collection: allow` said explicitly
 * (the routing and privacy then come from the OpenRouter account's own settings).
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
    harness: z
      .enum(OPENROUTER_HARNESSES)
      .optional()
      .describe('opencode (default) or claude = Claude Code for anthropic/* models; needs data_collection allow'),
  })
  .superRefine((s, ctx) => {
    if (s.provider_order && s.preset) {
      ctx.addIssue({
        code: 'custom',
        path: ['preset'],
        message: 'provider_order and preset exclude each other: set one of them',
      });
    }
    if (s.harness === 'claude') {
      if (s.provider_order || s.preset) {
        ctx.addIssue({
          code: 'custom',
          path: ['harness'],
          message:
            'harness claude cannot send provider_order or preset (Claude Code takes no OpenRouter routing): remove them or use opencode',
        });
      }
      if (s.data_collection !== 'allow') {
        ctx.addIssue({
          code: 'custom',
          path: ['data_collection'],
          message:
            "harness claude cannot enforce data_collection deny per request: set data_collection allow (and restrict data use in the OpenRouter account's privacy settings) or use opencode",
        });
      }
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

/**
 * The harness of an openrouter run (VM-1316): `claude` when the integration says so and the model is an Anthropic one,
 * else undefined (opencode).
 */
export function openrouterHarness(
  settings: Readonly<Record<string, unknown>> | undefined,
  model: string,
): 'claude' | undefined {
  const parsed = OpenrouterSettings.safeParse(settings ?? {});
  return parsed.success && parsed.data.harness === 'claude' && isOpenrouterAnthropicModel(model) ? 'claude' : undefined;
}
