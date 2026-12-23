/**
 * Budget limits (SPEC §6.4, task 55): `budget.per_run_usd` and `budget.daily_usd`.
 *
 * - `per_run_usd` (the project's effective config): a run whose cost reaches it is stopped (reason
 *   `budget: …`) and one non-blocking `limit` inbox item reports it. The next run starts with a fresh budget.
 * - `daily_usd` (the project's effective config) against the project's spend over the last 24 h, and the **global
 *   layer's** `daily_usd` against the spend of all projects (a cluster cap): when reached, the project's running
 *   runs (all runs for the cluster cap) are stopped and the project is **held** — the scheduler starts nothing for it
 *   until the rolling 24 h spend falls below the budget again, or the owner answers the `limit` item `continue`
 *   (runs are allowed for 24 h from the answer) or dismisses it. Raising or removing the budget ends the hold too.
 *
 * Checks run after every recorded usage event (`check`) and before the scheduler starts a project (`holdUntil`); no
 * model calls. Cost is the reported or estimated cost of the usage series (task 157).
 */
import {
  resolveConfig,
  type ConfigOverrides,
  type InboxItem,
  type JsonObject,
  type Project,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { EventEnvelope } from '@vibem/shared';

export const BUDGET_EVENT = 'budget.exceeded';
const DAY_MS = 24 * 3_600_000;
/** How long a `continue` answer lets a held scope run. */
const OVERRIDE_MS = DAY_MS;
/** `<!-- vibem-budget:<kind>|<key>|<hold end> -->` in the item context (key: run id, project id, '' = cluster). */
const MARKER = /<!-- vibem-budget:(run|project|global)\|([^|]*)\|(\S*) -->/;
/** On an item the monitor resolved itself because the hold ended (VM-2428): nobody dismissed that hold. */
const LIFTED = '<!-- vibem-budget-lifted -->';
const lifted = (item: InboxItem) => item.context.includes(LIFTED);
const ACTIVE = new Set(['queued', 'starting', 'running']);

export type BudgetScope = 'project' | 'global';

interface BudgetItemInput {
  project_id?: string;
  run_id?: string;
  title: string;
  context: string;
  options: { key: string; label: string }[];
  default?: string;
}

export interface BudgetBreach {
  scope: BudgetScope;
  spent_usd: number;
  limit_usd: number;
  /** When the rolling 24 h spend falls below the budget again (ISO). */
  until: string;
}

export interface BudgetMonitorOptions {
  repos: Pick<Repositories, 'usage' | 'runs' | 'projects' | 'config' | 'inbox'>;
  events?: EventBus;
  /** Stops an active run (RunService.stop); set once runs exist. */
  stopRun?: (run: Run, reason: string) => Promise<unknown>;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** Money kept to 1/100 cent so sub-cent spend stays visible (task 320). */
const round = (n: number) => Math.round(n * 10_000) / 10_000;
/** `$1.23`; amounts under a cent keep two significant digits (`$0.003`, `$0.0012`) instead of `$0.00`. */
export const usd = (n: number) => {
  const abs = Math.abs(n);
  if (abs > 0 && abs < 0.01) return `$${Number(n.toPrecision(2))}`;
  return `$${(Math.round(n * 100) / 100).toFixed(2)}`;
};

export class BudgetMonitor {
  /** Runs already being stopped for the budget (one stop request per run). */
  private readonly stopping = new Set<string>();

  constructor(private readonly opts: BudgetMonitorOptions) {}

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private globalLayer(): ConfigOverrides {
    return (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides;
  }

  private projectBudget(project: Project) {
    return resolveConfig({ global: this.globalLayer(), project: project.config_overrides as ConfigOverrides }).config
      .budget;
  }

  private globalBudget() {
    return resolveConfig({ global: this.globalLayer() }).config.budget;
  }

  /** Spend over the last 24 h (one project or all) and when it falls below `limit` again (rolling window). */
  private spend(projectId: string | undefined, limit: number): { spent: number; until: number } {
    const now = this.now;
    const points = this.opts.repos.usage.series({
      since: new Date(now - DAY_MS).toISOString(),
      until: new Date(now + 60_000).toISOString(),
      by: 'minute',
      ...(projectId ? { project_id: projectId } : {}),
    });
    const spent = points.reduce((s, p) => s + p.cost_usd, 0);
    let rest = spent;
    let until = now;
    for (const p of points) {
      if (rest < limit) break;
      rest -= p.cost_usd;
      until = Date.parse(p.bucket) + DAY_MS + 60_000;
    }
    return { spent, until };
  }

  /** Budget items of a scope, newest first (kind + key from the marker; until = the hold end it reported). */
  private items(
    kind: 'run' | BudgetScope,
    key: string,
    projectId: string | null,
  ): { item: InboxItem; until: number }[] {
    return this.opts.repos.inbox
      .list(projectId ? { project_id: projectId } : {})
      .flatMap((item) => {
        const m = item.type === 'limit' ? MARKER.exec(item.context) : null;
        return m && m[1] === kind && m[2] === key ? [{ item, until: m[3] ? Date.parse(m[3]) : 0 }] : [];
      })
      .sort((a, b) => (a.item.created_at < b.item.created_at ? 1 : -1));
  }

  /**
   * Whether the owner lifted the hold of a scope: answered `continue` (runs allowed for 24 h from the answer) or
   * dismissed the item without an answer (lifts the hold it reported; spend that pushes the hold further is a new one).
   * An item the monitor resolved itself (the budget was higher or off for a while) lifts nothing (VM-2428).
   */
  private overridden(kind: BudgetScope, key: string, projectId: string | null, until: number): boolean {
    const latest = this.items(kind, key, projectId)[0];
    if (!latest) return false;
    const { item } = latest;
    if (item.answer?.option === 'continue') return this.now < Date.parse(item.answer.at) + OVERRIDE_MS;
    if (item.status === 'resolved' && !item.answer && !lifted(item)) return until <= latest.until + 60_000;
    return false;
  }

  /**
   * Breaches that hold the project now (project budget first, then the cluster cap), owner overrides applied. A
   * `daily_usd` the project only inherits from the global layer is the cluster cap alone (task 320): the project's
   * spend is part of all projects' spend, so the global breach always fires too — a second, per-project item that
   * points at the project layer would only confuse.
   */
  breaches(project: Project): BudgetBreach[] {
    const out: BudgetBreach[] = [];
    const projectLayer = (project.config_overrides as { budget?: { daily_usd?: unknown } }).budget;
    const own = projectLayer?.daily_usd !== undefined ? this.projectBudget(project).daily_usd : null;
    if (own !== null) {
      const s = this.spend(project.id, own);
      if (s.spent >= own && !this.overridden('project', project.id, project.id, s.until)) {
        out.push({ scope: 'project', spent_usd: round(s.spent), limit_usd: own, until: iso(s.until) });
      }
    }
    const cap = this.globalBudget().daily_usd;
    if (cap !== null) {
      const s = this.spend(undefined, cap);
      if (s.spent >= cap && !this.overridden('global', '', null, s.until)) {
        out.push({ scope: 'global', spent_usd: round(s.spent), limit_usd: cap, until: iso(s.until) });
      }
    }
    return out;
  }

  /** End of the project's budget hold (ms), or null when it may run (scheduler input). */
  holdUntil(project: Project): number | null {
    const b = this.breaches(project);
    this.liftEnded(project, b);
    if (b.length === 0) return null;
    // The breach items exist even when the hold was found before any run of this scope reported usage again.
    for (const breach of b) this.report(project, breach);
    return Math.max(...b.map((x) => Date.parse(x.until)));
  }

  /**
   * Resolves open hold items whose hold no longer applies (task 318): the budget was raised or removed, or the rolling
   * spend fell below it — the item would otherwise keep saying runs are held while they start again.
   */
  private liftEnded(project: Project, breaches: readonly BudgetBreach[]): void {
    for (const scope of ['project', 'global'] as const) {
      if (breaches.some((x) => x.scope === scope)) continue;
      const global = scope === 'global';
      for (const { item } of this.items(scope, global ? '' : project.id, global ? null : project.id)) {
        if (item.status !== 'open') continue;
        const updated = this.opts.repos.inbox.update(item.id, {
          status: 'resolved',
          context: `${item.context}\n${LIFTED}`,
        });
        if (!updated) continue;
        this.opts.events?.publish({
          type: 'inbox.resolved',
          actor: 'system',
          ...(updated.project_id ? { project_id: updated.project_id } : {}),
          summary: `${item.title} (the hold no longer applies)`,
          data: updated as unknown as JsonObject,
        });
      }
    }
  }

  /**
   * Bus listener (task 327): a `config.changed` touching `budget.*` lifts holds that no longer apply right away —
   * not only on the next scheduler pass or run start (with the scheduler off they stayed open until then).
   */
  onEvent(event: Pick<EventEnvelope, 'type' | 'project_id' | 'data'>): void {
    if (event.type !== 'config.changed') return;
    const paths = ((event.data as { paths?: unknown } | null)?.paths ?? []) as unknown[];
    if (!paths.some((p) => typeof p === 'string' && (p === 'budget' || p.startsWith('budget.')))) return;
    const projects = event.project_id
      ? [this.opts.repos.projects.get(event.project_id)].filter((p) => p !== undefined)
      : this.opts.repos.projects.list();
    for (const project of projects) this.liftEnded(project, this.breaches(project));
  }

  /** Why the project may not start a run now (a daily budget hold), or null (RunService.start → 409). */
  holdMessage(project: Project): string | null {
    const until = this.holdUntil(project);
    if (until === null) return null;
    const b = this.breaches(project)[0]!;
    const what = b.scope === 'project' ? `${project.slug} spent` : 'all projects spent';
    return (
      `daily budget reached: ${what} ${usd(b.spent_usd)} of ${usd(b.limit_usd)} in 24 h; held until ` +
      `${iso(until)} — answer the limit item "continue" or raise budget.daily_usd to run now`
    );
  }

  /** After a usage event of `run` was recorded: per-run and daily budgets. */
  check(run: Run): void {
    const project = this.opts.repos.projects.get(run.project_id);
    if (!project) return;
    const current = (this.opts.repos.runs.get(run.id) as Run | undefined) ?? run;
    if (!ACTIVE.has(current.status)) return;
    const perRun = this.projectBudget(project).per_run_usd;
    if (perRun !== null && current.usage.cost_usd >= perRun) {
      this.stop(current, `budget: run cost ${usd(current.usage.cost_usd)} reached budget.per_run_usd ${usd(perRun)}`);
      this.reportRun(project, current, perRun);
    }
    for (const breach of this.breaches(project)) {
      this.report(project, breach);
      const reason =
        breach.scope === 'project'
          ? `budget: ${project.name} spent ${usd(breach.spent_usd)} in 24 h, budget.daily_usd ${usd(breach.limit_usd)}`
          : `budget: all projects spent ${usd(breach.spent_usd)} in 24 h, global budget.daily_usd ${usd(breach.limit_usd)}`;
      const victims =
        breach.scope === 'project'
          ? this.opts.repos.runs.list({ project_id: project.id })
          : this.opts.repos.runs.list({});
      for (const r of victims) if (ACTIVE.has(r.status)) this.stop(r as Run, reason);
    }
  }

  private stop(run: Run, reason: string): void {
    if (!this.opts.stopRun || this.stopping.has(run.id)) return;
    this.stopping.add(run.id);
    this.opts.log?.('budget reached: stopping run', { run_id: run.id, reason });
    this.opts
      .stopRun(run, reason)
      .catch((err: unknown) =>
        this.opts.log?.('budget stop failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      .finally(() => setTimeout(() => this.stopping.delete(run.id), 60_000).unref?.());
  }

  /** Creates a system `limit` item (like task 50's limit items) and publishes `inbox.created` + `budget.exceeded`. */
  private create(input: BudgetItemInput, data: JsonObject): InboxItem {
    const item = this.opts.repos.inbox.create({
      project_id: input.project_id ?? null,
      type: 'limit',
      title: input.title,
      context: input.context,
      options: input.options,
      default_option: input.default ?? null,
      urgency: 'normal',
      blocking: false,
      task_ids: [],
      run_id: input.run_id ?? null,
      gate: null,
      created_by: 'system',
    });
    const project = item.project_id ? { project_id: item.project_id } : {};
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      ...project,
      summary: item.title,
      data: item as unknown as JsonObject,
    });
    this.opts.events?.publish({
      type: BUDGET_EVENT,
      actor: 'system',
      ...project,
      summary: item.title,
      data: { ...data, item_id: item.id },
    });
    return item;
  }

  private reportRun(project: Project, run: Run, limit: number): void {
    if (this.items('run', run.id, project.id).length > 0) return;
    this.create(
      {
        project_id: project.id,
        run_id: run.id,
        title: `${project.name}: run ${run.id} stopped at its budget (${usd(limit)})`,
        context:
          `Run ${run.id} (${run.mode}) cost ${usd(run.usage.cost_usd)}, which reached budget.per_run_usd ${usd(limit)}; ` +
          `it was stopped. The next run starts with a fresh budget. Raise or remove budget.per_run_usd ` +
          `(\`vibem config set -p ${project.slug} budget.per_run_usd <usd>\`) if runs need more.` +
          `\n\n<!-- vibem-budget:run|${run.id}| -->`,
        options: [{ key: 'ok', label: 'OK' }],
      },
      { scope: 'run', run_id: run.id, spent_usd: round(run.usage.cost_usd), limit_usd: limit } as JsonObject,
    );
  }

  private report(project: Project, breach: BudgetBreach): void {
    const global = breach.scope === 'global';
    const key = global ? '' : project.id;
    // One item per hold: an open one, or an answered/dismissed one that reported this hold (spend that pushes the
    // hold end further, or a budget set back after the monitor lifted the hold, is a new hold with a new item).
    const latest = this.items(breach.scope, key, global ? null : project.id)[0];
    if (latest?.item.status === 'open') return;
    if (latest && !lifted(latest.item) && latest.until + 60_000 >= Date.parse(breach.until)) return;
    const what = global ? 'All projects' : project.name;
    const knob = global
      ? '`vibem config set --global budget.daily_usd <usd>`'
      : `\`vibem config set -p ${project.slug} budget.daily_usd <usd>\``;
    this.create(
      {
        ...(global ? {} : { project_id: project.id }),
        title: `${what}: daily budget reached (${usd(breach.spent_usd)} of ${usd(breach.limit_usd)})`,
        context:
          `${what} spent ${usd(breach.spent_usd)} in the last 24 h, which reached ` +
          `${global ? 'the global' : 'the project'} budget.daily_usd ${usd(breach.limit_usd)}. Running runs were stopped ` +
          `and the scheduler starts no ${global ? '' : 'more '}runs${global ? ' of any project' : ''} until the rolling ` +
          `spend falls below the budget (about ${breach.until}). Answer **continue** to allow runs for 24 h anyway, ` +
          `or raise/remove the budget (${knob}).\n\n<!-- vibem-budget:${breach.scope}|${key}|${breach.until} -->`,
        options: [
          { key: 'wait', label: 'Hold until the spend drops' },
          { key: 'continue', label: 'Allow runs for 24 h' },
        ],
        default: 'wait',
      },
      { ...breach } as unknown as JsonObject,
    );
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
