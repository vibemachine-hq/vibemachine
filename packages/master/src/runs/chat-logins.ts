/**
 * Login cards (task VM-1005, SPEC §10): what a `login` chat request does on the owner's Start and code — a Codex device
 * login of a node account on a node (task 281), or a Claude setup-token for a new or an existing Claude subscription
 * account (task 545). Account logins stay owner-only: the session only posts the card. The setup-token code and the
 * token never reach the stored request, an event or the session.
 */
import type {
  Account,
  ChatLoginSession,
  ChatRequestLoginAnswer,
  ChatRequestLoginSpec,
  SetupTokenFinish,
} from '@vibem/shared';
import { nodeLoginProvider, type AccountService } from '../accounts/service.js';
import type { SetupTokens } from '../accounts/setup-token.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { NodeService } from '../nodes/service.js';

export interface ChatLoginsDeps {
  accounts: Pick<AccountService, 'load' | 'exists'>;
  nodes?: Pick<NodeService, 'load' | 'accountLogin'>;
  setupTokens?: Pick<SetupTokens, 'start' | 'finish' | 'cancel'>;
  events?: Pick<EventBus, 'publish'>;
  now?: () => number;
}

export class ChatLogins {
  private readonly now: () => number;

  constructor(private readonly deps: ChatLoginsDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** At request time: the account fits the flow (and a new one's name is free), the node exists; names normalised. */
  checkSpec(spec: ChatRequestLoginSpec): ChatRequestLoginSpec {
    const out = { ...spec };
    if (spec.account !== undefined) {
      const account = this.account(spec.account);
      this.checkAccount(account, spec.flow);
      out.account = account.name;
    }
    if (spec.create && this.deps.accounts.exists(spec.create.name)) {
      throw HttpError.conflict(`an account named ${spec.create.name} already exists`, { reason: 'invalid_spec' });
    }
    if (spec.node !== undefined) out.node = this.node(spec.node).name;
    return out;
  }

  /** The owner's Start: runs the login on a node and returns what the card shows. */
  async start(spec: ChatRequestLoginSpec, nodeRef: string | undefined, actor: string): Promise<ChatLoginSession> {
    const attempts = (spec.session?.attempts ?? 0) + 1;
    // Start again runs on the node of the attempt before unless the owner picks another.
    const ref = nodeRef ?? spec.session?.node_id ?? spec.node;
    const startedAt = new Date(this.now()).toISOString();
    if (spec.flow === 'device') {
      if (!ref) throw HttpError.badRequest('a device login runs on a node: name one', { reason: 'node_required' });
      const nodes = this.nodes();
      const account = this.account(spec.account!);
      this.checkAccount(account, 'device');
      const node = nodes.load(ref);
      const prompt = await nodes.accountLogin(node.id, {
        id: account.id,
        name: account.name,
        provider: nodeLoginProvider(account.provider),
      });
      this.deps.events?.publish({
        type: 'account.login_started',
        actor,
        node_id: node.id,
        summary: `login of account ${account.name} started on ${node.name} (chat)`,
        data: { account_id: account.id, node_id: node.id, expires_at: prompt.expires_at },
      });
      return {
        state: 'waiting',
        node_id: node.id,
        node_name: node.name,
        account_id: account.id,
        url: prompt.url,
        code: prompt.code,
        login_id: null,
        started_at: startedAt,
        expires_at: prompt.expires_at,
        error: null,
        attempts,
      };
    }
    // A target that went away since the card was posted fails now, before a login starts.
    if (spec.account !== undefined) this.checkAccount(this.account(spec.account), 'setup_token');
    const prompt = await this.setupTokens().start(ref ? { node: ref } : {}, actor);
    return {
      state: 'waiting',
      node_id: prompt.node_id,
      node_name: prompt.node_name,
      account_id: null,
      url: prompt.url,
      code: null,
      login_id: prompt.login_id,
      started_at: startedAt,
      expires_at: prompt.expires_at,
      error: null,
      attempts,
    };
  }

  /** The owner's code of a started setup-token: the token goes into the vault; the answer names the account only. */
  async finish(spec: ChatRequestLoginSpec, code: string, actor: string): Promise<ChatRequestLoginAnswer> {
    const session = spec.session!;
    const body: SetupTokenFinish = spec.create ? { code, create: spec.create } : { code, account: spec.account! };
    const account = await this.setupTokens().finish(session.login_id!, body, actor);
    return {
      flow: 'setup_token',
      ok: true,
      account: account.name,
      account_id: account.id,
      node_id: session.node_id,
      node_name: session.node_name,
      created: spec.create !== undefined,
    };
  }

  /** Stops a waiting setup-token on its node (the card was dismissed or started again); best effort. */
  async stop(session: ChatLoginSession | undefined): Promise<void> {
    if (!session?.login_id || session.state !== 'waiting' || !this.deps.setupTokens) return;
    await this.deps.setupTokens.cancel(session.login_id).catch(() => undefined);
  }

  private checkAccount(account: Account, flow: ChatRequestLoginSpec['flow']): void {
    if (flow === 'device') {
      if (account.secret !== null) {
        throw HttpError.badRequest(
          `account ${account.name} uses the vault secret ${account.secret}: no node login (a Claude account: post a ` +
            'setup_token login instead)',
          { reason: 'invalid_spec' },
        );
      }
      if (account.provider !== 'codex') {
        throw HttpError.badRequest(
          `account ${account.name} is a ${account.provider} account: device logins are Codex only (Claude: flow ` +
            'setup_token)',
          { reason: 'invalid_spec' },
        );
      }
      return;
    }
    if (account.provider !== 'claude' || account.kind !== 'subscription') {
      throw HttpError.badRequest(
        `account ${account.name} is a ${account.provider} ${account.kind} account; a setup-token signs in Claude ` +
          'subscription accounts',
        { reason: 'invalid_spec' },
      );
    }
  }

  private account(ref: string): Account {
    try {
      return this.deps.accounts.load(ref);
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 404) {
        throw HttpError.badRequest(`account ${ref} not found`, { reason: 'invalid_spec' });
      }
      throw err;
    }
  }

  private node(ref: string): { id: string; name: string } {
    try {
      return this.nodes().load(ref);
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 404) {
        throw HttpError.badRequest(`node ${ref} not found`, { reason: 'invalid_spec' });
      }
      throw err;
    }
  }

  private nodes(): NonNullable<ChatLoginsDeps['nodes']> {
    if (!this.deps.nodes) throw HttpError.conflict('this master has no node registry', { reason: 'not_supported' });
    return this.deps.nodes;
  }

  private setupTokens(): NonNullable<ChatLoginsDeps['setupTokens']> {
    if (!this.deps.setupTokens) {
      throw HttpError.conflict('this master cannot run "Log in here"', { reason: 'not_supported' });
    }
    return this.deps.setupTokens;
  }
}
