/**
 * Usage-limit policy (SPEC §6.4, §9, task 50). When a run ends `limited` (the account is `limited` until its reset,
 * AccountService.observe), `limits.on_limit` decides what happens next:
 *
 *   - `wait` (default): the scheduler retries; placement finds no usable account until the reset. When the earliest
 *     reset is more than `wait.max_hours` away, `wait.then` applies: `fallback` lets runs use the other provider,
 *     `ask` asks the owner (below).
 *   - `fallback`: runs switch to the other provider's `models.<mode>` cell while the provider has no usable account
 *     (model policy, VM-1675).
 *   - `ask`: one open `limit` inbox item per project and provider: wait for the reset, or use the fallback provider
 *     until then (answer `fallback`).
 */
import {
  accountLimitedUntil,
  otherProvider,
  providerNearLimit,
  resolveConfig,
  type Account,
  type Config,
  type ConfigOverrides,
  type InboxItem,
  type JsonObject,
  type Project,
  type Provider,
  type Run,
} from '@vibem/shared';
import { isShortThrottle } from '@vibem/agent-adapters';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';

/** Marks a limit item: `<!-- vibem-limit:<provider>:<reset ISO> -->`. */
const MARKER = /<!-- vibem-limit:([a-z]+):([0-9TZ:.-]+) -->/;

/** The provider's own words in the reason of a run kept on a limit (`limitKeptReason`) (another reason as it is). */
export function keptLimitText(reason: string): string {
  return /^usage limit \((.*)\) — the session is kept/s.exec(reason)?.[1] ?? reason;
}

export interface LimitPolicyOptions {
  repos: Pick<Repositories, 'accounts' | 'projects' | 'config' | 'inbox'>;
  events?: EventBus;
  /** Whether an account serves runs of `mode` (AccountService.servesMode); without it every account does. */
  servesMode?: (account: Account, mode: Run['mode']) => boolean;
  now?: () => number;
}

export class LimitPolicy {
  constructor(private readonly opts: LimitPolicyOptions) {}

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private config(project: Project): Config {
    return resolveConfig({
      global: (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
  }

  /** Earliest reset (ms) of the provider's limited accounts allowed for the project; null when none is limited. */
  earliestReset(provider: Provider, projectId: string): number | null {
    const resets = this.opts.repos.accounts
      .list({ provider })
      .filter((a) => a.allowed_projects.length === 0 || a.allowed_projects.includes(projectId))
      .filter((a) => a.state === 'limited' && a.limited_until && Date.parse(a.limited_until) > this.now)
      .map((a) => Date.parse(a.limited_until!));
    return resets.length ? Math.min(...resets) : null;
  }

  /** The reset is beyond `wait.max_hours`. */
  private waitExceeded(provider: Provider, project: Project, config: Config): boolean {
    const reset = this.earliestReset(provider, project.id);
    return reset !== null && reset - this.now > config.limits.wait.max_hours * 3_600_000;
  }

  /**
   * Whether runs of the project may fall back from `provider` beyond `on_limit: fallback` (the model policy checks
   * that one itself): `wait` past `max_hours` with `then: fallback`, or the owner answered a limit item `fallback`
   * and its reset has not passed.
   */
  fallbackAllowed(project: Project, provider: Provider): boolean {
    const config = this.config(project);
    if (config.limits.on_limit === 'wait' && config.limits.wait.then === 'fallback') {
      if (this.waitExceeded(provider, project, config)) return true;
    }
    return this.opts.repos.inbox.list({ project_id: project.id, status: 'answered' }).some((i) => {
      const m = i.type === 'limit' ? MARKER.exec(i.context) : null;
      return !!m && m[1] === provider && i.answer?.option === 'fallback' && Date.parse(m[2]!) > this.now;
    });
  }

  /** An account of the provider the project's next run of `mode` could take: nobody needs to wait. */
  private accountFree(provider: Provider, projectId: string, mode: Run['mode']): boolean {
    return this.opts.repos.accounts
      .list({ provider })
      .filter((a) => a.enabled !== false && (a.state === 'ok' || a.state === 'limited'))
      .filter((a) => a.allowed_projects.length === 0 || a.allowed_projects.includes(projectId))
      .filter((a) => this.opts.servesMode?.(a, mode) ?? true)
      .some((a) => !accountLimitedUntil(a, this.now) && !providerNearLimit(a.provider_limits, this.now));
  }

  /** After a run ended or was kept on its limit (VM-2328): a `limited` run under `ask` (or `wait` past `max_hours` with `then: ask`) asks the owner. */
  afterRun(
    run: Pick<Run, 'status' | 'project_id' | 'provider' | 'mode'> & Partial<Pick<Run, 'reason'>>,
  ): InboxItem | null {
    if (run.status !== 'limited') return null;
    // A short throttle (VM-2334) is over before the owner could answer, and no usage limit.
    if (isShortThrottle(run.reason ?? '', new Date(this.now))) return null;
    const project = this.opts.repos.projects.get(run.project_id);
    if (!project) return null;
    const config = this.config(project);
    const policy = config.limits.on_limit;
    const ask =
      policy === 'ask' ||
      (policy === 'wait' && config.limits.wait.then === 'ask' && this.waitExceeded(run.provider, project, config));
    if (!ask) return null;
    const reset = this.earliestReset(run.provider, project.id);
    if (reset === null || this.accountFree(run.provider, project.id, run.mode)) return null;
    const open = this.opts.repos.inbox
      .list({ project_id: project.id, status: 'open' })
      .find((i) => i.type === 'limit' && MARKER.exec(i.context)?.[1] === run.provider);
    // A question about a limit that has passed is out of date: its answer would allow nothing.
    if (open) {
      if (Date.parse(MARKER.exec(open.context)![2]!) > this.now) return open;
      const resolved = this.opts.repos.inbox.update(open.id, { status: 'resolved' }) ?? open;
      this.opts.events?.publish({
        type: 'inbox.resolved',
        actor: 'system',
        project_id: project.id,
        summary: `${open.title}: that limit has passed`,
        data: resolved as unknown as JsonObject,
      });
    }
    const mode = run.mode === 'test' || run.mode === 'merge' ? run.mode : 'dev';
    // The fallback is the other provider's cell of the model table (VM-1675).
    const fallback = otherProvider(run.provider);
    const until = new Date(reset).toISOString();
    const item = this.opts.repos.inbox.create({
      project_id: project.id,
      type: 'limit',
      title: `${run.provider} accounts are limited until ${until}`,
      context:
        `Runs of ${project.name} need ${run.provider}; every ${run.provider} account it may use hit its usage limit. ` +
        `The earliest reset is ${until}.` +
        (fallback ? ` Answer **fallback** to run ${mode} work on ${fallback} until then.` : '') +
        `\n\n<!-- vibem-limit:${run.provider}:${until} -->`,
      options: [
        { key: 'wait', label: 'Wait for the reset' },
        ...(fallback ? [{ key: 'fallback', label: `Use ${fallback} until the reset` }] : []),
      ],
      default_option: 'wait',
      urgency: 'normal',
      blocking: false,
      task_ids: [],
      run_id: null,
      gate: null,
      created_by: 'system',
    });
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      project_id: project.id,
      summary: item.title,
      data: item as unknown as JsonObject,
    });
    return item;
  }
}
