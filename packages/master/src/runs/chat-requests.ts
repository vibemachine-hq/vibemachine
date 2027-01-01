/**
 * Chat requests (task VM-994, SPEC §10): a controller or chat session sends a structured request into its chat
 * (`vibem chat request`), the chat renders it as an inline window, and the owner's answer reaches the session as a
 * message of its own — a one-line summary and the answer as JSON — that wakes a sleeping session and reaches a working one
 * in its turn (task VM-3158, {@link AnswerDelivery}).
 * The widgets (secret, questions, apply as owner) are kinds of this mechanism.
 *
 * States: pending → answered | cancelled | expired. Expiry and the end of a chat are applied when a request is read.
 * A controller session that ended (refreshed) does not cancel its requests: the answer goes to the project's current
 * controller session.
 */
import { randomUUID } from 'node:crypto';
import {
  ANSWER_RESULT_ITEM,
  answerResultHint,
  CHAT_REQUEST_KINDS,
  CHAT_REQUEST_EXPIRY_MAX_S,
  CHAT_REQUEST_EXPIRY_S,
  CHAT_REQUEST_KIND_RULES,
  CHAT_REQUEST_STATES,
  CHAT_ANSWER_NOTE_KINDS,
  CHAT_REQUEST_UNANSWERABLE,
  CHAT_REQUEST_DISPLAY,
  chatData,
  type ChatData as ChatDataView,
  type ChatRequestChartSpec,
  type ChatRequestFilesSpec,
  type ChatRequestTableSpec,
  chatRequestDismissedMessage,
  chatRequestMessage,
  type ChatRequestFollowUpAnswer,
  type ChatRequestFollowUpSpec,
  FOLLOW_UP_RESULT_ITEM,
  followUpConditionText,
  followUpExpiredMessage,
  followUpTitle,
  instructionHead,
  type FollowUpListItem,
  type ChatRequest,
  type ChatRequestKind,
  type ChatRequestCreate,
  type ChatRequestFormInput,
  type ChatRequestFormSpec,
  type ChatRequestOwnerActionInput,
  type ChatRequestDiffAnswer,
  type ChatRequestDiffInput,
  type ChatRequestDiffSpec,
  DIFF_RESULT_ITEM,
  type ChatProgressStatus,
  type ChatLoginSession,
  type ChatRequestLoginInput,
  type ChatRequestLoginSpec,
  type ChatRequestProgressSpec,
  type EventEnvelope,
  type ChatRequestPlanAnswer,
  type ChatRequestPlanInput,
  type ChatRequestPlanSpec,
  type PlanItemResult,
  checkPlanInput,
  mergePlanResults,
  type ChatRequestOwnerActionSpec,
  type ChatRequestQuestionsAnswer,
  type ChatRequestQuestionsSpec,
  type ChatRequestSecretInput,
  type ChatRequestSecretSpec,
  type ChatRequestState,
  type JsonObject,
  type MessageAttachment,
  type Project,
  type Run,
} from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { ChatForms } from './chat-forms.js';
import {
  ownerActionRequestId,
  type ChatOwnerActions,
  type OwnerCall,
  type ProposedCall,
} from './chat-owner-actions.js';
import { endedRefOf, type ChatProgress } from './chat-progress.js';
import type { ChatData } from './chat-data.js';
import type { ChatLogins } from './chat-logins.js';
import { FOLLOW_UP_TRIGGER_TYPES, storedTypeOf, type ChatFollowUps } from './chat-follow-ups.js';
import type { ChatSecrets } from './chat-secrets.js';
import { AnswerDelivery, type AnswerSend } from './answer-delivery.js';
import type { AnswerOnItsWay } from '../db/repositories/chat-requests.js';
import { refreshPending } from './service.js';

/** The request a delivered message is about (VM-1150): `data.chat_request_id` / `data.chat_request_kind` of its input. */
export interface ChatRequestLink {
  chat_request_id: string;
  chat_request_kind: ChatRequestKind;
}

const linkOf = (req: Pick<ChatRequest, 'id' | 'kind'>): ChatRequestLink => ({
  chat_request_id: req.id,
  chat_request_kind: req.kind,
});

export interface ChatRequestDeps {
  /**
   * `artifacts`: the files of a `files` card (VM-1414); without it `files` requests are refused. `controllerChats`: the
   * global controller's chats (VM-2120), to tell which are closed.
   */
  repos: Pick<Repositories, 'chatRequests' | 'runs' | 'projects'> &
    Partial<Pick<Repositories, 'artifacts' | 'controllerChats'>>;
  /**
   * Delivers a message to the session of a request and returns the run it went to: the session itself while it is
   * open (running, idle = sleeping, starting), else — for a controller — the project's current controller session.
   * `attachments`: a form's uploads (VM-996), delivered like files the owner attached to a message. `link`: the
   * request the message answers, stored on its `run.input` event so the chat shows an answer row (VM-1150).
   * `messageId`: the message is the owner's answer (VM-3158) — it goes in alone, or `answer_waits` is thrown.
   */
  deliver: (
    run: Run,
    project: Project,
    text: string,
    actor: string,
    attachments?: MessageAttachment[],
    link?: ChatRequestLink,
    messageId?: string,
  ) => Promise<Run>;
  events?: Pick<EventBus, 'publish'>;
  /** The secret widget (VM-995); without it `secret` requests are refused. */
  secrets?: Pick<ChatSecrets, 'checkSpec' | 'prepare'>;
  /** Questions and forms (VM-996): answer checks and pickers; without it `form` requests are refused. */
  forms?: Pick<ChatForms, 'checkFormSpec' | 'checkQuestions' | 'prepareForm'>;
  /** Apply as owner (VM-998); without it `owner_action` requests are refused. */
  ownerActions?: Pick<ChatOwnerActions, 'checkSpec' | 'apply'>;
  /** Progress cards (VM-1001); without it `progress` requests are refused. */
  progress?: Pick<ChatProgress, 'checkSpec' | 'status' | 'outcome' | 'retryCall'>;
  /** Datasets of tables and charts (VM-1003); without it a `dataset` reference is refused (inline rows work). */
  data?: Pick<ChatData, 'checkDataset' | 'resolve'>;
  /** Follow-ups (VM-1002); without it `follow_up` requests are refused. */
  followUps?: Pick<ChatFollowUps, 'checkSpec' | 'outcome' | 'firesAt' | 'rerun'>;
  /** Login cards (VM-1005); without it `login` requests are refused. */
  logins?: Pick<ChatLogins, 'checkSpec' | 'start' | 'finish' | 'stop'>;
  /** Where a delivery that failed after an applied action is reported. */
  log?: (msg: string, data: Record<string, unknown>) => void;
  now?: () => number;
}

/** How much of a carried request's spec its answer message repeats (VM-1265). */
const CARRIED_SPEC_MAX = 6000;

/** The summary of a request the owner dismissed without a reason. */
const DISMISSED = 'dismissed by the owner';

/** Whether an answer came with files: a form's file fields hold the names of its uploads. */
function hasUploads(req: ChatRequest): boolean {
  if (req.kind !== 'form') return false;
  const values = (req.answer as { values?: Record<string, unknown> } | null)?.values ?? {};
  return (req.spec as ChatRequestFormSpec).fields.some((f) => {
    const v = values[f.id];
    return f.type === 'file' && v != null && (!Array.isArray(v) || v.length > 0);
  });
}

const OPEN: ReadonlySet<string> = new Set(['running', 'idle', 'starting', 'queued']);

