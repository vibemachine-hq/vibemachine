/**
 * Automations (SPEC §17.11, task 159): owner-defined rules `when <events> [if <conditions>] then <action>`, global or
 * per project, evaluated from the outbox (a durable consumer: rules see every committed event once, also those written
 * while the master was down). Each matched event runs the action at most once per rule (the execution row is unique
 * per rule and event `seq`), is logged as an execution plus an `automation.executed` / `automation.failed` event, and
 * a failure opens one inbox item. Events caused by automations (actor `automation:<id>`) and `automation.*` events
 * never trigger rules, and `max_per_hour` skips executions beyond a rolling hour — no rule can loop.
 *
 * Failures are reported as one open, non-blocking inbox item per rule (task 362): later failures update it (count,
 * latest error, a thread message) instead of opening more, and the rule's next success resolves it.
 */
import { createHmac } from 'node:crypto';
import {
  automationFromTemplate,
  type ActivityEvent,
  type Automation,
  type AutomationAction,
  type AutomationActionInput,
  type AutomationCreate,
  type AutomationExecution,
  type AutomationFromTemplate,
  type AutomationPatch,
  type AutomationWhen,
  type JsonObject,
  type UnusedSecrets,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { OutboxConsumer } from '../events/outbox.js';
import type { InlineSecrets } from '../secrets/inline.js';
import { withCorrelation } from '../observability/context.js';

/** What actions do, wired to the real services in app.ts (fakes in tests). */
export interface AutomationActions {
  createTask(
    projectId: string,
    input: { title: string; description?: string; priority?: number },
    actor: string,
  ): { id: string; key: string };
  createInbox(
    projectId: string | null,
    input: { title: string; context?: string; urgency?: 'low' | 'normal' | 'urgent'; blocking?: boolean },
    actor: string,
  ): { id: string };
  /**
   * The rule's failure item (task 362): opens it, or updates the open one of the same actor (`automation:<id>`) with
   * the newest error and the failure count. Without it, every failure opens a new item through `createInbox`.
   */
  reportFailure?(
    projectId: string | null,
    /** `label` starts the item title (default `Automation`; schedules say `Schedule`, task 104). */
    input: { name: string; context: string; label?: 'Automation' | 'Schedule' },
    actor: string,
  ): { id: string; count: number };
  /** Resolves the rule's open failure item after a success; returns how many were resolved. */
  resolveFailure?(actor: string): number;
  startRun(projectId: string, input: { mode?: 'dev' | 'test' | 'merge' }, actor: string): Promise<{ id: string }>;
  /**
   * Queues the `automation_script` job of a `script` action (task 356); its end comes back through
   * {@link AutomationService.scriptEnded}. Without it the action fails.
   */
  runScript?(
    projectId: string,
    input: {
      automation_id: string;
      execution_id: string;
      command: string;
      timeout_s: number;
      memory_mb: number;
    },
    actor: string,
  ): { job_id: string };
  /** Deploys the project to one of its environments (task 160); a gated one waits for approval. */
  deploy?(projectId: string, environment: string, actor: string): { deployment_id: string; status: string };
}

export interface AutomationServiceDeps {
  repos: Pick<Repositories, 'automations' | 'projects' | 'environments'>;
  actions: AutomationActions;
  events?: EventBus;
  /** Signs webhook bodies with a vault secret. */
  vault?: { reveal(name: string): string };
  /** Turns a pasted webhook secret into an auto-created vault secret (inline secrets, task VM-82). */
  inline?: Pick<InlineSecrets, 'resolve' | 'unused' | 'deleteUnused' | 'isCreatedFor'>;
  fetch?: typeof fetch;
  now?: () => number;
}

/** A webhook action's pasted secret value (`{"value"}`), if any. */
function pastedSecret(then: AutomationActionInput): { value: string } | undefined {
  if (then.kind !== 'webhook' || then.secret === undefined || typeof then.secret === 'string') return undefined;
  return 'value' in then.secret ? then.secret : undefined;
}

/** The action as stored: a webhook's secret input becomes its vault secret name. */
function withSecret(then: AutomationActionInput, name: string | undefined): AutomationAction {
  if (then.kind !== 'webhook') return then;
  const { secret, ...rest } = then;
  const resolved =
    name ?? (typeof secret === 'string' ? secret : secret && 'secret' in secret ? secret.secret : undefined);
  return { ...rest, ...(resolved ? { secret: resolved } : {}) };
}

/** The outbox cursor name of the automation consumer. */
export const AUTOMATION_CONSUMER = 'automations';
const DEFAULT_WEBHOOK_TIMEOUT_S = 10;
/** `script` action defaults (task 356). */
export const SCRIPT_DEFAULT_TIMEOUT_MINUTES = 10;
export const SCRIPT_DEFAULT_MEMORY_MB = 1024;
const HOUR_MS = 3_600_000;

/** What conditions and placeholders can address. */
export interface AutomationContext {
  type: string;
  actor: string;
  project_id: string | null;
  run_id: string | null;
  task_id: string | null;
  node_id: string | null;
  data: unknown;
}

export function contextOf(row: ActivityEvent): AutomationContext {
  return {
    type: row.type,
    actor: row.actor,
    project_id: row.project_id ?? null,
    run_id: row.run_id ?? null,
    task_id: row.task_id ?? null,
    node_id: row.node_id ?? null,
    data: row.data,
  };
}

function lookup(ctx: AutomationContext, path: string): unknown {
  let cur: unknown = ctx;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** `when.events` (types or prefixes) and every `when.if` condition hold for the event. */
export function whenMatches(when: AutomationWhen, ctx: AutomationContext): boolean {
  if (!when.events.some((t) => ctx.type === t || ctx.type.startsWith(`${t}.`))) return false;
  for (const [path, want] of Object.entries(when.if ?? {})) {
    const have = lookup(ctx, path) ?? null;
    const allowed = Array.isArray(want) ? want : [want];
    if (!allowed.some((v) => v === have)) return false;
  }
  return true;
}

/** Replaces `{{path}}` with the context value (objects as JSON, missing as empty). */
export function fillTemplate(text: string, ctx: AutomationContext): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_m, path: string) => {
    const v = lookup(ctx, path);
    if (v === undefined || v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

/** Title of a rule's failure item: `Automation <name> failed`, later `… failed (N times)` (task 362). */
/** Failure items of automation rules and schedules (task 104): `Automation x failed (3 times)`. */
const FAILURE_TITLE = /^(?:Automation|Schedule) .+ failed(?: \((\d+) times\))?$/;

/** The open failure items a rule (`automation:<id>`) reported. */
export function automationFailureItems(
  repos: Pick<Repositories, 'inbox'>,
  actor: string,
): ReturnType<Repositories['inbox']['list']> {
  return repos.inbox.list({ status: 'open' }).filter((i) => i.created_by === actor && FAILURE_TITLE.test(i.title));
}

/** How many failures a failure item's title counts (1 for the first one). */
export function failureCount(title: string): number {
  const n = FAILURE_TITLE.exec(title)?.[1];
  return n ? Number(n) : 1;
}

/** Events that never trigger rules: those caused by automations and the automations' own log. */
export function automationCaused(row: Pick<ActivityEvent, 'type' | 'actor'>): boolean {
  return row.actor.startsWith('automation:') || row.type.startsWith('automation.');
}

export class AutomationService {
  private readonly now: () => number;

  constructor(private readonly deps: AutomationServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  // ── CRUD ─────────────────────────────────────────────────────────────────────────────────────────────────────

  list(): Automation[] {
    return this.deps.repos.automations.list();
  }

  get(id: string): Automation {
    const rule = this.deps.repos.automations.get(id);
    if (!rule) throw HttpError.notFound('automation not found');
    return rule;
  }

  /** A built-in rule (VM-27): the template's rule, checked like any other (the environment must exist). */
  createFromTemplate(body: AutomationFromTemplate, actor: string): Automation {
    return this.create(automationFromTemplate(body), actor);
  }

  create(body: AutomationCreate, actor: string): Automation {
    let projectId: string | null = null;
    if (body.project !== undefined) {
      const project = this.deps.repos.projects.resolve(body.project);
      if (!project) throw HttpError.notFound(`project ${body.project} not found`);
      projectId = project.id;
    }
    this.checkAction(projectId, body.then);
    const pasted = pastedSecret(body.then);
    if (pasted) this.inline(); // fail before creating anything when the value cannot be stored
    let rule = this.deps.repos.automations.create({
      project_id: projectId,
      name: body.name,
      when: body.when,
      // A pasted value is stored once the rule has its id (the secret is created for it).
      then: withSecret(body.then, undefined),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.max_per_hour !== undefined ? { max_per_hour: body.max_per_hour } : {}),
    });
    if (pasted) {
      const name = this.storeSecret(rule, body.then, null, actor);
      rule = this.deps.repos.automations.update(rule.id, { then: withSecret(body.then, name) }) ?? rule;
    }
    this.publish('automation.created', rule, actor, `automation ${rule.name} created`);
    return rule;
  }

  patch(id: string, body: AutomationPatch, ifMatch: number[] | undefined, actor: string): Automation {
    const current = this.get(id);
    checkVersion(current, ifMatch);
    if (body.then) this.checkAction(current.project_id, body.then);
    let then: AutomationAction | undefined;
    if (body.then) {
      const currentSecret = current.then.kind === 'webhook' ? (current.then.secret ?? null) : null;
      then = pastedSecret(body.then)
        ? withSecret(
            body.then,
            this.storeSecret({ ...current, name: body.name ?? current.name }, body.then, currentSecret, actor),
          )
        : withSecret(body.then, undefined);
    }
    const rule = this.deps.repos.automations.update(id, { ...body, ...(then ? { then } : {}) } as Partial<Automation>)!;
    this.publish('automation.updated', rule, actor, `automation ${rule.name} changed`);
    if (rule.name !== current.name) {
      // Rules are addressed by id; the event records the rename in the audit log (task VM-103).
      this.publish('automation.renamed', rule, actor, `automation renamed ${current.name} → ${rule.name}`, {
        automation_id: rule.id,
        from: current.name,
        name: rule.name,
      });
    }
    return rule;
  }

  /** A deploy action belongs to a project rule and names one of its environments (task 436). */
  private checkAction(projectId: string | null, then: AutomationActionInput): void {
    if (then.kind !== 'deploy') return;
    if (!projectId) {
      throw new HttpError(400, 'validation_failed', 'a deploy rule belongs to a project (its environments)', [
        { path: 'body.then.environment', message: 'deploy needs a project rule' },
      ]);
    }
    const names = this.deps.repos.environments.list(projectId).map((e) => e.name);
    if (!names.includes(then.environment)) {
      throw new HttpError(400, 'validation_failed', `the project has no environment ${then.environment}`, [
        {
          path: 'body.then.environment',
          message: names.length ? `one of: ${names.join(', ')}` : 'the project has no environments yet',
        },
      ]);
    }
  }

  /**
   * Removes a rule. Reports the webhook secret auto-created for it that nothing else uses (`deleteSecrets` deletes it,
   * inline secrets, task VM-82).
   */
  delete(id: string, actor: string, opts: { deleteSecrets?: boolean } = {}): { ok: true } & UnusedSecrets {
    const rule = this.get(id);
    this.deps.repos.automations.delete(id);
    this.publish('automation.deleted', rule, actor, `automation ${rule.name} removed`);
    const inline = this.deps.inline;
    const secret = rule.then.kind === 'webhook' ? rule.then.secret : undefined;
    const unused =
      inline && secret ? inline.unused([secret]).filter((n) => inline.isCreatedFor(n, 'automation', rule.id)) : [];
    const deleted = opts.deleteSecrets && unused.length ? inline!.deleteUnused(unused, actor) : [];
    return { ok: true, unused_secrets: unused.filter((n) => !deleted.includes(n)), deleted_secrets: deleted };
  }

  private inline(): NonNullable<AutomationServiceDeps['inline']> {
    if (!this.deps.inline) throw new HttpError(503, 'unavailable', 'no secret vault on this master');
    return this.deps.inline;
  }

  /** Stores a pasted webhook secret for the rule (rotating the one created for it before); returns its name. */
  private storeSecret(
    rule: Pick<Automation, 'id' | 'name'>,
    then: AutomationActionInput,
    current: string | null,
    actor: string,
  ): string {
    return this.inline().resolve(pastedSecret(then)!, {
      kind: 'automation',
      id: rule.id,
      suggest: `AUTOMATION_${rule.name}_HMAC`,
      current,
      actor,
    });
  }

  executions(id: string): AutomationExecution[] {
    this.get(id);
    return this.deps.repos.automations.executions(id);
  }

  // ── evaluation ───────────────────────────────────────────────────────────────────────────────────────────────

  /** The durable outbox consumer (starts at the newest event: rules never replay history). */
  consumer(): OutboxConsumer {
    return { name: AUTOMATION_CONSUMER, from: 'now', handle: (_event, row) => this.onEvent(row) };
  }

  /** Runs every enabled rule the event matches. Never throws: a failing rule must not stall the others. */
  async onEvent(row: ActivityEvent): Promise<void> {
    if (automationCaused(row)) return;
    const ctx = contextOf(row);
    for (const rule of this.deps.repos.automations.list({ enabled: true })) {
      if (rule.project_id !== null && rule.project_id !== row.project_id) continue;
      if (!whenMatches(rule.when, ctx)) continue;
      try {
        await this.execute(rule, row, ctx);
      } catch {
        // execute() records its own failures; anything left (a DB error) must not block the outbox
      }
    }
  }

  private async execute(rule: Automation, row: ActivityEvent, ctx: AutomationContext): Promise<void> {
    const repo = this.deps.repos.automations;
    const projectId = rule.project_id ?? row.project_id ?? null;
    const since = new Date(this.now() - HOUR_MS).toISOString();
    const recent = repo.countSince(rule.id, since);
    if (recent >= rule.max_per_hour) {
      const previous = repo.executions(rule.id, 1)[0];
      const claimed = repo.claim({
        automation_id: rule.id,
        event_seq: row.seq,
        event_type: row.type,
        project_id: projectId,
        status: 'skipped',
        result: { reason: 'max_per_hour', limit: rule.max_per_hour },
        at: this.iso(),
      });
      // One inbox item when a rule starts hitting its limit, not one per skipped event.
      if (claimed && previous?.status !== 'skipped') {
        this.report(
          rule,
          projectId,
          `Automation ${rule.name} paused by its limit`,
          `It ran ${recent} times in the last hour (max_per_hour ${rule.max_per_hour}); further events are skipped ` +
            `until the hour has passed. Raise the limit or narrow the rule if this is expected.`,
        );
      }
      return;
    }
    const execution = repo.claim({
      automation_id: rule.id,
      event_seq: row.seq,
      event_type: row.type,
      project_id: projectId,
      at: this.iso(),
    });
    if (!execution) return; // already handled (redelivery)
    const event = { seq: row.seq, type: row.type, summary: row.summary };
    try {
      const result = await this.act(rule, rule.then, ctx, projectId, row, execution.id);
      // A script ends later (its job): the execution stays `running` with the job id until `scriptEnded`.
      if (rule.then.kind === 'script') {
        repo.setResult(execution.id, result);
        return;
      }
      this.succeeded(rule, execution.id, event, result, projectId);
    } catch (err) {
      this.failed(rule, execution.id, event, err instanceof Error ? err.message : String(err), projectId);
    }
  }

  /**
   * The end of a `script` action's job (task 356): finishes the execution, logs `automation.executed|failed` and
   * resolves or updates the rule's failure item. Ignored when the rule or the execution is gone or already ended.
   */
  scriptEnded(
    input: { automation_id: string; execution_id: string },
    jobId: string,
    outcome: { ok: true; result: Record<string, unknown> } | { ok: false; error: string },
  ): void {
    const repo = this.deps.repos.automations;
    const rule = repo.get(input.automation_id);
    const execution = repo.execution(input.execution_id);
    if (!rule || !execution || execution.status !== 'running') return;
    const event = { seq: execution.event_seq, type: execution.event_type, summary: null };
    if (outcome.ok) {
      this.succeeded(rule, execution.id, event, { job_id: jobId, ...outcome.result }, execution.project_id);
    } else {
      this.failed(rule, execution.id, event, outcome.error, execution.project_id, { job_id: jobId });
    }
  }

  /** Whether a script execution still waits for its job's end (task 356: a requeued attempt must not run again). */
  scriptPending(input: { execution_id: string }): boolean {
    return this.deps.repos.automations.execution(input.execution_id)?.status === 'running';
  }

  /** Script executions still `running`, with their job (for the restart recovery, task 356). */
  runningScripts(): { params: { automation_id: string; execution_id: string; project_id: string }; jobId: string }[] {
    const out: { params: { automation_id: string; execution_id: string; project_id: string }; jobId: string }[] = [];
    for (const rule of this.deps.repos.automations.list()) {
      if (rule.then.kind !== 'script') continue;
      for (const e of this.deps.repos.automations.executions(rule.id, 100)) {
        const jobId = e.result?.job_id;
        if (e.status !== 'running' || typeof jobId !== 'string' || !e.project_id) continue;
        out.push({ params: { automation_id: rule.id, execution_id: e.id, project_id: e.project_id }, jobId });
      }
    }
    return out;
  }

  private succeeded(
    rule: Automation,
    executionId: string,
    event: { seq: number; type: string },
    result: Record<string, unknown>,
    projectId: string | null,
  ): void {
    this.deps.repos.automations.finish(executionId, 'succeeded', { result, at: this.iso() });
    try {
      this.deps.actions.resolveFailure?.(`automation:${rule.id}`);
    } catch {
      // the failure item stays open; the next success tries again
    }
    this.publish(
      'automation.executed',
      rule,
      `automation:${rule.id}`,
      `automation ${rule.name}: ${describe(rule.then, result)}`,
      {
        execution_id: executionId,
        event_seq: event.seq,
        event_type: event.type,
        result: result as JsonObject,
      },
      projectId,
    );
  }

  private failed(
    rule: Automation,
    executionId: string,
    event: { seq: number; type: string; summary: string | null },
    message: string,
    projectId: string | null,
    result: Record<string, unknown> | null = null,
  ): void {
    this.deps.repos.automations.finish(executionId, 'failed', {
      result,
      error: message.slice(0, 2000),
      at: this.iso(),
    });
    this.publish(
      'automation.failed',
      rule,
      `automation:${rule.id}`,
      `automation ${rule.name} failed: ${message.split('\n')[0]}`,
      {
        execution_id: executionId,
        event_seq: event.seq,
        event_type: event.type,
        error: message.slice(0, 2000),
        ...(result ? { result: result as JsonObject } : {}),
      },
      projectId,
    );
    const on = event.summary ? `event ${event.seq}: ${event.summary}` : `event ${event.seq}`;
    this.reportFailure(rule, projectId, `On ${event.type} (${on}) the ${rule.then.kind} action failed:\n\n${message}`);
  }

  /**
   * Runs the action as `automation:<id>` (task 409): entity history and audit read the actor from the correlation
   * context, which otherwise still holds the caller of the triggering request (e.g. `owner`).
   */
  private act(
    rule: Automation,
    action: AutomationAction,
    ctx: AutomationContext,
    projectId: string | null,
    row: ActivityEvent,
    executionId: string,
  ): Promise<Record<string, unknown>> {
    return withCorrelation({ actor: `automation:${rule.id}` }, () =>
      this.perform(rule, action, ctx, projectId, row, executionId),
    );
  }

  private async perform(
    rule: Automation,
    action: AutomationAction,
    ctx: AutomationContext,
    projectId: string | null,
    row: ActivityEvent,
    executionId: string,
  ): Promise<Record<string, unknown>> {
    const actor = `automation:${rule.id}`;
    const fill = (s: string) => fillTemplate(s, ctx);
    const needProject = () => {
      if (!projectId) throw new Error(`${action.kind} needs a project: the rule is global and the event has none`);
      return projectId;
    };
    switch (action.kind) {
      case 'create_task': {
        const task = this.deps.actions.createTask(
          needProject(),
          {
            title: fill(action.title),
            ...(action.description !== undefined ? { description: fill(action.description) } : {}),
            ...(action.priority !== undefined ? { priority: action.priority } : {}),
          },
          actor,
        );
        return { task_id: task.id, task_key: task.key };
      }
      case 'inbox': {
        const item = this.deps.actions.createInbox(
          projectId,
          {
            title: fill(action.title),
            ...(action.context !== undefined ? { context: fill(action.context) } : {}),
            ...(action.urgency ? { urgency: action.urgency } : {}),
          },
          actor,
        );
        return { item_id: item.id };
      }
      case 'start_run': {
        const run = await this.deps.actions.startRun(needProject(), action.mode ? { mode: action.mode } : {}, actor);
        return { run_id: run.id };
      }
      case 'webhook':
        return this.webhook(rule, action, row, executionId);
      case 'deploy': {
        if (!this.deps.actions.deploy) throw new Error('deployments are not available on this master');
        return this.deps.actions.deploy(needProject(), action.environment, actor);
      }
      case 'script': {
        const project = needProject();
        if (!this.deps.actions.runScript) throw new Error('automation scripts are not available on this master');
        return this.deps.actions.runScript(
          project,
          {
            automation_id: rule.id,
            execution_id: executionId,
            // Verbatim: `{{…}}` placeholders are not filled into a shell command (event text such as a task title is
            // written by agents and would be shell injection).
            command: action.command,
            timeout_s: (action.timeout_minutes ?? SCRIPT_DEFAULT_TIMEOUT_MINUTES) * 60,
            memory_mb: action.memory_mb ?? SCRIPT_DEFAULT_MEMORY_MB,
          },
          actor,
        );
      }
    }
  }

  private async webhook(
    rule: Automation,
    action: Extract<AutomationAction, { kind: 'webhook' }>,
    row: ActivityEvent,
    executionId: string,
  ): Promise<Record<string, unknown>> {
    const body = JSON.stringify({
      automation: { id: rule.id, name: rule.name, project_id: rule.project_id },
      delivery: executionId,
      event: {
        seq: row.seq,
        ts: row.ts,
        type: row.type,
        project_id: row.project_id,
        actor: row.actor,
        summary: row.summary,
        run_id: row.run_id ?? null,
        task_id: row.task_id ?? null,
        data: row.data,
      },
      sent_at: new Date(this.now()).toISOString(),
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'VibeMachine-automation',
      'x-vibemachine-automation': rule.id,
      'x-vibemachine-delivery': executionId,
    };
    if (action.secret) {
      if (!this.deps.vault) throw new Error('the secrets vault is not available to sign the webhook');
      const key = this.deps.vault.reveal(action.secret);
      headers['x-vibemachine-signature'] = `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;
    }
    const res = await (this.deps.fetch ?? fetch)(action.url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout((action.timeout_seconds ?? DEFAULT_WEBHOOK_TIMEOUT_S) * 1000),
    });
    const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}${text ? `: ${text}` : ''}`);
    return { http_status: res.status };
  }

  private report(rule: Automation, projectId: string | null, title: string, context: string): void {
    try {
      this.deps.actions.createInbox(
        projectId,
        { title, context, urgency: 'normal', blocking: false },
        `automation:${rule.id}`,
      );
    } catch {
      // the execution row and the automation.failed event still carry the outcome
    }
  }

  /** One open failure item per rule (task 362); falls back to a new item when the action is not wired. */
  private reportFailure(rule: Automation, projectId: string | null, context: string): void {
    const actor = `automation:${rule.id}`;
    if (!this.deps.actions.reportFailure) {
      this.report(rule, projectId, `Automation ${rule.name} failed`, context);
      return;
    }
    try {
      this.deps.actions.reportFailure(projectId, { name: rule.name, context }, actor);
    } catch {
      // the execution row and the automation.failed event still carry the outcome
    }
  }

  private publish(
    type: string,
    rule: Automation,
    actor: string,
    summary: string,
    extra: JsonObject = {},
    projectId: string | null = rule.project_id,
  ): void {
    this.deps.events?.publish({
      type,
      project_id: projectId,
      actor,
      summary,
      data: { automation: { id: rule.id, name: rule.name, project_id: rule.project_id }, ...extra } as JsonObject,
    });
  }
}

function describe(action: AutomationAction, result: Record<string, unknown>): string {
  switch (action.kind) {
    case 'create_task':
      return `created task ${String(result.task_key ?? result.task_id)}`;
    case 'inbox':
      return 'opened an inbox item';
    case 'start_run':
      return `started run ${String(result.run_id)}`;
    case 'webhook':
      return `webhook HTTP ${String(result.http_status)}`;
    case 'deploy':
      return `deployment ${String(result.deployment_id)} (${String(result.status)})`;
    case 'script':
      return `script exited ${String(result.exit_code ?? 0)} (job ${String(result.job_id)})`;
  }
}
