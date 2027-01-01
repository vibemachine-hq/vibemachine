/**
 * The way of an owner's answer (or dismissal) to its session (task VM-3158, SPEC §10 "Chat requests"). The stored
 * request is the queue: an answer is `waiting` until a session took its message, `delivered` until the session went on
 * after it, then `read`. It never enters the queues of the owner's texts (RunService, `controller_pending`), so it is
 * joined with nothing, reaches a working session in its turn, and survives a master restart.
 *
 * Exactly once: every answer's message has an id. A send whose outcome is not known is repeated with the same id, which
 * the CLI runs once; only a try that is known to have failed (a usage limit before the session read it, a session that
 * ended) gets a new id, because the old one may stand in the conversation that failed.
 */
import { randomUUID } from 'node:crypto';
import type { ChatAnswerDelivery, MessageAttachment, Run } from '@vibem/shared';
import type { AnswerOnItsWay } from '../db/repositories/chat-requests.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';

/** The session takes the answer later (it starts, is at its limit, takes no live input): it stays `waiting`. */
export function answerWaits(why: string): HttpError {
  return HttpError.conflict(`the answer waits: ${why}`, { reason: 'answer_waits' });
}

const reasonOf = (err: unknown): string | undefined =>
  err instanceof HttpError ? (err.details as { reason?: string } | undefined)?.reason : undefined;

/** The answer a message carries, from the extra data of its `run.input` event; null = an ordinary message. */
export function answerOf(meta: Record<string, unknown> | undefined): { request_id: string; message_id: string } | null {
  const request_id = meta?.['chat_request_id'];
  const message_id = meta?.['message_id'];
  return typeof request_id === 'string' && typeof message_id === 'string' ? { request_id, message_id } : null;
}

/** A session that polls for its answer (`vibem chat request --wait`, every 3 s) gets this long to fetch it itself. */
const POLLED_WITHIN_MS = 10_000;
const POLL_GRACE_MS = 8_000;
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
/** A failed wake-up is tried again later than a refused message (like RunService's, VM-2477). */
export const ANSWER_WAKE_RETRY_MS = 5 * 60_000;

interface Track {
  id: string;
  delivery: ChatAnswerDelivery;
  message_id: string;
  /** The session it went to, or (waiting) the chat that goes on for the one that asked. */
  run: string | null;
  /** The session said it took the message (`input_read`). */
  acked: boolean;
  /** Ok results until it counts as read, for a session that never says so: 1 when it started the turn, else 2. */
  results: number;
  /** A form's uploads: only in memory. */
  files: MessageAttachment[];
  /** Loaded after a restart: what was only in memory is gone. */
  restored: boolean;
  /** An earlier try may have reached a session. */
  again: boolean;
  /** Sent once more after the session went to sleep without taking it. */
  resent: boolean;
  tries: number;
  notBefore: number;
  /** The session polls for it: not sent for now. */
  held: boolean;
  sending: boolean;
}

export interface AnswerSend {
  files: MessageAttachment[];
  message_id: string;
  /** The session that asked, or the chat that goes on for it. */
  target: string;
  again: boolean;
  /** Its uploads were lost with a master restart. */
  filesLost: boolean;
}

export interface AnswerDeliveryDeps {
  repos: Pick<Repositories, 'chatRequests' | 'runs'>;
  /** Sends the answer's message; returns the session it went to. */
  send: (req: AnswerOnItsWay, how: AnswerSend) => Promise<Run>;
  /** Whether answers to `req` go into this session. */
  goesTo: (req: AnswerOnItsWay, run: Run) => boolean;
  changed: (req: AnswerOnItsWay) => void;
  log?: ((msg: string, data: Record<string, unknown>) => void) | undefined;
  now: () => number;
}

export class AnswerDelivery {
  private readonly tracks = new Map<string, Track>();
  /** Sessions that report the messages they take. */
  private readonly reporting = new Set<string>();
  /** Lost sessions whose fresh one is being started. */
  private readonly moving = new Set<string>();
  /** When a session last looked at a pending request, by request id. */
  private readonly polled = new Map<string, number>();
  /** The session read an answer in a turn that goes on (RunService: a limit in that turn sends it back to work). */
  onRead: ((req: AnswerOnItsWay, runId: string) => void) | null = null;

  constructor(private readonly deps: AnswerDeliveryDeps) {
    for (const r of deps.repos.chatRequests.listOnTheirWay()) this.track(r, true);
  }

  private track(r: AnswerOnItsWay, restored = false, files: MessageAttachment[] = []): Track {
    const t: Track = {
      id: r.id,
      delivery: r.delivery,
      message_id: r.message_id,
      run: r.delivered_to,
      acked: false,
      results: 2,
      files,
      restored,
      again: r.delivery === 'waiting' && !!r.delivered_at,
      resent: false,
      tries: 0,
      notBefore: 0,
      held: false,
      sending: false,
    };
    this.tracks.set(t.id, t);
    return t;
  }

  private row(t: Track): AnswerOnItsWay | null {
    const r = this.deps.repos.chatRequests.get(t.id);
    return r?.delivery ? { ...r, delivery: r.delivery, message_id: t.message_id } : null;
  }

