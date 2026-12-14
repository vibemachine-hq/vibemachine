import { z } from 'zod';
import { EFFORTS } from '../config/enums.js';
import { PROVIDERS, TEXT_LIMITS, lineText } from './common.js';
import { named } from './registry.js';
import { RUN_PROFILE_PROVIDER_PREFIX, runProfileProvider } from './run-profile-core.js';

export * from './run-profile-core.js';

/**
 * Who runs a task or a lane's tasks (VM-1910, part of VM-1782): an account (its name, or `provider:<p>` for any account
 * of that provider), a model id and an effort, each optional; `allow_fallback` lets a limited or unusable chosen account
 * fall back to another (default false). Dev runs honour it from VM-1911; a task's per-mode `model_override` stays.
 */
export const RunProfile = named(
  'RunProfile',
  z.object({
    account: lineText(TEXT_LIMITS.name)
      .refine((a) => !a.startsWith(RUN_PROFILE_PROVIDER_PREFIX) || runProfileProvider(a) !== null, {
        message: `an account name or ${PROVIDERS.map((p) => `${RUN_PROFILE_PROVIDER_PREFIX}${p}`).join(' / ')}`,
      })
      .optional(),
    model: lineText(TEXT_LIMITS.name).optional(),
    effort: z.enum(EFFORTS).optional(),
    allow_fallback: z.boolean().default(false),
  }),
  'Which account, model and effort run a task or a lane (VM-1910)',
);
export type RunProfile = z.infer<typeof RunProfile>;
export type RunProfileInput = z.input<typeof RunProfile>;
