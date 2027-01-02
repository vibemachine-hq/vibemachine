/**
 * Requests from runs as cards of the controller's chat (task VM-3159, SPEC §10 "Requests from runs"): a run's request,
 * an owner check the controller does, a failure to diagnose, a design to review, a run paused at a guard, a fired
 * follow-up. The stored event is its own queue:
 *
 * - One event is one turn of the controller. It goes in alone, only while no turn runs and none of the owner's messages
 *   wait, so it neither interrupts nor joins the owner's conversation. Order: the owner's messages in a thread, urgent
 *   events, then the oldest.
 * - The turn's last text is the controller's reply, kept in the event's thread. What the turn did to the inbox item or
 *   the diagnosis decides the state; an item left open goes to the owner (`needs_you`), which is the only state that
 *   pushes.
 * - A turn that fails on a usage limit, or whose session ends, gives the event back to the queue.
 */
import type {
  ControllerEvent,
  ControllerEventSay,
  ControllerEventUpdate,
  Diagnosis,
  InboxItem,
  JsonObject,
  Project,
  Run,
} from '@vibem/shared';
import { TERMINAL_RUN_STATUSES, type Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import {
  controllerEventView,
  type ControllerEventInput,
  type ControllerEventPatch,
  type ControllerEventRow,
} from '../db/repositories/controller-events.js';
import type { StoredEventMessage } from '../db/schema.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import { answerSummary } from '../inbox/service.js';
import { longWait, queuedNote, type ControllerDelivery, type ControllerLimit } from './controller-queue.js';

/** `dedup_key` prefix of the inbox item that asks the owner about an event without an item of its own. */
export const EVENT_ITEM_PREFIX = 'controller-event:';
/** An event whose turns failed this often goes to the owner. */
const MAX_FAILURES = 3;
const SWEEP_MS = 30_000;
const RETRY_MS = 30_000;
/** With a known limit it is looked at this often: another account may become free before the reset. */
const LIMIT_RETRY_MS = 5 * 60_000;
const REPLY_MAX = 8_000;

/** The controller takes the event later: it stays queued. */
export function eventWaits(why: string, limit: ControllerLimit | null = null): HttpError {
  return HttpError.conflict(`the controller takes it later: ${why}`, { reason: 'event_waits', limit });
}

function waitsOf(err: unknown): { limit: ControllerLimit | null } | null {
  const d = err instanceof HttpError ? (err.details as { reason?: string; limit?: ControllerLimit | null }) : null;
  return d?.reason === 'event_waits' ? { limit: d.limit ?? null } : null;
}

/** The event a message carries, from the extra data of its `run.input` event; null = an ordinary message. */
export function controllerEventOf(meta: Record<string, unknown> | undefined): string | null {
  const id = meta?.['controller_event_id'];
  return typeof id === 'string' ? id : null;
}

/** The owner's messages a turn was started with: they wait again, or are dealt with. */
const unread = (thread: readonly StoredEventMessage[]): StoredEventMessage[] =>
  thread.map(({ in_turn, ...m }) => (in_turn ? { ...m, waiting: true } : m));
const read = (thread: readonly StoredEventMessage[]): StoredEventMessage[] => thread.map(({ in_turn: _i, ...m }) => m);

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface ControllerEventsDeps {
  repos: Pick<Repositories, 'controllerEvents' | 'projects' | 'inbox' | 'runs' | 'diagnoses'>;
  events?: EventBus | undefined;
  /** The event's message into the controller's main chat, alone (`RunService.sendEvent`); `event_waits` = not now. */
  send: (project: Project, text: string, meta: JsonObject) => Promise<Run>;
  /** The controller's current session of the main chat, or null. */
  current: (project: Project) => Run | null;
  /** The newest session of the main chat, ended or not. */
  last: (project: Project) => Run | null;
  /** Gives an item the controller was handling to the owner (`InboxService.handBack`: shown and pushed). */
  handBack: (item: InboxItem, why: string) => void;
  /** Creates the item that asks the owner. */
  askOwner: (event: ControllerEventRow, note: string, actor: string) => InboxItem;
  closeItem: (item: InboxItem, actor: string) => void;
  noteItem: (item: InboxItem, text: string) => void;
  now?: (() => number) | undefined;
  log?: ((msg: string, data: Record<string, unknown>) => void) | undefined;
}

export class ControllerEvents {
  /** The event a session works on in its running turn, with the last text of that turn. */
  private readonly turns = new Map<string, { id: string; reply: string }>();
  private readonly pumping = new Map<string, Promise<unknown>>();
  private readonly notBefore = new Map<string, number>();
  /** Items told about the usage limit already. */
  private readonly limitNoted = new Set<string>();
  /** Lost sessions whose fresh one is being started with the event. */
  private readonly moving = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private off: (() => void) | undefined;
  private stopped = false;

  constructor(private readonly deps: ControllerEventsDeps) {
    for (const r of this.store.listInTurn()) this.turns.set(r.turn_run!, { id: r.id, reply: '' });
  }

  private get store() {
    return this.deps.repos.controllerEvents;
  }
  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  start(): void {
    this.off ??= this.deps.events?.subscribe((e) => {
      const row = (e.type === 'activity' ? e.data : e) as { type?: string; data?: unknown };
      try {
        this.onBusEvent(row.type ?? '', row.data);
      } catch (err) {
        this.deps.log?.('a controller event could not follow its item', { error: messageOf(err) });
      }
    });
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref?.();
    void this.sweep();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.off?.();
    this.off = undefined;
  }

  private publish(row: ControllerEventRow, summary: string, actor = 'system'): void {
    const run = row.turn_run ?? row.run_ids.at(-1);
    this.deps.events?.publish({
      type: 'run.controller_event',
      actor,
      project_id: row.project_id,
      ...(run ? { run_id: run } : {}),
      summary: `${row.title}: ${summary}`.slice(0, 300),
      data: { id: row.id, kind: row.kind, state: row.state } as unknown as JsonObject,
    });
  }

  private set(row: ControllerEventRow, patch: ControllerEventPatch): ControllerEventRow {
    return this.store.update(row.id, patch) ?? row;
  }

  private said(row: ControllerEventRow, by: string, text: string, waiting = false): StoredEventMessage[] {
    const current = this.store.get(row.id) ?? row;
    return [
      ...current.thread,
      { by, text: text.trim().slice(0, 20_000), at: this.iso(), ...(waiting ? { waiting } : {}) },
    ];
  }

  // ── events coming in ──────────────────────────────────────────────────────

  /**
   * A new event for a project's controller. Resolves once it is delivered or waits (`queued`: for the usage limit).
   * When the controller cannot take it at all, `keep` tries again later; without it the event is the owner's and the
   * refusal is thrown, so the sender tells the owner in its own way.
   */
  async open(
    project: Project,
    input: Omit<ControllerEventInput, 'project_id'>,
    keep = false,
  ): Promise<ControllerDelivery> {
    const row = this.store.create({ ...input, title: input.title.slice(0, 200), project_id: project.id });
    this.publish(row, `${row.source} to the controller`);
    const failed = await this.pump(project.id, row.id);
    const now = this.store.get(row.id) ?? row;
    if (failed && !waitsOf(failed) && !keep && now.queued) {
      const note = `The controller could not take it: ${messageOf(failed)}`.slice(0, 1000);
      const at = this.iso();
      this.publish(
        this.set(now, { queued: false, state: 'needs_you', note, settled_at: at, needs_owner_at: at }),
        note,
      );
      throw failed;
    }
    const limit = failed ? waitsOf(failed)?.limit : null;
    const run = this.deps.current(project);
    if (!limit || !now.queued) return { run, queued: null };
    return {
      run,
      queued: { ...limit, note: queuedNote(limit, this.now()), count: this.store.listQueued(project.id).length },
    };
  }

  // ── delivery ──────────────────────────────────────────────────────────────

  /** Sends the next event of a project if its controller is free. Returns why `want` could not go, if it was tried. */
  private pump(projectId: string, want?: string): Promise<unknown> {
    const before = this.pumping.get(projectId) ?? Promise.resolve();
    const next = before.then(() => (this.stopped ? null : this.pumpNow(projectId, want))).catch((err: unknown) => err);
    this.pumping.set(projectId, next);
    void next.then(() => {
      if (this.pumping.get(projectId) === next) this.pumping.delete(projectId);
    });
    return next;
  }

  private async pumpNow(projectId: string, want?: string): Promise<unknown> {
    const project = this.deps.repos.projects.get(projectId) as Project | undefined;
    if (!project || project.status === 'deleted') return null;
    const current = this.deps.current(project);
    if (current && this.turns.has(current.id)) return null;
    const asked = (r: ControllerEventRow) => r.thread.some((m) => m.waiting);
    const queue = this.store
      .listQueued(projectId)
      .filter((r) => (this.notBefore.get(r.id) ?? 0) <= this.now())
      .sort((a, b) => Number(asked(b)) - Number(asked(a)) || Number(b.urgent) - Number(a.urgent));
    const row = queue[0];
    if (!row) return null;
    try {
      const run = await this.deps.send(project, this.message(row), { controller_event_id: row.id });
      if (TERMINAL_RUN_STATUSES.has(run.status)) throw HttpError.conflict(run.reason ?? `session ${run.id} ended`);
      // Taken (`took`) unless the session did not wake: then it waits a while.
      if (this.store.get(row.id)?.queued) this.notBefore.set(row.id, this.now() + RETRY_MS);
      return null;
    } catch (err) {
      const waits = waitsOf(err);
      if (waits?.limit) this.onLimit(row, waits.limit);
      else if (!waits) {
        this.notBefore.set(row.id, this.now() + RETRY_MS);
        this.deps.log?.('a controller event was not delivered', { event_id: row.id, error: messageOf(err) });
      }
      // The one asked about waits for the same reason as the one in front of it, but was not refused itself.
      return want === undefined || row.id === want || waits ? err : null;
    }
  }

  /** The controller is at its usage limit: every waiting event of the project is looked at again later. */
  private onLimit(row: ControllerEventRow, limit: ControllerLimit): void {
    const now = this.now();
    const reset = limit.until ? Date.parse(limit.until) + 1000 : Infinity;
    for (const r of this.store.listQueued(row.project_id)) {
      this.notBefore.set(r.id, Math.max(now + 1000, Math.min(reset, now + LIMIT_RETRY_MS)));
      const item = r.inbox_item_id ? this.deps.repos.inbox.get(r.inbox_item_id) : undefined;
      if (item?.status !== 'open') continue;
      if (!this.limitNoted.has(item.id)) {
        this.limitNoted.add(item.id);
        this.deps.noteItem(item, queuedNote(limit, now, r.failures > 0));
      }
      if (item.handled_by && longWait(limit, Date.parse(r.created_at), now)) {
        this.deps.handBack(
          item,
          `The controller's usage limit lasts ${limit.until ? `until ${limit.until}` : 'with no known reset'} — longer ` +
            'than 2 h. Owner: please decide this yourself, or let it wait; it still goes to the controller after the reset.',
        );
      }
    }
  }

  /** What the controller gets: the event until a turn on it ended, then what the owner wrote in its thread. */
  private message(row: ControllerEventRow): string {
    const owner = row.thread.filter((m) => m.waiting);
    const close =
      `Your reply goes into this card's thread, folded; the owner does not read it: one or two lines, no report. If the ` +
      `owner has to decide or do something: \`vibem controller event needs-you ${row.id} -m "<what to decide, your ` +
      'recommendation>"`. If it finishes something the owner asked for: `vibem controller event done ' +
      `${row.id} --tell-owner -m "<one line>"\`. It goes on after this turn (a job, a merge): \`vibem controller event ` +
      `working ${row.id} -m "<what you wait for>"\`.`;
    const again =
      row.failures > 0 ? '(You may have seen this in a turn that failed; parts may be done already.)\n' : '';
    if (row.state === 'new' || !row.started_at || owner.length === 0) {
      const added = owner.map((m) => `\n\nThe owner adds: ${m.text}`).join('');
      return `[Request from a run · card ${row.id}] ${row.title}\n${again}\n${row.text}${added}\n\n${close}`;
    }
    return [
      `[Request from a run · card ${row.id}] The owner wrote in the thread of "${row.title}" (${row.source}; ` +
        `${row.state === 'needs_you' ? 'it waits for the owner' : row.state}):`,
      ...(again ? [again.trim()] : []),
      '',
      ...owner.map((m) => m.text),
      '',
      ...(row.note ? [`The card says: ${row.note}`] : []),
      `Read the card with \`vibem controller event show ${row.id}\` if you need more. ${
        row.inbox_item_id ? `Its inbox item is ${row.inbox_item_id}. ` : ''
      }Answer the owner here: this reply is shown to them in the card's thread, in their language.`,
    ].join('\n');
  }

  /** A session got the event's message: its running turn is the event's. */
  took(id: string, runId: string): void {
    const row = this.store.get(id);
    if (!row?.queued) return;
    this.notBefore.delete(id);
    if (row.inbox_item_id) this.limitNoted.delete(row.inbox_item_id);
    this.turns.set(runId, { id, reply: '' });
    const updated = this.set(row, {
      queued: false,
      turn_run: runId,
      state: 'in_work',
      back_to: row.state === 'new' ? null : row.state,
      started_at: row.started_at ?? this.iso(),
      run_ids: [...row.run_ids.filter((r) => r !== runId), runId],
      thread: read(row.thread).map(({ waiting, ...m }) => (waiting ? { ...m, in_turn: true } : m)),
    });
    this.publish(updated, 'in work');
  }

  /** The message never reached the session, or its turn failed: the event waits again. */
  private requeue(row: ControllerEventRow, failed: boolean): void {
    const settled = row.turn_run !== null && row.state !== 'in_work';
    // Settled in that turn already: only the rest of the reply is lost. A turn that never began leaves the owner's
    // message unread, also on a card closed meanwhile (VM-3171).
    if (settled && (failed || !row.thread.some((m) => m.in_turn))) {
      this.settle(row.turn_run!, true);
      return;
    }
    if (row.turn_run) this.turns.delete(row.turn_run);
    const failures = row.failures + (failed ? 1 : 0);
    const back = this.set(row, {
      turn_run: null,
      queued: true,
      state: settled ? row.state : (row.back_to ?? 'new'),
      failures,
      thread: unread(row.thread),
    });
    if (failures >= MAX_FAILURES) {
      const thread = back.thread.map(({ waiting: _w, ...m }) => m);
      this.needOwner(this.set(back, { queued: false, thread }), 'The controller failed on it several times.', 'system');
      return;
    }
    this.notBefore.set(row.id, this.now() + (failed && failures > 1 ? RETRY_MS * 2 ** failures : 0));
    this.publish(back, 'waits again');
    this.later(row.project_id);
  }

  /** The session did not wake with the event's message: it waits again, unless it was closed meanwhile (VM-3170). */
  missed(id: string): void {
    const row = this.store.get(id);
    if (!row) return;
    const closed = row.state === 'done' || row.state === 'declined';
    if (closed && !row.queued && !row.turn_run) return;
    // Queued in its turn: the owner wrote again after the message that did not arrive.
    if (!row.queued || row.turn_run) this.requeue(row, false);
    this.notBefore.set(id, this.now() + LIMIT_RETRY_MS);
  }

  /** The session did not wake: the event its turn was to be about, known here also after a master restart (VM-3173). */
  notWoken(runId: string): void {
    const turn = this.turns.get(runId);
    if (turn) this.missed(turn.id);
  }

  private later(projectId: string): void {
    setTimeout(() => void this.pump(projectId), 0).unref?.();
  }

  // ── what RunService sees ──────────────────────────────────────────────────

  onEvents(runId: string, events: readonly { kind: string; [key: string]: unknown }[]): void {
    let free = false;
    for (const ev of events) {
      const turn = this.turns.get(runId);
      if (ev.kind === 'text' && turn && typeof ev.text === 'string' && ev.text.trim()) turn.reply = ev.text;
      else if (ev.kind === 'limit' && turn) {
        const row = this.store.get(turn.id);
        if (row) this.requeue(row, true);
      } else if (ev.kind === 'result') {
        free = true;
        if (turn) this.settle(runId, ev.ok !== false);
      }
    }
    if (free) this.freed(runId);
  }

  /** The session sleeps: its turn is over, and it may take the next event. */
  idled(runId: string): void {
    if (this.turns.has(runId)) this.settle(runId, true);
    this.freed(runId);
  }

  private freed(runId: string): void {
    const run = this.deps.repos.runs.get(runId) as Run | undefined;
    if (run?.mode === 'controller' && this.store.listQueued(run.project_id).length) this.later(run.project_id);
  }

  /** The session ended in the event's turn: the next one gets it. */
  over(runId: string): void {
    if (this.moving.has(runId)) return;
    const turn = this.turns.get(runId);
    const row = turn && this.store.get(turn.id);
    if (row) this.requeue(row, true);
  }

  /** A lost session continues in a fresh one, with the event as its opening message when `to` names it. */
  startMove(runId: string): void {
    this.moving.add(runId);
  }

  moved(from: string, to: string | null): void {
    if (!this.moving.delete(from)) return;
    const turn = this.turns.get(from);
    const row = turn && this.store.get(turn.id);
    if (!row) return;
    this.requeue(row, false);
    if (to) this.took(row.id, to);
  }

  /** The turn of an event ended: its reply goes into the thread, and an event nobody settled gets its state. */
  private settle(runId: string, ok: boolean): void {
    const turn = this.turns.get(runId);
    this.turns.delete(runId);
    const row = turn && this.store.get(turn.id);
    if (!turn || !row) return;
    const run = this.deps.repos.runs.get(runId) as Run | undefined;
    const reply = turn.reply.trim().slice(0, REPLY_MAX);
    const thread = read(reply ? this.said(row, this.controllerActor(row, run), reply) : row.thread);
    let updated = this.set(row, { turn_run: null, thread, failures: 0 });
    if (updated.state === 'in_work') {
      const item = row.inbox_item_id ? this.deps.repos.inbox.get(row.inbox_item_id) : undefined;
      if (row.back_to) {
        updated = this.set(updated, { state: row.back_to, back_to: row.back_to === 'in_work' ? 'in_work' : null });
      } else if (item?.status === 'open' && row.kind !== 'owner_check') {
        // Left open for the owner (the request's own rule); the controller says why in the item's thread or its reply.
        const why = [...item.thread].reverse().find((m) => m.by.startsWith('controller:'))?.text;
        this.needOwner(updated, why ?? (reply || 'The controller left it to you.'), 'system');
        return;
      } else if (item?.status !== 'open') {
        const note = row.note ?? (ok ? firstLines(reply) : 'The turn ended before it was finished.');
        updated = this.set(updated, { state: 'done', note, settled_at: this.iso() });
      }
    }
    this.publish(updated, updated.state.replace('_', ' '));
  }

  private controllerActor(row: ControllerEventRow, run: Run | undefined): string {
    const project = this.deps.repos.projects.get(run?.project_id ?? row.project_id) as Project | undefined;
    return project?.internal ? 'controller:global' : `controller:${row.project_id}`;
  }

  // ── states ────────────────────────────────────────────────────────────────

  /** The owner has to decide or do something: shown in the conversation, asked in the inbox (which pushes). */
  private needOwner(row: ControllerEventRow, note: string, actor: string): ControllerEventRow {
    const at = this.iso();
    const text = note.trim().slice(0, 4000);
    let updated = this.set(row, {
      state: 'needs_you',
      note: text,
      settled_at: at,
      needs_owner_at: at,
      back_to: null,
      tell_owner: false,
    });
    const item = row.inbox_item_id ? this.deps.repos.inbox.get(row.inbox_item_id) : undefined;
    if (item?.status === 'open') {
      if (item.handled_by) this.deps.handBack(item, text);
      else this.deps.noteItem(item, text);
    } else updated = this.set(updated, { inbox_item_id: this.deps.askOwner(updated, text, actor).id });
    this.publish(updated, 'needs you', actor);
    return updated;
  }

  /** What happened to its inbox item or diagnosis settles it. */
  private onBusEvent(type: string, data: unknown): void {
    if (type === 'diagnosis.done') {
      const d = (data as { diagnosis?: { id?: string } } | undefined)?.diagnosis;
      const row = d?.id ? this.store.byDiagnosis(d.id) : undefined;
      if (!row || row.state === 'needs_you') return;
      const note = this.deps.repos.diagnoses.get(d!.id!)?.note ?? null;
      this.finish(row, 'done', note);
      return;
    }
    if (type !== 'inbox.answered' && type !== 'inbox.resolved' && type !== 'inbox.created') return;
    const id = (data as { id?: string } | undefined)?.id;
    const row = id ? this.store.byItem(id) : undefined;
    const item = row && this.deps.repos.inbox.get(id!);
    if (!row || !item) return;
    if (item.status === 'open') {
      // Handed back to the owner (it says it needs the owner, or nobody answered in time).
      if (item.handled_by || (row.state !== 'new' && row.state !== 'in_work')) return;
      const at = this.iso();
      const note = item.thread.at(-1)?.text ?? 'The controller left it to you.';
      const updated = this.set(row, { state: 'needs_you', note, settled_at: at, needs_owner_at: at, back_to: null });
      this.publish(updated, 'needs you');
      return;
    }
    if (row.state === 'done' || row.state === 'declined') return;
    const said = item.answer ? answerSummary(item, item.answer) : null;
    this.finish(row, outcomeOf(item), said);
  }

  /** Closed before the controller got it: nothing is left to deliver, unless the owner wrote in its thread. */
  private finish(
    row: ControllerEventRow,
    state: 'done' | 'declined',
    note: string | null,
    tell = false,
  ): ControllerEventRow {
    const updated = this.set(row, {
      queued: row.queued && row.thread.some((m) => m.waiting),
      state,
      note: note?.trim().slice(0, 4000) || row.note,
      settled_at: this.iso(),
      back_to: null,
      tell_owner: tell,
    });
    this.publish(updated, state);
    return updated;
  }

  /** `POST /controller-events/:id/state`. */
  update(id: string, body: ControllerEventUpdate, grant: Grant | undefined, actor: string): ControllerEvent {
    const row = this.load(id, grant);
    const note = body.note?.trim() ?? '';
    if (body.state === 'needs_you') {
      if (!note) throw HttpError.badRequest('note is required: what the owner has to decide or do', { field: 'note' });
      return controllerEventView(this.needOwner(row, note, actor));
    }
    if (body.state === 'in_work') {
      const updated = this.set(row, { state: 'in_work', back_to: 'in_work', ...(note ? { note } : {}) });
      this.publish(updated, 'in work', actor);
      return controllerEventView(updated);
    }
    if (body.tell_owner && !note) {
      throw HttpError.badRequest('note is required with tell_owner: the line the owner reads', { field: 'note' });
    }
    const item = row.inbox_item_id ? this.deps.repos.inbox.get(row.inbox_item_id) : undefined;
    if (item?.status === 'open') {
      if (!item.dedup_key?.startsWith(EVENT_ITEM_PREFIX)) {
        throw HttpError.conflict(`answer its inbox item instead: vibem inbox answer ${item.id} <option> -m "<what>"`, {
          reason: 'item_open',
          item_id: item.id,
        });
      }
      this.deps.closeItem(item, actor);
    }
    // The line for the owner stands where it was said, also when the answered item settled the card before.
    return controllerEventView(this.finish(this.store.get(id) ?? row, body.state, note || null, body.tell_owner));
  }

  /** `POST /controller-events/:id/messages`: the owner's message goes to the controller; its own only stays here. */
  say(id: string, body: ControllerEventSay, grant: Grant | undefined, actor: string): ControllerEvent {
    const row = this.load(id, grant);
    return controllerEventView(this.write(row, body.text, actor, !actor.startsWith('controller:')));
  }

  private write(row: ControllerEventRow, text: string, actor: string, deliver: boolean): ControllerEventRow {
    const updated = this.set(row, {
      thread: this.said(row, actor, text, deliver),
      ...(deliver ? { queued: true } : {}),
    });
    if (deliver) this.notBefore.delete(row.id);
    this.publish(updated, `message from ${actor}`, actor);
    if (deliver) this.later(row.project_id);
    return updated;
  }

  /** The owner's answer to the item that asked them about an event goes into its thread; false = no such event. */
  ownerAnswered(itemId: string, text: string): boolean {
    const row = this.store.byItem(itemId);
    if (!row) return false;
    this.write(row, text, 'owner', true);
    return true;
  }

  // ── reading ───────────────────────────────────────────────────────────────

  private load(id: string, grant: Grant | undefined): ControllerEventRow {
    const row = this.store.get(id);
    const own = grant?.kind === 'controller' ? grant.project : null;
    if (!row || (own && own !== row.project_id)) throw HttpError.notFound('no such request from a run');
    return row;
  }

  get(id: string, grant: Grant | undefined): ControllerEvent {
    return controllerEventView(this.load(id, grant));
  }

  /** The cards in a session's chat: its own; the newest session also has the waiting ones and the owner's open ones. */
  listOf(run: Run): ControllerEvent[] {
    if (run.mode !== 'controller' || run.chat_id) return [];
    const project = this.deps.repos.projects.get(run.project_id) as Project | undefined;
    const newest = project ? (this.deps.current(project) ?? this.deps.last(project))?.id === run.id : false;
    return this.store
      .listByProject(run.project_id)
      .filter((r) => r.run_ids.includes(run.id) || (newest && (r.queued || !r.started_at || r.state === 'needs_you')))
      .map(controllerEventView);
  }

  /** At start and every 30 s: turns whose end was missed, and whatever waits. */
  async sweep(): Promise<void> {
    for (const [runId] of [...this.turns]) {
      const run = this.deps.repos.runs.get(runId) as Run | undefined;
      if (!run || TERMINAL_RUN_STATUSES.has(run.status)) this.over(runId);
      else if (run.status === 'idle') this.settle(runId, true);
    }
    for (const id of new Set(this.store.listQueued().map((r) => r.project_id))) await this.pump(id);
  }
}

/** An owner check the controller does (VM-1761), as an event. */
export function ownerCheckEvent(item: InboxItem, text: string): Omit<ControllerEventInput, 'project_id'> {
  return {
    kind: 'owner_check',
    source: 'Owner check',
    source_run_id: item.run_id ?? null,
    title: item.title.replace(/^Owner check needed:\s*/, ''),
    text,
    inbox_item_id: item.id,
  };
}

/** A failure to diagnose (VM-1022), as an event. */
export function diagnosisEvent(d: Diagnosis, text: string): Omit<ControllerEventInput, 'project_id'> {
  return {
    kind: 'diagnosis',
    source: 'Failure',
    source_run_id: d.facts.run_id,
    title: d.title,
    text,
    diagnosis_id: d.id,
  };
}

const firstLines = (text: string) =>
  text ? text.split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 300) : null;

/** Done or declined, from how its item was closed. */
function outcomeOf(item: InboxItem): 'done' | 'declined' {
  return item.answer?.option === 'declined' ? 'declined' : 'done';
}