  private of(runId: string, delivery: ChatAnswerDelivery): Track[] {
    return [...this.tracks.values()].filter((t) => t.run === runId && t.delivery === delivery);
  }

  /**
   * Hands a stored answer to its session. Resolves also when it has to wait. `retract`: a refusal gives the request
   * back to the owner and is thrown; without it (the action ran already) the answer stays and is tried again.
   */
  async first(req: AnswerOnItsWay, files: MessageAttachment[], retract: boolean): Promise<void> {
    const t = this.track(req, false, files);
    const polled = this.polled.get(req.id);
    this.polled.delete(req.id);
    if (!files.length && polled !== undefined && this.deps.now() - polled < POLLED_WITHIN_MS) {
      t.held = true;
      setTimeout(() => {
        t.held = false;
        void this.attempt(t);
      }, POLL_GRACE_MS).unref?.();
      return;
    }
    try {
      await this.send(t);
    } catch (err) {
      if (reasonOf(err) === 'answer_waits') return;
      // The node gave no answer: the session may have it, so it stays answered and goes again with the same id.
      const unknown = reasonOf(err) === 'node_timeout' || reasonOf(err) === 'node_disconnected';
      if (retract && !unknown && this.deps.repos.chatRequests.unanswer(t.id)) {
        this.tracks.delete(t.id);
        throw err;
      }
      this.failed(t, err);
    }
  }

  private async send(t: Track): Promise<boolean> {
    if (t.sending || t.held || t.delivery !== 'waiting') return false;
    const req = this.row(t);
    if (!req || this.moving.has(t.run ?? req.run_id)) return false;
    t.sending = true;
    try {
      const to = await this.deps.send(req, {
        files: t.files,
        message_id: t.message_id,
        target: t.run ?? req.run_id,
        again: t.again,
        filesLost: t.restored,
      });
      if (TERMINAL_RUN_STATUSES.has(to.status)) throw answerRefused(`session ${to.id} ended ${to.status}`);
      this.took(t.id, to.id, false);
      return true;
    } finally {
      t.sending = false;
    }
  }

  /** One more try; a failure is logged and waits longer each time. True when a session took it. */
  private async attempt(t: Track): Promise<boolean> {
    if (t.notBefore > this.deps.now()) return false;
    try {
      return await this.send(t);
    } catch (err) {
      if (reasonOf(err) !== 'answer_waits') this.failed(t, err);
      return false;
    }
  }

