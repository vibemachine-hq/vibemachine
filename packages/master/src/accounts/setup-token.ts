/**
 * Claude "Log in here" (task 545, SPEC §17.30.1): the owner creates a long-lived Claude token without a terminal.
 * `start` asks a node to run `claude setup-token` in a throwaway container and returns the authorize URL; the owner
 * signs in and pastes the code shown; `finish` sends the code to the same node, receives the token over the node
 * channel and stores it straight in the vault — as the credential of a new Claude subscription account or of an
 * existing one (re-login; same semantics as `PATCH /accounts/:id {credential}`, tasks 527/557). The token never
 * reaches the browser, a log or an event. Like session secrets it only travels over TLS or loopback unless the owner
 * opted into `VIBEM_NODE_SECRETS_INSECURE` (task 214).
 */
import type { Account, SetupTokenFinish, SetupTokenPrompt } from '@vibem/shared';
import { newId } from '../db/ids.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { SETUP_TOKEN_PROTOCOL, type NodeService } from '../nodes/service.js';
import type { AccountService } from './service.js';

export interface SetupTokensOptions {
  accounts: Pick<AccountService, 'load' | 'create' | 'update'> & {
    exists(name: string): boolean;
  };
  nodes: Pick<
    NodeService,
    | 'setupTokenStart'
    | 'setupTokenCode'
    | 'setupTokenCancel'
    | 'connectedNodes'
    | 'protocolOf'
    | 'load'
    | 'channelSecure'
  >;
  events?: EventBus;
  /** Owner opt-in: plain ws:// to non-loopback nodes (trusted LAN/VPN), as for run secrets. */
  allowInsecure?: boolean;
  ids?: () => string;
  now?: () => number;
}

interface Pending {
  nodeId: string;
  nodeName: string;
  expiresAt: number;
  /** A finish is in flight (one code per login). */
  finishing: boolean;
}

export class SetupTokens {
  private readonly pending = new Map<string, Pending>();
  private readonly now: () => number;

