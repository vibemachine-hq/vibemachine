/**
 * Pipeline triggers (SPEC §17.45.3/§17.45.4, task VM-989): what starts a pipeline run and the rules on the way.
 *
 * - **Events** (`task`, `milestone_done`, `merge`, `tag`, `ci`: a completed CI workflow run, VM-1845): an outbox
 *   consumer (`pipelines`) that starts at the newest event and never replays history. A pipeline fires once per event
 *   (dedupe key `event:<seq>` in `pipeline_fires`, so a redelivery or a second matching trigger starts nothing; events
 *   of a git webhook delivery dedupe on its delivery id, VM-1273). Events caused by a pipeline (actor `pipeline:*`)
 *   never trigger pipelines. The conditions (`rules.if`, the automations syntax) apply to the event.
 * - **Schedules**: the pipeline's own cron, evaluated every tick in the owner's timezone; missed fires collapse into
 *   the newest slot (`schedule:<trigger>:<slot>`), slots before the pipeline's last change are never fired.
 * - **Webhooks**: `POST /pipelines/:id/hooks` signed with HMAC-SHA256 of the body (`X-VibeMachine-Signature`, the key
 *   is the trigger's vault secret); the JSON body becomes `VIBEM_TRIGGER_JSON`; `X-VibeMachine-Delivery` dedupes.
 * - **Loop guard** `max_per_hour` (10): more fires in a rolling hour are skipped and reported once (a health item).
 * - A project that is archived, done or in the trash starts nothing (VM-2423); what it missed is not made up for later.
 * - Windows and approval are applied by the executor when it creates the run.
 */
import { randomUUID } from 'node:crypto';
import {
  parseExternalSecretRef,
  type ActivityEvent,
  type JsonObject,
  type Pipeline,
  type PipelineRun,
  type PipelineRunTrigger,
  type PipelineTrigger,
} from '@vibem/shared';
import { contextOf, whenMatches, type AutomationContext } from '../automations/service.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { OutboxConsumer } from '../events/outbox.js';
import { HealthItems } from '../inbox/health.js';
import type { PipelineRunService } from './executor.js';
import { closedProject, dueSlot, verifyWebhookSignature } from './rules.js';
import { matchingTrigger, triggerLookups } from './service.js';

export const PIPELINE_CONSUMER = 'pipelines';
export const PIPELINE_TICK_MS = 30_000;
/** Largest webhook body (§17.45.3). */
export const PIPELINE_HOOK_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_PER_HOUR = 10;

export interface PipelineTriggerDeps {
  repos: Pick<Repositories, 'pipelines' | 'pipelineRuns' | 'inbox' | 'repos' | 'milestones' | 'projects'>;
  runs: PipelineRunService;
  /** Webhook keys by vault name. */
  secrets?: {
    reveal(name: string): string;
    get(name: string): { project_ids: readonly string[] } | undefined;
    /** External secret refs (VM-1218): read from their secrets integration (`projectId` null = global). */
    resolve?(name: string, opts: { projectId?: string | null }): Promise<string>;
  };
  events?: EventBus;
  now?: () => number;
  /** The owner's timezone (`schedule.timezone`) for cron triggers. */
  timeZone?: () => string;
}

export type FireResult =
  | { outcome: 'run'; run: PipelineRun }
  | { outcome: 'duplicate' | 'conditions' | 'throttled' | 'disabled' | 'project_closed'; run?: undefined };

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);

/** What a run records of the event that started it: ref and commit for merges and tags, the event's data. */
/**
 * The dedupe key of an event's fire: `event:<seq>`, or for an event of a git webhook delivery (`data.delivery`) the
 * delivery, its type and ref, so a redelivery the webhook did not recognise (a master restart in between) starts
 * nothing either (VM-1273).
 */
export function fireKey(event: ActivityEvent): string {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const delivery = str(data.delivery);
  if (!delivery) return `event:${event.seq}`;
  const ref = str(data.tag)
    ? `refs/tags/${String(data.tag)}`
    : str(data.branch)
      ? `refs/heads/${String(data.branch)}`
      : '';
  return `delivery:${event.type}:${ref}:${delivery}`.slice(0, 400);
}

export function triggerOf(t: PipelineTrigger, event: ActivityEvent): PipelineRunTrigger {
  const data = (event.data ?? {}) as Record<string, unknown>;
  let ref: string | null = null;
  let sha: string | null = null;
  if (t.type === 'merge') {
    ref = str(data.base) ?? str(data.branch);
    sha = str((data.result as Record<string, unknown> | undefined)?.sha) ?? str(data.after);
  } else if (t.type === 'tag') {
    ref = str(data.tag) ? `refs/tags/${String(data.tag)}` : null;
    sha = str(data.sha);
  } else if (t.type === 'ci') {
    // The completed run's branch and commit (VM-1845); its conclusion and URL stay in the data.
    ref = str(data.branch) ? `refs/heads/${String(data.branch)}` : null;
    sha = str(data.sha);
  }
  return {
    type: t.type,
    event_seq: event.seq,
    ref,
    sha,
    data: { event: event.type, project_id: event.project_id, summary: event.summary, ...data } as JsonObject,
  };
}

