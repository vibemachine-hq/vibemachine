/**
 * Chat requests (task VM-994, SPEC §10): a controller or chat session sends a structured request into its chat
 * (`vibem chat request`), the chat renders it as an inline window, and the owner's answer reaches the session as a
 * message — a one-line summary and the answer as JSON — through the normal input path, which wakes a sleeping session.
 * The widgets (secret, questions, apply as owner) are kinds of this mechanism.
 *
 * States: pending → answered | cancelled | expired. Expiry and the end of a chat are applied when a request is read.
 * A controller session that ended (refreshed) does not cancel its requests: the answer goes to the project's current
 * controller session.
 */
import {
  CHAT_REQUEST_EXPIRY_S,
  CHAT_REQUEST_KIND_RULES,
  CHAT_REQUEST_STATES,
  chatRequestDismissedMessage,
  chatRequestMessage,
  type ChatRequest,
  type ChatRequestCreate,
  type ChatRequestFormInput,
  type ChatRequestFormSpec,
  type ChatRequestOwnerActionInput,
  type ChatRequestDiffAnswer,
  type ChatRequestDiffInput,
  type ChatRequestDiffSpec,
  DIFF_RESULT_ITEM,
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
import type { ChatOwnerActions, OwnerCall, ProposedCall } from './chat-owner-actions.js';
import type { ChatSecrets } from './chat-secrets.js';

export interface ChatRequestDeps {
  repos: Pick<Repositories, 'chatRequests' | 'runs' | 'projects'>;
  /**
   * Delivers a message to the session of a request and returns the run it went to: the session itself while it is
   * open (running, idle = sleeping, starting), else — for a controller — the project's current controller session.
   * `attachments`: a form's uploads (VM-996), delivered like files the owner attached to a message.
   */
  deliver: (run: Run, project: Project, text: string, actor: string, attachments?: MessageAttachment[]) => Promise<Run>;
  events?: Pick<EventBus, 'publish'>;
  /** The secret widget (VM-995); without it `secret` requests are refused. */
  secrets?: Pick<ChatSecrets, 'checkSpec' | 'prepare'>;
  /** Questions and forms (VM-996): answer checks and pickers; without it `form` requests are refused. */
  forms?: Pick<ChatForms, 'checkFormSpec' | 'checkQuestions' | 'prepareForm'>;
  /** Apply as owner (VM-998); without it `owner_action` requests are refused. */
  ownerActions?: Pick<ChatOwnerActions, 'checkSpec' | 'apply'>;
  /** Where a delivery that failed after an applied action is reported. */
  log?: (msg: string, data: Record<string, unknown>) => void;
  now?: () => number;
}

const OPEN: ReadonlySet<string> = new Set(['running', 'idle', 'starting', 'queued']);

export class ChatRequests {
  private readonly now: () => number;
  /** Owner actions being applied right now (one apply per request). */
  private readonly applying = new Set<string>();

  constructor(private readonly deps: ChatRequestDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** `POST /runs/:id/chat-requests`: only controller and chat sessions, run tokens their own run. */
  create(runId: string, body: ChatRequestCreate, grant: Grant | undefined, actor: string): ChatRequest {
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
    const expiresIn = body.expires_in_s ?? CHAT_REQUEST_EXPIRY_S;
    const req = this.deps.repos.chatRequests.create({
      project_id: run.project_id,
      run_id: run.id,
      kind: body.kind,
      spec: specData,
      created_by: actor,
      created_at: new Date(this.now()).toISOString(),
      expires_at: new Date(this.now() + expiresIn * 1000).toISOString(),
    });
    this.publish(req, run, actor, `asks: ${rules.title(req.spec)}`);
    return req;
  }

  /** `GET /runs/:id/chat-requests`, oldest first. */
  list(runId: string, grant: Grant | undefined, states?: string): { items: ChatRequest[] } {
    const run = this.run(runId);
    this.checkAccess(run, grant);
    const wanted = states ? parseStates(states) : undefined;
    const items = this.deps.repos.chatRequests.listByRun(run.id).map((r) => this.settle(r, run));
    return { items: wanted ? items.filter((r) => wanted.includes(r.state)) : items };
  }

  /** `GET /chat-requests/:id`. */
  get(id: string, grant: Grant | undefined): ChatRequest {
    const { req, run } = this.load(id, grant);
    return this.settle(req, run);
  }

  /**
   * `POST /chat-requests/:id/answer` (owner): the answer goes to the session first, then the request is answered.
   * `ownerCall`: the answering owner's own API access, for applying an `owner_action` (VM-998).
   */
  async answer(
    id: string,
    answer: Record<string, unknown>,
    actor: string,
    opts: { ownerCall?: OwnerCall } = {},
  ): Promise<ChatRequest> {
    const { req: stored, run } = this.load(id, { kind: 'owner' });
    const req = this.pending(this.settle(stored, run));
    const rules = CHAT_REQUEST_KIND_RULES[req.kind];
    const parsed = (rules.input ?? rules.answer).safeParse(answer);
    if (!parsed.success) {
      // Issues name paths and messages only, never the submitted values (a secret's value must not echo back).
      throw HttpError.badRequest(`invalid answer: ${issues(parsed.error)}`, { reason: 'invalid_answer' });
    }
    if (req.kind === 'owner_action' && (parsed.data as ChatRequestOwnerActionInput).decision === 'apply') {
      return this.applyOwnerAction(req, run, actor, opts.ownerCall, req.spec as ChatRequestOwnerActionSpec);
    }
    // A diff with its prepared owner-only call applies like an owner action (VM-1000); without one the session makes
    // the change itself after the approval.
    const diffCall = req.kind === 'diff' ? (req.spec as ChatRequestDiffSpec).apply : undefined;
    if (diffCall && (parsed.data as ChatRequestDiffInput).decision === 'apply') {
      return this.applyOwnerAction(req, run, actor, opts.ownerCall, diffCall);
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
    // Delivered first: an answer the session never got must stay answerable.
    const to = await this.deps.deliver(run, this.project(run), chatRequestMessage(req, value), actor, attachments);
    store?.();
    const done = this.deps.repos.chatRequests.resolve(req.id, {
      state: 'answered',
      answer: value,
      summary: oneLine(rules.summary(value, req.spec)),
      resolved_by: actor,
      delivered_to: to.id,
    });
    if (!done) throw this.notPending(this.deps.repos.chatRequests.get(req.id) ?? req);
    this.publish(done, run, actor, `answered: ${done.summary}`);
    return done;
  }

  /**
   * `POST /chat-requests/:id/results` (VM-999): the session reports what became of a plan's approved items; they are
   * merged into the answer by item and the window shows them. The session that sent it or the owner.
   */
  results(id: string, results: readonly PlanItemResult[], grant: Grant | undefined, actor: string): ChatRequest {
    const { req, run } = this.load(id, grant);
    if (req.kind !== 'plan' && req.kind !== 'diff') {
      throw HttpError.conflict(`chat request ${req.id} is a ${req.kind} request, not a plan or diff`, {
        reason: 'not_a_plan',
      });
    }
    if (req.state !== 'answered' || !req.answer) {
      throw HttpError.conflict(`chat request ${req.id} is ${req.state}: results follow the owner's approval`, {
        reason: 'not_answered',
      });
    }
    if (req.kind === 'diff') return this.diffResult(req, run, results, actor);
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
  ): Promise<ChatRequest> {
    if (!ownerCall) throw HttpError.conflict('this call cannot apply actions', { reason: 'not_supported' });
    const actions = this.ownerActions();
    if (this.applying.has(req.id)) {
      throw HttpError.conflict(`chat request ${req.id} is being applied`, { reason: 'not_pending' });
    }
    this.applying.add(req.id);
    try {
      const value = (await actions.apply(req.id, spec, ownerCall)) as Record<string, unknown>;
      const summary = oneLine(CHAT_REQUEST_KIND_RULES[req.kind].summary(value, req.spec));
      const done = this.deps.repos.chatRequests.resolve(req.id, {
        state: 'answered',
        answer: value,
        summary,
        resolved_by: actor,
        delivered_to: null,
      });
      if (!done) throw this.notPending(this.deps.repos.chatRequests.get(req.id) ?? req);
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
      try {
        const to = await this.deps.deliver(run, this.project(run), chatRequestMessage(req, value), actor);
        return this.deps.repos.chatRequests.delivered(req.id, to.id) ?? done;
      } catch (err) {
        // Applied is applied: the request keeps the result (the session can read it with vibem chat requests).
        this.deps.log?.('applied owner action not delivered', {
          request_id: req.id,
          error: err instanceof Error ? err.message : String(err),
        });
        return done;
      }
    } finally {
      this.applying.delete(req.id);
    }
  }

  /**
   * `POST /chat-requests/:id/cancel`: the session that sent it withdraws it, or the owner dismisses it — then the
   * session is told, so it does not wait for an answer that never comes.
   */
  async cancel(id: string, reason: string | undefined, grant: Grant | undefined, actor: string): Promise<ChatRequest> {
    const { req: stored, run } = this.load(id, grant);
    const req = this.pending(this.settle(stored, run));
    const byOwner = grant === undefined || grant.kind === 'owner';
    let deliveredTo: string | null = null;
    if (byOwner) {
      const to = await this.deps
        .deliver(run, this.project(run), chatRequestDismissedMessage(req, reason), actor)
        .catch(() => null);
      deliveredTo = to?.id ?? null;
    }
    const done = this.deps.repos.chatRequests.resolve(req.id, {
      state: 'cancelled',
      answer: null,
      summary: reason?.trim() || (byOwner ? 'dismissed by the owner' : 'withdrawn by the session'),
      resolved_by: actor,
      delivered_to: deliveredTo,
    });
    if (!done) throw this.notPending(this.deps.repos.chatRequests.get(req.id) ?? req);
    this.publish(done, run, actor, `cancelled: ${done.summary}`);
    return done;
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** Applies expiry and the end of a chat to a pending request (stored, so it happens once). */
  private settle(req: ChatRequest, run: Run): ChatRequest {
    if (req.state !== 'pending') return req;
    let state: ChatRequestState | null = null;
    let summary = '';
    if (Date.parse(req.expires_at) <= this.now()) {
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
    return done;
  }

  private secrets(): NonNullable<ChatRequestDeps['secrets']> {
    if (!this.deps.secrets) {
      throw HttpError.conflict('this master has no secrets vault', { reason: 'not_supported' });
    }
    return this.deps.secrets;
  }

  private ownerActions(): NonNullable<ChatRequestDeps['ownerActions']> {
    if (!this.deps.ownerActions) {
      throw HttpError.conflict('this master cannot apply owner actions', { reason: 'not_supported' });
    }
    return this.deps.ownerActions;
  }

  private forms(): NonNullable<ChatRequestDeps['forms']> {
    if (!this.deps.forms) throw HttpError.conflict('this master has no form support', { reason: 'not_supported' });
    return this.deps.forms;
  }

  private pending(req: ChatRequest): ChatRequest {
    if (req.state !== 'pending') throw this.notPending(req);
    return req;
  }

  private notPending(req: ChatRequest): HttpError {
    return HttpError.conflict(`chat request ${req.id} is ${req.state}`, { reason: 'not_pending', request: req });
  }

  private load(id: string, grant: Grant | undefined): { req: ChatRequest; run: Run } {
    const req = this.deps.repos.chatRequests.get(id);
    if (!req) throw HttpError.notFound('chat request not found');
    const run = this.run(req.run_id);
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

/** Whether the session a request belongs to can still take a message itself. */
export function sessionOpen(run: Run): boolean {
  return OPEN.has(run.status);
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
