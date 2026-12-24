/**
 * Schedules (SPEC §17.38, task 104): cron-like recurring actions, global or per project — "every night at 3 start a
 * test run", "every Monday create a task to update dependencies". The expression is evaluated in the owner's timezone
 * (`schedule.timezone`). A tick (every 30 s) fires every enabled schedule whose `next_run_at` passed, once — fires
 * missed while the master was down collapse into one catch-up fire — and moves `next_run_at` to the next time after now.
 *
 * A fire runs the schedule's action through the same services as automations (as actor `schedule:<id>`) and publishes
 * `schedule.fired` (or `schedule.failed`), so automation rules can react with scripts or webhooks. A failure keeps one
 * open, non-blocking inbox item per schedule ("Schedule x failed (n times)"), resolved by its next success. A project in
 * the trash or archived is skipped. Controllers manage their own project's schedules; global ones are owner-only.
 */
import {
  DEFAULT_CONFIG,
  LIVE_SMOKE_PROVIDER_IDS,
  type LiveSmokeProvider,
  type LiveSmokeReport,
  nextCronTime,
  ownerTimeZone,
  resolveConfig,
  runbookInputValues,
  type ConfigOverrides,
  type Project,
  type Schedule,
  type InboxItem,
  type InboxOption,
  type Runbook,
  type ScheduleAction,
  type ScheduleCreate,
  type SchedulePatch,
} from '@vibem/shared';
import type { AutomationActions } from '../automations/service.js';
import type { Repositories } from '../db/index.js';
import type { ScheduleUpdate } from '../db/repositories/schedules.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import { withCorrelation } from '../observability/context.js';

export const SCHEDULE_TICK_MS = 30_000;

/** What scheduled runbooks need (task 457), wired to RunbookService and InboxService in app.ts. */
export interface ScheduleRunbooks {
  get(id: string): Runbook | undefined;
  run(id: string, inputs: Record<string, string>, actor: string): Promise<{ id: string }>;
  /** Opens the ask-first question (non-blocking, never auto-resolves). */
  ask(
    projectId: string,
    input: { title: string; context: string; options: InboxOption[] },
    actor: string,
  ): { id: string };
  /** Adds a line to an open question's thread (a new fire while it is open). */
  note(itemId: string, text: string, actor: string): void;
}

/** Options of a runbook's ask-first question (task 457). */
export const RUNBOOK_ASK_OPTIONS: InboxOption[] = [
  { key: 'run', label: 'Run now' },
  { key: 'skip', label: 'Skip this time' },
  { key: 'snooze', label: 'Ask again in 24 h' },
];
export const RUNBOOK_SNOOZE_MS = 24 * 60 * 60_000;

export interface ScheduleServiceDeps {
  repos: Pick<Repositories, 'schedules' | 'projects' | 'config' | 'inbox'>;
  runbooks?: ScheduleRunbooks;
  actions: Pick<AutomationActions, 'createTask' | 'createInbox' | 'startRun' | 'reportFailure' | 'resolveFailure'>;
  /** Live smoke tests of cloud providers (task VM-822), for `integration_smoke` actions. */
  smoke?: { run(providers: LiveSmokeProvider[] | undefined, actor: string): Promise<LiveSmokeReport> };
  events?: EventBus;
  now?: () => number;
}

/** Who is asking: the actor and, for a project-confined token, its project. */
export interface ScheduleCaller {
  actor: string;
  /** Project a controller token is confined to; null = owner or global controller. */
  project: string | null;
  /** A controller under the `allow_all` preset (task VM-290): may add global schedules like the owner. */
  trusted?: boolean;
}

const PROJECT_ACTIONS = new Set<ScheduleAction['kind']>(['create_task', 'start_run', 'runbook']);

export class ScheduleService {
  private readonly now: () => number;
  /** The timezone the stored next fires were computed in, as far as this process knows ({@link recompute}). */
  private zone: string;

  constructor(private readonly deps: ScheduleServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.zone = this.timeZone();
  }

  private get repos() {
    return this.deps.repos;
  }

  private timeZone(): string {
    try {
      const global = this.repos.config.get()?.data as ConfigOverrides | undefined;
      return ownerTimeZone(resolveConfig(global ? { global } : {}).config.schedule.timezone);
    } catch {
      return ownerTimeZone(DEFAULT_CONFIG.schedule.timezone);
    }
  }

