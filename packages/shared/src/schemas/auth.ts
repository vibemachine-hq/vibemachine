import { z } from 'zod';
import { Timestamp } from './common.js';
import { ToolCatalog } from './node.js';
import { named } from './registry.js';
import { isValidTimeZone } from '../config/schedule.js';
import { SetupGitChoice } from './repo.js';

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

/**
 * `POST /auth/setup` (first run): the password plus the one-time setup code the master prints to its log at startup
 * (or `VIBEM_SETUP_CODE`), so whoever reaches a fresh master first cannot claim it (SPEC §12, task 239).
 */
export const AuthSetupBody = named(
  'AuthSetupBody',
  z.object({
    password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
    /** Case-insensitive; spaces and dashes are ignored. */
    setup_code: z.string().max(128),
    /**
     * Tools every node preinstalls (global config `tools.preinstall`, task 266): `recommended` (Claude Code, Codex,
     * Playwright + Chromium), `none` (first use installs) or catalog names. Default: `VIBEM_SETUP_TOOLS`, else
     * recommended.
     */
    tools: z
      .union([z.enum(['recommended', 'none']), z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(50)])
      .optional(),
    /**
     * Git provider for new projects (task VM-44), applied after the password is set; absent = keep the deploy-time
     * provider (`VIBEM_GIT_PROVIDER`).
     */
    git: SetupGitChoice.optional(),
    /** First-run defaults (VM-1658): the browser's time zone → `schedule.timezone` (quiet hours, digest). */
    timezone: z.string().max(64).refine(isValidTimeZone, 'expected an IANA timezone such as Europe/Lisbon').optional(),
    /** The address the owner opened the wizard at → `notifications.ui_url` (links in notifications). */
    ui_url: z
      .url()
      .max(500)
      .refine((u) => /^https?:\/\//.test(u), 'an http(s) URL')
      .optional(),
    /** Whether the scheduler starts runs on its own (`cluster.scheduler`); absent = keep the default (on). */
    scheduler: z.enum(['on', 'off']).optional(),
  }),
  'Owner password, the one-time setup code from the master log, the tools nodes preinstall, the git provider and the first-run defaults',
);
export type AuthSetupBody = z.input<typeof AuthSetupBody>;

/**
 * `GET /auth/setup` (first run only, public; task 379): what the setup wizard offers before anyone is signed in — the
 * tool catalog, the default preinstall list (`VIBEM_SETUP_TOOLS`, else recommended) and the deploy-time git provider.
 */
export const AuthSetupInfo = named(
  'AuthSetupInfo',
  z.object({
    tools: ToolCatalog.shape.tools,
    /** How this master is installed so the wizard can show one working setup-code log command. */
    install_kind: z.enum(['compose', 'native']),
    /** Names pre-selected by default (`recommended` resolved, or `VIBEM_SETUP_TOOLS`). */
    default_tools: z.array(z.string()),
    git: z.object({
      /** The git provider chosen at deploy time (`VIBEM_GIT_PROVIDER`): `builtin`, `gitea`, … */
      provider: z.string(),
      /** What the wizard may choose on this master (task VM-44); `gitea` = a Gitea instance can be added. */
      choices: z.array(z.enum(['builtin', 'gitea', 'none'])),
    }),
    /** The scheduler switch now (`cluster.scheduler`, seeded by `VIBEM_SCHEDULER`; VM-1658); absent = on. */
    scheduler: z.enum(['on', 'off']).optional(),
  }),
  'What the first-run setup wizard offers: tool catalog, default preinstall list, git provider',
);
export type AuthSetupInfo = z.infer<typeof AuthSetupInfo>;

/**
 * `POST /auth/setup/git-test` (first run only, task VM-44): checks a Gitea instance the wizard is about to add, before
 * anyone is signed in — so it needs the setup code (a wrong code counts as a failed attempt, like setup itself).
 */
export const AuthSetupGitTest = named(
  'AuthSetupGitTest',
  z.object({
    setup_code: z.string().max(128),
    git: SetupGitChoice,
  }),
  'The setup code and the git provider choice to test',
);
export type AuthSetupGitTest = z.input<typeof AuthSetupGitTest>;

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
    /** The caller's own address as the master sees it (login screen footer, task 387). */
    client_ip: z.string().nullable().optional(),
    /**
     * Controller tokens (VM-812): whether `controllers.allow_all` / danger mode open owner-only routes to this token
     * right now — the stdio vibem-mcp lists the tools they open, as the HTTP endpoint does. Absent for other callers.
     */
    opens: z.object({ allow_all: z.boolean(), danger_mode: z.boolean() }).optional(),
    /**
     * The owner only (VM-1657, guided first run): when setup finished and the install's first succeeded run, recorded
     * once and kept local (no telemetry); `seconds` = setup → that run's end. Null fields until it happened.
     */
    first_run: z
      .object({
        setup_at: Timestamp,
        run_id: z.string().nullable(),
        run_at: Timestamp.nullable(),
        seconds: z.int().nullable(),
      })
      .optional(),
  }),
  'Current caller (SPEC §12)',
);
export type AuthMe = z.infer<typeof AuthMe>;

/** `POST /auth/password` (task 370): change the owner password with the current one; other sessions are signed out. */
export const AuthChangePasswordBody = named(
  'AuthChangePasswordBody',
  z.object({
    current_password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    new_password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
  }),
  'Current and new owner password',
);
export type AuthChangePasswordBody = z.input<typeof AuthChangePasswordBody>;

export const AuthPasswordChanged = named(
  'AuthPasswordChanged',
  z.object({ ok: z.literal(true), sessions_signed_out: z.int().min(0) }),
);
export type AuthPasswordChanged = z.infer<typeof AuthPasswordChanged>;

/** An owner browser session (task 370): never its secret. `current` = the session of this request. */
export const AuthSession = named(
  'AuthSession',
  z.object({
    id: z.string(),
    created_at: Timestamp,
    last_seen_at: Timestamp,
    expires_at: Timestamp,
    ip: z.string().nullable(),
    user_agent: z.string().nullable(),
    current: z.boolean(),
  }),
);
export type AuthSession = z.infer<typeof AuthSession>;

export const AuthSessionList = named('AuthSessionList', z.object({ items: z.array(AuthSession) }));
export type AuthSessionList = z.infer<typeof AuthSessionList>;

export const AuthSessionsSignedOut = named(
  'AuthSessionsSignedOut',
  z.object({ ok: z.literal(true), signed_out: z.int().min(0) }),
);
export type AuthSessionsSignedOut = z.infer<typeof AuthSessionsSignedOut>;
