/**
 * The refused call of an owner-only 403 (task VM-1419): a controller or chat session that calls an owner-only route
 * gets `details.reason = owner_only` with the exact call — method, path (relative to `/api/v1`), body (secrets
 * redacted) and operation — so its CLI can offer it to the owner as an `owner_action` chat request instead of the
 * session digging the call out of the code. `owner_action: false` (with `owner_page` and `why`) when a chat cannot
 * carry it: reads, calls on {@link OWNER_ACTION_REFUSED} (sign-in, tokens, secret values, account logins, danger
 * switches, shells, chat requests) and calls whose body had a secret redacted (the owner would replay `[REDACTED]`).
 */
import { Readable } from 'node:stream';
import { API_PREFIX, REDACTED, type JsonObject } from '@vibem/shared';
import { HttpError } from '../errors.js';
import { Redactor } from '../redact.js';
import { OWNER_ACTION_REFUSED } from '../runs/chat-owner-actions.js';

/** Where the owner makes a call a chat request cannot carry (by operation; else {@link DEFAULT_PAGE}). */
const OWNER_PAGES: Readonly<Record<string, string>> = {
  authSetup: 'the first-run setup page',
  authSetupGitTest: 'the first-run setup page',
  authLogin: 'the sign-in page',
  authLogout: 'the user menu (Sign out)',
  authChangePassword: 'Settings › Security',
  deleteAuthSession: 'Settings › Security',
  signOutOtherSessions: 'Settings › Security',
  createToken: 'Settings › Security (API tokens)',
  patchToken: 'Settings › Security (API tokens)',
  deleteToken: 'Settings › Security (API tokens)',
  createNodeJoinToken: 'Nodes › Add node',
  createProvisionToken: 'Nodes › Add node',
  createProvisionJoinToken: 'Nodes › Add node',
  joinProvision: 'Nodes › Add node',
  createRepoPushToken: "the project's Repos page",
  putSecret: 'Settings › Secrets',
  generateSshKey: "the project's Repos page (SSH key › Generate), or ask with vibem chat request secret",
  patchSecret: 'Settings › Secrets',
  loginAccount: 'Integrations › AI (account sign-in), or ask with vibem chat login',
  startSetupToken: 'Integrations › AI (account sign-in), or ask with vibem chat login',
  finishSetupToken: 'Integrations › AI (account sign-in), or ask with vibem chat login',
  setDangerSwitch: "the global controller chat's danger switches",
  execNode: "the node's page (Terminal)",
  execProvision: "the node's page (Terminal)",
  execTestMachine: "the node's page (Terminal)",
  openTerminal: "the node's page (Terminal)",
  takeoverRun: "the run's page (Take over)",
  answerByLink: 'the inbox',
  createChatRequest: 'the chat',
  answerChatRequest: 'the chat',
  cancelChatRequest: 'the chat',
  retryChatRequest: 'the chat',
  startChatRequestLogin: 'the chat (the login card)',
  askConfirmationAgain: 'the chat (the confirmation card)',
};
const DEFAULT_PAGE = 'the web UI';

/**
 * Config patches: the danger switches under `controllers` and the presets' markers (`permissions_presets`, VM-1929) in
 * them are never applied from a chat (VM-1767).
 */
const CONFIG_PATCHES: ReadonlySet<string> = new Set(['patchConfig', 'patchProjectConfig']);
const DANGER_WHY = 'danger switches are turned on only with the owner password';

function touchesDangerSwitches(body: unknown): boolean {
  return !!body && typeof body === 'object' && ('controllers' in body || 'permissions_presets' in body);
}

function containsRedacted(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(REDACTED);
  if (Array.isArray(value)) return value.some(containsRedacted);
  if (value && typeof value === 'object') return Object.values(value).some(containsRedacted);
  return false;
}

