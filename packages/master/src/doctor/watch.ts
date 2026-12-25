/**
 * Health watch (task VM-142, VM-125 part B): the cheap self-test checks — disks, backups, nodes (connection,
 * heartbeat, container runtime, clock), accounts, git providers, outbox lag, automations — run on a short master tick
 * (config `doctor.watch.tick_minutes`, default 2) and raise / resolve `health` items through {@link HealthItems}
 * within one tick, by code: a check must be bad on `fail_after` consecutive ticks before its item opens (fail = urgent,
 * warn = normal; a warn that turns into a fail becomes urgent) and good on `recover_after` consecutive ticks before it
 * resolves, so a flapping check does not flood the inbox. Items share the daily self-test's keys (`doctor:<check>`),
 * so one failure is one item whoever saw it first. The expensive checks (database integrity, permissions, TLS,
 * preview DNS, node tools) stay in the daily run. The streaks live in memory; after a restart the open items are
 * found again by key.
 */
import type { DoctorCheck, InboxItem } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems, quietNodeIds } from '../inbox/health.js';
import { DOCTOR_CHECKS, runChecks, type DoctorCheckDef, type DoctorDeps } from './checks.js';
import { checkKey } from './service.js';

/** Checks cheap enough for every tick (no full database scan, no DNS or tool probes). */
export const WATCH_CHECK_IDS = [
  'disk',
  'backups',
  'node',
  'account',
  'git',
  'outbox',
  'automations',
  // VM-164
  'jobs',
] as const;
export const WATCH_CHECKS: readonly DoctorCheckDef[] = DOCTOR_CHECKS.filter((c) =>
  (WATCH_CHECK_IDS as readonly string[]).includes(c.id),
);

export interface WatchConfig {
  /** Minutes between ticks; 0 = off. */
  tick_minutes: number;
  /** Consecutive bad ticks before an item opens. */
  fail_after: number;
  /** Consecutive good ticks before an open item resolves. */
  recover_after: number;
}

export const WATCH_DEFAULTS: WatchConfig = { tick_minutes: 2, fail_after: 2, recover_after: 3 };

export interface HealthWatchOptions {
  deps: DoctorDeps;
  repos: Pick<Repositories, 'inbox'> & Partial<Pick<Repositories, 'nodes'>>;
  events?: Pick<EventBus, 'publish'> | undefined;
  /** Read at every tick (config changes apply without a restart). */
  config?: () => WatchConfig;
  checks?: readonly DoctorCheckDef[];
  onError?: (err: unknown) => void;
  /** Every tick's results with when they were read (task VM-605: the self-test state shows them, `DoctorService`). */
  onTick?: (checks: readonly DoctorCheck[], started: number) => void;
}

const KEY = 'doctor:';
/** Results of the daily-only checks: the watch never resolves their items. */
const DAILY_ONLY = /^(db|permissions|tls|preview_dns|node\.tools)(\.|$)/;

export class HealthWatch {
  private bad = new Map<string, number>();
  private good = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor(private readonly opts: HealthWatchOptions) {}

  private config(): WatchConfig {
    try {
      return this.opts.config?.() ?? WATCH_DEFAULTS;
    } catch {
      return WATCH_DEFAULTS;
    }
  }

