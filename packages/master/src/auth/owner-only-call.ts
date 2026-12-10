/**
 * The refused call of an owner-only 403 (task VM-1419): a controller or chat session that calls an owner-only route
 * gets `details.reason = owner_only` with the exact call — method, path (relative to `/api/v1`), body (secrets
 * redacted) and operation — so its CLI can offer it to the owner as an `owner_action` chat request instead of the
 * session digging the call out of the code. `owner_action: false` (with `owner_page` and `why`) when a chat cannot
 * carry it: reads, calls on {@link OWNER_ACTION_REFUSED} (sign-in, tokens, secret values, account logins, danger
 * switches, shells, chat requests) and calls whose body had a secret redacted (the owner would replay `[REDACTED]`).
 */
import { API_PREFIX, REDACTED, type JsonObject } from '@vibem/shared';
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
};
const DEFAULT_PAGE = 'the web UI';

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
  const safe = body === undefined || body === null ? undefined : redactor.redact(body);
  const secret = safe !== undefined && containsRedacted(safe) && !containsRedacted(body);
  const why =
    method === 'GET' || method === 'HEAD'
      ? 'it only reads; ask the owner for what you need'
      : OWNER_ACTION_REFUSED.has(operation)
        ? 'sign-in, tokens, secret values, account logins, danger switches, shells and chat requests keep their own flows'
        : secret
          ? 'its body carries a secret value; the owner enters it themselves'
          : null;
  return {
    reason: 'owner_only',
    operation,
    method,
    path,
    ...(safe !== undefined ? { body: safe as JsonObject } : {}),
    owner_action: why === null,
    ...(why !== null ? { why, owner_page: OWNER_PAGES[operation] ?? DEFAULT_PAGE } : {}),
  };
}
