/**
 * "Apply as owner" (task VM-998, SPEC §10 "Chat requests"): a controller or chat session prepares an owner-only API
 * call as an `owner_action` chat request; the owner applies it from the chat. The call is not made by the master on
 * the session's behalf: it is replayed through the API itself with the owner's own credentials (their session cookie
 * or token, like `vibem-mcp` over HTTP), so authorization, guards, confirmations, idempotency and audit are exactly the
 * API's — and every event it causes carries the request id `chat-request.<id>`, naming the proposal. The session only
 * gets the result; its own token can neither answer the request (owner-only route) nor make the call.
 *
 * Refused as proposals: calls about sign-in, API/join/push tokens, secret values, account logins, the danger switches,
 * shells and command execution, and chat requests themselves — those keep their own flows.
 */
import {
  routes,
  type ChatRequestOwnerActionAnswer,
  type ChatRequestOwnerActionSpec,
  ownerActionResult,
  type RouteDef,
} from '@vibem/shared';
import { HttpError } from '../errors.js';

/** An API call made with the answering owner's credentials (`url` without the `/api/v1` prefix). */
export type OwnerCall = (
  call: { method: string; url: string; body?: unknown; ifMatch?: string },
  requestId: string,
) => Promise<{ status: number; body: unknown }>;

/** Operations a proposal may not carry: credentials, secrets, danger switches, shells, chat requests. */
export const OWNER_ACTION_REFUSED: ReadonlySet<string> = new Set([
  'authSetup',
  'authSetupGitTest',
  'authLogin',
  'authLogout',
  'authChangePassword',
  'deleteAuthSession',
  'signOutOtherSessions',
  'createToken',
  'patchToken',
  'deleteToken',
  'createNodeJoinToken',
  'createProvisionToken',
  'createProvisionJoinToken',
  'joinProvision',
  'createRepoPushToken',
  'putSecret',
  'patchSecret',
  'exportSecrets',
  'importSecrets',
  'loginAccount',
  'startSetupToken',
  'finishSetupToken',
  'setDangerSwitch',
  'execNode',
  'execProvision',
  'execTestMachine',
  'openTerminal',
  'takeoverRun',
  'answerByLink',
  'createChatRequest',
  'answerChatRequest',
  'cancelChatRequest',
  'retryChatRequest',
  // A login card's sign-in is the owner's own flow (VM-1835): the card is already in the chat.
  'startChatRequestLogin',
  // The expired card is in the chat already (VM-3111).
  'askConfirmationAgain',
]);

interface Matcher {
  operation: string;
  method: string;
  re: RegExp;
  public: boolean;
}

let matchers: Matcher[] | undefined;
function routeMatchers(): Matcher[] {
  matchers ??= Object.entries(routes).map(([operation, r]) => ({
    operation,
    method: r.method,
    re: new RegExp(`^${r.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z_]+/g, '[^/]+')}$`),
    public: (r.scopes as readonly string[]).includes('public'),
  }));
  return matchers;
}

/** The operation id of `method path` (query ignored), or undefined when the API has no such call. */
export function operationOf(method: string, path: string): { operation: string; public: boolean } | undefined {
  const bare = path.split('?')[0]!.replace(/\/+$/, '') || '/';
  const hit = routeMatchers().find((m) => m.method === method && m.re.test(bare));
  return hit ? { operation: hit.operation, public: hit.public } : undefined;
}

/** The call a proposal carries (an owner action's spec, a diff's prepared `apply`). */
export type ProposedCall = Pick<ChatRequestOwnerActionSpec, 'method' | 'path' | 'body' | 'if_match'>;

/** The request id every event of an applied proposal carries. */
export const ownerActionRequestId = (requestId: string): string => `chat-request.${requestId}`;

export class ChatOwnerActions {
  /**
   * At request time: the call must exist in the API and not be one of the refused kinds. Also checks the prepared
   * call of a `diff` request (VM-1000), which applies like an owner action.
   */
  checkSpec<T extends ProposedCall>(spec: T): T {
    const { operation } = this.checkOperation(spec);
    // Refused now, not when the owner applies it (VM-2948). A card stored before this rule fails with the API's 400.
    if (spec.if_match && !(routes as Record<string, RouteDef>)[operation]?.ifMatch) {
      throw HttpError.badRequest(`${operation} has no version to check: propose it without if_match`, {
        reason: 'invalid_spec',
        operation,
      });
    }
    return spec;
  }

  private checkOperation(spec: ProposedCall): { operation: string } {
    const op = operationOf(spec.method, spec.path);
    if (!op) {
      throw HttpError.badRequest(`no API call ${spec.method} ${spec.path.slice(0, 120)}`, { reason: 'invalid_spec' });
    }
    if (op.public || OWNER_ACTION_REFUSED.has(op.operation)) {
      throw HttpError.badRequest(
        `${op.operation} cannot be applied from a chat: sign-in, tokens, secret values, account logins, danger ` +
          'switches, shells and chat requests keep their own flows',
        { reason: 'invalid_spec', operation: op.operation },
      );
    }
    return op;
  }

  /** Makes the call with the owner's credentials and turns its answer into what the session gets. */
  async apply(
    id: string,
    spec: ProposedCall,
    call: OwnerCall,
  ): Promise<Pick<ChatRequestOwnerActionAnswer, 'status' | 'result' | 'error'> & { decision: 'applied' | 'failed' }> {
    this.checkOperation(spec); // the API may have changed since the proposal
    const res = await call(
      {
        method: spec.method,
        url: spec.path,
        ...(spec.body !== undefined ? { body: spec.body } : {}),
        ...(spec.if_match ? { ifMatch: spec.if_match } : {}),
      },
      ownerActionRequestId(id),
    );
    if (res.status < 400) {
      const result = ownerActionResult(res.body);
      return { decision: 'applied', status: res.status, ...(result !== undefined ? { result } : {}) };
    }
    const err = (res.body as { error?: { code?: unknown; message?: unknown; details?: { reason?: unknown } } } | null)
      ?.error;
    return {
      decision: 'failed',
      status: res.status,
      error: {
        code: typeof err?.code === 'string' ? err.code : 'error',
        message: (typeof err?.message === 'string' ? err.message : String(res.body ?? '')).slice(0, 1000),
        ...(typeof err?.details?.reason === 'string' ? { reason: err.details.reason } : {}),
      },
    };
  }
}