  /** One tick: runs the cheap checks and opens / resolves items past the damping thresholds. */
  async tick(): Promise<{ raised: InboxItem[]; resolved: InboxItem[]; checks: DoctorCheck[] }> {
    const cfg = this.config();
    const started = this.opts.deps.now();
    const checks = await runChecks(this.opts.deps, this.opts.checks ?? WATCH_CHECKS);
    try {
      this.opts.onTick?.(checks, started);
    } catch (err) {
      this.opts.onError?.(err);
    }
    const health = new HealthItems({
      repos: this.opts.repos as Pick<Repositories, 'inbox'>,
      events: this.opts.events as EventBus | undefined,
      now: this.opts.deps.now,
    });
    const raised: InboxItem[] = [];
    const resolved: InboxItem[] = [];
    const seen = new Set<string>();
    const ids = new Set((this.opts.checks ?? WATCH_CHECKS).map((c) => c.id));
    // Test machines joined as nodes (VM-667) are fixtures of a run: no items about them.
    const quiet = quietNodeIds(this.opts.repos);
    for (const c of checks) {
      if (c.node_id && quiet.has(c.node_id)) continue;
      const key = `${KEY}${checkKey(c)}`;
      seen.add(key);
      if (c.status === 'ok') {
        this.bad.delete(key);
        this.recover(health, key, cfg, resolved, started);
        continue;
      }
      this.good.delete(key);
      const streak = (this.bad.get(key) ?? 0) + 1;
      this.bad.set(key, streak);
      if (streak < cfg.fail_after) continue;
      try {
        const urgency = c.status === 'fail' ? 'urgent' : 'normal';
        const { item, created, muted } = health.raise({
          key,
          title: `${c.title}${c.node_name && !c.title.includes(c.node_name) ? ` (${c.node_name})` : ''}: ${c.status === 'fail' ? 'failing' : 'warning'}`,
          // No streak counter in the facts (VM-2062): a repeat with the same facts only refreshes the last-seen time
          // every HEALTH_SEEN_EVERY_MS instead of rewriting the item (and logging inbox.updated) on every tick.
          context: `${c.detail}\n\nFix: ${c.fix ?? '—'}\n\nThe health watch sees it on every check; this item resolves itself once the check passes again.`,
          urgency,
          ...(c.node_id ? { node_id: c.node_id } : {}),
        });
        if (created) raised.push(item);
        else if (!muted && urgency === 'urgent' && item.urgency !== 'urgent') {
          this.opts.repos.inbox.update(item.id, {
            urgency: 'urgent',
            context: `${item.context}\n\nNow failing: ${c.detail}`,
          });
        }
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
    // Checks of the watched kinds that no longer report (a node removed, an account deleted) count as good.
    for (const item of health.episodesWith(KEY)) {
      const key = item.dedup_key!;
      const check = key.slice(KEY.length).split('@')[0]!;
      if (seen.has(key) || !ids.has(kindOf(check)) || DAILY_ONLY.test(check)) continue;
      this.recover(health, key, cfg, resolved, started);
    }
    return { raised, resolved, checks };
  }

  /** `started`: when the tick's checks read their facts; an item opened later is not judged by them (VM-352). */
  private recover(health: HealthItems, key: string, cfg: WatchConfig, out: InboxItem[], started: number): void {
    // Also a failure the owner acknowledged: its quiet time ends with the recovery (VM-2372).
    const open = health.episode(key);
    if (!open) {
      this.good.delete(key);
      return;
    }
    if (Date.parse(open.created_at) >= started) return;
    const streak = (this.good.get(key) ?? 0) + 1;
    this.good.set(key, streak);
    if (streak < cfg.recover_after) return;
    try {
      const r = health.resolve(key, `the check passed ${streak} times in a row`);
      if (r) out.push(r);
      this.good.delete(key);
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  /** Ticks on the configured interval (re-read every time); `0` minutes pauses until it is set again. */
  start(): void {
    if (this.timer) return;
    const schedule = () => {
      const minutes = this.config().tick_minutes;
      this.timer = setTimeout(run, (minutes > 0 ? minutes : 5) * 60_000);
      this.timer.unref();
    };
    const run = () => {
      if (this.config().tick_minutes <= 0 || this.busy) return schedule();
      this.busy = true;
      this.tick()
        .catch((err: unknown) => this.opts.onError?.(err))
        .finally(() => {
          this.busy = false;
          if (this.timer) schedule();
        });
    };
    schedule();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** The check a result belongs to: result ids extend it (`node.connection`, `account.<id>`, `git.<name>`). */
function kindOf(resultId: string): string {
  return resultId.split('.')[0]!;
}