/** `details` of the 403 for `method url` (with the `/api/v1` prefix and query) refused as owner-only. */
export function ownerOnlyDetails(
  operation: string,
  method: string,
  url: string,
  body: unknown,
  redactor: Pick<Redactor, 'redact'> = new Redactor(),
): JsonObject {
  const path = url.startsWith(`${API_PREFIX}/`) ? url.slice(API_PREFIX.length) : url;
  // An uploaded file (a raw body, VM-2833) is a stream: nothing to show, and no card could repeat the call with it.
  const upload = body instanceof Readable;
  const safe = body === undefined || body === null || upload ? undefined : redactor.redact(body);
  const secret = safe !== undefined && containsRedacted(safe) && !containsRedacted(body);
  const why =
    method === 'GET' || method === 'HEAD'
      ? 'it only reads; ask the owner for what you need'
      : OWNER_ACTION_REFUSED.has(operation)
        ? 'sign-in, tokens, secret values, account logins, danger switches, shells and chat requests keep their own flows'
        : upload
          ? 'its body is an uploaded file; the owner uploads it themselves'
          : secret
            ? 'its body carries a secret value; the owner enters it themselves'
            : CONFIG_PATCHES.has(operation) && touchesDangerSwitches(body)
              ? DANGER_WHY
              : null;
  return {
    reason: 'owner_only',
    operation,
    method,
    path,
    ...(safe !== undefined ? { body: safe as JsonObject } : {}),
    owner_action: why === null,
    ...(why !== null
      ? {
          why,
          owner_page: why === DANGER_WHY ? OWNER_PAGES.setDangerSwitch! : (OWNER_PAGES[operation] ?? DEFAULT_PAGE),
        }
      : {}),
  };
}

/** The message of a refusal of owner-only fields or config keys on a route a session may call (VM-1767). */
const FIELD_REFUSAL = /^only the owner can change /;
/** Denied fields that carry or route credentials: the owner enters them themselves (VM-1767). */
const CREDENTIAL_FIELD = /(^|\.)(secrets?|credentials?|password|auth|api_key|tokens?|\w+_(secret|token))$/;
/** The danger switches (`controllers.*`, presets VM-1929): turned on only with the owner password, never through a card. */
const DANGER_FIELD = /^(controllers|permissions_presets)($|\.)/;

/**
 * A 403 "only the owner can change <keys>" a handler threw for owner-only config keys, node settings or fields of a
 * route the session may call (task VM-1767) with the refused call added like a route-level refusal (VM-1419): the
 * session's CLI or the master then offers it to the owner as an `owner_action` card. Credentials and the danger
 * switches are named but not offerable. Anything else (another error, details that name a reason) is returned as is.
 */
export function withOwnerOnlyCall(
  err: unknown,
  operation: string,
  method: string,
  url: string,
  body: unknown,
  redactor?: Pick<Redactor, 'redact'>,
): unknown {
  if (!(err instanceof HttpError) || err.statusCode !== 403 || !FIELD_REFUSAL.test(err.message)) return err;
  const own = (err.details && typeof err.details === 'object' ? err.details : {}) as Record<string, unknown>;
  if (own.reason !== undefined) return err;
  const denied = [own.paths, own.fields].flatMap((v) => (Array.isArray(v) ? v.map(String) : []));
  // A field's last segment names what it is (`security.secret_scan_allow` is a list of paths, not a secret).
  const call = ownerOnlyDetails(operation, method, url, body, redactor);
  const keep = denied.some((f) => DANGER_FIELD.test(f))
    ? { why: DANGER_WHY, page: OWNER_PAGES.setDangerSwitch! }
    : denied.some((f) => CREDENTIAL_FIELD.test(f))
      ? {
          why: 'credentials and secret values keep their own flows; the owner enters them themselves',
          page: DEFAULT_PAGE,
        }
      : null;
  const details: JsonObject = {
    ...(own as JsonObject),
    ...call,
    ...(keep && call.owner_action === true ? { owner_action: false, why: keep.why, owner_page: keep.page } : {}),
  };
  return new HttpError(403, err.code, err.message, details);
}