  /** The next fire after `after` (ISO), null when the schedule is disabled or the expression never fires. */
  private nextRun(cron: string, enabled: boolean, after = this.now(), timeZone = this.timeZone()): string | null {
    if (!enabled) return null;
    const next = nextCronTime(cron, after, timeZone);
    return next === null ? null : new Date(next).toISOString();
  }

  get(id: string, caller?: ScheduleCaller): Schedule {
    const s = this.repos.schedules.get(id);
    if (!s) throw HttpError.notFound('schedule not found');
    if (caller?.project && s.project_id !== caller.project) throw HttpError.notFound('schedule not found');
    return s;
  }

  /** Schedules, all or of one project (id or slug); a confined controller sees only its project's. */
  list(project: string | undefined, caller: ScheduleCaller): Schedule[] {
    let projectId: string | undefined;
    if (project) {
      const p = this.repos.projects.resolve(project);
      if (!p) throw HttpError.notFound(`project ${project} not found`);
      projectId = p.id;
    }
    if (caller.project) {
      if (projectId && projectId !== caller.project) throw new HttpError(403, 'forbidden', 'another project');
      projectId = caller.project;
    }
    return this.repos.schedules.list(projectId);
  }

  private checkAction(project: Project | null, action: ScheduleAction): void {
    if (action.kind === 'integration_smoke') {
      if (project) {
        throw new HttpError(400, 'validation_failed', 'an integration_smoke schedule is global (no project)', [
          { path: 'body.project', message: 'leave the project out' },
        ]);
      }
      const unknown = (action.providers ?? []).filter((p) => !(LIVE_SMOKE_PROVIDER_IDS as string[]).includes(p));
      if (unknown.length) {
        throw new HttpError(400, 'validation_failed', `unknown live smoke provider(s): ${unknown.join(', ')}`, [
          { path: 'body.action.providers', message: `one of ${LIVE_SMOKE_PROVIDER_IDS.join(', ')}` },
        ]);
      }
      return;
    }
    if (!project) {
      if (PROJECT_ACTIONS.has(action.kind)) {
        throw new HttpError(400, 'validation_failed', `a ${action.kind} schedule belongs to a project`, [
          { path: 'body.project', message: 'name the project' },
        ]);
      }
      return;
    }
    if (action.kind === 'runbook') {
      const rb = this.deps.runbooks?.get(action.runbook_id);
      if (!rb || rb.project_id !== project.id) {
        throw new HttpError(400, 'validation_failed', 'no such runbook in this project', [
          { path: 'body.action.runbook_id', message: 'a runbook of the project (vibem runbook ls)' },
        ]);
      }
      // The inputs are checked like POST /runbooks/:id/run, not only when the owner answers Run now (task 460).
      try {
        runbookInputValues(rb, action.inputs ?? {});
      } catch (err) {
        const message = (err as Error).message;
        throw new HttpError(400, 'validation_failed', message, [{ path: 'body.action.inputs', message }]);
      }
      return;
    }
  }

  create(body: ScheduleCreate, caller: ScheduleCaller): Schedule {
    let project: Project | null = null;
    if (body.project !== undefined) {
      project = this.repos.projects.resolve(body.project) ?? null;
      if (!project) throw HttpError.notFound(`project ${body.project} not found`);
    }
    if (caller.project && project?.id !== caller.project) {
      throw new HttpError(403, 'forbidden', "controllers add schedules to their own project ('project')");
    }
    if (!project && caller.actor !== 'owner' && !caller.trusted) {
      throw new HttpError(403, 'forbidden', 'global schedules are owner-only');
    }
    if (project?.status === 'deleted') throw HttpError.conflict('the project is in the trash');
    this.checkAction(project, body.action);
    this.checkNameFree(project?.id ?? null, body.name);
    const enabled = body.enabled ?? true;
    const created = this.repos.schedules.create({
      project_id: project?.id ?? null,
      name: body.name,
      cron: body.cron,
      action: body.action,
      enabled,
      next_run_at: this.nextRun(body.cron, enabled),
      created_by: caller.actor,
    });
    this.publish('schedule.created', created, caller.actor, `schedule ${created.name} (${created.cron}) added`);
    return created;
  }

