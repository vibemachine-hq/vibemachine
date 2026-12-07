// Login cards (task VM-1005): a chat request kind. A controller or chat session that needs an account signed in posts
// a card naming the flow — a Codex device login of a node account (`codex login --device-auth`), or a Claude
// setup-token for a new or an existing Claude subscription account — and the owner completes it in the chat: Start
// runs the login on a node (the owner's own rights; account logins stay owner-only), the card shows the sign-in URL,
// the one-time code with a copy button, the node and the live status (waiting, confirmed, failed, expired). A device
// login is answered by the master when the node reports it done; a setup-token login when the owner pastes the code
// shown after sign-in — the code goes to the node and the token straight into the vault, never into the transcript,
// the stored request or an event. The session gets the account and node, never a credential.
import { z } from 'zod';
import { BodyText, NonEmptyString, Timestamp, TitleText } from './common.js';
import { named } from './registry.js';

export const LOGIN_FLOWS = ['device', 'setup_token'] as const;
export type LoginFlow = (typeof LOGIN_FLOWS)[number];
export const LOGIN_FLOW_LABELS: Record<LoginFlow, string> = {
  device: 'device login',
  setup_token: 'Claude setup-token',
};

/** What the card shows of a started login; set by the master, never by the session. */
export const ChatLoginSession = named(
  'ChatLoginSession',
  z.strictObject({
    /** `waiting`: the owner signs in; `failed`: the node reported an error (Start again). */
    state: z.enum(['waiting', 'failed']),
    node_id: z.string(),
    node_name: z.string(),
    /** The device login's account (its node reports the outcome by account id); null for a setup-token. */
    account_id: z.string().nullable(),
    /** The sign-in URL the owner opens. */
    url: z.string().nullable(),
    /** The one-time device code (device login); null for a setup-token. */
    code: z.string().nullable(),
    /** The setup-token login on the node the pasted code finishes. */
    login_id: z.string().nullable(),
    started_at: Timestamp,
    expires_at: Timestamp,
    error: z.string().nullable(),
    /** Starts so far (each Start again counts). */
    attempts: z.int().min(1),
  }),
);
export type ChatLoginSession = z.infer<typeof ChatLoginSession>;

const LoginCreate = z.strictObject({
  name: NonEmptyString.max(64),
  priority: z.int().optional(),
  allowed_projects: z.array(NonEmptyString.max(128)).max(50).optional(),
});

/** The spec of a `login` request (VM-1005). */
export const ChatRequestLoginSpec = named(
  'ChatRequestLoginSpec',
  z
    .strictObject({
      flow: z.enum(LOGIN_FLOWS),
      /** The account (name or id): device — the node account to sign in; setup_token — re-login of that account. */
      account: NonEmptyString.max(128).optional(),
      /** setup_token only: a new Claude subscription account the token goes to. */
      create: LoginCreate.optional(),
      /** The node to run the login on (device: required by the owner's Start if not given here). */
      node: NonEmptyString.max(128).optional(),
      /** One line; default from the flow and account. */
      title: TitleText.optional(),
      /** Why the login is needed (markdown). */
      what: BodyText.optional(),
      /** Set by the master when the owner starts the login. */
      session: ChatLoginSession.optional(),
    })
    .superRefine((s, ctx) => {
      if (s.flow === 'device') {
        if (!s.account)
          ctx.addIssue({ code: 'custom', path: ['account'], message: 'a device login names its account' });
        if (s.create)
          ctx.addIssue({ code: 'custom', path: ['create'], message: 'only a setup-token creates an account' });
      } else if ((s.account === undefined) === (s.create === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: ['account'],
          message: 'give exactly one of `account` (re-login) and `create` (new account)',
        });
      }
    }),
);
export type ChatRequestLoginSpec = z.infer<typeof ChatRequestLoginSpec>;
export type ChatRequestLoginSpecInput = z.input<typeof ChatRequestLoginSpec>;

/** `POST /chat-requests/:id/login`: the owner starts (or starts again) the login, optionally on another node. */
export const ChatLoginStart = named('ChatLoginStart', z.object({ node: NonEmptyString.max(128).optional() }));
export type ChatLoginStart = z.input<typeof ChatLoginStart>;

/** The owner's submit of a setup-token card: the code shown after sign-in. Only the master and the node see it. */
export const ChatRequestLoginInput = named(
  'ChatRequestLoginInput',
  z.strictObject({ code: z.string().trim().min(1).max(2000) }),
);
export type ChatRequestLoginInput = z.infer<typeof ChatRequestLoginInput>;

/** What the session receives when the login is confirmed: the account and the node, never a credential. */
export const ChatRequestLoginAnswer = named(
  'ChatRequestLoginAnswer',
  z.strictObject({
    flow: z.enum(LOGIN_FLOWS),
    ok: z.literal(true),
    account: z.string(),
    account_id: z.string(),
    node_id: z.string(),
    node_name: z.string(),
    /** setup_token: the account was created by this login. */
    created: z.boolean().optional(),
  }),
);
export type ChatRequestLoginAnswer = z.infer<typeof ChatRequestLoginAnswer>;

export function loginTitle(spec: ChatRequestLoginSpec): string {
  if (spec.title) return spec.title;
  const who = spec.account ?? spec.create?.name ?? 'account';
  return spec.flow === 'device' ? `Sign in ${who} (device login)` : `Claude sign-in for ${who}`;
}

/** `codex-1 signed in on node-a`, `claude-2 created and signed in (setup-token on node-a)`. */
export function loginSummary(a: ChatRequestLoginAnswer): string {
  if (a.flow === 'device') return `${a.account} signed in on ${a.node_name}`;
  return `${a.account} ${a.created ? 'created and signed in' : 'signed in again'} (setup-token on ${a.node_name})`;
}

/** The card's live status: started, waiting until it expires, failed, or confirmed (answered). */
export type LoginCardStatus = 'not_started' | 'waiting' | 'failed' | 'expired';
export function loginCardStatus(spec: ChatRequestLoginSpec, now: number): LoginCardStatus {
  const s = spec.session;
  if (!s) return 'not_started';
  if (s.state === 'failed') return 'failed';
  return Date.parse(s.expires_at) <= now ? 'expired' : 'waiting';
}
