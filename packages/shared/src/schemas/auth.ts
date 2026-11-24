import { z } from 'zod';
import { Timestamp } from './common.js';
import { named } from './registry.js';

/** Owner password limits (SPEC §12). Long passphrases are fine; the upper bound only caps hashing cost. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 1024;

/** `POST /auth/setup` (first run) and `POST /auth/login`. */
export const AuthPasswordBody = named(
  'AuthPasswordBody',
  z.object({
    password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
  }),
  'Owner password',
);
export type AuthPasswordBody = z.input<typeof AuthPasswordBody>;

/** How the caller is authenticated: owner session cookie, trusted network (task 11) or API token (task 12). */
export const AUTH_METHODS = ['session', 'trusted', 'token'] as const;
export const AuthMethod = named('AuthMethod', z.enum(AUTH_METHODS));
export type AuthMethod = z.infer<typeof AuthMethod>;

/** `GET /auth/me` and the result of setup/login: who the caller is and whether first-run setup is pending. */
export const AuthMe = named(
  'AuthMe',
  z.object({
    /** No owner password yet: the UI shows the first-run setup screen. */
    setup_required: z.boolean(),
    authenticated: z.boolean(),
    via: AuthMethod.nullable(),
    /** Token scope (`owner`, `controller:<project>`, …); `owner` for sessions; null when not authenticated. */
    scope: z.string().nullable(),
    /** Expiry of the current owner session (sliding), null otherwise. */
    expires_at: Timestamp.nullable(),
  }),
  'Current caller (SPEC §12)',
);
export type AuthMe = z.infer<typeof AuthMe>;