  patch(id: string, body: SchedulePatch, ifMatch: number[] | undefined, caller: ScheduleCaller): Schedule {
    const current = this.get(id, caller);
    checkVersion(current, ifMatch);
    const project = current.project_id ? (this.repos.projects.get(current.project_id) ?? null) : null;
    if (body.action) this.checkAction(project, body.action);
    const cron = body.cron ?? current.cron;
    const enabled = body.enabled ?? current.enabled;
    const patch: ScheduleUpdate = {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.action !== undefined ? { action: body.action } : {}),
      ...(body.cron !== undefined ? { cron } : {}),
      ...(body.enabled !== undefined ? { enabled } : {}),
    };
    // A new expression or (re-)enabling moves the next fire; disabling clears it.
    if (body.cron !== undefined || body.enabled !== undefined) patch.next_run_at = this.nextRun(cron, enabled);
    if (body.name !== undefined && body.name !== current.name) this.checkNameFree(current.project_id, body.name);
    const updated = this.repos.schedules.update(id, patch) ?? current;
    this.publish('schedule.updated', updated, caller.actor, `schedule ${updated.name} changed`);
    if (updated.name !== current.name) {
      // Old names resolve through this event for a while (task VM-103, DECISIONS 2026-11-29).
      this.publish('schedule.renamed', updated, caller.actor, `schedule renamed ${current.name} → ${updated.name}`, {
        schedule_id: updated.id,
        from: current.name,
        name: updated.name,
      });
    }
    return updated;
  }

  /** Schedule names are unique per project (and among global ones): the CLI addresses them by name (task VM-103). */
  private checkNameFree(projectId: string | null, name: string): void {
    if (this.repos.schedules.list(projectId).some((s) => s.project_id === projectId && s.name === name)) {
      throw HttpError.conflict(`there is already a schedule named ${name} here`, { reason: 'exists' });
    }
  }

  delete(id: string, caller: ScheduleCaller, ifMatch?: number[]): { ok: true } {
    const s = checkVersion(this.get(id, caller), ifMatch);
    this.repos.schedules.delete(id);
    this.publish('schedule.deleted', s, caller.actor, `schedule ${s.name} removed`);
    return { ok: true };
  }

  /** `POST /schedules/:id/run`: fires now; the regular next fire stays. */
  async runNow(id: string, caller: ScheduleCaller): Promise<Schedule> {
    const s = this.get(id, caller);
    await this.fire(s, caller.actor);
    return this.get(id);
  }

  /**
   * Fires every due schedule once and moves it to its next time after now. Never throws. Ticks may overlap: a later one
   * fires what waits behind a slow action of an earlier one.
   */
  async tick(): Promise<number> {
    const nowIso = new Date(this.now()).toISOString();
    let fired = 0;
    for (const due of this.repos.schedules.due(nowIso)) {
      // Read again (VM-2402): while an action before it was awaited, the next tick may have fired it, or the owner
      // changed, switched off or deleted it.
      const s = this.repos.schedules.get(due.id);
      if (!s?.enabled || s.next_run_at !== due.next_run_at) continue;
      // Claim first: the next fire moves before the action runs, so a slow action is never fired twice.
      this.repos.schedules.record(s.id, { next_run_at: this.nextRun(s.cron, true) });
      try {
        await this.fire(s, 'system');
        fired++;
      } catch {
        // fire() records its own failures
      }
    }
    return fired;
  }

  /**
   * Moves every next fire to the owner's current timezone (start, `config.changed`, an import); schedules without a
   * next fire (lost, or just imported: VM-2414) get one. A next fire that already passed is kept, so the following
   * tick still makes the one catch-up fire for the time the master was down (task 459). A next fire before the regular one is a question's "Ask again in
   * 24 h" and is kept (VM-2298), unless it is only the regular time of the timezone before the change.
   */
  recompute(): void {
    const nowIso = new Date(this.now()).toISOString();
    const before = this.zone;
    this.zone = this.timeZone();
    for (const s of this.repos.schedules.list()) {
      if (s.enabled && s.next_run_at !== null && s.next_run_at <= nowIso) continue;
      const next = this.nextRun(s.cron, s.enabled);
      if (s.enabled && s.next_run_at !== null && (next === null || s.next_run_at < next)) {
        const at = Date.parse(s.next_run_at);
        const regular = this.zone !== before && this.nextRun(s.cron, true, at - 1, before) === s.next_run_at;
        if (!regular) continue;
      }
      if (next !== s.next_run_at) this.repos.schedules.record(s.id, { next_run_at: next });
    }
  }

  private async fire(s: Schedule, by: string): Promise<void> {
    const actor = `schedule:${s.id}`;
    const at = new Date(this.now()).toISOString();
    const project = s.project_id ? this.repos.projects.get(s.project_id) : null;
    // A closed project starts nothing (VM-2819: a done one too, not only an archived or trashed one).
    if (s.project_id && (!project || ['deleted', 'archived', 'done'].includes(project.status))) {
      this.repos.schedules.record(s.id, {
        last_run_at: at,
        last_status: 'skipped',
        last_error: `the project is ${project ? project.status : 'gone'}`,
      });
      return;
    }
    try {
      const result = await withCorrelation({ actor }, () => this.act(s, actor));
      this.repos.schedules.record(s.id, { last_run_at: at, last_status: 'succeeded', last_error: null });
      try {
        this.deps.actions.resolveFailure?.(actor);
      } catch {
        // the failure item stays; the next success tries again
      }
      this.publish('schedule.fired', s, actor, `schedule ${s.name}: ${describe(s.action, result)}`, {
        by,
        result,
      });
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
      this.repos.schedules.record(s.id, { last_run_at: at, last_status: 'failed', last_error: message });
      this.publish('schedule.failed', s, actor, `schedule ${s.name} failed: ${message.split('\n')[0]}`, {
        by,
        error: message,
      });
      const context = `The ${s.action.kind} action of schedule ${s.name} (${s.cron}) failed at ${at}:\n\n${message}`;
      try {
        if (this.deps.actions.reportFailure) {
          this.deps.actions.reportFailure(s.project_id, { name: s.name, context, label: 'Schedule' }, actor);
        } else {
          this.deps.actions.createInbox(s.project_id, { title: `Schedule ${s.name} failed`, context }, actor);
        }
      } catch {
        // reporting must not hide the failure itself (already recorded on the schedule and as an event)
      }
    }
  }

  private async act(s: Schedule, actor: string): Promise<Record<string, unknown>> {
    const a = s.action;
    const project = () => {
      if (!s.project_id) throw new Error(`${a.kind} needs a project`);
      return s.project_id;
    };
    switch (a.kind) {
      case 'create_task': {
        const t = this.deps.actions.createTask(
          project(),
          {
            title: a.title,
            ...(a.description !== undefined ? { description: a.description } : {}),
            ...(a.priority !== undefined ? { priority: a.priority } : {}),
          },
          actor,
        );
        return { task_id: t.id, task_key: t.key };
      }
      case 'inbox': {
        const item = this.deps.actions.createInbox(
          s.project_id,
          { title: a.title, ...(a.context !== undefined ? { context: a.context } : {}) },
          actor,
        );
        return { item_id: item.id };
      }
      case 'start_run': {
        const run = await this.deps.actions.startRun(project(), a.mode ? { mode: a.mode } : {}, actor);
        return { run_id: run.id };
      }
      case 'event':
        return {};
      case 'runbook':
        return this.runbook(s, a, actor);
      case 'integration_smoke': {
        if (!this.deps.smoke) throw new Error('live smoke tests are not available on this master (no secrets vault)');
        const r = await this.deps.smoke.run(a.providers as LiveSmokeProvider[] | undefined, actor);
        return { ok: r.ok, failed: r.failed, skipped: r.skipped, refused: r.refused };
      }
    }
  }

  /** The open ask-first question of a schedule's runbook, if any. */
  private openAsk(s: Schedule): InboxItem | undefined {
    if (!s.project_id) return undefined;
    return this.repos.inbox
      .list({ project_id: s.project_id, status: 'open' })
      .find((i) => i.created_by === `schedule:${s.id}` && i.options.some((o) => o.key === 'snooze'));
  }

  private async runbook(
    s: Schedule,
    a: Extract<ScheduleAction, { kind: 'runbook' }>,
    actor: string,
  ): Promise<Record<string, unknown>> {
    const rbs = this.deps.runbooks;
    if (!rbs) throw new Error('runbooks are not available on this master');
    const rb = rbs.get(a.runbook_id);
    if (!rb) throw new Error('the runbook no longer exists');
    // The runbook's inputs may have changed since the schedule was saved: fail the fire visibly instead of asking a
    // question whose Run cannot start (task 460).
    runbookInputValues(rb, a.inputs ?? {});
    if (rb.policy === 'auto') {
      const run = await rbs.run(rb.id, a.inputs ?? {}, actor);
      return { run_id: run.id, runbook: rb.name };
    }
    const open = this.openAsk(s);
    if (open) {
      rbs.note(open.id, `The schedule fired again at ${new Date(this.now()).toISOString()} (${s.cron}).`, actor);
      return { item_id: open.id, asked: 'again' };
    }
    const inputs = Object.entries(a.inputs ?? {});
    const item = rbs.ask(
      rb.project_id,
      {
        title: `Run runbook ${rb.name} now?`,
        context: [
          `Schedule **${s.name}** (\`${s.cron}\`) wants to run the runbook **${rb.name}**.`,
          ...(inputs.length ? ['', 'Inputs:', ...inputs.map(([k, v]) => `- ${k} = ${v}`)] : []),
          ...(rb.expected_result ? ['', `Expected result: ${rb.expected_result}`] : []),
          '',
          'Run now starts it as a chat; Skip waits for the next scheduled time; Snooze asks again in 24 hours. ' +
            'Set the runbook to `auto` to run it without asking.',
        ].join('\n'),
        options: RUNBOOK_ASK_OPTIONS,
      },
      actor,
    );
    return { item_id: item.id, asked: 'yes' };
  }

  /**
   * The answer to a runbook's ask-first question (task 457): Run starts it, Skip records the skip, Snooze moves the
   * schedule's next fire to 24 h from now (the cron cadence resumes after it). Never throws.
   */
  async onInboxAnswered(item: Pick<InboxItem, 'id' | 'created_by' | 'answer' | 'options'>): Promise<void> {
    const m = /^schedule:([0-9A-Z]{26})$/.exec(item.created_by);
    if (!m || !item.options.some((o) => o.key === 'snooze')) return;
    const s = this.repos.schedules.get(m[1]!);
    if (!s || s.action.kind !== 'runbook') return;
    const by = item.answer?.by ?? 'owner';
    const at = new Date(this.now()).toISOString();
    const option = item.answer?.option;
    try {
      if (option === 'run') {
        // The owner's or a controller's Run now starts it by hand (a paused project too, VM-2019); a default answer
        // is the schedule's own start.
        const manual = by === 'owner' || by.startsWith('controller:');
        const run = await this.deps.runbooks!.run(
          s.action.runbook_id,
          s.action.inputs ?? {},
          manual ? by : `schedule:${s.id}`,
        );
        this.repos.schedules.record(s.id, { last_run_at: at, last_status: 'succeeded', last_error: null });
        this.publish('schedule.fired', s, `schedule:${s.id}`, `schedule ${s.name}: runbook started (asked ${by})`, {
          by,
          result: { run_id: run.id },
        });
      } else if (option === 'snooze') {
        const next = new Date(this.now() + RUNBOOK_SNOOZE_MS).toISOString();
        const regular = this.nextRun(s.cron, s.enabled);
        this.repos.schedules.record(s.id, {
          next_run_at: s.enabled && regular && regular < next ? regular : s.enabled ? next : null,
        });
        this.publish('schedule.snoozed', s, by, `schedule ${s.name}: asks again at ${next.slice(0, 16)}`);
      } else {
        this.repos.schedules.record(s.id, { last_run_at: at, last_status: 'skipped', last_error: `skipped by ${by}` });
        this.publish('schedule.skipped', s, by, `schedule ${s.name}: skipped by ${by}`);
      }
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
      this.repos.schedules.record(s.id, { last_run_at: at, last_status: 'failed', last_error: message });
      this.publish('schedule.failed', s, `schedule:${s.id}`, `schedule ${s.name} failed: ${message.split('\n')[0]}`, {
        by,
        error: message,
      });
      // The answer itself was recorded; say in its thread why nothing started (task 460, like Discuss in task 430).
      if (option === 'run') {
        try {
          this.deps.runbooks?.note(item.id, `Runbook start failed: ${message.split('\n')[0]!.slice(0, 300)}`, 'system');
        } catch {
          // the failure is on the schedule and in the event either way
        }
      }
    }
  }

  private publish(type: string, s: Schedule, actor: string, summary: string, extra: Record<string, unknown> = {}) {
    this.deps.events?.publish({
      type,
      actor,
      ...(s.project_id ? { project_id: s.project_id } : {}),
      summary,
      data: {
        schedule: { id: s.id, name: s.name, cron: s.cron, action: s.action.kind },
        ...extra,
      } as never,
    });
  }
}

function describe(action: ScheduleAction, result: Record<string, unknown>): string {
  switch (action.kind) {
    case 'create_task':
      return `task ${String(result.task_key ?? '')} created`;
    case 'inbox':
      return 'inbox item created';
    case 'start_run':
      return `run ${String(result.run_id ?? '').slice(-6)} started`;
    case 'event':
      return 'fired';
    case 'runbook':
      return result.run_id ? `runbook ${String(result.runbook ?? '')} started` : 'asked whether to run the runbook';
    case 'integration_smoke':
      return `live smoke: ${String(result.ok)} ok, ${String(result.failed)} failed, ${String(result.skipped)} skipped`;
  }
}