  private failed(t: Track, err: unknown): void {
    // A chat that ended has no later session: nothing takes the answer any more.
    if (reasonOf(err) === 'session_ended') this.tracks.delete(t.id);
    this.later(t, RETRY_MS);
    this.deps.log?.('answer not delivered', {
      request_id: t.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  private later(t: Track, ms: number): void {
    t.notBefore = this.deps.now() + Math.min(ms * 2 ** Math.min(t.tries, 10), RETRY_MAX_MS);
    t.tries++;
  }

  /** The id of the message that carries an answer now. */
  messageId(id: string): string | null {
    return this.tracks.get(id)?.message_id ?? null;
  }

  /** A session took the message; `opener`: it started the turn. */
  took(id: string, runId: string, opener: boolean): void {
    const t = this.tracks.get(id);
    if (t?.delivery !== 'waiting') return;
    this.move(t, 'delivered', runId);
    t.results = opener ? 1 : 2;
  }

  private move(t: Track, delivery: 'delivered' | 'read', runId: string | null): AnswerOnItsWay | undefined {
    const at = new Date(this.deps.now()).toISOString();
    const row = this.deps.repos.chatRequests.moveAnswer(t.id, ['waiting', 'delivered'], {
      delivery,
      delivered_to: runId,
      ...(t.delivery === 'waiting' ? { delivered_at: at } : {}),
      ...(delivery === 'read' ? { read_at: at } : {}),
    });
    t.delivery = delivery;
    t.run = runId;
    if (row) this.deps.changed(row);
    return row;
  }

  private read(t: Track, turnGoesOn: boolean, runId = t.run): void {
    const row = this.move(t, 'read', runId);
    this.tracks.delete(t.id);
    if (row && turnGoesOn && runId) this.onRead?.(row, runId);
  }

  /**
   * Its try is known to have failed: it waits again. `reached`: the session may have seen it, so the next message has a
   * new id and says so.
   */
  missed(id: string, opts: { reached: boolean; retryMs?: number }): void {
    const t = this.tracks.get(id);
    if (!t) return;
    if (opts.reached) {
      t.message_id = randomUUID();
      t.again = true;
    }
    const row = this.deps.repos.chatRequests.moveAnswer(id, ['waiting', 'delivered'], {
      delivery: 'waiting',
      message_id: t.message_id,
    });
    const was = t.delivery;
    t.delivery = 'waiting';
    t.acked = false;
    if (opts.retryMs) this.later(t, opts.retryMs);
    // The first one goes on at once, to the next account or session; repeated ones wait.
    else if (t.tries++ > 0)
      t.notBefore = this.deps.now() + Math.min(RETRY_MS * 2 ** Math.min(t.tries, 10), RETRY_MAX_MS);
    if (row && was !== 'waiting') this.deps.changed(row);
    setTimeout(() => void this.attempt(t), 0).unref?.();
  }

  // ── what RunService sees ──────────────────────────────────────────────────

  /** Run events of a session, before RunService acts on them. */
  onEvents(runId: string, events: readonly { kind: string; [key: string]: unknown }[]): void {
    if (!this.tracks.size) return;
    for (const ev of events) {
      if (ev.kind === 'input_read') {
        this.reporting.add(runId);
        const t = [...this.tracks.values()].find((x) => x.message_id === ev.id);
        if (!t) continue;
        // Its report may come before the node's answer to the send.
        if (t.delivery === 'waiting') this.move(t, 'delivered', runId);
        t.acked = true;
      } else if (ev.kind === 'text' || ev.kind === 'tool') {
        for (const t of this.of(runId, 'delivered')) if (t.acked) this.read(t, true);
      } else if (ev.kind === 'limit') {
        for (const t of this.of(runId, 'delivered')) this.missed(t.id, { reached: true });
      } else if (ev.kind === 'result' && ev.ok !== false) {
        for (const t of this.of(runId, 'delivered')) {
          if (t.acked || (!this.reporting.has(runId) && --t.results <= 0)) this.read(t, false);
        }
      }
    }
  }

  /** The session let go after its turns: it had everything, unless it says what it takes and never took this. */
  idled(runId: string): void {
    for (const t of this.of(runId, 'delivered')) {
      if (!t.acked && this.reporting.has(runId) && !t.resent) {
        t.resent = true;
        this.missed(t.id, { reached: false });
      } else this.read(t, false);
    }
  }

  /** The session did not wake: what it was woken with, known here also after a master restart (VM-3174). */
  notWoken(runId: string): void {
    for (const t of this.of(runId, 'delivered')) this.missed(t.id, { reached: false, retryMs: ANSWER_WAKE_RETRY_MS });
  }

  /** The session is over: what it did not read goes to the next one. */
  over(runId: string): void {
    this.reporting.delete(runId);
    for (const t of this.of(runId, 'delivered')) this.missed(t.id, { reached: true });
  }

  /** A fresh session is started for a lost one: nothing is sent until {@link moved}. */
  startMove(runId: string): void {
    this.moving.add(runId);
  }

  /** The fresh session of a lost one, or null when none could start. */
  moved(from: string, to: string | null): void {
    if (!this.moving.delete(from)) return;
    for (const t of this.tracks.values()) {
      if (t.delivery !== 'waiting') continue;
      const row = this.row(t);
      if (!row || (t.run ?? row.run_id) !== from) continue;
      if (to) {
        t.run = to;
        this.deps.repos.chatRequests.moveAnswer(t.id, ['waiting'], { delivered_to: to });
      }
      void this.attempt(t);
    }
  }

  private waiting(run: Run): Track[] {
    return [...this.tracks.values()].filter((t) => {
      if (t.delivery !== 'waiting' || t.held || t.sending || t.notBefore > this.deps.now()) return false;
      const row = this.row(t);
      return !!row && (t.run === run.id || this.deps.goesTo(row, run));
    });
  }

  /** Whether an answer waits for this session and may go now. */
  waitingFor(run: Run): boolean {
    return this.tracks.size > 0 && this.waiting(run).length > 0;
  }

  /** Sends what waits for this session, oldest first, each on its own. True when it took at least one. */
  async sendTo(run: Run): Promise<boolean> {
    let took = false;
    for (const t of this.waiting(run)) took = (await this.attempt(t)) || took;
    return took;
  }

  // ── what the session does itself ──────────────────────────────────────────

  /** The session looked at its request: an answer it sees this way is read, and is not sent as a message any more. */
  seen(req: { id: string; state: string }, run: Run): void {
    if (req.state === 'pending') {
      this.polled.set(req.id, this.deps.now());
      if (this.polled.size > 500) this.polled.delete(this.polled.keys().next().value!);
      return;
    }
    const t = this.tracks.get(req.id);
    const row = t && this.row(t);
    if (!t || !row || !(t.run === run.id || this.deps.goesTo(row, run))) return;
    // Uploads come only with the message.
    if (t.delivery === 'waiting' && t.files.length) return;
    this.read(t, true, run.id);
  }

  /** At start and every 30 s: sessions that ended unnoticed, and every answer that waits. */
  async sweep(): Promise<void> {
    for (const t of [...this.tracks.values()]) {
      const run = t.delivery === 'delivered' && t.run ? (this.deps.repos.runs.get(t.run) as Run | undefined) : null;
      if (run && TERMINAL_RUN_STATUSES.has(run.status)) this.missed(t.id, { reached: true });
      else if (run?.status === 'idle') this.idled(run.id);
    }
    for (const t of [...this.tracks.values()]) if (t.delivery === 'waiting') await this.attempt(t);
  }
}

function answerRefused(why: string): HttpError {
  return HttpError.conflict(why, { reason: 'answer_refused' });
}