  constructor(private readonly opts: SetupTokensOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Starts `claude setup-token` on a node; resolves with the URL the owner opens. */
  async start(body: { node?: string | undefined }, actor: string): Promise<SetupTokenPrompt> {
    this.sweep();
    const node = this.pickNode(body.node);
    const loginId = (this.opts.ids ?? newId)();
    const prompt = await this.opts.nodes.setupTokenStart(node.id, loginId).catch((err: unknown) => {
      // The node's failure names the node (VM-1853): the dialog links to its page for the fix.
      if (!(err instanceof HttpError)) throw err;
      const details = err.details && typeof err.details === 'object' ? err.details : {};
      throw new HttpError(err.statusCode, err.code, err.message, {
        ...details,
        node_id: node.id,
        node_name: node.name,
      });
    });
    const expiresAt = Date.parse(prompt.expires_at);
    this.pending.set(loginId, {
      nodeId: node.id,
      nodeName: node.name,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : this.now() + 15 * 60_000,
      finishing: false,
    });
    this.opts.events?.publish({
      type: 'account.setup_token_started',
      actor,
      node_id: node.id,
      summary: `Claude login (setup-token) started on ${node.name}`,
      data: { login_id: loginId, node_id: node.id },
    });
    return {
      login_id: loginId,
      node_id: node.id,
      node_name: node.name,
      url: prompt.url,
      expires_at: prompt.expires_at,
    };
  }

  /** Sends the owner's code; the token goes into a new or an existing Claude account's vault secret. */
  async finish(loginId: string, body: SetupTokenFinish, actor: string): Promise<Account> {
    this.sweep();
    const p = this.pending.get(loginId);
    if (!p)
      throw HttpError.notFound(`the Claude login ${loginId} is not waiting (expired or already used); start again`);
    if (p.finishing) throw HttpError.conflict('a code for this login is already being checked', { reason: 'busy' });
    // Check the target before the code is spent: the CLI accepts a code only once.
    const target = body.account !== undefined ? this.opts.accounts.load(body.account) : null;
    if (target && (target.provider !== 'claude' || target.kind !== 'subscription')) {
      throw HttpError.badRequest(
        `account ${target.name} is a ${target.provider} ${target.kind} account; "Log in here" makes Claude ` +
          'subscription tokens',
      );
    }
    if (body.create && this.opts.accounts.exists(body.create.name)) {
      throw HttpError.conflict(`an account named ${body.create.name} already exists`);
    }
    p.finishing = true;
    let token: string;
    try {
      token = await this.opts.nodes.setupTokenCode(p.nodeId, loginId, body.code);
    } catch (err) {
      this.opts.events?.publish({
        type: 'account.setup_token_failed',
        actor,
        node_id: p.nodeId,
        summary: `Claude login (setup-token) on ${p.nodeName} failed: ${String((err as Error).message).slice(0, 200)}`,
        data: { login_id: loginId, node_id: p.nodeId },
      });
      throw err;
    } finally {
      // The node ends the login either way (a refused code cannot be retried).
      this.pending.delete(loginId);
    }
    const account = target
      ? this.opts.accounts.update(target, { credential: token }, actor)
      : this.opts.accounts.create(
          {
            provider: 'claude',
            kind: 'subscription',
            name: body.create!.name,
            ...(body.create!.priority !== undefined ? { priority: body.create!.priority } : {}),
            ...(body.create!.allowed_projects ? { allowed_projects: body.create!.allowed_projects } : {}),
            credential: token,
          },
          actor,
        );
    this.opts.events?.publish({
      type: 'account.setup_token_done',
      actor,
      node_id: p.nodeId,
      summary: `Claude login (setup-token) on ${p.nodeName} stored a token for account ${account.name}`,
      data: { login_id: loginId, node_id: p.nodeId, account_id: account.id, created: target === null },
    });
    return account;
  }

  /** Stops a pending login (the owner closed the dialog); unknown ids are fine. */
  async cancel(loginId: string): Promise<{ ok: true }> {
    const p = this.pending.get(loginId);
    if (p && !p.finishing) {
      this.pending.delete(loginId);
      await this.opts.nodes.setupTokenCancel(p.nodeId, loginId).catch(() => undefined);
    }
    return { ok: true };
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, p] of this.pending) if (p.expiresAt <= now && !p.finishing) this.pending.delete(id);
  }

  private pickNode(ref: string | undefined): { id: string; name: string } {
    const secure = (id: string) => this.opts.allowInsecure === true || this.opts.nodes.channelSecure(id);
    const insecure = (name: string) =>
      HttpError.conflict(
        `node ${name} is connected over plain ws://; a Claude token only travels over TLS or loopback (connect the ` +
          'node with an https:// master URL, or set VIBEM_NODE_SECRETS_INSECURE=1 on the master for a trusted network)',
        { reason: 'insecure' },
      );
    if (ref) {
      const node = this.opts.nodes.load(ref);
      const proto = this.opts.nodes.protocolOf(node.id);
      if (proto === null)
        throw HttpError.conflict(`node ${node.name} is not connected`, { reason: 'node_unavailable' });
      if (proto < SETUP_TOKEN_PROTOCOL) {
        throw HttpError.conflict(`node ${node.name} speaks protocol ${proto}; update it for "Log in here"`, {
          reason: 'node_outdated',
        });
      }
      if (!secure(node.id)) throw insecure(node.name);
      return node;
    }
    const able = this.opts.nodes
      .connectedNodes()
      .filter((n) => (this.opts.nodes.protocolOf(n.id) ?? 0) >= SETUP_TOKEN_PROTOCOL);
    const candidates = able.filter((n) => secure(n.id));
    const node = candidates.find((n) => n.status === 'ready') ?? candidates[0];
    if (!node) {
      if (able[0]) throw insecure(able[0].name);
      throw HttpError.conflict(
        `no connected node can run "Log in here" (protocol ${SETUP_TOKEN_PROTOCOL} or newer); paste a token from ` +
          '`claude setup-token` instead',
        { reason: 'node_unavailable' },
      );
    }
    return node;
  }
}
