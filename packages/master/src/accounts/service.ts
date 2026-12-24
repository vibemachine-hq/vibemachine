import { createHash } from 'node:crypto';
import {
  AccountPlan,
  aiServesMode,
  planLabel,
  accountLimitedUntil,
  BLOCKING_PROVIDER_WINDOWS,
  providerLimitUntil,
  providerNearLimit,
  providerWindowStart,
  USAGE_WINDOWS,
  WINDOW_ALIGN_TOLERANCE_MS,
  type UsageWindowKey,
  TASK_SIZES,
  type TaskSize,
  type Account,
  type AccountCreate,
  type AccountPatch,
  type AccountState,
  type AgentEvent,
  type JsonObject,
  type Provider,
  type Run,
  type UsageWindow,
} from '@vibem/shared';
import type { AccountAuthCheckResult } from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import { explainChoice, rankAccounts } from './strategy.js';
import { accountPacing, type LimitPacing } from './pacing.js';
import type { SecretVault } from '../secrets/vault.js';
import type { ApiKeyCheck } from '../integrations/ai-accounts.js';

/** How long an account stays `limited` when the provider did not say when the window resets. */
export const DEFAULT_LIMIT_BACKOFF_MS = 60 * 60_000;
/** Vault secrets an account created for its own credential (task 527): `VIBEM_ACCOUNT_<NAME>`. */
export const ACCOUNT_SECRET_PREFIX = 'VIBEM_ACCOUNT_';

/**
 * Env names under which a vault-backed account credential reaches a session (SPEC §17.30.1, task 213 spike):
 * Claude subscription = `claude setup-token` → `CLAUDE_CODE_OAUTH_TOKEN`; API keys per provider (`codex exec` reads
 * `CODEX_API_KEY`, the OpenAI SDKs `OPENAI_API_KEY`). A Codex subscription has no vault form: per-node device login.
 */
export const ACCOUNT_AUTH_ENV: Record<Provider, Record<Account['kind'], readonly string[]>> = {
  claude: { subscription: ['CLAUDE_CODE_OAUTH_TOKEN'], api_key: ['ANTHROPIC_API_KEY'] },
  codex: { subscription: [], api_key: ['CODEX_API_KEY', 'OPENAI_API_KEY'] },
};

/**
 * A provider report that shows the account free (VM-1459): it carries every 5 h / weekly window the account has (the
 * stored ones after merging it in, so a report of the 5 h window alone cannot clear a used-up weekly one), and each is
 * below 100 % and not rejected. A report without such a window says nothing about the limit.
 */
export function reportsFreeWindows(
  report: readonly { name: string; utilization: number; status?: string }[],
  stored: Account['provider_limits'],
): boolean {
  const reported = new Set(report.filter((w) => BLOCKING_PROVIDER_WINDOWS.includes(w.name)).map((w) => w.name));
  if (reported.size === 0) return false;
  return (stored?.windows ?? [])
    .filter((w) => BLOCKING_PROVIDER_WINDOWS.includes(w.name))
    .every((w) => reported.has(w.name) && w.utilization < 1 && w.status !== 'rejected');
}

/** The provider of a node login (a CLI login dir on the node): every provider has one (Claude and Codex). */
export function nodeLoginProvider(provider: Provider): 'claude' | 'codex' {
  return provider;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
/** Sessions whose delivered credential is remembered (VM-2249); older ones fall back to their run's start. */
const MAX_DELIVERED = 1000;

const EMPTY_WINDOW: UsageWindow = {
  window_start: null,
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0,
  runs: 0,
};

/** Least time between two re-sums of one account's windows from the usage buckets on provider reports (VM-1163). */
export const WINDOW_RESYNC_MS = 10 * 60_000;

/** A usage window plus a delta, never below zero. */
function addTo(base: UsageWindow, delta: Omit<UsageWindow, 'window_start'>): UsageWindow {
  return {
    window_start: base.window_start,
    // Never below zero: provisional usage taken back at a turn's result (VM-938) may span a window restart.
    input: Math.max(0, base.input + delta.input),
    output: Math.max(0, base.output + delta.output),
    cache_read: Math.max(0, base.cache_read + delta.cache_read),
    cache_write: Math.max(0, base.cache_write + delta.cache_write),
    cost_usd: Math.max(0, Math.round((base.cost_usd + delta.cost_usd) * 1e6) / 1e6),
    runs: base.runs + delta.runs,
  };
}

/** Two windows count the same (cost to the cent). */
function sameCounts(a: UsageWindow, b: UsageWindow): boolean {
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cache_read === b.cache_read &&
    a.cache_write === b.cache_write &&
    a.runs === b.runs &&
    Math.abs(a.cost_usd - b.cost_usd) < 0.01
  );
}

export interface AccountServiceOptions {
  db: Pick<MasterDatabase, 'transaction'>;
  repos: Pick<Repositories, 'accounts' | 'projects' | 'runs' | 'inbox'> &
    Partial<Pick<Repositories, 'nodes' | 'events' | 'config' | 'usage' | 'integrations' | 'tasks'>>;
  vault?: Pick<SecretVault, 'get' | 'reveal' | 'put' | 'delete'>;
  /** The provider's model list for an API key (VM-2189, `checkApiKey`): `POST /accounts {check: true}`. */
  keyCheck?: (provider: Provider, key: string) => Promise<ApiKeyCheck>;
  events?: EventBus;
  now?: () => number;
}

/** What a run needs from the pool: provider, project and the node it is placed on. */
export interface AccountQuery {
  provider: Provider;
  projectId: string;
  nodeId: string;
  /** The run's role: the account's ai integration must serve it (VM-903) and its expected run cost is priced by it. */
  mode?: AccountMode;
  /**
   * A design variant's accounts (VM-504): when they name accounts of the provider, only those, in this order (else
   * every account of the provider).
   */
  names?: readonly string[];
  /**
   * A run profile's pinned account (VM-1911): only this account, whatever the mode's list or the reserved accounts
   * say (the owner chose it for the task or lane); none when it is not an account of the provider. Never widened.
   */
  pin?: string;
  /**
   * Only accounts of this login kind (VM-1677: a kept session moves between node logins, whose CLI state the node
   * copies, or between vault accounts, whose state lives in the kept session dir — never across kinds).
   */
  login?: 'node' | 'vault';
}

/** The pool narrowed to a design variant's account names when any of them is in it (VM-504). */
function narrowed<A extends Pick<Account, 'name'>>(accounts: A[], names: readonly string[] | undefined): A[] {
  if (!names?.length) return accounts;
  const picked = names.map((n) => accounts.find((a) => a.name === n)).filter((a): a is A => a !== undefined);
  return picked.length ? picked : accounts;
}

/** The session modes plus the global controller's sessions (VM-503). */
export type AccountMode = 'dev' | 'test' | 'merge' | 'controller' | 'chat' | 'global_controller';

/** Past dev runs of a task size that price it by themselves (VM-1808); fewer use the run median × {@link SIZE_FACTOR}. */
const SIZE_SAMPLES_MIN = 3;
const SIZE_FACTOR: Record<TaskSize, number> = { S: 0.5, M: 1, L: 2 };

function median(xs: readonly number[]): number {
  const list = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid]! : (list[mid - 1]! + list[mid]!) / 2;
}

/** Run states whose expected spend is still to come on their account (VM-1808); a sleeping session (idle) spends none. */
const IN_FLIGHT_STATUSES = ['queued', 'starting', 'running'] as const;

/**
 * The accounts of `provider` in selection order (VM-1728, owner 2026-12-13): by the account's priority (lower first),
 * then name — the order the registry lists them in. Every mode uses the same pool; the model table's other column
 * decides the limit fallback.
 */
export function providerAccounts<A extends Pick<Account, 'name' | 'provider' | 'priority'>>(
  pool: readonly A[],
  provider: Provider,
): A[] {
  return byPriority(pool.filter((a) => a.provider === provider));
}