export class ChatRequests {
  private readonly now: () => number;
  /** Owner actions being applied right now (one apply per request). */
  private readonly applying = new Set<string>();
  /**
   * Requests an answer, a dismissal (VM-1279) or a retry (VM-1281) is being made for right now: reserved from the state
   * check to the stored result, so of two overlapping calls only one reaches the session or starts work; the other
   * gets 409.
   */
  private readonly resolving = new Set<string>();
  /** Follow-ups being fired or expired right now (one at a time per request). */
  private readonly firing = new Set<string>();
  /** Resolved requests whose message is on its way to the session, so a retry does not send it twice. */
  private readonly delivering = new Set<string>();
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private sweepMs = 30_000;
  /** Timers of follow-ups whose time comes before the next sweep, by request id. */
  private readonly dueTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** The owner's answers on their way to their sessions (VM-3158). */
  readonly answers: AnswerDelivery;
  private answerTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: ChatRequestDeps) {
    this.now = deps.now ?? Date.now;
    this.answers = new AnswerDelivery({
      repos: deps.repos,
      now: this.now,
      log: deps.log,
      send: (req, how) => this.sendAnswer(req, how),
      goesTo: (req, run) => this.answersGoTo(req, run),
      changed: (req) => {
        const run = deps.repos.runs.get(req.run_id) as Run | undefined;
        if (run) this.publish(req, run, 'system', `answer ${req.delivery}`);
      },
    });
  }

  /** Sends the answers a restart, a limit or a lost session left waiting: at start, then every `intervalMs`. */
  startAnswers(intervalMs = 30_000): void {
    if (this.answerTimer) return;
    void this.answers.sweep();
    this.answerTimer = setInterval(() => void this.answers.sweep(), intervalMs);
    this.answerTimer.unref?.();
  }

  stopAnswers(): void {
    if (this.answerTimer) clearInterval(this.answerTimer);
    this.answerTimer = undefined;
  }

  /** Whether the answer to `req` goes into this session: its own, or its chat's current controller session. */
  private answersGoTo(req: ChatRequest, run: Run): boolean {
    if (req.run_id === run.id) return true;
    if (run.mode !== 'controller' || req.project_id !== run.project_id) return false;
    const from = this.deps.repos.runs.get(req.run_id) as Run | undefined;
    return from?.mode === 'controller' && this.answerChat(from) === (run.chat_id ?? null);
  }

  private sendAnswer(req: AnswerOnItsWay, how: AnswerSend): Promise<Run> {
    const asked = this.run(req.run_id);
    // A chat whose session was lost goes on in a fresh one; a controller's current session is found by its chat.
    const run = asked.mode === 'controller' ? asked : this.run(how.target);
    const dismissed = req.summary === DISMISSED ? undefined : (req.summary ?? undefined);
    const text =
      req.state === 'cancelled' ? chatRequestDismissedMessage(req, dismissed) : chatRequestMessage(req, req.answer);
    const notes = [
      ...(req.state === 'answered' ? [answerResultHint(req)] : []),
      ...(how.again
        ? [
            'Sent again: an earlier try may have reached you before a usage limit or a lost session. Do not repeat what ' +
              'is done already.',
          ]
        : []),
      ...(how.filesLost && hasUploads(req)
        ? ['The files of this answer were not kept over a restart of the master; ask for them again.']
        : []),
    ].filter(Boolean);
    return this.deps.deliver(
      run,
      this.project(run),
      this.carried([text, ...notes].join('\n\n'), req, asked),
      req.resolved_by ?? 'owner',
      how.files,
      linkOf(req),
      how.message_id,
    );
  }

  /** Stores the owner's answer or dismissal; it waits for its session from now on (VM-3158). */
  private resolveAnswer(
    req: ChatRequest,
    res: Pick<ChatRequest, 'state' | 'answer' | 'summary' | 'resolved_by'>,
  ): AnswerOnItsWay {
    const message_id = randomUUID();
    const done = this.deps.repos.chatRequests.resolve(req.id, { ...res, delivered_to: null }, message_id);
    if (!done) throw this.notPending(this.deps.repos.chatRequests.get(req.id) ?? req);
    return { ...done, delivery: 'waiting', message_id };
  }

  /**
   * The session a request goes to (or files, VM-1414): a controller or chat session that has not ended; run tokens
   * their own run.
   */
  session(runId: string, grant: Grant | undefined): Run {
    const run = this.run(runId);
    this.checkAccess(run, grant);
    if (run.mode !== 'controller' && run.mode !== 'chat') {
      throw HttpError.conflict(`run ${run.id} is a ${run.mode} run; only controller and chat sessions have a chat`, {
        reason: 'not_interactive',
      });
    }
    if (TERMINAL_RUN_STATUSES.has(run.status)) {
      throw HttpError.conflict(`run ${run.id} is ${run.status}`, { reason: 'not_running' });
    }
    return run;
  }

  /** `POST /runs/:id/chat-requests`: only controller and chat sessions, run tokens their own run. */
  create(runId: string, body: ChatRequestCreate, grant: Grant | undefined, actor: string): ChatRequest {
    const run = this.session(runId, grant);
    const rules = CHAT_REQUEST_KIND_RULES[body.kind];
    const spec = rules.spec.safeParse(body.spec);
    if (!spec.success) {
      throw HttpError.badRequest(`invalid ${body.kind} request: ${issues(spec.error)}`, { reason: 'invalid_spec' });
    }
    let specData = spec.data as Record<string, unknown>;
    if (body.kind === 'secret') specData = this.secrets().checkSpec(specData as ChatRequestSecretSpec, run);
    if (body.kind === 'form') specData = this.forms().checkFormSpec(specData as ChatRequestFormSpec, run);
    if (body.kind === 'owner_action') {
      specData = this.ownerActions().checkSpec(specData as ChatRequestOwnerActionSpec) as Record<string, unknown>;
    }
    const prepared = body.kind === 'diff' ? (specData as ChatRequestDiffSpec).apply : undefined;
    if (prepared) this.ownerActions().checkSpec(prepared);
    if (body.kind === 'progress') {
      const { retries: _set_by_the_master, ...own } = specData as ChatRequestProgressSpec;
      specData = this.progress().checkSpec(own, run, this.project(run)) as Record<string, unknown>;
    }
    if (body.kind === 'login') {
      const { session: _set_by_the_master, ...own } = specData as ChatRequestLoginSpec;
      specData = this.logins().checkSpec(own) as Record<string, unknown>;
    }
    if (body.kind === 'table' || body.kind === 'chart') {
      const dataSpec = specData as ChatRequestTableSpec | ChatRequestChartSpec;
      if (dataSpec.dataset) {
        specData = { ...dataSpec, dataset: this.data().checkDataset(dataSpec.dataset, this.project(run)) };
      }
    }
    if (body.kind === 'files') specData = this.checkFiles(specData as ChatRequestFilesSpec, run);
    let expiresIn = body.expires_in_s ?? CHAT_REQUEST_EXPIRY_S;
    if (body.kind === 'follow_up') {
      const checked = this.followUps().checkSpec(specData as ChatRequestFollowUpSpec, run, this.project(run));
      specData = checked as Record<string, unknown>;
      // A time beyond the default expiry keeps the follow-up waiting until an hour after it (30 days at most).
      const at = this.followUps().firesAt(checked);
      if (at !== null && body.expires_in_s === undefined) {
        const until = Math.ceil((at - this.now()) / 1000) + 3600;
        expiresIn = Math.min(CHAT_REQUEST_EXPIRY_MAX_S, Math.max(expiresIn, until));
      }
    }
    const req = this.deps.repos.chatRequests.create({
      project_id: run.project_id,
      run_id: run.id,
      kind: body.kind,
      spec: specData,
      created_by: actor,
      created_at: new Date(this.now()).toISOString(),
      expires_at: new Date(this.now() + expiresIn * 1000).toISOString(),
    });
    // A table or chart only shows something (VM-1003): answered at once, nothing goes back to the session.
    if (CHAT_REQUEST_DISPLAY.includes(req.kind)) {
      const answer = { shown: true };
      const shown = this.deps.repos.chatRequests.resolve(req.id, {
        state: 'answered',
        answer,
        summary: oneLine(rules.summary(answer, req.spec)),
        resolved_by: 'system',
        delivered_to: null,
      });
      if (shown) {
        this.publish(shown, run, actor, `shows: ${rules.title(req.spec)}`);
        return shown;
      }
    }
    this.publish(req, run, actor, `asks: ${rules.title(req.spec)}`);
    // Already over (a quick job): answered with its outcome right away, after the card exists.
    if (req.kind === 'progress') queueMicrotask(() => void this.finishProgress(req.id));
    // A condition that holds already (a task that is done) fires right away, after the card exists.
    if (req.kind === 'follow_up') {
      queueMicrotask(() => void this.checkFollowUp(req.id));
      this.armFollowUp(req);
    }
    return req;
  }

  /**
   * `GET /runs/:id/chat-requests`, oldest first. A controller session also gets the waiting follow-ups of the
   * other controller sessions of its chat (VM-1002): they fire into it, so its chat lists them with Cancel; and the
   * pending requests of the ended ones (VM-1265): their answers go into the current session, so the chat shows them as
   * waiting instead of hiding them in an earlier session's transcript.
   */
  list(
    runId: string,
    grant: Grant | undefined,
    states?: string,
    /** The session that asks, when one does: an answer it gets here is read (VM-3158). */
    session?: string,
  ): { items: ChatRequest[] } {
    const run = this.run(runId);
    this.checkAccess(run, grant);
    const wanted = states ? parseStates(states) : undefined;
    const own = this.deps.repos.chatRequests.listByRun(run.id).map((r) => this.settle(r, run));
    // Answers to requests of earlier sessions that came into this one: the chat shows them where they were given.
    const seen = new Set(own.map((r) => r.id));
    const given = this.deps.repos.chatRequests.listDeliveredTo(run.id).filter((r) => !seen.has(r.id));
    const all = [...own, ...given, ...this.inherited(run)].sort(
      (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    );
    const items = wanted ? all.filter((r) => wanted.includes(r.state)) : all;
    return { items: session ? items.map((r) => this.seenBy(r, session)) : items };
  }

  private seenBy(req: ChatRequest, session: string): ChatRequest {
    const run = this.deps.repos.runs.get(session) as Run | undefined;
    if (!run) return req;
    this.answers.seen(req, run);
    return this.deps.repos.chatRequests.get(req.id) ?? req;
  }

  /**
   * `GET /runs/:id/follow-ups` (VM-1413): the pending follow-ups of a session's chat (a controller's has those
   * of its chat's other sessions too, like {@link list}) with the condition in words, oldest first. `all`: also every
   * controller session's the caller may see — the owner and the global controller every project's, a project
   * controller its project's.
   */
  listFollowUps(runId: string, grant: Grant | undefined, all = false): { items: FollowUpListItem[] } {
    const items = this.list(runId, grant, 'pending').items.filter((r) => r.kind === 'follow_up');
    if (all) {
      const seen = new Set(items.map((r) => r.id));
      for (const req of this.deps.repos.chatRequests.listPending('follow_up')) {
        if (seen.has(req.id)) continue;
        const from = this.deps.repos.runs.get(req.run_id) as Run | undefined;
        if (!from || !this.seesFollowUpsOf(from, grant)) continue;
        const settled = this.settle(req, from);
        if (settled.state === 'pending') items.push(settled);
      }
      items.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    }
    const slugs = new Map<string, string>();
    const slugOf = (id: string): string => {
      if (!slugs.has(id)) slugs.set(id, (this.deps.repos.projects.get(id) as Project | undefined)?.slug ?? id);
      return slugs.get(id)!;
    };
    return {
      items: items.map((req) => {
        const spec = req.spec as ChatRequestFollowUpSpec;
        return {
          id: req.id,
          run_id: req.run_id,
          project_id: req.project_id,
          project: slugOf(req.project_id),
          title: followUpTitle(spec),
          condition: followUpConditionText(spec.when),
          when: spec.when,
          instruction_head: instructionHead(spec.instruction),
          instruction: spec.instruction,
          created_at: req.created_at,
          expires_at: req.expires_at,
        };
      }),
    };
  }

  /**
   * Whether a caller sees (and may withdraw) the follow-ups of a controller session that is not its own (VM-1002,
   * VM-1413): the owner and the global controller every project's, a project controller its own project's.
   */
  private seesFollowUpsOf(from: Run, grant: Grant | undefined): boolean {
    if (from.mode !== 'controller') return false;
    if (!grant || grant.kind === 'owner') return true;
    if (grant.kind === 'controller') return grant.project === null || grant.project === from.project_id;
    if (grant.kind === 'run') {
      const own = this.deps.repos.runs.get(grant.run) as Run | undefined;
      return own?.mode === 'controller' && own.project_id === from.project_id;
    }
    return false;
  }

  /**
   * The files of a `files` card (VM-1414): artifacts of this session, each once; name, type and size come from their
   * records, never from the spec.
   */
  private checkFiles(spec: ChatRequestFilesSpec, run: Run): ChatRequestFilesSpec {
    const artifacts = this.deps.repos.artifacts;
    if (!artifacts) throw new HttpError(503, 'unavailable', 'this master stores no artifacts');
    const seen = new Set<string>();
    const files = spec.files.map((f) => {
      const a = artifacts.get(f.artifact_id);
      if (!a || a.run_id !== run.id) {
        throw HttpError.badRequest(`artifact ${f.artifact_id} is not an artifact of this session`, {
          reason: 'invalid_spec',
        });
      }
      if (seen.has(a.id)) throw HttpError.badRequest(`artifact ${a.id} is listed twice`, { reason: 'invalid_spec' });
      seen.add(a.id);
      return { artifact_id: a.id, name: a.name, mime: a.mime, size: a.size };
    });
    return { ...spec, files };
  }

  /**
   * Waiting follow-ups of the other sessions of a controller's chat, and the other pending requests of its ended
   * sessions (VM-1265; tables and charts are answered at once and never wait). A project controller has one chat; each
   * chat of the global controller has its own requests (VM-2374), those of a closed chat are the main chat's.
   */
  private inherited(run: Run): ChatRequest[] {
    if (run.mode !== 'controller') return [];
    const out: ChatRequest[] = [];
    for (const kind of CHAT_REQUEST_KINDS) {
      if (CHAT_REQUEST_DISPLAY.includes(kind)) continue;
      for (const req of this.deps.repos.chatRequests.listPending(kind)) {
        if (req.project_id !== run.project_id || req.run_id === run.id) continue;
        const from = this.deps.repos.runs.get(req.run_id) as Run | undefined;
        if (from?.mode !== 'controller' || this.answerChat(from) !== (run.chat_id ?? null)) continue;
        if (kind !== 'follow_up' && !TERMINAL_RUN_STATUSES.has(from.status)) continue;
        const settled = this.settle(req, from);
        if (settled.state === 'pending') out.push(settled);
      }
    }
    return out;
  }

  /** The chat the answers of a controller session's requests go to: its own, the main one (null) once that is closed. */
  private answerChat(run: Run): string | null {
    if (!run.chat_id) return null;
    const chat = this.deps.repos.controllerChats?.get(run.chat_id);
    return chat && !chat.closed_at ? chat.id : null;
  }

  /**
   * Every pending request the owner answers, of every project, with its session ('Needs me', VM-1752): kinds the master
   * answers (progress, follow-ups, tables, charts, files) are left out; expiry and ended chats are settled first.
   * Oldest first.
   */
  pendingForOwner(): { req: ChatRequest; run: Run }[] {
    const out: { req: ChatRequest; run: Run }[] = [];
    for (const kind of CHAT_REQUEST_KINDS) {
      if (CHAT_REQUEST_UNANSWERABLE.includes(kind)) continue;
      for (const req of this.deps.repos.chatRequests.listPending(kind)) {
        const run = this.deps.repos.runs.get(req.run_id) as Run | undefined;
        if (!run) continue;
        const settled = this.settle(req, run);
        if (settled.state === 'pending') out.push({ req: settled, run });
      }
    }
    return out.sort((a, b) => a.req.created_at.localeCompare(b.req.created_at) || a.req.id.localeCompare(b.req.id));
  }

  /**
   * A message about a request of an ended controller session (VM-1265) goes into the project's current session, which
   * never saw the request: it gets what was asked after the answer.
   */
  private carried(text: string, req: ChatRequest, run: Run): string {
    // A follow-up's message already carries its instruction.
    if (req.kind === 'follow_up' || run.mode !== 'controller' || !TERMINAL_RUN_STATUSES.has(run.status)) return text;
    const spec = JSON.stringify(req.spec, null, 2);
    const shown = spec.length > CARRIED_SPEC_MAX ? `${spec.slice(0, CARRIED_SPEC_MAX)}\n… (cut)` : spec;
    return (
      `${text}\n\nAn earlier controller session (${run.id}) asked this before it ended; you get the answer. ` +
      `The request (${req.kind}) was:\n\`\`\`json\n${shown}\n\`\`\``
    );
  }

  /** `GET /chat-requests/:id`. */
  get(id: string, grant: Grant | undefined, session?: string): ChatRequest {
    const { req, run } = this.load(id, grant);
    const now = this.settle(req, run);
    return session ? this.seenBy(now, session) : now;
  }

  /**
   * `POST /chat-requests/:id/answer` (owner): the answer is stored, then goes to the session (VM-3158); when the session
   * refuses it for good, the request is pending again. A session that takes it later gets it then.
   * `ownerCall`: the answering owner's own API access, for applying an `owner_action` (VM-998).
   */
  async answer(
    id: string,
    answer: Record<string, unknown>,
    actor: string,
    /** `note`: the owner's note with the answer (VM-1417), stored in the answer and delivered with it. */
    opts: { ownerCall?: OwnerCall; note?: string } = {},
  ): Promise<ChatRequest> {
    const { req: stored, run } = this.load(id, { kind: 'owner' });
    const req = this.pending(this.settle(stored, run));
    return this.reserved(req, () => this.answerPending(req, run, answer, actor, opts));
  }

  private async answerPending(
    req: ChatRequest,
    run: Run,
    answer: Record<string, unknown>,
    actor: string,
    opts: { ownerCall?: OwnerCall; note?: string },
  ): Promise<ChatRequest> {
    const note = opts.note?.trim() && CHAT_ANSWER_NOTE_KINDS.includes(req.kind) ? opts.note.trim() : null;
    if (CHAT_REQUEST_UNANSWERABLE.includes(req.kind)) {
      throw HttpError.conflict(`a ${req.kind} request is answered by the master when its work ends`, {
        reason: 'not_answerable',
      });
    }
    const rules = CHAT_REQUEST_KIND_RULES[req.kind];
    const parsed = (rules.input ?? rules.answer).safeParse(answer);
    if (!parsed.success) {
      // Issues name paths and messages only, never the submitted values (a secret's value must not echo back).
      throw HttpError.badRequest(`invalid answer: ${issues(parsed.error)}`, { reason: 'invalid_answer' });
    }
    if (req.kind === 'login') return this.finishLogin(req, run, parsed.data as ChatRequestLoginInput, actor);
    if (req.kind === 'owner_action' && (parsed.data as ChatRequestOwnerActionInput).decision === 'apply') {
      return this.applyOwnerAction(req, run, actor, opts.ownerCall, req.spec as ChatRequestOwnerActionSpec, note);
    }
    // A diff with its prepared owner-only call applies like an owner action (VM-1000); without one the session makes
    // the change itself after the approval.
    const diffCall = req.kind === 'diff' ? (req.spec as ChatRequestDiffSpec).apply : undefined;
    if (diffCall && (parsed.data as ChatRequestDiffInput).decision === 'apply') {
      return this.applyOwnerAction(req, run, actor, opts.ownerCall, diffCall, note);
    }
    let value = parsed.data as Record<string, unknown>;
    if (req.kind === 'owner_action' || req.kind === 'diff') {
      value =
        (parsed.data as ChatRequestDiffInput).decision === 'apply'
          ? { decision: 'approved' }
          : { decision: 'rejected', reason: (parsed.data as { reason: string }).reason };
    }
    let store: (() => void) | undefined;
    let attachments: MessageAttachment[] = [];
    if (req.kind === 'questions') {
      value = this.forms().checkQuestions(
        req.spec as ChatRequestQuestionsSpec,
        value as ChatRequestQuestionsAnswer,
      ) as Record<string, unknown>;
    }
    if (req.kind === 'plan') {
      const checked = checkPlanInput(req.spec as ChatRequestPlanSpec, value as ChatRequestPlanInput);
      if (checked.issues.length) {
        throw HttpError.badRequest(`invalid answer: ${checked.issues.slice(0, 8).join('; ')}`, {
          reason: 'invalid_answer',
          issues: checked.issues,
        });
      }
      value = checked.answer as Record<string, unknown>;
    }
    if (req.kind === 'form') {
      // Uploads travel with the answer message as its attachments; the stored answer keeps only their names.
      const prepared = this.forms().prepareForm(req.spec as ChatRequestFormSpec, value as ChatRequestFormInput, run);
      value = prepared.answer as Record<string, unknown>;
      attachments = prepared.attachments;
    }
    if (req.kind === 'secret') {
      // The owner's value stays here: the session, the stored request and the events get only the name (VM-995).
      const prepared = this.secrets().prepare(
        req.spec as ChatRequestSecretSpec,
        value as ChatRequestSecretInput,
        run,
        actor,
      );
      value = prepared.answer as Record<string, unknown>;
      store = prepared.store;
    }
    // The owner's note goes with the answer (VM-1417).
    if (note) value = { ...value, note };
    // Stored first: a master that stops now sends it after its restart. An answer the session refuses is taken back.
    const waiting = this.resolveAnswer(req, {
      state: 'answered',
      answer: value,
      summary: oneLine(rules.summary(value, req.spec)),
      resolved_by: actor,
    });
    await this.answers.first(waiting, attachments, true);
    store?.();
    const done = this.deps.repos.chatRequests.get(req.id) ?? waiting;
    this.publish(done, run, actor, `answered: ${done.summary}`);
    return done;
  }

  /**
   * `POST /chat-requests/:id/results` (VM-999): the session reports what became of a plan's approved items; they are
   * merged into the answer by item and the window shows them. The session that sent it or the owner.
   */
  results(id: string, results: readonly PlanItemResult[], grant: Grant | undefined, actor: string): ChatRequest {
    const { req, run } = this.load(id, grant);
    if (CHAT_REQUEST_DISPLAY.includes(req.kind) || req.kind === 'progress') {
      throw HttpError.conflict(`chat request ${req.id} is a ${req.kind} request: it has no answer to report on`, {
        reason: 'not_a_plan',
      });
    }
    if (req.state !== 'answered' || !req.answer) {
      throw HttpError.conflict(
        req.kind === 'follow_up'
          ? `follow-up ${req.id} is ${req.state}: a result follows when it fired`
          : `chat request ${req.id} is ${req.state}: results follow the owner's approval`,
        { reason: 'not_answered' },
      );
    }
    if (req.kind === 'diff') return this.diffResult(req, run, results, actor);
    if (req.kind === 'follow_up') return this.followUpResult(req, run, results, actor);
    if (req.kind !== 'plan') return this.answerResult(req, run, results, actor);
    const merged = mergePlanResults(req.answer as ChatRequestPlanAnswer, results);
    if (merged.issues.length) {
      throw HttpError.badRequest(`invalid results: ${merged.issues.slice(0, 8).join('; ')}`, {
        reason: 'invalid_results',
        issues: merged.issues,
      });
    }
    const summary = oneLine(CHAT_REQUEST_KIND_RULES.plan.summary(merged.answer, req.spec));
    const done = this.deps.repos.chatRequests.updateAnswer(req.id, merged.answer as Record<string, unknown>, summary);
    if (!done) throw this.notPending(req);
    this.publish(done, run, actor, `results: ${summary}`);
    return done;
  }

  /** The session's result of an approved diff it applied itself (item `change`; the newest wins). */
  private diffResult(req: ChatRequest, run: Run, results: readonly PlanItemResult[], actor: string): ChatRequest {
    const answer = req.answer as ChatRequestDiffAnswer;
    if (answer.decision !== 'approved') {
      throw HttpError.conflict(`chat request ${req.id} was ${answer.decision}: nothing for the session to report`, {
        reason: 'not_answered',
      });
    }
    const wrong = results.filter((r) => r.item !== DIFF_RESULT_ITEM);
    if (wrong.length) {
      throw HttpError.badRequest(`a diff has one item, ${DIFF_RESULT_ITEM}`, { reason: 'invalid_results' });
    }
    const next = { ...answer, results: [results[results.length - 1]!] };
    const summary = oneLine(CHAT_REQUEST_KIND_RULES.diff.summary(next, req.spec));
    const done = this.deps.repos.chatRequests.updateAnswer(req.id, next as Record<string, unknown>, summary);
    if (!done) throw this.notPending(req);
    this.publish(done, run, actor, `results: ${summary}`);
    return done;
  }

  /** What the session did with any other answer (VM-3158, item `result`; the newest wins). */
  private answerResult(req: ChatRequest, run: Run, results: readonly PlanItemResult[], actor: string): ChatRequest {
    if (results.some((r) => r.item !== ANSWER_RESULT_ITEM)) {
      throw HttpError.badRequest(`a ${req.kind} answer has one item, ${ANSWER_RESULT_ITEM}`, {
        reason: 'invalid_results',
      });
    }
    const result = results[results.length - 1]!;
    const next = { ...req.answer, results: [result] };
    const done = this.deps.repos.chatRequests.updateAnswer(req.id, next, req.summary ?? '');
    if (!done) throw this.notPending(req);
    this.publish(done, run, actor, `result: ${result.status}${result.note ? ` · ${oneLine(result.note)}` : ''}`);
    return done;
  }

  /** The session's result of a follow-up that fired (VM-1002, item `result`; the newest wins). */
  private followUpResult(req: ChatRequest, run: Run, results: readonly PlanItemResult[], actor: string): ChatRequest {
    if (results.some((r) => r.item !== FOLLOW_UP_RESULT_ITEM)) {
      throw HttpError.badRequest(`a follow-up has one item, ${FOLLOW_UP_RESULT_ITEM}`, { reason: 'invalid_results' });
    }
    const next = { ...(req.answer as ChatRequestFollowUpAnswer), results: [results[results.length - 1]!] };
    const summary = oneLine(CHAT_REQUEST_KIND_RULES.follow_up.summary(next, req.spec));
    const done = this.deps.repos.chatRequests.updateAnswer(req.id, next as Record<string, unknown>, summary);
    if (!done) throw this.notPending(req);
    this.publish(done, run, actor, `result: ${summary}`);
    return done;
  }

  /**
   * Apply as owner (VM-998): the call runs with the owner's credentials first; the request is answered with its result
   * right after — before the session hears of it, so a failed delivery can never make the call run twice — and then
   * the result is delivered. One apply at a time per request.
   */
  private async applyOwnerAction(
    req: ChatRequest,
    run: Run,
    actor: string,
    ownerCall: OwnerCall | undefined,
    spec: ProposedCall,
    note: string | null = null,
  ): Promise<ChatRequest> {
    if (!ownerCall) throw HttpError.conflict('this call cannot apply actions', { reason: 'not_supported' });
    const actions = this.ownerActions();
    if (this.applying.has(req.id)) {
      throw HttpError.conflict(`chat request ${req.id} is being applied`, { reason: 'not_pending' });
    }
    this.applying.add(req.id);
    try {
      const applied = (await actions.apply(req.id, spec, ownerCall)) as Record<string, unknown>;
      const value = note ? { ...applied, note } : applied;
      const summary = oneLine(CHAT_REQUEST_KIND_RULES[req.kind].summary(value, req.spec));
      const done = this.resolveAnswer(req, { state: 'answered', answer: value, summary, resolved_by: actor });
      // The audit line names the owner and the proposal; the call's own events carry request id chat-request.<id>.
      this.deps.events?.publish({
        type: 'run.chat_request',
        actor,
        project_id: run.project_id,
        run_id: run.id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        summary: `${actor} via controller proposal ${req.id}: ${summary}`.slice(0, 200),
        data: {
          request_id: req.id,
          kind: req.kind,
          state: done.state,
          via: 'owner_action',
          method: spec.method,
          path: spec.path,
          status: (value.status as number | undefined) ?? null,
          proposed_by: req.created_by,
        } as JsonObject,
      });
      // Applied is applied: a refused delivery is tried again, never the call.
      await this.answers.first(done, [], false);
      return this.deps.repos.chatRequests.get(req.id) ?? done;
    } finally {
      this.applying.delete(req.id);
    }
  }

  /**
   * `POST /chat-requests/:id/login` (owner, VM-1005): starts — or starts again — the login of a login card on a node and
   * stores what the card shows (URL, device code, node, expiry). A waiting setup-token of the card is stopped first.
   */
  async startLogin(id: string, node: string | undefined, actor: string): Promise<ChatRequest> {
    const { req: stored, run } = this.load(id, { kind: 'owner' });
    const req = this.pending(this.settle(stored, run));
    if (req.kind !== 'login') {
      throw HttpError.conflict(`chat request ${req.id} is a ${req.kind} request, not a login`, {
        reason: 'not_login',
      });
    }
    if (this.applying.has(req.id)) {
      throw HttpError.conflict(`the login of chat request ${req.id} is being started or checked`, { reason: 'busy' });
    }
    this.applying.add(req.id);
    try {
      const spec = req.spec as ChatRequestLoginSpec;
      await this.logins().stop(spec.session);
      const session = await this.logins().start(spec, node, actor);
      const next = this.deps.repos.chatRequests.updateSpec(req.id, { ...spec, session });
      if (!next) throw this.notPending(this.deps.repos.chatRequests.get(req.id) ?? req);
      this.publish(next, run, actor, `login started on ${session.node_name}`);
      return next;
    } finally {
      this.applying.delete(req.id);
    }
  }

  /**
   * The owner's code of a started setup-token card (VM-1005): the node turns it into a token, which goes straight into
   * the vault; the request is answered with the account and the session told. The code is neither stored nor sent.
   */
  private async finishLogin(
    req: ChatRequest,
    run: Run,
    input: ChatRequestLoginInput,
    actor: string,
  ): Promise<ChatRequest> {
    const spec = req.spec as ChatRequestLoginSpec;
    if (spec.flow !== 'setup_token') {
      throw HttpError.conflict('a device login is confirmed on the provider page; the node reports it', {
        reason: 'not_answerable',
      });
    }
    const session = spec.session;
    if (!session || session.state !== 'waiting' || !session.login_id) {
      throw HttpError.conflict('start the sign-in first', { reason: 'not_started' });
    }
    if (this.applying.has(req.id)) {
      throw HttpError.conflict(`the login of chat request ${req.id} is being started or checked`, { reason: 'busy' });
    }
    this.applying.add(req.id);
    try {
      let value: Record<string, unknown>;
      try {
        value = (await this.logins().finish(spec, input.code, actor)) as unknown as Record<string, unknown>;
      } catch (err) {
        // The node ends a login on a refused code: the card shows why and offers Start again.
        this.failLogin(req, run, session, err instanceof Error ? err.message : String(err));
        throw err;
      }
      return await this.answerLogin(req, run, value, actor);
    } finally {
      this.applying.delete(req.id);
    }
  }

  /** A confirmed login: stored first (the credential is in already), then the session is told. */
  private async answerLogin(
    req: ChatRequest,
    run: Run,
    value: Record<string, unknown>,
    actor: string,
  ): Promise<ChatRequest> {
    const summary = oneLine(CHAT_REQUEST_KIND_RULES.login.summary(value, req.spec));
    const done = this.resolveAnswer(req, { state: 'answered', answer: value, summary, resolved_by: actor });
    this.publish(done, run, actor, `answered: ${summary}`);
    await this.answers.first(done, [], false);
    return this.deps.repos.chatRequests.get(req.id) ?? done;
  }

  private failLogin(req: ChatRequest, run: Run, session: ChatLoginSession, error: string): void {
    const spec = req.spec as ChatRequestLoginSpec;
    const failed: ChatLoginSession = { ...session, state: 'failed', error: error.slice(0, 500) };
    const next = this.deps.repos.chatRequests.updateSpec(req.id, { ...spec, session: failed });
    if (next) this.publish(next, run, 'system', `login failed: ${failed.error}`);
  }

  /**
   * A device login on a node ended (`account.login_done`, VM-1005): the waiting login cards of that account on that node
   * are answered (the session is told) or show the failure with Start again.
   */
  async loginDone(nodeId: string, msg: { account_id: string; ok: boolean; error?: string | undefined }): Promise<void> {
    for (const req of this.deps.repos.chatRequests.listPending('login')) {
      const spec = req.spec as ChatRequestLoginSpec;
      const s = spec.session;
      if (spec.flow !== 'device' || s?.state !== 'waiting' || s.node_id !== nodeId || s.account_id !== msg.account_id) {
        continue;
      }
      try {
        const run = this.run(req.run_id);
        if (!msg.ok) {
          this.failLogin(req, run, s, msg.error ?? 'the login failed');
          continue;
        }
        const value = {
          flow: 'device',
          ok: true,
          account: spec.account!,
          account_id: msg.account_id,
          node_id: s.node_id,
          node_name: s.node_name,
        };
        await this.answerLogin(req, run, value, `node:${nodeId}`);
      } catch (err) {
        this.deps.log?.('login card not updated', {
          request_id: req.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * At start (VM-1005): logins of waiting cards were cut off by the restart (the node's device login reports over the
   * lost connection, a setup-token's pending code lived in memory); the cards show it with Start again.
   */
  sweepLogins(): void {
    for (const req of this.deps.repos.chatRequests.listPending('login')) {
      const s = (req.spec as ChatRequestLoginSpec).session;
      if (s?.state !== 'waiting') continue;
      const run = this.deps.repos.runs.get(req.run_id) as Run | undefined;
      if (run) this.failLogin(req, run, s, 'the master restarted during the login; start it again');
    }
  }

  /** `GET /chat-requests/:id/progress` (VM-1001): what a progress card shows now. */
  progressStatus(id: string, grant: Grant | undefined): ChatProgressStatus {
    const { req } = this.load(id, grant);
    if (req.kind !== 'progress') {
      throw HttpError.conflict(`chat request ${req.id} is a ${req.kind} request, not progress`, {
        reason: 'not_progress',
      });
    }
    return this.progress().status((req.spec as ChatRequestProgressSpec).ref);
  }

  /**
   * `GET /chat-requests/:id/data` (VM-1003): what a table or chart shows — its inline rows, or its dataset read now.
   * Sessions of a project read only their project's datasets back (account limits are the owner's); node history
   * follows `nodes.read` like `GET /nodes/:id/history` (VM-1942): `nodesRead` throws when a layer denies it.
   */
  tableData(id: string, grant: Grant | undefined, nodesRead?: () => void): ChatDataView {
    const { req, run } = this.load(id, grant);
    if (req.kind !== 'table' && req.kind !== 'chart') {
      throw HttpError.conflict(`chat request ${req.id} is a ${req.kind} request, not a table or chart`, {
        reason: 'not_data',
      });
    }
    const spec = req.spec as ChatRequestTableSpec | ChatRequestChartSpec;
    if (!spec.dataset) return chatData(req.kind, spec);
    if (spec.dataset.name === 'node_history' && grant && grant.kind !== 'owner') nodesRead?.();
    const ownerOnly = spec.dataset.name === 'account_limits';
    if (ownerOnly && grant && grant.kind !== 'owner' && !this.project(run).internal) {
      throw new HttpError(403, 'forbidden', `${spec.dataset.name} is shown to the owner only`);
    }
    const resolved = this.data().resolve(spec.dataset);
    return chatData(req.kind, spec, resolved, new Date(this.now()).toISOString());
  }

  /**
   * A job or run ended (`job.finished`, `run.ended`): the progress cards following it are answered with the outcome
   * and their sessions get the finish message.
   */
  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    // Follow-ups (VM-1002): any event that can make a condition hold checks the waiting ones.
    if (this.deps.followUps && FOLLOW_UP_TRIGGER_TYPES.has(storedTypeOf(event))) {
      for (const req of this.deps.repos.chatRequests.listPending('follow_up')) void this.checkFollowUp(req.id);
    }
    const ref = endedRefOf(event);
    if (!ref || !this.deps.progress) return;
    for (const req of this.deps.repos.chatRequests.listPending('progress')) {
      const own = (req.spec as ChatRequestProgressSpec).ref;
      if (own.type === ref.type && own.id === ref.id) void this.finishProgress(req.id);
    }
  }

  /** At start: cards whose job or run ended while the master was down. */
  async sweepProgress(): Promise<void> {
    if (!this.deps.progress) return;
    for (const req of this.deps.repos.chatRequests.listPending('progress')) await this.finishProgress(req.id);
  }

  /**
   * Answers a pending progress card whose job or run ended — stored first, so a failed delivery never sends it twice
   * — then delivers the finish message to the session.
   */
  private async finishProgress(id: string): Promise<void> {
    try {
      const req = this.deps.repos.chatRequests.get(id);
      if (!req || req.state !== 'pending' || req.kind !== 'progress') return;
      const run = this.run(req.run_id);
      const settled = this.settle(req, run);
      if (settled.state !== 'pending') return;
      const spec = req.spec as ChatRequestProgressSpec;
      const outcome = this.progress().outcome(spec.ref, spec.retries ?? 0);
      if (!outcome) return;
      const value = outcome as unknown as Record<string, unknown>;
      const done = this.deps.repos.chatRequests.resolve(req.id, {
        state: 'answered',
        answer: value,
        summary: oneLine(CHAT_REQUEST_KIND_RULES.progress.summary(value, req.spec)),
        resolved_by: 'system',
        delivered_to: null,
      });
      if (!done) return;
      this.publish(done, run, 'system', `finished: ${done.summary}`);
      await this.deliverResolved(done, run);
    } catch (err) {
      this.deps.log?.('progress card not finished', {
        request_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Follow-ups (VM-1002): checks every waiting follow-up — at start (events and times passed while the master was
   * down), then every `intervalMs` (times, expiry, missed events). Stop with {@link stopFollowUps}.
   */
  startFollowUps(intervalMs = 30_000): void {
    if (!this.deps.followUps || this.sweepTimer) return;
    this.sweepMs = intervalMs;
    void this.sweepFollowUps();
    this.sweepTimer = setInterval(() => void this.sweepFollowUps(), intervalMs);
    this.sweepTimer.unref?.();
  }

  stopFollowUps(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const t of this.dueTimers.values()) clearTimeout(t);
    this.dueTimers.clear();
  }

  /** A follow-up whose time comes before the next sweep gets a timer of its own (fires on time, not up to 30 s late). */
  private armFollowUp(req: ChatRequest): void {
    if (!this.sweepTimer || this.dueTimers.has(req.id)) return;
    const at = this.deps.followUps?.firesAt(req.spec as ChatRequestFollowUpSpec) ?? null;
    if (at === null) return;
    const wait = at - this.now();
    if (wait > this.sweepMs) return;
    const timer = setTimeout(
      () => {
        this.dueTimers.delete(req.id);
        void this.checkFollowUp(req.id);
      },
      Math.max(0, wait) + 5,
    );
    timer.unref?.();
    this.dueTimers.set(req.id, timer);
  }

  /** Delivers the outcome of a request the master resolved itself to its session, and records where it went. */
  private async deliverResolved(req: ChatRequest, run: Run): Promise<void> {
    if (this.delivering.has(req.id)) return;
    this.delivering.add(req.id);
    try {
      const text =
        req.state === 'expired'
          ? followUpExpiredMessage(req)
          : this.carried(chatRequestMessage(req, req.answer ?? {}), req, run);
      const to = await this.deps.deliver(run, this.project(run), text, 'system', undefined, linkOf(req));
      this.deps.repos.chatRequests.delivered(req.id, to.id);
    } finally {
      this.delivering.delete(req.id);
    }
  }

  /**
   * Chats have no queue for messages they cannot take now (a controller's are held in `controller_pending`): what did
   * not reach an open chat, e.g. asleep on a node that is away, is sent again until it does (VM-2226).
   */
  private async retryUndelivered(): Promise<void> {
    for (const req of this.deps.repos.chatRequests.listUndelivered()) {
      const run = this.deps.repos.runs.get(req.run_id) as Run | undefined;
      if (!run || run.mode !== 'chat' || TERMINAL_RUN_STATUSES.has(run.status)) continue;
      // The first failure was logged; this one is tried again with the next sweep.
      await this.deliverResolved(req, run).catch(() => undefined);
    }
  }

  /** Checks every waiting follow-up once, and sends again what a chat could not take before. */
  async sweepFollowUps(): Promise<void> {
    if (!this.deps.followUps) return;
    await this.retryUndelivered();
    for (const req of this.deps.repos.chatRequests.listPending('follow_up')) {
      await this.checkFollowUp(req.id);
      this.armFollowUp(req);
    }
  }

  /**
   * Fires a waiting follow-up whose condition holds (or can no longer hold) — answered first, so a failed delivery
   * never fires it twice — then delivers the instruction to the session; one that expired is expired and the session
   * told. One check at a time per follow-up.
   */
  private async checkFollowUp(id: string): Promise<void> {
    if (!this.deps.followUps || this.firing.has(id)) return;
    this.firing.add(id);
    try {
      const req = this.deps.repos.chatRequests.get(id);
      if (!req || req.state !== 'pending' || req.kind !== 'follow_up') return;
      const run = this.run(req.run_id);
      // Expiry and the end of a chat first; settle() tells the session of an expired follow-up.
      if (this.settle(req, run).state !== 'pending') return;
      const spec = req.spec as ChatRequestFollowUpSpec;
      let outcome = this.deps.followUps.outcome(spec, req.created_at, run.project_id);
      if (!outcome) return;
      if (outcome.recorded_run) {
        // A CI run recorded before the follow-up may be running again (VM-2893): that attempt is the awaited one. At
        // the expiry the session gets what is known.
        const rerun = await this.deps.followUps.rerun(outcome);
        if (rerun && Date.parse(req.expires_at) > this.now()) return;
        // The host may just have reported a newer attempt.
        outcome = this.deps.followUps.outcome(spec, req.created_at, run.project_id) ?? outcome;
        if (rerun === 'running') outcome = { ...outcome, note: `${outcome.note}; it is still being run again` };
      }
      const value: ChatRequestFollowUpAnswer = {
        fired_at: new Date(this.now()).toISOString(),
        met: outcome.met,
        note: oneLine(outcome.note),
      };
      const answer = value as unknown as Record<string, unknown>;
      const done = this.deps.repos.chatRequests.resolve(req.id, {
        state: 'answered',
        answer,
        summary: oneLine(CHAT_REQUEST_KIND_RULES.follow_up.summary(value, req.spec)),
        resolved_by: 'system',
        delivered_to: null,
      });
      if (!done) return;
      this.publish(done, run, 'system', `fired: ${value.note}`);
      await this.deliverResolved(done, run);
    } catch (err) {
      this.deps.log?.('follow-up not fired', {
        request_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.firing.delete(id);
    }
  }

  /**
   * `POST /chat-requests/:id/retry` (owner, VM-1001): a progress card whose job or run ended without success retries it
   * with the owner's own rights — the job again, or a new run with the same mode, task and lane — and follows that.
   */
  async retry(id: string, actor: string, ownerCall: OwnerCall | undefined): Promise<ChatRequest> {
    const { req, run } = this.load(id, { kind: 'owner' });
    if (req.kind !== 'progress') {
      throw HttpError.conflict(`chat request ${req.id} is a ${req.kind} request, not progress`, {
        reason: 'not_progress',
      });
    }
    if (!ownerCall) throw HttpError.conflict('this call cannot retry', { reason: 'not_supported' });
    if (req.state !== 'answered') {
      throw HttpError.conflict(`chat request ${req.id} is ${req.state}: only a finished card retries`, {
        reason: 'not_retryable',
      });
    }
    // One retry at a time (VM-1281): a second click while the first one's call runs must not start a second run.
    const busy = () =>
      HttpError.conflict(`chat request ${req.id} is being retried`, { reason: 'not_retryable', request: req });
    return this.reserved(req, () => this.retryFinished(req, run, actor, ownerCall), busy);
  }

  private async retryFinished(req: ChatRequest, run: Run, actor: string, ownerCall: OwnerCall): Promise<ChatRequest> {
    const spec = req.spec as ChatRequestProgressSpec;
    const call = this.progress().retryCall(spec.ref);
    const res = await ownerCall(
      { method: call.method, url: call.path, ...(call.body ? { body: call.body } : {}) },
      ownerActionRequestId(req.id),
    );
    if (res.status >= 400) {
      const err = (res.body as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
      throw new HttpError(
        res.status,
        (err?.code ?? 'conflict') as never,
        `retry failed: ${err?.message ?? `HTTP ${res.status}`}`,
        err?.details,
      );
    }
    const newId = spec.ref.type === 'job' ? spec.ref.id : (res.body as { id?: unknown } | null)?.id;
    if (typeof newId !== 'string') throw new HttpError(502, 'internal' as never, 'retry answered without a run id');
    const next = { ...spec, ref: { type: spec.ref.type, id: newId }, retries: (spec.retries ?? 0) + 1 };
    const reopened = this.deps.repos.chatRequests.reopen(req.id, next as Record<string, unknown>);
    if (!reopened) throw this.notPending(this.deps.repos.chatRequests.get(req.id) ?? req);
    this.publish(reopened, run, actor, `retried: ${spec.ref.type} ${newId}`);
    // A retry that is over already (refused at once) answers again right away.
    queueMicrotask(() => void this.finishProgress(req.id));
    return reopened;
  }

  /**
   * `POST /chat-requests/:id/cancel`: the session that sent it withdraws it, or the owner dismisses it — then the
   * session is told, so it does not wait for an answer that never comes.
   */
  async cancel(id: string, reason: string | undefined, grant: Grant | undefined, actor: string): Promise<ChatRequest> {
    const { req: stored, run } = this.load(id, grant);
    const req = this.pending(this.settle(stored, run));
    // An owner action being applied runs already: it cannot be dismissed (API.md: 409 not_pending while applied).
    if (this.applying.has(req.id) && req.kind !== 'login') throw this.busy(req);
    return this.reserved(req, () => this.cancelPending(req, run, reason, grant, actor));
  }

  private async cancelPending(
    req: ChatRequest,
    run: Run,
    reason: string | undefined,
    grant: Grant | undefined,
    actor: string,
  ): Promise<ChatRequest> {
    const byOwner = grant === undefined || grant.kind === 'owner';
    if (req.kind === 'login') await this.deps.logins?.stop((req.spec as ChatRequestLoginSpec).session);
    const res = {
      state: 'cancelled' as const,
      answer: null,
      // The card shows who withdrew it and why (VM-1413: `vibem chat follow-up rm <id> -m <why>`).
      summary: byOwner
        ? reason?.trim() || DISMISSED
        : `withdrawn by the session${reason?.trim() ? `: ${reason.trim()}` : ''}`,
      resolved_by: actor,
    };
    let done: ChatRequest | undefined;
    if (byOwner) {
      // Dismissed is dismissed, also when the session cannot be told now (VM-3158: it is told later).
      const waiting = this.resolveAnswer(req, res);
      await this.answers.first(waiting, [], false);
      done = this.deps.repos.chatRequests.get(req.id) ?? waiting;
    } else {
      done = this.deps.repos.chatRequests.resolve(req.id, { ...res, delivered_to: null });
      if (!done) throw this.notPending(this.deps.repos.chatRequests.get(req.id) ?? req);
    }
    this.publish(done, run, actor, `cancelled: ${done.summary}`);
    return done;
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /**
   * Whether a follow-up past its expiry has something to fire (VM-2377): its time came before the expiry, or its event
   * is there, while the master was down. It stays pending, so the next check fires it instead of calling it expired.
   */
  private followUpDue(req: ChatRequest, run: Run): boolean {
    if (req.kind !== 'follow_up' || !this.deps.followUps) return false;
    const spec = req.spec as ChatRequestFollowUpSpec;
    const at = this.deps.followUps.firesAt(spec);
    if (at !== null && at > Date.parse(req.expires_at)) return false;
    return this.deps.followUps.outcome(spec, req.created_at, run.project_id) !== null;
  }

  /** Applies expiry and the end of a chat to a pending request (stored, so it happens once). */
  private settle(req: ChatRequest, run: Run): ChatRequest {
    if (req.state !== 'pending') return req;
    let state: ChatRequestState | null = null;
    let summary = '';
    if (Date.parse(req.expires_at) <= this.now() && !this.followUpDue(req, run)) {
      state = 'expired';
      summary = 'expired unanswered';
    } else if (run.mode === 'chat' && TERMINAL_RUN_STATUSES.has(run.status)) {
      state = 'cancelled';
      summary = 'the chat ended';
    }
    if (!state) return req;
    const done = this.deps.repos.chatRequests.resolve(req.id, {
      state,
      answer: null,
      summary,
      resolved_by: 'system',
      delivered_to: null,
    });
    if (!done) return this.deps.repos.chatRequests.get(req.id) ?? req;
    this.publish(done, run, 'system', summary);
    // A follow-up that expired tells its session (VM-1002): it waited for something that did not happen.
    if (done.kind === 'follow_up' && state === 'expired') {
      void this.deliverResolved(done, run).catch((err: unknown) =>
        this.deps.log?.('follow-up expiry not delivered', {
          request_id: done.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    return done;
  }

  private secrets(): NonNullable<ChatRequestDeps['secrets']> {
    if (!this.deps.secrets) {
      throw HttpError.conflict('this master has no secrets vault', { reason: 'not_supported' });
    }
    return this.deps.secrets;
  }

  private logins(): NonNullable<ChatRequestDeps['logins']> {
    if (!this.deps.logins) throw HttpError.conflict('this master has no login cards', { reason: 'not_supported' });
    return this.deps.logins;
  }

  private ownerActions(): NonNullable<ChatRequestDeps['ownerActions']> {
    if (!this.deps.ownerActions) {
      throw HttpError.conflict('this master cannot apply owner actions', { reason: 'not_supported' });
    }
    return this.deps.ownerActions;
  }

  private data(): NonNullable<ChatRequestDeps['data']> {
    if (!this.deps.data) throw HttpError.conflict('this master has no datasets', { reason: 'not_supported' });
    return this.deps.data;
  }

  private followUps(): NonNullable<ChatRequestDeps['followUps']> {
    if (!this.deps.followUps) throw HttpError.conflict('this master has no follow-ups', { reason: 'not_supported' });
    return this.deps.followUps;
  }

  private progress(): NonNullable<ChatRequestDeps['progress']> {
    if (!this.deps.progress) throw HttpError.conflict('this master has no progress cards', { reason: 'not_supported' });
    return this.deps.progress;
  }

  private forms(): NonNullable<ChatRequestDeps['forms']> {
    if (!this.deps.forms) throw HttpError.conflict('this master has no form support', { reason: 'not_supported' });
    return this.deps.forms;
  }

  private pending(req: ChatRequest): ChatRequest {
    if (req.state !== 'pending') throw this.notPending(req);
    return req;
  }

  /**
   * Runs `work` with the request reserved (VM-1279): a concurrent answer or dismissal of the same request is refused
   * with 409 not_pending instead of delivering a second message to the session.
   */
  private async reserved(
    req: ChatRequest,
    work: () => Promise<ChatRequest>,
    busy: () => HttpError = () => this.busy(req),
  ): Promise<ChatRequest> {
    if (this.resolving.has(req.id)) throw busy();
    this.resolving.add(req.id);
    try {
      return await work();
    } finally {
      this.resolving.delete(req.id);
    }
  }

  /** 409 not_pending for a request another call is answering, dismissing or applying right now. */
  private busy(req: ChatRequest): HttpError {
    return HttpError.conflict(`chat request ${req.id} is being answered`, { reason: 'not_pending', request: req });
  }

  private notPending(req: ChatRequest): HttpError {
    return HttpError.conflict(`chat request ${req.id} is ${req.state}`, { reason: 'not_pending', request: req });
  }

  private load(id: string, grant: Grant | undefined): { req: ChatRequest; run: Run } {
    const req = this.deps.repos.chatRequests.get(id);
    if (!req) throw HttpError.notFound('chat request not found');
    const run = this.run(req.run_id);
    // The session an answer went to (a refreshed controller's current one) may read it and report its result.
    if (grant?.kind === 'run' && req.delivered_to === grant.run) return { req, run };
    // A controller session may see and cancel the waiting follow-ups of its project's earlier controller sessions,
    // the global controller those of every project's controller sessions (VM-1413: `vibem chat follow-up ls --all`).
    if (req.kind === 'follow_up' && this.seesFollowUpsOf(run, grant)) return { req, run };
    this.checkAccess(run, grant);
    return { req, run };
  }

  private run(id: string): Run {
    const run = this.deps.repos.runs.get(id) as Run | undefined;
    if (!run) throw HttpError.notFound('run not found');
    return run;
  }

  private project(run: Run): Project {
    const project = this.deps.repos.projects.get(run.project_id) as Project | undefined;
    if (!project) throw HttpError.notFound('project not found');
    return project;
  }

  /** Run tokens: their own run; controller tokens: the controller sessions of their project (global: internal). */
  private checkAccess(run: Run, grant: Grant | undefined): void {
    if (!grant || grant.kind === 'owner') return;
    if (grant.kind === 'run' && grant.run === run.id) return;
    if (grant.kind === 'controller') {
      if (grant.project === null ? this.project(run).internal === true : grant.project === run.project_id) {
        if (run.mode === 'controller' || grant.project !== null) return;
      }
    }
    throw new HttpError(403, 'forbidden', "a session can only use its own chat's requests");
  }

  private publish(req: ChatRequest, run: Run, actor: string, what: string): void {
    this.deps.events?.publish({
      type: 'run.chat_request',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      ...(run.node_id ? { node_id: run.node_id } : {}),
      summary: `chat request ${req.id} ${what}`.slice(0, 200),
      data: { request_id: req.id, kind: req.kind, state: req.state } as JsonObject,
    });
  }
}

/**
 * Whether the session a request belongs to can still take a message itself. One being refreshed is over, though its
 * node has not confirmed it yet (VM-2363).
 */
export function sessionOpen(run: Run): boolean {
  return OPEN.has(run.status) && !refreshPending(run);
}

function parseStates(raw: string): ChatRequestState[] {
  const out = raw.split(',').filter(Boolean);
  for (const s of out) {
    if (!(CHAT_REQUEST_STATES as readonly string[]).includes(s)) {
      throw HttpError.badRequest(`unknown state ${s}; one of ${CHAT_REQUEST_STATES.join(', ')}`);
    }
  }
  return out as ChatRequestState[];
}

function issues(err: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? `${i.path.map(String).join('.')}: ` : ''}${i.message}`)
    .join('; ');
}

function oneLine(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 300 ? `${t.slice(0, 299)}…` : t;
}
