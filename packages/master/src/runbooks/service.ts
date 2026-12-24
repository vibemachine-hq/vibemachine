/**
 * Runbooks (SPEC §17.34, task 456): repeatable procedures of a project. The owner or the project's controller saves one
 * (also from a chat: the agent runs `vibem runbook add`); running it opens a chat session whose first message is the
 * runbook prompt with its inputs filled in (`runbookMessage`). The runbook remembers its newest run; when that run
 * ends, its summary memory carries the tags `runbook` and `runbook:<name>` (RunSummaries.extraTags) and
 * `runbook.finished` is published. Scheduled runs with ask-first come with task 457. A runbook with a `device_online`
 * trigger (task VM-31) starts — or, with policy `ask`, asks to start — when a matching device comes online.
 */
import {
  runbookInputValues,
  runbookMessage,
  runbookTag,
  undeclaredPlaceholders,
  type Device,
  type InboxItem,
  type InboxOption,
  type Project,
  type Run,
  type Runbook,
  type RunbookCreate,
  type RunbookPatch,
  type RunbookRunRequest,
  type RunbookTrigger,
  serviceAmounts,
  type ServiceReservation,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';

export interface RunbookServiceDeps {
  repos: Pick<Repositories, 'runbooks' | 'projects' | 'runs'> &
    Partial<Pick<Repositories, 'devices' | 'nodes' | 'inbox'>>;
  /** Opens the chat session of a run (RunService.startChat). */
  startChat?: (
    project: Project,
    body: { text: string; node?: string },
    actor: string,
    /** The runbook's test services (task VM-860): placement reserves them on top of the chat. */
    opts?: { services?: { reservation: ServiceReservation; source: string } },
  ) => Promise<Run>;
  /** Opens a triggered runbook's ask-first question (non-blocking; task VM-31). */
  ask?: (
    projectId: string,
    input: { title: string; context: string; options: InboxOption[] },
    actor: string,
  ) => { id: string };
  /** Adds a line to an open question's thread. */
  note?: (itemId: string, text: string, actor: string) => void;
  events?: EventBus;
  now?: () => number;
}

/** Options of a triggered runbook's ask-first question (task VM-31): no snooze — the next online episode asks again. */
export const RUNBOOK_TRIGGER_OPTIONS: InboxOption[] = [
  { key: 'run', label: 'Run now' },
  { key: 'skip', label: 'Skip this time' },
];

/** Actor and inbox `created_by` of a runbook's own trigger (task VM-31). */
export const runbookActor = (id: string) => `runbook:${id}`;

/**
 * Whether a device is the one a `device_online` trigger names (task VM-31): its label, discovered name,
 * `vendor:product` or `vendor:product:serial`, case-insensitive.
 */
export function triggerMatches(trigger: RunbookTrigger, d: Pick<Device, 'label' | 'name' | 'match'>): boolean {
  const want = trigger.device.trim().toLowerCase();
  if (!want) return false;
  const { vendor, product, serial } = d.match;
  const names = [d.label, d.name];
  if (vendor && product) {
    names.push(`${vendor}:${product}`);
    if (serial) names.push(`${vendor}:${product}:${serial}`);
  }
  return names.some((n) => !!n && n.trim().toLowerCase() === want);
}

export class RunbookService {
  private readonly now: () => number;
  /** `<runbook id>:<device id>` fired in the device's current online episode; cleared when it goes offline. */
  private readonly fired = new Set<string>();

  constructor(private readonly deps: RunbookServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private get repos() {
    return this.deps.repos;
  }

  private project(ref: string): Project {
    const p = this.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound(`project ${ref} not found`);
    return p;
  }

  list(projectRef: string): Runbook[] {
    return this.repos.runbooks.list(this.project(projectRef).id);
  }

  get(id: string): Runbook {
    const rb = this.repos.runbooks.get(id);
    if (!rb) throw HttpError.notFound('runbook not found');
    return rb;
  }

  create(projectRef: string, body: RunbookCreate, actor: string): Runbook {
    const project = this.project(projectRef);
    if (this.repos.runbooks.getByName(project.id, body.name)) {
      throw HttpError.conflict(`the project already has a runbook named ${body.name}`, { reason: 'exists' });
    }
    checkPlaceholders(body.prompt, body.inputs ?? []);
    checkTriggerInputs(body.trigger ?? null, body.inputs ?? []);
    const rb = this.repos.runbooks.create({
      project_id: project.id,
      name: body.name,
      prompt: body.prompt,
      ...(body.inputs ? { inputs: body.inputs } : {}),
      requires: requiresOf(body.requires, undefined),
      ...(body.expected_result !== undefined ? { expected_result: body.expected_result } : {}),
      ...(body.policy ? { policy: body.policy } : {}),
      ...(body.trigger ? { trigger: body.trigger } : {}),
      created_by: actor,
    });
    this.publish('runbook.created', rb, actor, `runbook ${rb.name} saved`);
    return rb;
  }

  patch(id: string, body: RunbookPatch, ifMatch: number[] | undefined, actor: string): Runbook {
    const current = this.get(id);
    checkVersion(current, ifMatch);
    if (body.name !== undefined && body.name !== current.name) {
      const other = this.repos.runbooks.getByName(current.project_id, body.name);
      if (other) throw HttpError.conflict(`the project already has a runbook named ${body.name}`, { reason: 'exists' });
    }
    if (body.prompt !== undefined || body.inputs !== undefined) {
      checkPlaceholders(body.prompt ?? current.prompt, body.inputs ?? current.inputs);
    }
    if (body.trigger !== undefined || body.inputs !== undefined) {
      checkTriggerInputs(body.trigger !== undefined ? body.trigger : current.trigger, body.inputs ?? current.inputs);
    }
    const updated =
      this.repos.runbooks.update(id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
        ...(body.inputs !== undefined ? { inputs: body.inputs } : {}),
        ...(body.requires !== undefined ? { requires: requiresOf(body.requires, current.requires) } : {}),
        ...(body.expected_result !== undefined ? { expected_result: body.expected_result } : {}),
        ...(body.policy !== undefined ? { policy: body.policy } : {}),
        ...(body.trigger !== undefined ? { trigger: body.trigger } : {}),
      }) ?? current;
    this.publish('runbook.updated', updated, actor, `runbook ${updated.name} changed`);
    if (updated.name !== current.name) {
      // Old names resolve through this event for a while (task VM-103, DECISIONS 2026-11-29); schedules use the id.
      this.publish('runbook.renamed', updated, actor, `runbook renamed ${current.name} → ${updated.name}`, {
        runbook_id: updated.id,
        from: current.name,
        name: updated.name,
      });
    }
    return updated;
  }

  delete(id: string, actor: string, ifMatch?: number[]): { ok: true } {
    const rb = checkVersion(this.get(id), ifMatch);
    this.repos.runbooks.delete(id);
    this.publish('runbook.deleted', rb, actor, `runbook ${rb.name} removed`);
    return { ok: true };
  }

  /** Runs it now: a chat session with the runbook prompt (400 for missing or unknown inputs). */
  async run(id: string, body: RunbookRunRequest, actor: string, why?: string): Promise<Run> {
    const rb = this.get(id);
    if (!this.deps.startChat) throw new HttpError(503, 'unavailable', 'runs are not available on this master');
    const project = this.repos.projects.get(rb.project_id);
    if (!project) throw HttpError.notFound('the project no longer exists');
    let text: string;
    try {
      text = runbookMessage(rb, body.inputs ?? {});
    } catch (err) {
      throw new HttpError(400, 'validation_failed', (err as Error).message, [
        { path: 'body.inputs', message: (err as Error).message },
      ]);
    }
    if (why) text = `${why}\n\n${text}`;
    const reservation = rb.requires.resources;
    const run = await this.deps.startChat(
      project,
      { text, ...(body.node ? { node: body.node } : {}) },
      actor,
      serviceAmounts(reservation) ? { services: { reservation: reservation!, source: `runbook ${rb.name}` } } : {},
    );
    const updated = this.repos.runbooks.record(rb.id, { last_run_id: run.id, last_run_at: null }) ?? rb;
    this.publish('runbook.started', updated, actor, `runbook ${rb.name} started (chat ${run.id.slice(-6)})`, {
      run_id: run.id,
    });
    return run;
  }

  /** Summary tags of a runbook's run (RunSummaries.extraTags). */
  tagsFor(run: Pick<Run, 'id'>): string[] {
    const rb = this.repos.runbooks.byRun(run.id);
    return rb ? ['runbook', runbookTagOf(rb)] : [];
  }

  /** `run.ended` of a runbook's newest run: records the end and publishes `runbook.finished`. */
  onRunEnded(run: Pick<Run, 'id' | 'status' | 'reason'>): void {
    const rb = this.repos.runbooks.byRun(run.id);
    if (!rb) return;
    const updated = this.repos.runbooks.record(rb.id, { last_run_at: new Date(this.now()).toISOString() }) ?? rb;
    this.publish(
      'runbook.finished',
      updated,
      'system',
      `runbook ${rb.name}: ${run.status}${run.reason ? ` (${run.reason})` : ''}`,
      { run_id: run.id, status: run.status },
    );
  }

  /**
   * `device.connected` (task VM-31): every runbook whose `device_online` trigger names the device and whose project
   * may use it (`all_projects` or listed) fires once for this online episode — policy `auto` starts it, `ask` opens a
   * non-blocking question Run now / Skip (or notes the new episode in a question still open). Never throws.
   */
  async onDeviceConnected(deviceId: string): Promise<void> {
    const d = this.repos.devices?.get(deviceId);
    if (!d?.connected) return;
    const node = this.repos.nodes?.get(d.node_id);
    for (const rb of this.repos.runbooks.withTrigger()) {
      if (!rb.trigger || rb.trigger.kind !== 'device_online' || !triggerMatches(rb.trigger, d)) continue;
      if (!d.all_projects && !d.allowed_projects.includes(rb.project_id)) continue;
      const key = `${rb.id}:${d.id}`;
      if (this.fired.has(key)) continue;
      this.fired.add(key);
      await this.fire(rb, d, node?.name ?? d.node_id);
    }
  }

  /** `device.disconnected`: the device's online episode ended, its next `device.connected` fires again. */
  onDeviceDisconnected(deviceId: string): void {
    for (const key of this.fired) if (key.endsWith(`:${deviceId}`)) this.fired.delete(key);
  }

  private async fire(rb: Runbook, d: Device, nodeName: string): Promise<void> {
    const actor = runbookActor(rb.id);
    const device = d.label || d.name;
    const why = `The device "${device}" came online on ${nodeName}.`;
    const data = { device: { id: d.id, name: device, node: nodeName }, trigger: rb.trigger };
    try {
      // The inputs may have changed since the trigger was saved: fail visibly instead of asking a question whose Run
      // cannot start (like scheduled runbooks, task 460).
      runbookInputValues(rb, {});
      if (rb.policy === 'auto') {
        const run = await this.run(rb.id, {}, actor, why);
        this.publish('runbook.triggered', rb, actor, `runbook ${rb.name}: ${why} — started`, {
          ...data,
          outcome: 'started',
          run_id: run.id,
        });
        return;
      }
      if (!this.deps.ask) throw new Error('the inbox is not available on this master');
      const open = this.openAsk(rb);
      if (open) {
        this.deps.note?.(open.id, `${why} (${new Date(this.now()).toISOString()})`, actor);
        this.publish('runbook.triggered', rb, actor, `runbook ${rb.name}: ${why} — still asking`, {
          ...data,
          outcome: 'asked_again',
          item_id: open.id,
        });
        return;
      }
      const item = this.deps.ask(
        rb.project_id,
        {
          title: `Run runbook ${rb.name} now?`,
          context: [
            `${why} The runbook **${rb.name}** runs when it does (trigger \`device_online ${rb.trigger!.device}\`).`,
            ...(rb.expected_result ? ['', `Expected result: ${rb.expected_result}`] : []),
            '',
            'Run now starts it as a chat; Skip waits until the device comes online again. ' +
              'Set the runbook to `auto` to run it without asking.',
          ].join('\n'),
          options: RUNBOOK_TRIGGER_OPTIONS,
        },
        actor,
      );
      this.publish('runbook.triggered', rb, actor, `runbook ${rb.name}: ${why} — asked`, {
        ...data,
        outcome: 'asked',
        item_id: item.id,
      });
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
      this.publish('runbook.triggered', rb, actor, `runbook ${rb.name}: ${why} — failed: ${message.split('\n')[0]}`, {
        ...data,
        outcome: 'failed',
        error: message,
      });
    }
  }

  /** The open ask-first question of a runbook's trigger, if any. */
  private openAsk(rb: Runbook): InboxItem | undefined {
    return this.repos.inbox
      ?.list({ project_id: rb.project_id, status: 'open' })
      .find((i) => i.created_by === runbookActor(rb.id));
  }

  /**
   * The answer to a triggered runbook's question (task VM-31): Run starts it, Skip records the skip
   * (`runbook.skipped`). A Run that cannot start notes why in the question's thread. Never throws.
   */
  async onInboxAnswered(item: Pick<InboxItem, 'id' | 'created_by' | 'answer'>): Promise<void> {
    const m = /^runbook:([0-9A-Z]{26})$/.exec(item.created_by);
    if (!m) return;
    const rb = this.repos.runbooks.get(m[1]!);
    if (!rb) return;
    const by = item.answer?.by ?? 'owner';
    if (item.answer?.option !== 'run') {
      this.publish('runbook.skipped', rb, by, `runbook ${rb.name}: skipped by ${by}`, { item_id: item.id });
      return;
    }
    try {
      // The owner's or a controller's Run now starts it by hand (a paused project too, VM-2298); a default answer is
      // the trigger's own start.
      const manual = by === 'owner' || by.startsWith('controller:');
      await this.run(
        rb.id,
        {},
        manual ? by : runbookActor(rb.id),
        `The owner answered Run now to the question after a device came online.`,
      );
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 300);
      try {
        this.deps.note?.(item.id, `Runbook start failed: ${message}`, 'system');
      } catch {
        // the failure is in the event either way
      }
      this.publish('runbook.triggered', rb, by, `runbook ${rb.name}: start failed: ${message}`, {
        outcome: 'failed',
        item_id: item.id,
        error: message,
      });
    }
  }

  private publish(type: string, rb: Runbook, actor: string, summary: string, extra: Record<string, unknown> = {}) {
    this.deps.events?.publish({
      type,
      actor,
      project_id: rb.project_id,
      summary,
      data: { runbook: { id: rb.id, name: rb.name }, ...extra } as never,
    });
  }
}

