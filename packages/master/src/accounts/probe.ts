/**
 * Account limits refresh (task 541, SPEC §17.30.1): `POST /accounts/:id/refresh-limits` asks one node for a single
 * cheap provider call with the account (cheapest model, low effort, "reply OK") and stores the limit windows the
 * provider reported, like a session's `rate_windows` events (task 528). The node is the one named, else a connected
 * node of protocol ≥ 22 that can use the account: a node login only where it lives (`account.nodes`), a vault account
 * anywhere. A vault credential reaches the node only through `secrets.request` on the probe id, only while the probe
 * is pending, only for that node and only over a secure channel (the rules of run secrets, task 214).
 */
import type { Account, AccountRefreshResult, JsonObject } from '@vibem/shared';
import { newId } from '../db/ids.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { ACCOUNT_PROBE_PROTOCOL, type NodeChannelInfo, type NodeService } from '../nodes/service.js';
import type { AccountService } from './service.js';

export interface AccountProbesOptions {
  accounts: Pick<AccountService, 'load' | 'credentialEnv' | 'recordProviderLimits'>;
  nodes: Pick<NodeService, 'accountProbe' | 'connectedNodes' | 'protocolOf' | 'load'>;
  events?: EventBus;
  /** Owner opt-in: deliver over plain ws:// to non-loopback nodes (trusted LAN/VPN), as for runs. */
  allowInsecure?: boolean;
  ids?: () => string;
}

interface Pending {
  nodeId: string;
  account: Account;
}

export class AccountProbes {
  private readonly pending = new Map<string, Pending>();
  /** Accounts with a refresh in flight (one at a time per account). */
  private readonly busy = new Set<string>();
  constructor(private readonly opts: AccountProbesOptions) {}

  /** Refreshes the account's provider-reported limits; waits for the node's answer. */
  async refresh(ref: string, body: { node?: string | undefined }, actor: string): Promise<AccountRefreshResult> {
    const account = this.opts.accounts.load(ref);
    if (account.provider !== 'claude' && account.provider !== 'codex') {
      throw HttpError.badRequest(`account ${account.name}: provider ${account.provider} reports no limits`);
    }
    const node = this.pickNode(account, body.node);
    if (this.busy.has(account.id)) {
      throw HttpError.conflict(`a limits refresh of account ${account.name} is already running`, { reason: 'busy' });
    }
    const probeId = (this.opts.ids ?? newId)();
    this.busy.add(account.id);
    this.pending.set(probeId, { nodeId: node.id, account });
    try {
      const out = await this.opts.nodes.accountProbe(node.id, probeId, {
        id: account.id,
        name: account.name,
        provider: account.provider,
        node_login: account.secret === null,
      });
      if (out.windows.length) this.opts.accounts.recordProviderLimits(account.id, out.windows);
      const fresh = this.opts.accounts.load(account.id);
      const windows = (fresh.provider_limits?.windows ?? []).filter((w) => out.windows.some((o) => o.name === w.name));
      this.opts.events?.publish({
        type: 'account.limits_refreshed',
        actor,
        node_id: node.id,
        summary:
          out.status === 'ok'
            ? `limits of account ${account.name} refreshed on ${node.name} (${windows.length} windows)`
            : `limits refresh of account ${account.name} on ${node.name} failed: ${out.reason ?? 'unknown'}`,
        data: {
          account_id: account.id,
          status: out.status,
          reason: out.reason ?? null,
          windows: windows.length,
        } as JsonObject,
      });
      return {
        status: out.status,
        reason: out.reason ?? null,
        node_id: node.id,
        node_name: node.name,
        windows,
        account: fresh,
      };
    } finally {
      this.pending.delete(probeId);
      this.busy.delete(account.id);
    }
  }

  /** Is `id` a pending probe (the session-secrets hook checks before runs and scripts)? */
  has(id: string): boolean {
    return this.pending.has(id);
  }

  /** The credential env of a pending probe for the node that runs it (`secrets.request`). */
  sessionEnv(nodeId: string, id: string, channel: NodeChannelInfo): Record<string, string> {
    const p = this.pending.get(id);
    if (!p || p.nodeId !== nodeId) throw HttpError.notFound(`probe ${id} is not assigned to this node`);
    if (!channel.secure && !this.opts.allowInsecure) {
      throw new HttpError(
        403,
        'forbidden',
        'secrets are only delivered over TLS or loopback; connect the node with an https:// master URL or set ' +
          'VIBEM_NODE_SECRETS_INSECURE=1 on the master for a trusted network',
      );
    }
    const env = this.opts.accounts.credentialEnv(p.account);
    this.opts.events?.publish({
      type: 'secrets.delivered',
      actor: 'system',
      node_id: nodeId,
      summary: `${Object.keys(env).length} secrets delivered to the limits refresh of account ${p.account.name}`,
      data: { probe_id: id, account_id: p.account.id, names: Object.keys(env).sort() },
    });
    return env;
  }

  private pickNode(account: Account, ref: string | undefined): { id: string; name: string } {
    const nodeLogin = account.secret === null;
    const fits = (n: { id: string; status: string }) =>
      (this.opts.nodes.protocolOf(n.id) ?? 0) >= ACCOUNT_PROBE_PROTOCOL && (!nodeLogin || account.nodes.includes(n.id));
    if (ref) {
      const node = this.opts.nodes.load(ref);
      const proto = this.opts.nodes.protocolOf(node.id);
      if (proto === null)
        throw HttpError.conflict(`node ${node.name} is not connected`, { reason: 'node_unavailable' });
      if (proto < ACCOUNT_PROBE_PROTOCOL) {
        throw HttpError.conflict(`node ${node.name} speaks protocol ${proto}; update it for limits refresh`, {
          reason: 'node_outdated',
        });
      }
      if (nodeLogin && !account.nodes.includes(node.id)) {
        throw HttpError.conflict(`account ${account.name} has no login on node ${node.name}`, { reason: 'no_login' });
      }
      return node;
    }
    const candidates = this.opts.nodes.connectedNodes().filter(fits);
    // Ready nodes first (a cordoned node still answers commands, but the owner set it aside).
    const node = candidates.find((n) => n.status === 'ready') ?? candidates[0];
    if (!node) {
      throw HttpError.conflict(
        nodeLogin
          ? `no connected node holds a login of account ${account.name}`
          : 'no connected node can run the call (protocol 22 or newer)',
        { reason: 'node_unavailable' },
      );
    }
    return node;
  }
}