export class PipelineTriggers {
  private readonly now: () => number;
  private readonly health: HealthItems;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: PipelineTriggerDeps) {
    this.now = deps.now ?? Date.now;
    this.health = new HealthItems({ repos: deps.repos, events: deps.events, now: this.now });
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  // ── events ─────────────────────────────────────────────────────────────────

  consumer(): OutboxConsumer {
    return {
      name: PIPELINE_CONSUMER,
      from: 'now',
      handle: (_event, row) => {
        this.onEvent(row);
      },
    };
  }

  /** Starts the pipelines an event triggers (once per pipeline and event). */
  onEvent(row: ActivityEvent): PipelineRun[] {
    if (row.actor.startsWith('pipeline:') || row.type.startsWith('pipeline.')) return [];
    const ctx = contextOf(row);
    const started: PipelineRun[] = [];
    // The pushed repo's merge_to, looked up once per event (VM-1799); task milestones (VM-2020).
    const lookups = triggerLookups(this.deps.repos);
    for (const p of this.deps.repos.pipelines.list()) {
      if (!p.enabled) continue;
      if (p.project_id !== null && p.project_id !== row.project_id) continue;
      const match = matchingTrigger(p, ctx, lookups);
      if (!match) continue;
      const selected = { ...row, data: match.ctx.data as JsonObject };
      const res = this.fire(p, fireKey(row), triggerOf(match.trigger, selected), match.ctx);
      if (res.outcome === 'run') started.push(res.run);
    }
    return started;
  }

  /**
   * One fire: dedupe, the project's status, conditions (events only), the loop guard, then a run under the pipeline's rules (the executor
   * applies concurrency, windows and approval).
   */
  fire(p: Pipeline, key: string, trigger: PipelineRunTrigger, ctx?: AutomationContext): FireResult {
    const repo = this.deps.repos.pipelineRuns;
    if (!p.enabled) return { outcome: 'disabled' };
    const at = this.iso();
    // Recorded like a run: a schedule slot or a redelivery of that time must not fire once the project is back.
    if (closedProject(this.deps.repos, p.project_id)) {
      return repo.fire(p.id, key, 'project_closed', at) ? { outcome: 'project_closed' } : { outcome: 'duplicate' };
    }
    const cond = p.rules.if ?? {};
    if (ctx && Object.keys(cond).length && !whenMatches({ events: [ctx.type], if: cond as JsonObject } as never, ctx)) {
      return repo.fire(p.id, key, 'conditions', at) ? { outcome: 'conditions' } : { outcome: 'duplicate' };
    }
    const limit = p.rules.max_per_hour ?? DEFAULT_MAX_PER_HOUR;
    if (repo.firesSince(p.id, this.iso(this.now() - 3_600_000), ['run']) >= limit) {
      if (!repo.fire(p.id, key, 'throttled', at)) return { outcome: 'duplicate' };
      const { created } = this.health.raise({
        key: `pipeline-loop:${p.id}`,
        title: `Pipeline ${p.name} triggered more than ${limit} times in an hour`,
        context:
          `Further triggers of ${p.name} are skipped until fewer than ${limit} runs started in the last hour ` +
          `(rules.max_per_hour). Check its triggers for a loop.`,
        project_id: p.project_id,
        by: `pipeline:${p.id}`,
        oneShot: true,
      });
      if (created) {
        this.deps.events?.publish({
          type: 'pipeline.throttled',
          actor: `pipeline:${p.id}`,
          ...(p.project_id ? { project_id: p.project_id } : {}),
          summary: `pipeline ${p.name}: more than ${limit} triggers in an hour, skipped`,
          data: { id: p.id, name: p.name, trigger: trigger.type, max_per_hour: limit },
        });
      }
      return { outcome: 'throttled' };
    }
    if (!repo.fire(p.id, key, 'run', at)) return { outcome: 'duplicate' };
    const run = this.deps.runs.start(p, {
      trigger,
      vars: {},
      from: 0,
      copied: [],
      actor: `trigger:${trigger.type}`,
      approval: p.approval,
    });
    repo.fireRun(p.id, key, run.id);
    return { outcome: 'run', run };
  }

  // ── schedules ──────────────────────────────────────────────────────────────

  /** Fires the schedule triggers that are due (the newest missed slot only), then moves the waiting runs on. */
  tick(): { fired: number; windows: number } {
    let fired = 0;
    const now = this.now();
    const tz = this.deps.timeZone?.() ?? 'UTC';
    for (const p of this.deps.repos.pipelines.list()) {
      if (!p.enabled) continue;
      p.triggers.forEach((t, i) => {
        if (t.type !== 'schedule') return;
        const prefix = `schedule:${i}:`;
        const last = this.deps.repos.pipelineRuns.lastFire(p.id, prefix);
        // Slots after the last fired one, or after the pipeline's last change (history is never replayed).
        const after = Math.max(last ? Date.parse(last.key.slice(prefix.length)) : 0, Date.parse(p.updated_at));
        let slot: number | null;
        try {
          slot = dueSlot(t.cron, after, now, tz);
        } catch {
          return; // an invalid cron is refused at save; an old row never fires
        }
        if (slot === null) return;
        const trigger: PipelineRunTrigger = {
          type: 'schedule',
          event_seq: null,
          ref: null,
          sha: null,
          data: { cron: t.cron, slot: this.iso(slot) },
        };
        if (this.fire(p, `${prefix}${this.iso(slot)}`, trigger).outcome === 'run') fired++;
      });
    }
    return { fired, windows: this.deps.runs.tickWindows() };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch {
        // The next tick tries again.
      }
    }, PIPELINE_TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // ── webhooks ───────────────────────────────────────────────────────────────

  /**
   * `POST /pipelines/:id/hooks`: the raw body signed with the webhook trigger's secret. 404 for an unknown pipeline
   * or one without a webhook trigger, 401 for a bad signature (nothing starts), 400 for a body over 64 KiB or not JSON.
   */
  async webhook(
    pipelineId: string,
    raw: string,
    headers: { signature?: string; delivery?: string },
  ): Promise<{ status: number; body: JsonObject }> {
    const p = this.deps.repos.pipelines.get(pipelineId);
    const hooks = (p?.triggers ?? []).filter(
      (t): t is Extract<PipelineTrigger, { type: 'webhook' }> => t.type === 'webhook',
    );
    if (!p || hooks.length === 0) throw HttpError.notFound('pipeline not found');
    if (Buffer.byteLength(raw) > PIPELINE_HOOK_MAX_BYTES) {
      throw HttpError.badRequest(`the body is larger than ${PIPELINE_HOOK_MAX_BYTES} bytes`);
    }
    let signed = false;
    let unread: HttpError | undefined;
    for (const t of hooks) {
      let key: string | null;
      try {
        key = await this.key(p, t.secret);
      } catch (err) {
        // An external ref whose backend did not answer (VM-1218): 503 with why, unless another trigger signs it.
        unread ??= err instanceof HttpError ? err : new HttpError(503, 'unavailable', String(err));
        continue;
      }
      if (key !== null && verifyWebhookSignature(raw, key, headers.signature)) {
        signed = true;
        break;
      }
    }
    if (!signed && unread) throw unread;
    if (!signed) throw new HttpError(401, 'unauthorized', 'bad or missing X-VibeMachine-Signature');
    let data: JsonObject = {};
    if (raw.trim()) {
      try {
        const parsed: unknown = JSON.parse(raw);
        data =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as JsonObject)
            : { body: parsed as never };
      } catch {
        throw HttpError.badRequest('the body is not JSON');
      }
    }
    const delivery = headers.delivery?.trim().slice(0, 200) || randomUUID();
    const res = this.fire(p, `webhook:${delivery}`, {
      type: 'webhook',
      event_seq: null,
      ref: null,
      sha: null,
      data,
    });
    return res.outcome === 'run'
      ? { status: 202, body: { outcome: 'run', run_id: res.run.id, status: res.run.status } }
      : { status: 200, body: { outcome: res.outcome } };
  }

  /**
   * The webhook key: a vault secret the pipeline may use, else null. An external ref (VM-1218) is read from its secrets
   * integration; a backend that is down throws (503), a ref the pipeline may not use is null.
   */
  private async key(p: Pipeline, name: string): Promise<string | null> {
    if (parseExternalSecretRef(name)) {
      const resolve = this.deps.secrets?.resolve?.bind(this.deps.secrets);
      if (!resolve) return null;
      try {
        return await resolve(name, { projectId: p.project_id });
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 503) throw err;
        return null;
      }
    }
    const vault = this.deps.secrets;
    const meta = vault?.get(name);
    if (!vault || !meta) return null;
    if (meta.project_ids.length > 0 && (p.project_id === null || !meta.project_ids.includes(p.project_id))) return null;
    try {
      return vault.reveal(name);
    } catch {
      return null;
    }
  }
}