/** 400 for a `{{name}}` placeholder that is no declared input: it would reach the agent literally (task 460). */
function checkPlaceholders(prompt: string, inputs: readonly { name: string }[]): void {
  const extra = undeclaredPlaceholders(prompt, inputs);
  if (!extra.length) return;
  const message = `the steps use ${extra.map((n) => `{{${n}}}`).join(', ')} but the runbook has no such input`;
  throw new HttpError(400, 'validation_failed', message, [
    { path: 'body.inputs', message: `declare ${extra.join(', ')} as input${extra.length > 1 ? 's' : ''}` },
  ]);
}

/** 400 for a trigger on a runbook with an input without default: nobody is there to give its value (task VM-31). */
function checkTriggerInputs(
  trigger: RunbookTrigger | null,
  inputs: readonly { name: string; default?: string }[],
): void {
  if (!trigger) return;
  const missing = inputs.filter((i) => i.default === undefined).map((i) => i.name);
  if (!missing.length) return;
  const message = `a runbook started by a trigger needs a default for every input (${missing.join(', ')})`;
  throw new HttpError(400, 'validation_failed', message, [{ path: 'body.trigger', message }]);
}

const runbookTagOf = (rb: Pick<Runbook, 'name'>) => runbookTag(rb.name);

/**
 * The stored `requires` of a create or patch: a key the patch leaves out keeps its `current` value (none on create);
 * `resources` (task VM-860) is dropped by null or by a reservation of nothing.
 */
function requiresOf(body: RunbookCreate['requires'], current: Runbook['requires'] | undefined): Runbook['requires'] {
  const resources = body?.resources === undefined ? current?.resources : body.resources;
  return {
    tools: body?.tools ?? current?.tools ?? [],
    devices: body?.devices ?? current?.devices ?? [],
    ...(resources && serviceAmounts(resources) ? { resources } : {}),
  };
}
