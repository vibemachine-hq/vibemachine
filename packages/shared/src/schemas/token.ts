import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

/**
 * Token scopes (SPEC §12): `owner`, `controller:<project>|controller:global`, `run:<id>`, `node:<id>`.
 */
export const TOKEN_SCOPE_PATTERN = /^(?:owner|controller:global|controller:[^\s:]+|run:[^\s:]+|node:[^\s:]+)$/;
export const TokenScope = named(
  'TokenScope',
  z.string().regex(TOKEN_SCOPE_PATTERN),
  'owner | controller:<project> | controller:global | run:<id> | node:<id>',
);
export type TokenScope = z.infer<typeof TokenScope>;

/** SPEC §4.11 `api_tokens` (the hash is never exposed). */
export const ApiToken = named(
  'ApiToken',
  z.object({
    id: Ulid,
    name: z.string(),
    scope: TokenScope,
    expires_at: Timestamp.nullable(),
    created_at: Timestamp,
    last_used_at: Timestamp.nullable(),
  }),
  'API token metadata',
);
export type ApiToken = z.infer<typeof ApiToken>;

/** `POST /tokens` */
export const ApiTokenCreate = named(
  'ApiTokenCreate',
  z.object({
    name: z.string().optional(),
    scope: TokenScope,
    expires_at: Timestamp.nullable().optional(),
  }),
);
export type ApiTokenCreate = z.input<typeof ApiTokenCreate>;

/** Response of `POST /tokens`: the plaintext secret is returned exactly once. */
export const ApiTokenCreated = named(
  'ApiTokenCreated',
  z.object({
    token: ApiToken,
    secret: z.string(),
  }),
);
export type ApiTokenCreated = z.infer<typeof ApiTokenCreated>;