/** `pool` by priority (lower first), then name (VM-1728). */
export function byPriority<A extends Pick<Account, 'name' | 'priority'>>(pool: readonly A[]): A[] {
  return [...pool].sort((a, b) => a.priority - b.priority || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Key of an account's re-login health item; with a node, of that node's login (task VM-166). */
export const reloginKey = (accountId: string, nodeId?: string) => `account:${accountId}${nodeId ? `@${nodeId}` : ''}`;

/**
 * Account registry (SPEC §4.9, §9, §17.30.1; task 41): CRUD with audit events, selection for a run, the session env of
 * vault-backed credentials, and account state from the run transcripts (limits → `limited`/`exhausted`, login failures
 * → `invalid` + inbox item "re-login"). Node-local logins (`<node data>/accounts/<id>/`) never leave the node; the
 * account lists the nodes that have one in `nodes[]` (task 215 adds the login flow and the per-node state).
 */
export class AccountService {
  private readonly now: () => number;

  /** When this service started: a limit learnt before it is older than that (VM-2031, `limitedSince` is in memory). */
  private readonly startedAt: number;

  constructor(private readonly opts: AccountServiceOptions) {
    this.now = opts.now ?? Date.now;
    this.startedAt = this.now();
  }

  /** Re-login items are health items (task VM-166): `account:<id>` and, for a node login, `account:<id>@<node>`. */
  private get health(): HealthItems {
    return new HealthItems({ repos: this.opts.repos, events: this.opts.events, now: this.now });
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  list(filter: { provider?: Provider } = {}): Account[] {
    this.expireLimits();
    return this.opts.repos.accounts.list(filter);
  }

  /**
   * The account as the API shows it (VM-1323): `secret_missing` when its vault secret is gone — the doctor's check — so
   * the AI tab says the credential is missing instead of a green `ok` until someone presses Test.
   */
  present(account: Account): Account {
    const { secret_missing: _stored, ...rest } = account;
    if (!rest.secret || !this.opts.vault) return rest;
    return this.opts.vault.get(rest.secret) === undefined ? { ...rest, secret_missing: true } : rest;
  }

  /**
   * `limited` accounts whose `limited_until` has passed go back to `ok` (task VM-452): checked on every read (list, get)
   * and by placement, so the stored state never stays `limited` after the reset. Publishes `account.state` per account.
   */
  expireLimits(): void {
    const now = this.now();
    for (const account of this.opts.repos.accounts.list()) {
      if (account.state !== 'limited') continue;
      if (account.limited_until && Date.parse(account.limited_until) > now) continue;
      this.clearLimit(account, 'the limit window reset');
    }
  }

  /** Whether run `runId`'s success can prove `account`'s limit gone: it hit the limit itself or started after it. */
  private ranAfterLimit(account: Account, runId: string): boolean {
    const since = this.limitedSince.get(account.id);
    if (!since) return false;
    if (since.runId === runId) return true;
    const started = this.opts.repos.runs.get(runId)?.started_at;
    return !!started && Date.parse(started) >= since.at;
  }

  /** `limited` → `ok` with `limited_until` cleared and an `account.state` event (task VM-452). */
  private clearLimit(
    account: Account,
    why: string,
    run?: Pick<Run, 'id' | 'project_id'>,
    previous: 'limited' | 'exhausted' = 'limited',
  ): void {
    this.limitedSince.delete(account.id);
    this.atomic(() => {
      const updated = this.opts.repos.accounts.update(account.id, {
        state: 'ok',
        limited_until: null,
        state_reason: null,
      })!;
      this.opts.events?.publish({
        type: 'account.state',
        actor: 'system',
        ...(run ? { project_id: run.project_id, run_id: run.id } : {}),
        summary: `account ${account.name}: ${previous} → ok (${why})`,
        data: {
          account: updated,
          previous,
          reason: why,
          ...(run ? { run_id: run.id } : {}),
        } as unknown as JsonObject,
      });
    });
  }

  /**
   * By ULID or name; a former name (newest `account.renamed` from it, task VM-46) still finds the account — callers
   * see the new `name` in the result. 404 otherwise.
   */
  load(ref: string): Account {
    this.expireLimits();
    const account =
      this.opts.repos.accounts.get(ref) ?? this.opts.repos.accounts.getByName(ref) ?? this.byFormerName(ref);
    if (!account) throw HttpError.notFound('account not found');
    return account;
  }

  private byFormerName(name: string): Account | undefined {
    const hit = this.opts.repos.events
      ?.list({ type: 'account.renamed', limit: 200 })
      .find((e) => (e.data as { from?: unknown }).from === name);
    const id = (hit?.data as { account_id?: unknown } | undefined)?.account_id;
    return typeof id === 'string' ? this.opts.repos.accounts.get(id) : undefined;
  }

  /** Is the name taken (task 545 checks before a one-time code is spent)? */
  exists(name: string): boolean {
    return this.opts.repos.accounts.getByName(name) != null;
  }

  /**
   * {@link create} after checking an API key with the provider's model list (VM-2189, `check: true`; free, no tokens):
   * a refused key is 422 `key_refused`, an unreadable list 422 `key_unchecked`, and nothing is created; an accepted key
   * creates the account checked. Without `check` (or for a subscription) it is {@link create}.
   */
  async createChecked(input: AccountCreate, actor: string): Promise<Account> {
    const { check, ...rest } = input;
    if (!check || input.kind !== 'api_key' || !this.opts.keyCheck) return this.create(rest, actor);
    if (this.opts.repos.accounts.getByName(input.name)) {
      throw HttpError.conflict(`an account named ${input.name} already exists`);
    }
    let key = input.credential;
    if (key === undefined && input.secret) {
      if (!this.opts.vault?.get(input.secret)) {
        throw HttpError.notFound(`vault secret ${input.secret} not found (vibem secret set ${input.secret})`);
      }
      key = this.opts.vault.reveal(input.secret);
    }
    if (!key) throw HttpError.badRequest('an api_key account needs `secret` (the vault secret holding the key)');
    const r = await this.opts.keyCheck(input.provider, key.trim());
    if (!r.ok) {
      throw new HttpError(
        422,
        r.refused ? 'key_refused' : 'key_unchecked',
        `${r.detail ?? 'the key was not accepted'}; nothing was added (send again without check to add it anyway)`,
      );
    }
    return this.create(rest, actor, true);
  }

  /**
   * The provider accepted the account's credential (VM-2189: a Test's model list): it is checked. `tested` = the
   * credential it accepted: one replaced meanwhile proves nothing (VM-2249).
   */
  markChecked(accountId: string, tested?: string): void {
    const account = this.opts.repos.accounts.get(accountId);
    if (!account || account.state === 'invalid' || this.replacedSince(account, tested)) return;
    this.opts.repos.accounts.record(account.id, { checked_at: new Date(this.now()).toISOString() });
  }

  create(input: AccountCreate, actor: string, checked = false): Account {
    if (this.opts.repos.accounts.getByName(input.name)) {
      throw HttpError.conflict(`an account named ${input.name} already exists`);
    }
    if (input.credential !== undefined && input.secret !== undefined) {
      throw HttpError.badRequest('give either `secret` (an existing vault secret) or `credential`, not both');
    }
    const auto = input.credential !== undefined ? this.autoSecretName(input.name) : null;
    const secret = input.secret ?? auto;
    this.checkCredential(input.provider, input.kind, secret, auto !== null);
    const allowed = input.allowed_projects ? this.projectIds(input.allowed_projects) : [];
    return this.atomic(() => {
      if (auto) this.storeCredential(auto, input.credential!);
      const account = this.opts.repos.accounts.create({
        provider: input.provider,
        name: input.name,
        kind: input.kind,
        allowed_projects: allowed,
        secret,
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
      });
      const saved = checked
        ? (this.opts.repos.accounts.record(account.id, { checked_at: new Date(this.now()).toISOString() }) ?? account)
        : account;
      this.opts.events?.publish({
        type: 'account.created',
        actor,
        summary: `account ${saved.name} created (${saved.provider} ${saved.kind}${secret ? `, vault ${secret}` : ', node login'}${checked ? ', key checked' : ''})`,
        data: { account: saved } as unknown as JsonObject,
      });
      return saved;
    });
  }

  update(account: Account, patch: AccountPatch, actor: string): Account {
    if (patch.name !== undefined && patch.name !== account.name) {
      const other = this.opts.repos.accounts.getByName(patch.name);
      if (other && other.id !== account.id) throw HttpError.conflict(`an account named ${patch.name} already exists`);
    }
    if (patch.node !== undefined) return this.resetNodeState(account, patch, actor);
    if (patch.credential !== undefined && patch.secret !== undefined) {
      throw HttpError.badRequest('give either `secret` (an existing vault secret) or `credential`, not both');
    }
    // A fresh credential (task 527): into the account's own secret, or a new auto-named one; the state goes back to ok.
    const fresh =
      patch.credential !== undefined ? (account.secret ?? this.autoSecretName(patch.name ?? account.name)) : null;
    if (fresh) {
      this.checkCredential(account.provider, account.kind, fresh, true);
      this.storeCredential(fresh, patch.credential!);
      this.resolveReloginItems(account.id);
      patch = { ...patch, state: 'ok', ...(account.secret ? {} : { secret: fresh }) };
    }
    const secret = patch.secret === undefined ? account.secret : patch.secret;
    if (patch.secret !== undefined && !fresh) this.checkCredential(account.provider, account.kind, secret);
    const values: Parameters<Repositories['accounts']['update']>[1] = {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.color !== undefined ? { color: patch.color } : {}),
      ...(patch.allowed_projects !== undefined ? { allowed_projects: this.projectIds(patch.allowed_projects) } : {}),
      ...(patch.secret !== undefined ? { secret: patch.secret } : {}),
      ...(patch.enabled !== undefined && patch.enabled !== account.enabled ? { enabled: patch.enabled } : {}),
      // The owner's plan wins over the provider's (VM-970); null forgets it until a node reports the provider's again.
      ...(patch.plan !== undefined
        ? { plan: patch.plan, plan_source: patch.plan === null ? null : ('owner' as const) }
        : {}),
      ...(patch.state === 'ok'
        ? { state: 'ok' as const, limited_until: null, state_reason: null, node_states: {} }
        : {}),
      // A new credential is not proven yet (VM-2189): `not checked` until a Test or a session.
      ...(fresh || patch.secret !== undefined ? { checked_at: null } : {}),
      // Sessions from before say nothing about it (VM-2249). A refused account set back to ok counts too: its vault
      // secret was replaced by hand (`vibem secret set`).
      ...(fresh || secret !== account.secret || (patch.state === 'ok' && account.state === 'invalid')
        ? { credential_at: new Date(this.now()).toISOString() }
        : {}),
    };
    const fields = Object.keys(values).filter(
      (k) => !['limited_until', 'state_reason', 'node_states', 'plan_source', 'credential_at'].includes(k),
    );
    if (fields.length === 0) return account;
    return this.atomic(() => {
      const updated = this.opts.repos.accounts.update(account.id, values)!;
      if (updated.name !== account.name) {
        this.opts.events?.publish({
          type: 'account.renamed',
          actor,
          summary: `account renamed ${account.name} → ${updated.name}`,
          data: { account_id: account.id, from: account.name, name: updated.name },
        });
      }
      const switched = values.enabled === undefined ? '' : values.enabled ? 'switched on' : 'switched off';
      const rest = fields.filter((f) => f !== 'enabled');
      this.opts.events?.publish({
        type: 'account.updated',
        actor,
        summary:
          `account ${updated.name} ` +
          [switched, rest.length ? `updated (${rest.join(', ')})` : ''].filter(Boolean).join(', '),
        data: { account: updated, fields } as unknown as JsonObject,
      });
      // Back to ok (all node logins too): its open re-login items have nothing left to ask.
      if (patch.state === 'ok') {
        for (const item of this.health.episodesWith(reloginKey(account.id))) {
          this.health.resolve(item.dedup_key!, `set back to ok by ${actor}`);
        }
      }
      return updated;
    });
  }

  /**
   * Master start (task 290): device logins whose `account.login_started` has no later outcome (`account.login_failed`
   * or the success's `account.state`) were cut off by a master restart — the master forgot them and the node reaps
   * their containers. They are reported failed so the activity does not end at "started". Looks at the last 7 days.
   */
  failInterruptedLogins(): number {
    const events = this.opts.repos.events;
    if (!events) return 0;
    const since = new Date(this.now() - 7 * 24 * 3_600_000).toISOString();
    const rows = events.list({
      types: ['account.login_started', 'account.login_failed', 'account.state'],
      since,
      order: 'asc',
      limit: 10_000,
    });
    const open = new Map<string, { account_id: string; node_id: string }>();
    for (const e of rows) {
      const data = (e.data ?? {}) as { account_id?: unknown; node_id?: unknown; account?: { id?: unknown } };
      const accountId = typeof data.account_id === 'string' ? data.account_id : data.account?.id;
      const nodeId = typeof data.node_id === 'string' ? data.node_id : e.node_id;
      if (typeof accountId !== 'string' || typeof nodeId !== 'string') continue;
      const key = `${accountId}|${nodeId}`;
      if (e.type === 'account.login_started') open.set(key, { account_id: accountId, node_id: nodeId });
      else open.delete(key);
    }
    for (const login of open.values()) {
      this.loginDone(login.node_id, {
        account_id: login.account_id,
        ok: false,
        error: 'the master restarted during the login; start it again',
      });
    }
    return open.size;
  }

  /**
   * A device login on a node ended (task 281, `account.login_done`): on success the node login is `ok` (and listed in
   * `nodes[]`) and open "Re-login account X on node Y" items are resolved; a failure is only recorded as activity.
   */
  loginDone(nodeId: string, msg: { account_id: string; ok: boolean; error?: string | undefined }): void {
    const account = this.opts.repos.accounts.get(msg.account_id);
    if (!account) return;
    const nodeName = this.opts.repos.nodes?.get(nodeId)?.name ?? nodeId;
    this.atomic(() => {
      if (!msg.ok) {
        this.opts.events?.publish({
          type: 'account.login_failed',
          actor: `node:${nodeId}`,
          node_id: nodeId,
          summary: `login of account ${account.name} on ${nodeName} failed: ${(msg.error ?? 'unknown error').slice(0, 200)}`,
          data: { account_id: account.id, node_id: nodeId, error: msg.error ?? null },
        });
        return;
      }
      const at = new Date(this.now()).toISOString();
      const updated = this.opts.repos.accounts.update(account.id, {
        nodes: account.nodes.includes(nodeId) ? account.nodes : [...account.nodes, nodeId],
        node_states: {
          ...account.node_states,
          [nodeId]: {
            state: 'ok',
            reason: null,
            invalid_at: null,
            last_ok_at: account.node_states[nodeId]?.last_ok_at ?? null,
            last_login_at: at,
          },
        },
      })!;
      this.opts.events?.publish({
        type: 'account.state',
        actor: `node:${nodeId}`,
        node_id: nodeId,
        summary: `account ${account.name} logged in on ${nodeName}`,
        data: { account: updated, node_id: nodeId, previous: account.node_states[nodeId]?.state ?? null },
      });
      this.health.resolve(reloginKey(account.id, nodeId), `logged in again on ${nodeName}`);
      // Items from before VM-166 (type blocked, no key).
      const title = `Re-login account ${account.name} on node ${nodeName}`;
      for (const item of this.opts.repos.inbox.list({ status: 'open' })) {
        const mine = item.account_id ? item.account_id === account.id && item.node_id === nodeId : item.title === title;
        if (mine) this.opts.repos.inbox.update(item.id, { status: 'resolved' });
      }
    });
  }

  /** A fresh credential answers the account's open "Re-login account X" items (task 555). */
  private resolveReloginItems(accountId: string): void {
    this.health.resolve(reloginKey(accountId), 'a fresh credential was stored');
    for (const item of this.opts.repos.inbox.list({ status: 'open' })) {
      if (item.account_id === accountId && !item.node_id) {
        const updated = this.opts.repos.inbox.update(item.id, { status: 'resolved' }) ?? item;
        this.opts.events?.publish({
          type: 'inbox.resolved',
          actor: 'system',
          ...(item.run_id ? { run_id: item.run_id } : {}),
          summary: `${item.title} (a fresh credential was stored)`,
          data: updated as unknown as JsonObject,
        });
      }
    }
  }

  /** `PATCH {state: ok, node}`: clears one node's login state (after a re-login there; task 215). */
  private resetNodeState(account: Account, patch: AccountPatch, actor: string): Account {
    const others = Object.keys(patch).filter((k) => k !== 'node' && k !== 'state');
    if (patch.state !== 'ok' || others.length > 0) {
      throw HttpError.badRequest("`node` only goes with `state: ok` (it clears that node's login state)");
    }
    const node = this.opts.repos.nodes?.get(patch.node!) ?? this.opts.repos.nodes?.getByName(patch.node!);
    if (!node) throw HttpError.notFound(`node not found: ${patch.node!.slice(0, 64)}`);
    if (!account.node_states[node.id]) return account;
    const node_states = { ...account.node_states };
    delete node_states[node.id];
    return this.atomic(() => {
      const updated = this.opts.repos.accounts.update(account.id, { node_states })!;
      this.opts.events?.publish({
        type: 'account.state',
        actor,
        node_id: node.id,
        summary: `account ${account.name} on ${node.name}: invalid → ok`,
        data: { account: updated, node_id: node.id, previous: 'invalid' } as unknown as JsonObject,
      });
      this.health.resolve(reloginKey(account.id, node.id), `set back to ok on ${node.name} by ${actor}`);
      return updated;
    });
  }

  /** Deletes the account; returns the names of the secrets that went with it. */
  delete(account: Account, actor: string): string[] {
    return this.atomic(() => {
      const deleted: string[] = [];
      // Deleting it clears `account_id` of its runs: sessions that may still be resumed remember it (VM-2330).
      for (const status of ['queued', 'starting', 'running', 'idle'] as const) {
        for (const run of this.opts.repos.runs.list({ status })) {
          if (run.account_id === account.id) {
            this.opts.repos.runs.update(run.id, { stamps: { account_removed: account.name } });
          }
        }
      }
      this.opts.repos.accounts.delete(account.id);
      // A secret the account created for itself (task 527) goes with it unless another account uses it.
      const s = account.secret;
      if (s?.startsWith(ACCOUNT_SECRET_PREFIX) && !this.opts.repos.accounts.list().some((a) => a.secret === s)) {
        if (this.opts.vault?.delete(s)) deleted.push(s);
      }
      this.opts.events?.publish({
        type: 'account.deleted',
        actor,
        summary: `account ${account.name} deleted`,
        data: { id: account.id, name: account.name },
      });
      return deleted;
    });
  }

  /**
   * The provider of a run of `mode` in the project (VM-1906, owner 2026-12-14: the provider follows the account): the
   * provider of the first serviceable account by priority, then name (VM-1728) — enabled, not `invalid`, allowed for
   * the project, serving the mode and with a credential somewhere (a vault secret or a node login not refused on every
   * node). A limited account still counts, so `limits.on_limit` keeps deciding what a limit does. With no serviceable
   * account the first account decides (its errors name the provider the owner set up); with no accounts at all
   * `claude`.
   */
  providerFor(projectId: string, mode: AccountMode): Provider {
    const order = byPriority(this.list());
    const serviceable = (a: Account) =>
      a.enabled !== false &&
      a.state !== 'invalid' &&
      (a.allowed_projects.length === 0 || a.allowed_projects.includes(projectId)) &&
      this.servesMode(a, mode) &&
      (a.secret !== null || a.nodes.some((n) => a.node_states[n]?.state !== 'invalid'));
    return (order.find(serviceable) ?? order[0])?.provider ?? 'claude';
  }

  /**
   * Why a run of `q` finds no account (VM-503, scheduler status and placement): the state of each account it may use,
   * e.g. `claude-b limited until …`; a design variant's pin leads (`design runs use only claude-b (the design
   * variant): …`).
   */
  explain(q: AccountQuery): string {
    const pool = providerAccounts(this.list({ provider: q.provider }), q.provider);
    const accounts = q.pin !== undefined ? pool.filter((a) => a.name === q.pin) : narrowed(pool, q.names);
    const variant = accounts !== pool;
    const state = (a: Account) => {
      if (a.enabled === false) return `${a.name} disabled`;
      const until = accountLimitedUntil(a, this.now());
      if (until) {
        const fromProvider = providerLimitUntil(a.provider_limits, this.now()) === until;
        return `${a.name} limited until ${until}${fromProvider ? ' (provider window at 100%)' : ''}`;
      }
      const near = providerNearLimit(a.provider_limits, this.now());
      if (near) {
        return `${a.name} at its limit until ${near.until} (${near.window} ${Math.round(near.utilization * 100)}%)`;
      }
      const room = this.roomShort.get(a.id);
      if (room) return `${a.name} ${room}`;
      return a.state !== 'ok' ? `${a.name} ${a.state}` : `${a.name} not usable on this node or project`;
    };
    const busy = accounts.filter((a) => !this.usable(a, q) || this.roomShort.has(a.id));
    const who = q.mode ? `${q.mode} runs` : 'runs';
    if (q.pin !== undefined && accounts.length === 0) return `no ${q.provider} account ${q.pin} (the run profile's)`;
    if (accounts.length === 0) return `no ${q.provider} account for ${who}`;
    const scope = variant
      ? `${who} use only ${accounts.map((a) => a.name).join(', ')} (${q.pin !== undefined ? 'the run profile' : 'the design variant'})`
      : '';
    return `${scope ? `${scope}: ` : ''}${busy.map(state).join(', ')}`.slice(0, 500);
  }

  /**
   * Whether `account` can serve a run of `q` now: state `ok` (or `limited` whose reset has passed) and no
   * provider-reported window (5 h / weekly) at 100 % with a future reset (VM-738), allowed for the project, and a
   * credential reachable on the node — vault-backed accounts work on every node, node logins only on the nodes in
   * `nodes[]`.
   */
  usable(account: Account, q: AccountQuery): boolean {
    if (account.provider !== q.provider) return false;
    if (account.allowed_projects.length > 0 && !account.allowed_projects.includes(q.projectId)) return false;
    if (account.enabled === false) return false; // switched off by the owner (VM-739)
    if (q.login && (account.secret === null) !== (q.login === 'node')) return false;
    if (q.mode && !this.servesMode(account, q.mode)) return false;
    if (account.state !== 'ok' && account.state !== 'limited') return false;
    if (accountLimitedUntil(account, this.now())) return false;
    // At 98 % or reported limited (VM-1655): a run started there ends limited within a minute.
    if (providerNearLimit(account.provider_limits, this.now())) return false;
    if (account.secret !== null) return true;
    // A node login: present on the node and not refused there (task 215).
    return account.nodes.includes(q.nodeId) && account.node_states[q.nodeId]?.state !== 'invalid';
  }

  /**
   * The account's ai integration (same id, VM-819) serves runs of `mode` (VM-903): its `run_modes`, else the
   * provider's default; research/design runs count as dev runs (VM-1904). Without an integration row (before the integrations migration) every mode is fine.
   */
  servesMode(account: Pick<Account, 'id' | 'provider'>, mode: AccountMode): boolean {
    const row = this.opts.repos.integrations?.get(account.id);
    if (!row || !row.kinds.includes('ai')) return true;
    return aiServesMode(row.provider, row.run_modes, mode === 'global_controller' ? 'controller' : mode);
  }

  /**
   * Node-local logins reported by a node's heartbeat (`<provider>/<dir>` for every `<node data>/accounts/<dir>/`
   * holding the provider's credential file; `<dir>` = account ULID or name): keeps `nodes[]` of node-login accounts in
   * sync. Vault-backed accounts are not affected. Returns the accounts that changed.
   */
  syncNodeLogins(
    nodeId: string,
    reported: readonly string[],
    /** Plans the node read from its logins (VM-970), by the same `<provider>/<dir>` keys. */
    plans: Readonly<Record<string, string>> = {},
  ): Account[] {
    const seen = new Set(reported);
    const changed: Account[] = [];
    for (const account of this.opts.repos.accounts.list()) {
      if (account.secret) continue;
      const plan = plans[`${account.provider}/${account.id}`] ?? plans[`${account.provider}/${account.name}`];
      if (plan && account.plan_source !== 'owner' && account.plan !== plan && AccountPlan.safeParse(plan).success) {
        const updated = this.opts.repos.accounts.update(account.id, { plan, plan_source: 'provider' })!;
        this.opts.events?.publish({
          type: 'account.updated',
          actor: `node:${nodeId}`,
          node_id: nodeId,
          summary: `account ${account.name}: plan ${planLabel(plan)} (from its login on node ${nodeId})`,
          data: { account: updated, fields: ['plan'] } as unknown as JsonObject,
        });
        changed.push(updated);
      }
      const present = seen.has(`${account.provider}/${account.id}`) || seen.has(`${account.provider}/${account.name}`);
      const listed = account.nodes.includes(nodeId);
      if (present === listed) continue;
      const nodes = present ? [...account.nodes, nodeId] : account.nodes.filter((n) => n !== nodeId);
      this.atomic(() => {
        const updated = this.opts.repos.accounts.update(account.id, { nodes })!;
        this.opts.events?.publish({
          type: 'account.updated',
          actor: `node:${nodeId}`,
          node_id: nodeId,
          summary: `account ${account.name} ${present ? 'logged in on' : 'no longer logged in on'} node ${nodeId}`,
          data: { account: updated, fields: ['nodes'] } as unknown as JsonObject,
        });
        changed.push(updated);
      });
    }
    return changed;
  }

  /**
   * The owner deleted the logins `removed` (directory names: account ULID or name) on a node (VM-2830): the accounts
   * leave its list and forget the login's state there, which would else still say "ok" or "invalid".
   */
  nodeLoginsWiped(nodeId: string, removed: readonly string[]): void {
    const gone = new Set(removed);
    for (const account of this.opts.repos.accounts.list()) {
      if (account.secret || !(gone.has(account.id) || gone.has(account.name))) continue;
      if (!account.nodes.includes(nodeId) && !account.node_states[nodeId]) continue;
      const node_states = { ...account.node_states };
      delete node_states[nodeId];
      this.atomic(() => {
        const nodes = account.nodes.filter((n) => n !== nodeId);
        const updated = this.opts.repos.accounts.update(account.id, { nodes, node_states })!;
        this.opts.events?.publish({
          type: 'account.updated',
          actor: 'owner',
          node_id: nodeId,
          summary: `account ${account.name} no longer logged in on node ${nodeId}`,
          data: { account: updated, fields: ['nodes', 'node_states'] } as unknown as JsonObject,
        });
        if (account.node_states[nodeId]?.state === 'invalid') {
          this.health.resolve(reloginKey(account.id, nodeId), 'its login was deleted from the node');
        }
      });
    }
  }

  /**
   * The account for a run of `q`, or undefined (SPEC §9, VM-1728): among the usable accounts of its provider (a
   * design variant narrows them), those of the best (lowest) priority; of several, the one with the most headroom
   * (the lowest expected 5-hour / weekly utilization after the run, VM-968). Ties keep the name order.
   */
  select(q: AccountQuery): Account | undefined {
    return this.choose(q)?.account;
  }

  /**
   * {@link select} with the reason for run details (VM-968): the priority and, among equal ones, every candidate's
   * headroom score. A design variant's accounts are a pin: they keep their order.
   */
  choose(q: AccountQuery): { account: Account; reason: string; compared: boolean } | undefined {
    const pool = providerAccounts(this.list({ provider: q.provider }), q.provider);
    const variant = q.pin !== undefined ? pool.filter((a) => a.name === q.pin) : narrowed(pool, q.names);
    const usable = this.withRoom(
      variant.filter((a) => this.usable(a, q)),
      q,
    );
    if (!usable.length) return undefined;
    const first = usable[0]!;
    if (variant !== pool) {
      const by = q.pin !== undefined ? 'the run profile' : 'the design variant';
      return { account: first, reason: `${first.name}: pinned by ${by}`, compared: usable.length > 1 };
    }
    const top = usable.filter((a) => a.priority === first.priority);
    if (top.length === 1) {
      const why =
        usable.length === 1 ? 'the only usable account' : `the usable account of the best priority (${first.priority})`;
      return { account: first, reason: `${first.name}: ${why}`, compared: usable.length > 1 };
    }
    const cost = this.expectedRunCost(q.projectId, q.mode);
    const ranked = rankAccounts(top, 'balanced', this.now(), cost);
    const account = ranked.ordered[0]!;
    const reason = `${account.name} by ${explainChoice('balanced', ranked.scores, cost)}`;
    return { account, reason, compared: true };
  }

  /**
   * Usable accounts whose 5-hour window holds the run (VM-1655): an account whose measured window capacity (VM-969;
   * an implausible estimate gives way to its peers' or plan's, VM-1163) has less room left than the run's expected
   * cost is skipped: the run would hit the limit mid-task. Only with a reported utilization, a measured capacity and
   * a known expected cost; API-key accounts have no windows. Why each was skipped is kept for {@link explain}.
   */
  private withRoom(usable: Account[], q: AccountQuery): Account[] {
    for (const a of usable) this.roomShort.delete(a.id);
    const cost = usable.some((a) => a.kind === 'subscription') ? this.expectedRunCost(q.projectId, q.mode) : null;
    if (!cost) return usable;
    const { scores } = rankAccounts(usable, 'order', this.now(), cost);
    const usd = (x: number) => `$${x.toFixed(2)}`;
    const expected = new Map<string, number | null>();
    return usable.filter((a, i) => {
      const five = scores[i]!.five_hour;
      if (a.kind !== 'subscription' || five.utilization === null || five.capacity_usd === null) return true;
      // Runs in flight on the account (VM-1808) have spent little of what they will: their expected rest is reserved,
      // or every parallel start lands on the same window and all of them hit the limit together.
      const reserved = this.inFlightUsd(a.id, expected);
      const left = five.capacity_usd * (1 - five.utilization) - reserved;
      if (left >= cost) return true;
      const busy = reserved > 0 ? `, ${usd(reserved)} reserved for runs in flight` : '';
      this.roomShort.set(
        a.id,
        `5h window too full for the run (about ${usd(Math.max(0, left))} of ${usd(five.capacity_usd)} left${busy}, run about ${usd(cost)})`,
      );
      return false;
    });
  }

  /**
   * What the account's runs in flight are still expected to spend (VM-1808): per active run (queued with the account,
   * starting, running) its project's and mode's expected run cost minus what it has spent so far, at least 0. A
   * sleeping session (idle) spends nothing until it wakes and is not counted. 0 without cost history.
   */
  inFlightUsd(accountId: string, expected = new Map<string, number | null>()): number {
    let total = 0;
    for (const status of IN_FLIGHT_STATUSES) {
      for (const r of this.opts.repos.runs.list({ account_id: accountId, status })) {
        const key = `${r.project_id}/${r.mode}`;
        if (!expected.has(key)) expected.set(key, this.expectedRunCost(r.project_id, r.mode as AccountMode));
        const cost = expected.get(key);
        if (cost) total += Math.max(0, cost - r.usage.cost_usd);
      }
    }
    return total;
  }

  /**
   * The work an account may get (VM-1808): its runs in flight (see {@link inFlightUsd}) and the ready tasks of the
   * active projects whose dev runs may use it, each at {@link expectedTaskCost}. `queue_usd` is null when no cost
   * history exists to price the queue; `run_usd` is the usual dev run's cost (the first such project's).
   */
  outlookInputs(account: Pick<Account, 'id' | 'provider'>): {
    in_flight_usd: number;
    queue_usd: number | null;
    queue_tasks: number;
    run_usd: number | null;
  } {
    const expected = new Map<string, number | null>();
    const in_flight_usd = this.inFlightUsd(account.id, expected);
    let queue_usd: number | null = 0;
    let queue_tasks = 0;
    let run_usd: number | null = null;
    const tasks = this.opts.repos.tasks;
    for (const project of this.opts.repos.projects.list()) {
      if (project.status !== 'active') continue;
      if (!this.forProject(project.id, account.provider).some((a) => a.id === account.id)) continue;
      run_usd ??= this.expectedRunCost(project.id, 'dev');
      const ready = tasks ? tasks.list(project.id, { status: 'ready' }) : [];
      if (!ready.length) continue;
      const bySize = this.taskCosts(project.id);
      for (const t of ready) {
        queue_tasks++;
        const c = bySize[t.size ?? 'M'];
        queue_usd = c === null || queue_usd === null ? null : queue_usd + c;
      }
    }
    return { in_flight_usd, queue_usd, queue_tasks, run_usd };
  }

  /**
   * Limit pacing (VM-1809): the tight window when every account the project's dev runs may use (its dev provider's,
   * enabled, not invalid, serving dev runs) is either limited or forecast to run out before its window resets
   * ({@link accountPacing}); null when one of them has room to last (an API-key account always has) or none is tight.
   * The caller checks `limits.pacing`.
   */
  pacing(projectId: string): LimitPacing | null {
    const now = this.now();
    const provider = this.providerFor(projectId, 'dev');
    let first: LimitPacing | null = null;
    for (const a of this.forProject(projectId, provider)) {
      if (a.enabled === false || a.state === 'invalid' || !this.servesMode(a, 'dev')) continue;
      if (accountLimitedUntil(a, now)) continue;
      const p = accountPacing(a, now);
      if (!p) return null;
      first ??= p;
    }
    return first;
  }

  /**
   * A task's expected dev cost by size (VM-1808): the median cost of the project's last ended dev runs whose task had
   * that size, with at least {@link SIZE_SAMPLES_MIN} of them; else the usual dev run's cost times the size's default
   * factor (S ½, M 1, L 2). Null without any cost history.
   */
  expectedTaskCost(projectId: string, size: TaskSize = 'M'): number | null {
    return this.taskCosts(projectId)[size];
  }

  private taskCosts(projectId: string): Record<TaskSize, number | null> {
    const base = this.expectedRunCost(projectId, 'dev');
    const samples: Record<TaskSize, number[]> = { S: [], M: [], L: [] };
    const tasks = this.opts.repos.tasks;
    if (tasks) {
      const runs = this.opts.repos.runs
        .list({ project_id: projectId, mode: 'dev', limit: 120 })
        .filter((r) => r.ended_at && r.usage.cost_usd > 0 && r.task_ids.length > 0);
      const sizes = new Map(tasks.getMany([...new Set(runs.map((r) => r.task_ids[0]!))]).map((t) => [t.id, t.size]));
      for (const r of runs) {
        const size = sizes.get(r.task_ids[0]!);
        if (size) samples[size].push(r.usage.cost_usd);
      }
    }
    const out = {} as Record<TaskSize, number | null>;
    for (const size of TASK_SIZES) {
      const own = samples[size].slice(0, 20);
      out[size] = own.length >= SIZE_SAMPLES_MIN ? median(own) : base === null ? null : base * SIZE_FACTOR[size];
    }
    return out;
  }

  /**
   * A run's expected cost (VM-968): the median cost of the last ended runs of the project and mode that cost anything
   * (the mode's runs of every project when the project has none yet); null without history.
   */
  expectedRunCost(projectId: string, mode?: AccountMode): number | null {
    const runMode = mode === 'global_controller' ? 'controller' : mode;
    const costs = (filter: { project_id?: string }) =>
      this.opts.repos.runs
        .list({ ...filter, ...(runMode ? { mode: runMode } : {}), limit: 60 })
        .filter((r) => r.ended_at && r.usage.cost_usd > 0)
        .slice(0, 20)
        .map((r) => r.usage.cost_usd)
        .sort((a, b) => a - b);
    let list = costs({ project_id: projectId });
    if (!list.length) list = costs({});
    if (!list.length) return null;
    const mid = Math.floor(list.length / 2);
    return list.length % 2 ? list[mid]! : (list[mid - 1]! + list[mid]!) / 2;
  }

  /** The accounts runs in the project may use, in selection order (VM-1728: by priority; the Accounts page). */
  forProject(projectId: string, provider: Provider): Account[] {
    return providerAccounts(this.list({ provider }), provider).filter(
      (a) => a.allowed_projects.length === 0 || a.allowed_projects.includes(projectId),
    );
  }

  /**
   * Adds a usage event to the account's rolling windows (task 50): the 5-hour and the weekly window restart at the
   * first usage after they elapsed (the provider's subscription windows work the same way).
   */
  recordUsage(
    accountId: string,
    at: string,
    usage: { input: number; output: number; cache_read: number; cache_write: number; cost_usd: number },
  ): void {
    this.bumpWindows(accountId, at, { ...usage, runs: 0 });
  }

  /** Counts an ended run that started in the account's windows (task 50). */
  countRun(run: Pick<Run, 'account_id' | 'started_at'>): void {
    if (!run.account_id || !run.started_at) return;
    this.bumpWindows(run.account_id, new Date(this.now()).toISOString(), {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      cost_usd: 0,
      runs: 1,
    });
  }

  private bumpWindows(accountId: string, at: string, delta: Omit<UsageWindow, 'window_start'>): void {
    const account = this.opts.repos.accounts.get(accountId);
    if (!account) return;
    const t = Date.parse(at);
    const add = (w: UsageWindow, spanMs: number, key: UsageWindowKey): UsageWindow => {
      // Aligned to the provider's window when it reported one (VM-969): ours starts where the provider's started and
      // restarts with it; without a report (or after its reset) at the first usage after ours elapsed, as before.
      const providerStart = providerWindowStart(account.provider_limits, key, t);
      let fresh: boolean;
      let start = at;
      if (providerStart !== null && providerStart <= t) {
        start = new Date(providerStart).toISOString();
        const oursStart = w.window_start ? Date.parse(w.window_start) : null;
        fresh = oursStart === null || oursStart < providerStart - WINDOW_ALIGN_TOLERANCE_MS;
        // Ours began before the provider's window but still runs into it (VM-1163): the provider's window is not new,
        // only our cut differs. Never start it empty: re-cut it to the provider's start, which keeps what was counted
        // in it (the usage buckets already hold this event: the usage service writes them first).
        if (fresh && oursStart !== null && oursStart + spanMs > providerStart)
          return this.recut(account, w, providerStart, delta);
      } else {
        fresh = !w.window_start || t - Date.parse(w.window_start) >= spanMs;
      }
      const base = fresh ? { ...EMPTY_WINDOW, window_start: start } : w;
      return addTo(base, delta);
    };
    this.opts.repos.accounts.record(accountId, {
      usage_windows: {
        five_hour: add(account.usage_windows.five_hour, USAGE_WINDOWS.five_hour.spanMs, 'five_hour'),
        weekly: add(account.usage_windows.weekly, USAGE_WINDOWS.weekly.spanMs, 'weekly'),
      },
    });
  }

  /**
   * One of our windows re-cut to start at `start` (VM-969, VM-1163) without losing counted usage: summed again from the
   * usage buckets and the account's ended runs since `start` (they already hold `delta`); without the usage repository
   * the counts are kept as they are plus `delta` (a few counts from before the start beat an empty window).
   */
  private recut(
    account: Account,
    ours: UsageWindow,
    start: number,
    delta?: Omit<UsageWindow, 'window_start'>,
  ): UsageWindow {
    const summed = this.summedWindow(account.id, start);
    if (summed) return summed;
    const kept = { ...ours, window_start: new Date(start).toISOString() };
    return delta ? addTo(kept, delta) : kept;
  }

  /**
   * The window starting at `start` summed from the source of truth (VM-1163): token and cost counters from the
   * account's usage buckets, runs from its runs that ended since. Null without the usage repository.
   */
  private summedWindow(accountId: string, start: number): UsageWindow | null {
    const usage = this.opts.repos.usage;
    if (!usage) return null;
    const now = this.now();
    const since = new Date(start).toISOString();
    const rows = usage.series({
      since,
      until: new Date(Math.max(now, start) + 60_000).toISOString(),
      by: 'day',
      account_id: accountId,
    });
    const sum = (k: 'input' | 'output' | 'cache_read' | 'cache_write' | 'cost_usd') =>
      rows.reduce((n, r) => n + (r[k] ?? 0), 0);
    const runs = this.opts.repos.runs
      .list({ since: new Date(start - USAGE_WINDOWS.weekly.spanMs).toISOString(), limit: 5000 })
      .filter((r) => r.account_id === accountId && r.ended_at && Date.parse(r.ended_at) >= start).length;
    return {
      window_start: since,
      input: Math.max(0, sum('input')),
      output: Math.max(0, sum('output')),
      cache_read: Math.max(0, sum('cache_read')),
      cache_write: Math.max(0, sum('cache_write')),
      cost_usd: Math.max(0, Math.round(sum('cost_usd') * 1e6) / 1e6),
      runs,
    };
  }

  /**
   * Our usage windows summed again from the usage buckets (VM-1163): the counters are a running sum that a lost or
   * misapplied update leaves wrong for the rest of the window (claude-team's weekly counter lost $520 and made its
   * capacity estimate look like $5). Every account at the master's start (`resyncWindows()`), and one account at most
   * every {@link WINDOW_RESYNC_MS} when the provider reports its limits. Returns the accounts whose counters changed.
   */
  resyncWindows(accountId?: string): string[] {
    const changed: string[] = [];
    const accounts = accountId
      ? [this.opts.repos.accounts.get(accountId)].filter((a): a is Account => !!a)
      : this.opts.repos.accounts.list();
    for (const account of accounts) {
      this.resynced.set(account.id, this.now());
      const next = { ...account.usage_windows };
      let moved = false;
      for (const key of Object.keys(USAGE_WINDOWS) as UsageWindowKey[]) {
        const ours = account.usage_windows[key];
        if (!ours.window_start) continue;
        const summed = this.summedWindow(account.id, Date.parse(ours.window_start));
        if (!summed || sameCounts(summed, ours)) continue;
        next[key] = { ...summed, window_start: ours.window_start };
        moved = true;
      }
      if (moved) {
        this.opts.repos.accounts.record(account.id, { usage_windows: next });
        changed.push(account.name);
      }
    }
    return changed;
  }

  /** When each account's windows were last summed again (VM-1163). */
  private readonly resynced = new Map<string, number>();
  /**
   * When an account became `limited` and from which run (VM-1796): a successful result clears the limit only when it
   * comes from that run or from a run that started after it. Kept in memory; after a restart no result clears a limit
   * learnt before it (the reset time or the provider's free windows still do).
   */
  private readonly limitedSince = new Map<string, { runId: string | null; at: number }>();
  /**
   * The vault credential each session got (VM-2249, SHA-256), newest last: a session keeps it until it ends, whatever
   * the owner stores meanwhile. Kept in memory; after a restart the run's start against `credential_at` decides.
   */
  private readonly delivered = new Map<string, { accountId: string; hash: string }>();
  /** Why an account was skipped for want of 5-hour room at the last choice (VM-1655), for explain(). */
  private readonly roomShort = new Map<string, string>();

  /**
   * Session env of the run's account (a `SessionSecretSource`, task 214): the vault credential under the provider's
   * env names. Node-login accounts add nothing (the node mounts `accounts/<id>/`). The account grant is the scoping:
   * the secret itself may be global (like `{{secret:NAME}}` MCP references, task 136). With `id` the credential is
   * remembered as the run's (VM-2249); not on a re-adoption (`adopt`), whose session keeps the one it started with.
   */
  sessionEnv(
    run: Pick<Run, 'account_id' | 'project_id'> & { id?: string },
    opts: { adopt?: boolean } = {},
  ): Record<string, string> {
    if (!run.account_id || !this.opts.vault) return {};
    const account = this.opts.repos.accounts.get(run.account_id);
    if (!account?.secret) return {};
    if (account.allowed_projects.length > 0 && !account.allowed_projects.includes(run.project_id)) {
      throw new HttpError(403, 'forbidden', `account ${account.name} is not allowed for this project`);
    }
    const env = this.credentialEnv(account);
    const value = Object.values(env)[0];
    if (run.id && value !== undefined && !opts.adopt) {
      this.delivered.delete(run.id);
      this.delivered.set(run.id, { accountId: account.id, hash: sha256(value) });
      if (this.delivered.size > MAX_DELIVERED) this.delivered.delete(this.delivered.keys().next().value!);
    }
    return env;
  }

  /** The vault credential stored for the account now; undefined for a node login or when it cannot be read. */
  private currentCredential(account: Account): string | undefined {
    try {
      return Object.values(this.credentialEnv(account))[0];
    } catch {
      return undefined;
    }
  }

  /** Whether `tested` is no longer the account's credential (VM-2249). */
  private replacedSince(account: Account, tested: string | undefined): boolean {
    return tested !== undefined && this.currentCredential(account) !== tested.trim();
  }

  /**
   * Whether the run's session works with a credential the owner has replaced since (VM-2249): its outcome says nothing
   * about the stored one, as a limit is only proved gone by a run that started after it (VM-1796).
   */
  private onOldCredential(account: Account, runId: string): boolean {
    const got = this.delivered.get(runId);
    if (got?.accountId === account.id) {
      if (account.secret === null) return true; // now a node login
      const current = this.currentCredential(account);
      return current !== undefined && sha256(current) !== got.hash;
    }
    const started = this.opts.repos.runs.get(runId)?.started_at;
    return !!account.credential_at && !!started && Date.parse(started) < Date.parse(account.credential_at);
  }

  /** The vault credential of a vault-backed account under the provider's env names; `{}` for node logins. */
  credentialEnv(account: Account): Record<string, string> {
    if (!account.secret || !this.opts.vault) return {};
    let value: string;
    try {
      value = this.opts.vault.reveal(account.secret);
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 404) {
        throw new HttpError(409, 'conflict', `account ${account.name}: vault secret ${account.secret} is missing`);
      }
      throw err;
    }
    const env: Record<string, string> = {};
    for (const name of ACCOUNT_AUTH_ENV[account.provider][account.kind]) env[name] = value.trim();
    return env;
  }

  /**
   * Account state from one normalised agent event of a run (transcript ingest): `limit` → `limited` until the reset
   * (default +1 h) or `exhausted` for spend/credits; `error` with `reason: 'auth'` → `invalid` and, on the transition,
   * an inbox item asking for a re-login. Other events are ignored, and so are a refused login and spent credits of a
   * session that still works with a credential the owner has replaced (VM-2249).
   */
  observe(run: Pick<Run, 'id' | 'account_id' | 'project_id' | 'node_id'>, ev: AgentEvent): void {
    if (!run.account_id) return;
    if (ev.kind === 'result') {
      // A failed session may never have reached the provider: it proves nothing about the login (VM-2289).
      if (ev.ok) this.nodeLoginOk(run);
      // A successful result proves the limit is gone (task VM-452); an error result says nothing about it. Not while
      // the provider still reports a full window (VM-738): a late result of a run that finished before the limit.
      // A sibling run's result proves nothing either (VM-1796): its turn may have ended just before the limit.
      const account = this.opts.repos.accounts.get(run.account_id);
      if (
        account?.state === 'limited' &&
        ev.ok &&
        !providerLimitUntil(account.provider_limits, this.now()) &&
        this.ranAfterLimit(account, run.id)
      ) {
        this.clearLimit(account, `run ${run.id} succeeded`, run);
      }
      return;
    }
    if (ev.kind === 'rate_windows') {
      this.recordProviderLimits(run.account_id, ev.windows, run, ev.observedAt);
      return;
    }
    if ((ev.kind === 'error' && ev.reason === 'auth') || (ev.kind === 'limit' && ev.reason === 'credits')) {
      const account = this.opts.repos.accounts.get(run.account_id);
      if (account && this.onOldCredential(account, run.id)) return;
    }
    if (ev.kind === 'error' && ev.reason === 'auth' && run.node_id) {
      // A node login is per node: only this node's copy is refused (task 215). Vault accounts fall through.
      const account = this.opts.repos.accounts.get(run.account_id);
      if (account && account.secret === null) {
        this.setNodeState(account, run, run.node_id, ev.message);
        return;
      }
    }
    if (ev.kind === 'limit') {
      if (ev.reason === 'credits') this.setState(run, 'exhausted', null, ev.message);
      else {
        // Without a reset in the event: the provider-reported full window's reset, else +1 h (VM-738). setState
        // never shortens a stored later reset, so follow-up events of the same limit cannot cut it to +1 h.
        const account = this.opts.repos.accounts.get(run.account_id);
        const until =
          ev.resetAt ??
          providerLimitUntil(account?.provider_limits, this.now()) ??
          new Date(this.now() + DEFAULT_LIMIT_BACKOFF_MS).toISOString();
        this.setState(run, 'limited', until, ev.message);
      }
    } else if (ev.kind === 'error' && ev.reason === 'auth') {
      this.setState(run, 'invalid', null, ev.message);
    }
  }

  /**
   * Provider-reported windows (task 528): the account-wide truth for the limit bars. Windows the report omits keep their
   * last value (a report may carry only some windows); the newest report's time is `updated_at`. A used-up window limits
   * the account (VM-738); a report that shows every 5 h / weekly window free clears a `limited` state (VM-1459).
   */
  recordProviderLimits(
    accountId: string,
    windows: readonly {
      name: string;
      utilization: number;
      resetsAt?: string;
      status?: string;
      windowMinutes?: number;
    }[],
    run?: Pick<Run, 'id' | 'project_id'>,
    observedAt?: string,
  ): void {
    const account = this.opts.repos.accounts.get(accountId);
    if (!account || windows.length === 0) return;
    const reported = windows.map((w) => ({
      name: w.name,
      utilization: Math.max(0, w.utilization),
      resets_at: w.resetsAt ?? null,
      status: w.status ?? null,
      window_minutes: w.windowMinutes ?? null,
    }));
    // A report from before the account's limit (VM-2031: a sibling run's Codex rollout re-sends its pre-limit snapshot)
    // is no news: it neither overwrites the windows the limit came with nor clears the limit (VM-1796, VM-1459). One that
    // shows a used-up window still counts: it supports the limit and says when it ends.
    const at = observedAt ? Date.parse(observedAt) : NaN;
    if (
      account.state === 'limited' &&
      Number.isFinite(at) &&
      at < (this.limitedSince.get(account.id)?.at ?? this.startedAt) &&
      !providerLimitUntil({ windows: reported, updated_at: observedAt! }, this.now())
    ) {
      return;
    }
    const byName = new Map((account.provider_limits?.windows ?? []).map((w) => [w.name, w]));
    for (const w of reported) byName.set(w.name, w);
    const providerLimits = { windows: [...byName.values()], updated_at: new Date(this.now()).toISOString() };
    const updated = this.opts.repos.accounts.record(accountId, {
      provider_limits: providerLimits,
      ...this.realignedWindows(account, providerLimits),
    });
    // Reports come with every provider event: the counters are checked against the buckets now and then (VM-1163).
    if (this.now() - (this.resynced.get(accountId) ?? 0) >= WINDOW_RESYNC_MS) this.resyncWindows(accountId);
    // A used-up 5 h / weekly window is a limit even without a limit event (VM-738): limited until its reset.
    const until = updated ? providerLimitUntil(updated.provider_limits, this.now()) : null;
    if (until && (updated!.state === 'ok' || updated!.state === 'limited')) {
      this.setState(
        { account_id: accountId, ...(run ? { id: run.id, project_id: run.project_id } : {}) },
        'limited',
        until,
        'the provider reports a used-up limit window',
      );
    } else if (updated?.state === 'limited' && reportsFreeWindows(windows, updated.provider_limits)) {
      // The provider is the account-wide truth (VM-1459): limits renewed early, or a +1 h guess that was too long.
      this.clearLimit(updated, 'the provider reports free limit windows', run);
    }
  }

  /**
   * The provider refused an API-key account's key on an integration Test (VM-1351): the account turns `invalid` as
   * after a run's refused authentication, so runs skip it and its integration health stays failing; a fresh key
   * (Replace token) or `vibem account set <name> --state ok` brings it back. `tested` = the refused key: one replaced
   * during the Test changes nothing (VM-2249).
   */
  recordRefusedKey(accountId: string, reason: string, tested?: string): void {
    const account = this.opts.repos.accounts.get(accountId);
    if (!account || !account.secret || account.state === 'invalid' || this.replacedSince(account, tested)) return;
    this.setState({ account_id: accountId }, 'invalid', null, `${reason} (integration Test)`);
  }

  /**
   * The outcome of a login check (VM-2208): `nodeId` null = the vault credential, checked by the master; else the
   * account's login on that node. `ok` proves it (`checked_at` / the node's `last_ok_at`); `refused` turns it invalid
   * with its re-login item, as a run's refused authentication would, but before a run trips over it; `unchecked`
   * changes nothing.
   */
  recordLoginCheck(accountId: string, nodeId: string | null, outcome: AccountAuthCheckResult): void {
    const account = this.opts.repos.accounts.get(accountId);
    if (!account || outcome.status === 'unchecked') return;
    if (outcome.status === 'ok') {
      if (nodeId === null) {
        this.markChecked(account.id);
        return;
      }
      const current = account.node_states[nodeId];
      if (current?.state === 'invalid') return; // only a re-login clears a refusal
      this.opts.repos.accounts.record(account.id, {
        node_states: {
          ...account.node_states,
          [nodeId]: {
            ...current,
            state: 'ok',
            reason: null,
            invalid_at: null,
            last_ok_at: new Date(this.now()).toISOString(),
          },
        },
      });
      return;
    }
    const reason = `${outcome.reason ?? 'the provider refused the login'} (login check)`;
    if (nodeId !== null) {
      this.setNodeState(account, null, nodeId, reason);
      return;
    }
    if (!account.secret || account.state === 'invalid') return;
    this.atomic(() => {
      this.setState({ account_id: account.id }, 'invalid', null, reason);
      this.reloginItem(this.opts.repos.accounts.get(account.id) ?? account, null, reason);
    });
  }

  /**
   * Our usage windows re-cut to the provider's (VM-969) when a report shows a window that starts elsewhere than ours
   * (more than a minute apart): the counters are summed again from the usage buckets since the provider's start, and
   * the runs counted from the account's runs that ended since. Never empty while the provider's window overlaps ours
   * (VM-1163): without the usage repository the counts are kept; only a window of ours that had fully elapsed before
   * the provider's began starts empty. `{}` when nothing moves.
   */
  private realignedWindows(
    account: Account,
    limits: Account['provider_limits'],
  ): { usage_windows?: Account['usage_windows'] } {
    const now = this.now();
    const next = { ...account.usage_windows };
    let moved = false;
    for (const key of Object.keys(USAGE_WINDOWS) as UsageWindowKey[]) {
      const start = providerWindowStart(limits, key, now);
      const ours = account.usage_windows[key];
      if (start === null) continue;
      const oursStart = ours.window_start ? Date.parse(ours.window_start) : null;
      if (oursStart !== null && Math.abs(oursStart - start) <= WINDOW_ALIGN_TOLERANCE_MS) continue;
      const overlaps = oursStart !== null && oursStart + USAGE_WINDOWS[key].spanMs > start;
      next[key] =
        overlaps || this.opts.repos.usage
          ? this.recut(account, ours, start)
          : { ...EMPTY_WINDOW, window_start: new Date(start).toISOString() };
      moved = true;
    }
    return moved ? { usage_windows: next } : {};
  }

  /**
   * A session authenticated: remember it for the node login (`last_ok_at`), or for a vault account its `checked_at`
   * (VM-2189; once an hour at most).
   */
  private nodeLoginOk(run: Pick<Run, 'id' | 'account_id' | 'node_id'>): void {
    const account = this.opts.repos.accounts.get(run.account_id!);
    if (!account || this.onOldCredential(account, run.id)) return;
    if (account.secret !== null) {
      const last = account.checked_at ? Date.parse(account.checked_at) : 0;
      if (account.state !== 'invalid' && this.now() - last > 3_600_000) {
        this.opts.repos.accounts.record(account.id, { checked_at: new Date(this.now()).toISOString() });
      }
      return;
    }
    if (!run.node_id) return;
    const current = account.node_states[run.node_id];
    if (current?.state === 'invalid') return; // a stale result must not hide a refusal; re-login clears it
    this.opts.repos.accounts.record(account.id, {
      node_states: {
        ...account.node_states,
        [run.node_id]: { state: 'ok', reason: null, invalid_at: null, last_ok_at: new Date(this.now()).toISOString() },
      },
    });
  }

  /** Marks a node login invalid on one node; the transition opens an inbox item "re-login X on node Y". */
  private setNodeState(
    account: Account,
    run: Pick<Run, 'id' | 'project_id'> | null,
    nodeId: string,
    message: string,
  ): void {
    if (account.node_states[nodeId]?.state === 'invalid') return;
    const reason = message.slice(0, 500);
    const nodeName = this.opts.repos.nodes?.get(nodeId)?.name ?? nodeId;
    this.atomic(() => {
      const updated = this.opts.repos.accounts.update(account.id, {
        node_states: {
          ...account.node_states,
          [nodeId]: {
            state: 'invalid',
            reason,
            invalid_at: new Date(this.now()).toISOString(),
            last_ok_at: account.node_states[nodeId]?.last_ok_at ?? null,
          },
        },
      })!;
      this.opts.events?.publish({
        type: 'account.state',
        actor: 'system',
        ...(run ? { project_id: run.project_id, run_id: run.id } : {}),
        node_id: nodeId,
        summary: `account ${account.name} on ${nodeName}: ok → invalid (${reason.slice(0, 120)})`,
        data: {
          account: updated,
          node_id: nodeId,
          previous: 'ok',
          reason,
          ...(run ? { run_id: run.id } : {}),
        } as unknown as JsonObject,
      });
      this.health.raise({
        key: reloginKey(account.id, nodeId),
        title: `Re-login account ${account.name} on node ${nodeName}`,
        context:
          `${run ? `Run ${run.id} failed to authenticate` : 'A login check (before any run) found the provider refusing'}` +
          ` the ${account.provider} login of ${account.name} on node ${nodeName}: ${reason}\n\nLog in again on that node (device login: \`vibem account login ${account.name} ` +
          `--node ${nodeName}\`, task 281), then \`vibem account set ${account.name} --state ok --node ${nodeName}\`. ` +
          'Runs use the account on other nodes meanwhile; none uses it on this node until then.',
        urgency: 'urgent',
        ...(run ? { run_id: run.id } : {}),
        account_id: account.id,
        node_id: nodeId,
      });
    });
  }

  /**
   * Stores an account state from a run's event (or, without `run.id`, from a provider report). `limited` never
   * shortens a stored future `limited_until` (VM-738): a limit reports itself several times per run, the follow-ups
   * often without a reset time (+1 h default) — the later reset wins.
   */
  private setState(
    run: Pick<Run, 'account_id'> & Partial<Pick<Run, 'id' | 'project_id'>>,
    state: AccountState,
    until: string | null,
    message: string,
  ): void {
    const account = this.opts.repos.accounts.get(run.account_id!);
    if (!account) return;
    let limitedUntil = until;
    if (
      state === 'limited' &&
      account.state === 'limited' &&
      account.limited_until &&
      Date.parse(account.limited_until) > this.now() &&
      (!limitedUntil || Date.parse(account.limited_until) > Date.parse(limitedUntil))
    ) {
      limitedUntil = account.limited_until;
    }
    const reason = message.slice(0, 500);
    const stored = state === 'limited' ? null : reason;
    if (state === 'limited' && (account.state !== 'limited' || !this.limitedSince.has(account.id))) {
      this.limitedSince.set(account.id, { runId: run.id ?? null, at: this.now() });
    }
    if (account.state === state && account.limited_until === limitedUntil && account.state_reason === stored) return;
    this.atomic(() => {
      const updated = this.opts.repos.accounts.update(account.id, {
        state,
        limited_until: limitedUntil,
        state_reason: stored,
      })!;
      this.opts.events?.publish({
        type: 'account.state',
        actor: 'system',
        ...(run.id ? { project_id: run.project_id, run_id: run.id } : {}),
        summary:
          `account ${account.name}: ${account.state} → ${state}` +
          (limitedUntil ? ` until ${limitedUntil}` : '') +
          (state === 'limited' ? '' : ` (${reason.slice(0, 120)})`),
        data: {
          account: updated,
          previous: account.state,
          reason,
          ...(run.id ? { run_id: run.id } : {}),
        } as unknown as JsonObject,
      });
      if (state === 'invalid' && account.state !== 'invalid' && run.id) {
        this.reloginItem(updated, { id: run.id, project_id: run.project_id! }, reason);
      }
      if (state === 'exhausted' && account.state !== 'exhausted') this.creditsItem(updated, run, reason);
    });
  }

  /**
   * The account ran out of credits or spend (SPEC §6.4, VM-2032): one urgent item naming the account and the provider's
   * message. An exhausted account never resets on its own; the item goes when the owner sets it back to ok (or stores
   * a fresh credential), like a re-login item.
   */
  private creditsItem(account: Account, run: { id?: string; project_id?: string }, reason: string): void {
    this.health.raise({
      key: `${reloginKey(account.id)}:credits`,
      title: `Account ${account.name} is out of credits`,
      context:
        `${account.provider} answered${run.id ? ` run ${run.id}` : ''}: ${reason.slice(0, 500)}\n\n` +
        `Top up the ${account.provider} account (or raise its spend limit), then set ${account.name} back to ok on ` +
        `the Accounts page or with \`vibem account set ${account.name} --state ok\`.\n\n` +
        'No run uses this account until it is back to ok.',
      urgency: 'urgent',
      ...(run.id ? { run_id: run.id } : {}),
      account_id: account.id,
    });
  }

  private reloginItem(account: Account, run: Pick<Run, 'id' | 'project_id'> | null, reason: string): void {
    this.health.raise({
      key: reloginKey(account.id),
      title: `Re-login account ${account.name}`,
      context:
        `${run ? `Run ${run.id} failed to authenticate with` : 'A login check (before any run) found the provider refusing'}` +
        ` ${account.provider} account ${account.name}: ${reason}\n\n` +
        (account.secret
          ? `Paste a fresh credential in Accounts › ${account.name} › Re-login (for Claude: \`claude setup-token\`), ` +
            `or \`vibem secret set ${account.secret}\` then \`vibem account set ${account.name} --state ok\`.`
          : `Log in again on the node (device login; task 215) and then \`vibem account set ${account.name} --state ok\`.`) +
        '\n\nNo run uses this account until it is back to ok.',
      urgency: 'urgent',
      ...(run ? { run_id: run.id } : {}),
      account_id: account.id,
    });
  }

  /** Credential rules per provider/kind; the referenced vault secret must exist. */
  /** `VIBEM_ACCOUNT_<NAME>` for the account `name`, with a numeric suffix when another account owns that name. */
  private autoSecretName(name: string): string {
    const base = `${ACCOUNT_SECRET_PREFIX}${
      name
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'X'
    }`.slice(0, 100);
    const owned = (n: string) => this.opts.repos.accounts.list().some((a) => a.secret === n && a.name !== name);
    let candidate = base;
    for (let i = 2; owned(candidate) || (this.opts.vault?.get(candidate) && !this.ownedBy(candidate, name)); i++) {
      candidate = `${base}_${i}`;
    }
    return candidate;
  }

  private ownedBy(secret: string, name: string): boolean {
    return this.opts.repos.accounts.list().some((a) => a.secret === secret && a.name === name);
  }

  /** A new secret is unscoped; replacing an existing one keeps its project scope (task 557). */
  private storeCredential(name: string, value: string): void {
    if (!this.opts.vault) throw new HttpError(503, 'unavailable', 'no secret vault on this master');
    const exists = this.opts.vault.get(name) !== undefined;
    this.opts.vault.put({ name, value: value.trim(), ...(exists ? {} : { project_ids: [] }) });
  }

  private checkCredential(provider: Provider, kind: Account['kind'], secret: string | null, created = false): void {
    if (kind === 'api_key' && !secret) {
      throw HttpError.badRequest('an api_key account needs `secret` (the vault secret holding the key)');
    }
    if (provider === 'codex' && kind === 'subscription' && secret) {
      throw HttpError.badRequest(
        'a Codex subscription logs in per node (device login, SPEC §17.30.1); it cannot use a vault secret',
      );
    }
    if (secret && !created && this.opts.vault && !this.opts.vault.get(secret)) {
      throw HttpError.notFound(`vault secret ${secret} not found (vibem secret set ${secret})`);
    }
  }

  private projectIds(refs: readonly string[]): string[] {
    return [
      ...new Set(
        refs.map((ref) => {
          const p = this.opts.repos.projects.resolve(ref);
          if (!p) throw HttpError.notFound(`project not found: ${ref.slice(0, 64)}`);
          return p.id;
        }),
      ),
    ];
  }
}
