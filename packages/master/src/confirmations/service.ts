/**
 * Owner confirmations of destructive controller calls (SPEC §10 "destructive changes ask the owner", task 147).
 * Routes flagged `destructive` in the shared registry (archive a project, remove a repo or volume, apply a prune or disk
 * GC, change the MCP catalog) refuse a controller token's call with **409 `confirmation_required`** and raise an
 * `approval` inbox item (gate `confirm`, options approve/reject) that only the owner can answer — in the Inbox or in
 * the controller chat. The controller repeats exactly the same call with `X-Vibem-Confirm: <item id>`; the master runs
 * it only when the item was approved by the owner within {@link CONFIRM_TTL_MS}, belongs to the same controller, names
 * the same operation with the same params/query/body (fingerprint) and was not used before (one use). Owners and runs
 * are not affected (runs cannot call these routes at all).
 *
 * `ask` permissions (task VM-899) use the same card and the same repeat: a capability set to `ask` for the caller's role
 * (a run or a controller) makes the call answer `409 confirmation_required` with an approval item that names the role,
 * the capability and the deciding layer; the approved repeat runs once.
 *
 * Executed on approval (task VM-1035): the item stores the exact pending request (method, URL, params, query, body,
 * the caller). When the owner approves, the master itself replays it as the caller with the confirmation attached —
 * once (a state transition pending → running decides), only within {@link CONFIRMATION_TTL_MS} of the call and only
 * while the stored request still matches its fingerprint. The result (HTTP status and body; exit code and output tail
 * of a job it started) goes on the card. A caller still blocked in `GET /confirmations/:id?wait=` (the CLI's wait) gets
 * it as that call's answer. A repeat with `X-Vibem-Confirm` answers the stored result instead of running the call again.
 *
 * In the chat (task VM-3111): a call of a controller or chat session is also a card in that session's chat
 * ({@link ConfirmationService.cards}) — the same inbox item, answered through the inbox. It waits
 * `inbox.confirmation_minutes`. Its outcome (result, rejection, expiry) that no waiting call took is sent to the
 * session as a message, which wakes it; an owner's message that comes first carries it as context
 * ({@link ConfirmationService.takeNotes}).
 *
 * Batches (task VM-3125): calls of one session to the same operation, made close together, share the `group_key` of
 * their items and are shown as one card. Only the display is shared: every call keeps its own item, hash, expiry,
 * answer and result, so an approval never covers a call that joined later. Commands on a machine never join one
 * ({@link batchable}).
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  capability as capabilityOf,
  decodeCallContext,
  CONFIRMATION_FINAL,
  CONFIRMATION_TTL_MS,
  isDestructive,
  isNegativeOption,
  NODE_EXEC_DEFAULT_S,
  NODE_EXEC_MEMORY_DEFAULT_MB,
  ROLE_LABELS,
  type ApiToken,
  type Confirmation,
  type ConfirmationCard,
  type ConfirmationRequest,
  type ConfirmationResult,
  type InboxItem,
  type Job,
  type PermissionEntry,
  type RouteDef,
  type Run,
} from '@vibem/shared';
import type { Principal } from '../auth/routes.js';
import { TERMINAL_RUN_STATUSES, type Grant } from '../auth/tokens.js';
import type { ConfirmationRow, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { CONFIRM_GATE, WITHDRAWN_NOTE, type InboxService } from '../inbox/service.js';
import { confirmationSubject, type SubjectRepos } from './subject.js';

/** How long an approval of a call from before VM-1035 (no stored request) can be used after the owner answered it. */
export const CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;
const SHOWN_JSON_MAX = 2000;
/** Largest response body kept for a repeat of the executed call (larger ones are cut to a note). */
const RESULT_BODY_MAX = 256 * 1024;
/** Output tail of a job the call started, on the card and in the result. */
const TAIL_LINES = 30;
const TAIL_CHARS = 3000;
/** Header of the master's own replay of an approved call (one-time nonce, never accepted from outside). */
export const REPLAY_HEADER = 'x-vibem-replay';
const REPLAY_TTL_MS = 60_000;
/** How long a waiting call (between two polls of the CLI) may take an outcome before the session is sent it. */
const TELL_GRACE_MS = 3000;
/** How long an outcome that could not be sent (the node away) is tried again. */
const TELL_RETRY_MS = 24 * 60 * 60 * 1000;
const SESSION_MODES: ReadonlySet<string> = new Set(['controller', 'chat']);
/** A call joins the open calls of its kind made at most this long before it (a waiting CLI call takes up to 2 min). */
const BATCH_GAP_MS = 10 * 60_000;
/** Most calls of one batch; the next one starts another. */
const BATCH_MAX = 20;
/** Routes that change a machine or run something as root there: always a card of their own (VM-3125). */
const SINGLE_ROUTES = /^\/(nodes|diagnostics|admin|probes|provisions)(\/|$)|\/exec$/;
/** Longest call an Ask again message repeats; a message to a running session holds 8000 characters (`run.steer`). */
const CALL_TEXT_MAX = 6500;
const CALL_TEXT_CUT = 1000;
const RESULT_MARK = '\n\n---\n**Result**';
const FINAL_JOB = new Set(['succeeded', 'failed', 'cancelled']);

type Repos = Pick<Repositories, 'confirmations' | 'inbox' | 'projects'> &
  Partial<Pick<Repositories, 'runs' | 'apiTokens' | 'jobs' | 'controllerChats' | 'nodes'>> &
  SubjectRepos;

/** Sends a session (its chat's current one when it ended) a message, waking it; rejects when none can take it. */
export type ConfirmationTeller = (run: Run, text: string) => Promise<unknown>;

/** The master's replay of a stored request as `principal` (`app.inject` with {@link REPLAY_HEADER}). */
export type ConfirmationExecutor = (
  request: ConfirmationRequest,
  replay: { nonce: string; confirm: string },
) => Promise<{ status: number; body: unknown }>;

export interface ConfirmationCheck {
  /** Marks the confirmation used and resolves its item; call after the confirmed call succeeded (with its answer). */
  commit(answer?: { status: number; body: unknown }): void;
  /**
   * The call was executed (or is being executed) by the master on approval (VM-1035): answer its stored result
   * instead of running the handler again.
   */
  stored?: () => Promise<{ status: number; body: unknown }>;
}

/** The request facts `check` stores for the execution on approval. */
export interface CallFacts {
  method: string;
  url: string;
  tokenId: string | null;
  /** The session run that made the call (`sessionRunId`). */
  runId?: string | undefined;
  /** Its `X-Vibem-Call-Context` header. */
  callContext?: string | undefined;
}

/** What a call asks for; with `if_match` (canonical, e.g. `"3"`) only while the entity is at that version. */
export interface RawCall {
  params: unknown;
  query: unknown;
  body: unknown;
  if_match?: string | undefined;
}

/** JSON with sorted object keys (equal requests fingerprint equally regardless of key order). */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const isEmpty = (v: unknown) =>
  v === undefined || v === null || (typeof v === 'object' && Object.keys(v as object).length === 0);

export function confirmFingerprint(operationId: string, raw: RawCall): string {
  const norm = (v: unknown) => (isEmpty(v) ? null : v);
  return createHash('sha256')
    .update(
      stableJson({
        op: operationId,
        params: norm(raw.params),
        query: norm(raw.query),
        body: norm(raw.body),
        // Left out when absent: fingerprints of calls without a condition stay as they were.
        ...(raw.if_match ? { if_match: raw.if_match } : {}),
      }),
    )
    .digest('hex');
}

function shown(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? 'null';
  return text.length > SHOWN_JSON_MAX ? `${text.slice(0, SHOWN_JSON_MAX - 1)}…` : text;
}

/** Whether calls of this route may share a card with others of the same operation. */
export const batchable = (route: Pick<RouteDef, 'path'>): boolean => !SINGLE_ROUTES.test(route.path);

export class ConfirmationService {
  private readonly now: () => number;
  private readonly ttlMs: number;
  /** Executions in flight, by item id (a repeat waits for it). */
  private readonly inflight = new Map<string, Promise<ConfirmationRow | undefined>>();
  /** One-time replay nonces → the caller's principal. */
  private readonly replays = new Map<string, { principal: Principal; until: number }>();
  /** Grants of the master's replays: only they may use a stored request's approval. */
  private readonly replayGrants = new WeakSet<Grant>();
  /** Waiters of `GET /confirmations/:id?wait=`, by item id. */
  private readonly waiters = new Map<string, Set<() => void>>();
  /** The master is closing: nobody waits here any more (VM-2415). */
  private closing = false;
  /** Set late by the app (it needs the Fastify instance): replays a stored request. */
  executor: ConfirmationExecutor | null = null;
  /** Set late by the app: sends outcomes to the session that asked (VM-3111). */
  tell: ConfirmationTeller | null = null;
  /** Outcomes about to be sent, by item id. */
  private readonly tellTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Items whose message is on its way to the session. */
  private readonly telling = new Set<string>();

  constructor(
    private readonly opts: {
      repos: Repos;
      inbox: Pick<InboxService, 'raiseConfirmation' | 'closeConfirmation'> &
        Partial<Pick<InboxService, 'confirmationOutcome'>>;
      now?: () => number;
      /** How long a pending request waits for the approval (default {@link CONFIRMATION_TTL_MS}). */
      ttlMs?: number;
      /** The same for a call of a controller or chat session (`inbox.confirmation_minutes`, VM-3111). */
      sessionTtlMs?: (run: Run) => number;
      /** Wait before an outcome is sent to the session (tests; default {@link TELL_GRACE_MS}). */
      tellGraceMs?: number;
      /**
       * Extra lines for an operation's confirmation item (task VM-461: a SQL write's dry run and row count); null or
       * undefined adds nothing.
       */
      preview?: (operationId: string, raw: RawCall) => string | null | undefined;
    },
  ) {
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? CONFIRMATION_TTL_MS;
  }

  /**
   * Checks a call before it runs. Returns undefined when no confirmation is needed (not a controller, not a
   * destructive call), a check to commit after success when the confirmation is valid, and throws otherwise.
   */
  check(
    grant: Grant | null | undefined,
    route: RouteDef,
    raw: RawCall,
    header: string | string[] | undefined,
    targetProject: string | null,
    opts: {
      /** A capability set to `ask` for the caller (VM-899): confirm even when the call is not destructive. */
      ask?: PermissionEntry | undefined;
      /** Skip the destructive-call rule (the `allow_approvals` preset); an `ask` still confirms. */
      skipDestructive?: boolean;
      /** The request itself (VM-1035): stored so the approval executes it. */
      facts?: CallFacts | undefined;
    } = {},
  ): ConfirmationCheck | undefined {
    const subject = subjectOf(grant);
    if (!subject) return undefined;
    const destructive = grant?.kind === 'controller' && !opts.skipDestructive && isDestructive(route, raw);
    if (!destructive && !opts.ask) return undefined;
    const fingerprint = confirmFingerprint(route.operationId, raw);
    const id = (Array.isArray(header) ? header[0] : header)?.trim();
    if (!id) {
      throw this.required(
        route,
        raw,
        subject.actor,
        fingerprint,
        subject.project ?? targetProject,
        opts.ask,
        opts.facts,
      );
    }
    return this.validate(id, subject.actor, route, fingerprint, grant);
  }

  /**
   * A valid approval of exactly this call (`X-Vibem-Confirm`) by the owner, or undefined — never throws and never
   * raises an item. For calls whose need for a confirmation only a service finds out (an `ask` capability resolved
   * inside a service, VM-899): the handler runs approved, and the check is committed after success.
   */
  approved(
    grant: Grant | null | undefined,
    route: RouteDef,
    raw: RawCall,
    header: string | string[] | undefined,
  ): ConfirmationCheck | undefined {
    const subject = subjectOf(grant);
    const id = (Array.isArray(header) ? header[0] : header)?.trim();
    if (!subject || !id) return undefined;
    try {
      return this.validate(id, subject.actor, route, confirmFingerprint(route.operationId, raw), grant);
    } catch {
      return undefined;
    }
  }

  /** The 409 with an approval item for a call a service found to need an `ask` capability (VM-899). */
  askRequired(
    grant: Grant | null | undefined,
    route: RouteDef,
    raw: RawCall,
    entry: PermissionEntry,
    targetProject: string | null,
    facts?: CallFacts,
  ): HttpError | undefined {
    const subject = subjectOf(grant);
    if (!subject) return undefined;
    const fingerprint = confirmFingerprint(route.operationId, raw);
    return this.required(route, raw, subject.actor, fingerprint, subject.project ?? targetProject, entry, facts);
  }

  private validate(
    id: string,
    actor: string,
    route: RouteDef,
    fingerprint: string,
    grant: Grant | null | undefined,
  ): ConfirmationCheck {
    const repos = this.opts.repos;
    const row = repos.confirmations.get(id);
    const item = row ? repos.inbox.get(id) : undefined;
    if (!row || !item || item.gate !== CONFIRM_GATE || row.actor !== actor) {
      throw new HttpError(409, 'confirmation_invalid', `no confirmation ${id.slice(0, 64)} for this controller`);
    }
    if (row.operation_id !== route.operationId || row.fingerprint !== fingerprint) {
      throw new HttpError(
        409,
        'confirmation_invalid',
        `confirmation ${id} was given for another call (${row.operation_id}); repeat exactly the confirmed call or ask again without X-Vibem-Confirm`,
        { inbox_item_id: id, operation: row.operation_id },
      );
    }
    const replay = this.isReplay(grant);
    // A failed execution leaves the approval usable: the caller may repeat the call (e.g. after the runs ended).
    const retry = !!row.request && !replay && row.state === 'failed';
    if (row.request && !replay && !retry && item.answer?.option === 'approve' && item.answer.by === 'owner') {
      // Executed by the master on approval (VM-1035): a repeat answers the stored result, it never runs twice.
      return { commit: () => {}, stored: async () => storedAnswer(id, await this.settle(id)) };
    }
    if (row.request && replay && row.state !== 'running') {
      throw new HttpError(409, 'confirmation_invalid', `confirmation ${id} is not being executed`, {
        inbox_item_id: id,
      });
    }
    if (row.consumed_at) {
      throw new HttpError(409, 'confirmation_invalid', `confirmation ${id} was already used; ask again`, {
        inbox_item_id: id,
      });
    }
    const answer = item.answer;
    if (!answer) {
      if (item.status === 'open') {
        throw new HttpError(409, 'confirmation_pending', `the owner has not answered inbox item ${id} yet`, {
          inbox_item_id: id,
        });
      }
      throw new HttpError(403, 'confirmation_rejected', `inbox item ${id} was closed without approval`, {
        inbox_item_id: id,
      });
    }
    if (answer.option !== 'approve' || answer.by !== 'owner') {
      throw new HttpError(403, 'confirmation_rejected', `the owner rejected this call (inbox item ${id})`, {
        inbox_item_id: id,
        ...(answer.text ? { answer: answer.text } : {}),
      });
    }
    if ((!row.request || retry) && this.now() - Date.parse(answer.at) > CONFIRM_TTL_MS) {
      throw new HttpError(409, 'confirmation_invalid', `the approval in inbox item ${id} expired; ask again`, {
        inbox_item_id: id,
      });
    }
    return {
      commit: (done) => {
        if (!repos.confirmations.consume(id)) return;
        if (retry && done) {
          const updated = repos.confirmations.update(id, {
            state: 'done',
            result: { status: done.status, body: capBody(done.body) },
            reason: null,
            finished_at: this.iso(),
          });
          if (updated) this.cardResult(updated);
          // The caller made this repeat itself: it has the answer.
          repos.confirmations.markDelivered(id);
          this.wake(id);
        }
        const current = repos.inbox.get(id);
        if (current) this.opts.inbox.closeConfirmation(current, actor);
      },
    };
  }

  /** 409 with the (new or still open) approval item for this exact call. */
  private required(
    route: RouteDef,
    raw: RawCall,
    actor: string,
    fingerprint: string,
    projectId: string | null,
    ask?: PermissionEntry,
    facts?: CallFacts,
  ): HttpError {
    const repos = this.opts.repos;
    // The same call asked again while its item is open (or approved and unused): the same item, no duplicate. One
    // whose request expired is closed with a note and a new one raised.
    const reuse = repos.confirmations
      .findOpen(actor, fingerprint)
      .filter((r) => !r.request || r.state === 'pending' || r.state === 'running')
      .filter((r) => r.state === 'running' || !r.request || !this.expire(r))
      .map((r) => repos.inbox.get(r.inbox_item_id))
      .find((i) => i && (i.status === 'open' || (i.status === 'answered' && i.answer?.option === 'approve')));
    const session = this.sessionOf(facts?.runId);
    // Asked again by a later session of the chat: the open card moves there with it.
    const before = reuse && session ? repos.confirmations.get(reuse.id)?.run_id : undefined;
    if (reuse && session && before !== session.id && !this.sessionLive(before)) {
      repos.confirmations.moveToRun(reuse.id, session.id);
    }
    const ttlMs = session && this.opts.sessionTtlMs ? this.opts.sessionTtlMs(session) : this.ttlMs;
    const expiresAt = new Date(this.now() + ttlMs).toISOString();
    const request: ConfirmationRequest | null = facts
      ? {
          method: facts.method,
          url: facts.url,
          params: raw.params ?? null,
          query: raw.query ?? null,
          body: raw.body ?? null,
          ...(raw.if_match ? { if_match: raw.if_match } : {}),
          ...(facts.callContext ? { call_context: facts.callContext } : {}),
          token_id: facts.tokenId,
          ...(facts.runId ? { run_id: facts.runId } : {}),
          expires_at: expiresAt,
          ttl_minutes: Math.round(ttlMs / 60_000),
        }
      : null;
    const itemProject = projectId && repos.projects.get(projectId) ? projectId : null;
    const batch =
      reuse || !request || !batchable(route) ? null : this.batchFor(actor, route.operationId, itemProject, request);
    const item =
      reuse ??
      this.opts.inbox.raiseConfirmation(
        {
          projectId: itemProject,
          title: `${ask ? 'Allow once' : 'Confirm'}: ${route.summary.split(/[.;(]/)[0]!.trim()}${confirmationSubject(repos, route.path, raw, projectId)}`,
          context: this.context(
            route,
            raw,
            actor,
            projectId ? repos.projects.get(projectId)?.name : undefined,
            ask,
            request ? { request, hash: fingerprint.slice(0, 12), expiresAt } : undefined,
          ),
          actor,
          ...(batch ? { group: batch.key } : {}),
        },
        (created) => {
          repos.confirmations.create({
            inbox_item_id: created.id,
            actor,
            operation_id: route.operationId,
            fingerprint,
            request,
          });
          // The first call of a batch was a card of its own until now.
          if (batch?.first) repos.inbox.update(batch.first, { group_key: batch.key });
        },
      );
    const approved = item.status === 'answered';
    const stored = repos.confirmations.get(item.id);
    const executes = !!stored?.request;
    const chat = this.sessionOf(stored?.run_id);
    const where = chat ? 'the owner sees it as a card in this chat and in the Inbox' : 'the owner sees it in the Inbox';
    const later = chat
      ? `the outcome comes to you as a message (also: vibem inbox show ${item.id})`
      : `read it later with vibem inbox show ${item.id} (GET /confirmations/${item.id})`;
    const message = executes
      ? approved
        ? `the owner already approved this call: the master executes it (inbox item ${item.id}); its result: GET /confirmations/${item.id} (vibem inbox show ${item.id})`
        : `this call needs the owner's confirmation: inbox item ${item.id} asks for it; ${where}. When the owner approves, the master executes exactly this call once as you — do not repeat it. The CLI waits for the answer and prints the result (--approval-wait); after that ${later}`
      : approved
        ? `the owner already approved this call: repeat it with confirm ${item.id}`
        : `this call needs the owner's confirmation: inbox item ${item.id} asks for it — tell the owner, wait for the approval, then repeat exactly this call with confirm ${item.id} (MCP argument \`confirm\`, CLI --confirm, header X-Vibem-Confirm)`;
    return new HttpError(409, 'confirmation_required', message, {
      inbox_item_id: item.id,
      operation: route.operationId,
      status: item.status,
      actor,
      ...(executes ? { executes_on_approval: true } : {}),
      ...(chat ? { in_chat: true } : {}),
      ...(ask ? { reason: 'permission_ask', capability: ask.capability, role: ask.role } : {}),
    });
  }

  /**
   * The batch a new call joins (VM-3125): the newest open call of the same caller, session, operation and project, when
   * it was made at most {@link BATCH_GAP_MS} ago. `first`: that call has no batch yet and gets the key too.
   */
  private batchFor(
    actor: string,
    operationId: string,
    projectId: string | null,
    request: ConfirmationRequest,
  ): { key: string; first: string | null } | null {
    const repos = this.opts.repos;
    const now = this.now();
    const newest = repos.confirmations
      .pendingRequests()
      .filter((r) => r.actor === actor && r.operation_id === operationId)
      .filter((r) => (r.run_id ?? null) === (request.run_id ?? null))
      .filter((r) => now - madeAt(r.request!) <= BATCH_GAP_MS && now <= Date.parse(r.request!.expires_at))
      .map((r) => repos.inbox.get(r.inbox_item_id))
      .filter((i): i is InboxItem => i?.status === 'open' && i.project_id === projectId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))[0];
    if (!newest) return null;
    if (!newest.group_key) return { key: `confirm-${newest.id}`, first: newest.id };
    const size = repos.inbox.list({ project_id: projectId, group_key: newest.group_key }).length;
    return size < BATCH_MAX ? { key: newest.group_key, first: null } : null;
  }

  private context(
    route: RouteDef,
    raw: RawCall,
    actor: string,
    projectName: string | undefined,
    ask?: PermissionEntry,
    stored?: { request: ConfirmationRequest; hash: string; expiresAt: string },
  ): string {
    const who = actor.startsWith('run:')
      ? `${ask ? `A run (${ROLE_LABELS[ask.role]})` : 'A run'} of ${projectName ?? 'the project'}`
      : actor === 'controller:global'
        ? 'The Controller'
        : `The controller of ${projectName ?? 'the project'}`;
    const lines = [
      `${who} (\`${actor}\`) wants to: **${route.summary}**.`,
      '',
      `- Call: \`${route.method} ${route.path}\` (\`${route.operationId}\`)`,
    ];
    const command = commandLine(route, raw);
    if (command) lines.push(`- Command: \`${command.command.replace(/`/g, "'")}\``, `- Runs as: ${command.target}`);
    if (stored) {
      lines.push(
        `- Request: \`${stored.request.method} ${stored.request.url.slice(0, 300)}\``,
        `- Request hash: \`${stored.hash}\``,
        `- Expires: ${stored.expiresAt} (not executed after that)`,
      );
    }
    if (raw.if_match) {
      lines.push(`- Only if still at version ${raw.if_match.replace(/"/g, '')}: a newer version is not overwritten`);
    }
    const why = decodeCallContext(stored?.request.call_context).why;
    if (why) lines.push(`- Why: ${why.replace(/\s+/g, ' ').slice(0, 500)}`);
    if (ask) {
      const label = capabilityOf(ask.capability)?.label ?? ask.capability;
      lines.push(
        `- Permission: ${label} (\`${ask.capability}\`) is set to **ask** for ${ROLE_LABELS[ask.role]} ` +
          `(\`permissions.${ask.role}\` ${ask.key ?? ask.capability}, ${ask.source} layer)`,
      );
    }
    if (!isEmpty(raw.params)) lines.push(`- Target: \`${stableJson(raw.params).slice(0, 300)}\``);
    if (!isEmpty(raw.query)) lines.push(`- Query: \`${stableJson(raw.query).slice(0, 300)}\``);
    if (!isEmpty(raw.body)) lines.push('', '```json', shown(raw.body), '```');
    const preview = this.opts.preview?.(route.operationId, raw);
    if (preview) lines.push('', preview);
    const caller = actor.startsWith('run:') ? 'the run' : 'the controller';
    lines.push(
      '',
      stored
        ? `**Approve** executes exactly this call once, right away, as ${caller}; the result appears here. **Reject** refuses it.`
        : `**Approve** lets ${caller} make exactly this call once (within ${CONFIRM_TTL_MS / 3_600_000} h). **Reject** refuses it.`,
    );
    return lines.join('\n');
  }

  // ---- Execution on approval (VM-1035) ----

  /** The owner answered a confirmation item (the `inbox.answered` event): approve executes, a no records why. */
  onAnswered(item: InboxItem): void {
    if (item.gate !== CONFIRM_GATE || !item.answer) return;
    const row = this.opts.repos.confirmations.get(item.id);
    if (!row?.request || row.state !== 'pending') return;
    const answer = item.answer;
    if (answer.option === 'approve' && answer.by === 'owner') {
      void this.settle(item.id).catch(() => undefined);
      return;
    }
    if (answer.option === 'approve') return;
    const why = answer.text?.trim();
    const reason = `the owner ${isNegativeOption(answer.option) || answer.option === 'reject' ? 'rejected' : 'answered'} it${why ? `: ${why}` : ''}`;
    if (
      this.opts.repos.confirmations.transition(item.id, 'pending', {
        state: 'rejected',
        reason,
        finished_at: this.iso(),
      })
    ) {
      this.wake(item.id);
    }
  }

  /**
   * A confirmation item was closed (the `inbox.resolved` event, VM-1270): closed without an answer — Resolve, bulk
   * resolve, Clear stale, a project archive — the call can never run, so a pending confirmation ends `rejected` and its
   * waiters return. An answered card is the answer's business (onAnswered); an executed or expired one is final already.
   */
  onResolved(item: InboxItem): void {
    if (item.gate !== CONFIRM_GATE) return;
    const current = this.opts.repos.inbox.get(item.id) ?? item;
    if (current.answer) return;
    const row = this.opts.repos.confirmations.get(item.id);
    if (row?.state !== 'pending') return;
    if (
      this.opts.repos.confirmations.transition(item.id, 'pending', {
        state: 'rejected',
        reason: current.thread.at(-1)?.text.startsWith(WITHDRAWN_NOTE)
          ? 'the run withdrew its request; it was not executed'
          : 'the owner closed the card without approving it; it was not executed',
        finished_at: this.iso(),
      })
    ) {
      this.wake(item.id);
    }
  }

  /**
   * Expires every pending stored request past its `expires_at` (VM-1270): its card closes with the note and its
   * waiters return, instead of waiting until the same call is asked again. Returns how many expired.
   */
  expireDue(): number {
    let n = 0;
    for (const row of this.opts.repos.confirmations.pendingRequests()) if (this.expire(row)) n += 1;
    return n;
  }

  /**
   * Sends again what a session could not take before (its node away) or a master stop cut off (VM-3111), for
   * {@link TELL_RETRY_MS} after the outcome.
   */
  async tellDue(): Promise<void> {
    if (!this.tell) return;
    const at = (ms: number) => new Date(this.now() - ms).toISOString();
    const grace = this.opts.tellGraceMs ?? TELL_GRACE_MS;
    for (const row of this.opts.repos.confirmations.untold(at(TELL_RETRY_MS), at(grace))) {
      await this.tellOutcome(row.inbox_item_id);
    }
  }

  /**
   * At the master's start (VM-2297): an execution the last stop or crash interrupted never comes back. It ends `failed`
   * and its approval is used up — the call may have run partly, so the owner is asked again before it runs once more.
   * Returns how many were interrupted.
   */
  settleInterrupted(): number {
    let n = 0;
    for (const row of this.opts.repos.confirmations.runningRequests()) {
      const id = row.inbox_item_id;
      if (this.inflight.has(id)) continue;
      const ended = this.opts.repos.confirmations.transition(id, 'running', {
        state: 'failed',
        reason: 'interrupted by a master restart; it may have run partly — check what it did before asking again',
        finished_at: this.iso(),
      });
      if (!ended) continue;
      this.opts.repos.confirmations.consume(id);
      this.cardResult(ended);
      this.wake(id);
      n += 1;
    }
    return n;
  }

  /** Waits for the executions in flight, at most `ms` (the master's stop). */
  async drain(ms: number): Promise<void> {
    if (!this.inflight.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.inflight.values()]),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))),
    ]);
    clearTimeout(timer);
  }

  /**
   * The master's stop: executions in flight get at most `drainMs` to end (their waiters read the outcome), then every
   * waiting read answers with the state it has. A wait of up to 60 s must not hold the shutdown (VM-2415).
   */
  async close(drainMs: number): Promise<void> {
    await this.drain(drainMs);
    this.closing = true;
    for (const t of this.tellTimers.values()) clearTimeout(t);
    this.tellTimers.clear();
    for (const id of [...this.waiters.keys()]) this.wake(id);
  }

  /**
   * Executes an approved confirmation's stored request once and returns the row afterwards; a second call (another
   * approve, a repeat, the event and the answer route both) waits for the same execution or finds it done.
   */
  settle(id: string): Promise<ConfirmationRow | undefined> {
    const running = this.inflight.get(id);
    if (running) return running;
    const p = this.execute(id).finally(() => {
      this.inflight.delete(id);
      this.wake(id);
    });
    this.inflight.set(id, p);
    return p;
  }

  private async execute(id: string): Promise<ConfirmationRow | undefined> {
    const repos = this.opts.repos;
    const row = repos.confirmations.get(id);
    if (!row?.request || row.state !== 'pending') return row;
    const item = repos.inbox.get(id);
    if (!item?.answer || item.answer.option !== 'approve' || item.answer.by !== 'owner') return row;
    if (this.expire(row)) return repos.confirmations.get(id);
    if (confirmFingerprint(row.operation_id, row.request) !== row.fingerprint) {
      return this.notRun(
        row,
        'invalid',
        'the stored request no longer matches what the owner saw (hash); it was not executed',
      );
    }
    const principal = this.callerOf(row);
    if (!principal) {
      return this.notRun(row, 'invalid', `the caller (${row.actor}) is gone: its project was removed or the run ended`);
    }
    if (!this.executor) return this.notRun(row, 'invalid', 'this master cannot execute approved calls');
    if (!repos.confirmations.transition(id, 'pending', { state: 'running' })) return repos.confirmations.get(id);
    let res: { status: number; body: unknown };
    try {
      res = await this.executor(row.request, { nonce: this.issueReplay(principal), confirm: id });
    } catch (err) {
      res = {
        status: 500,
        body: { error: { code: 'internal', message: err instanceof Error ? err.message : String(err) } },
      };
    }
    const ok = res.status >= 200 && res.status < 300;
    const jobId = ok ? jobIdOf(res.body) : null;
    const result: ConfirmationResult = {
      status: res.status,
      body: capBody(res.body),
      ...(jobId ? { job_id: jobId } : {}),
    };
    const done = repos.confirmations.transition(id, 'running', {
      state: ok ? 'done' : 'failed',
      result,
      job_id: jobId,
      finished_at: this.iso(),
    });
    if (!done) return repos.confirmations.get(id);
    // A failed call leaves its approval unused (as before VM-1035): the caller may repeat it within the approval's
    // validity; the card says so.
    this.cardResult(done);
    const job = jobId ? repos.jobs?.get(jobId) : undefined;
    if (job && FINAL_JOB.has(job.status)) this.onJobFinished(job);
    return repos.confirmations.get(id);
  }

  /** A job an executed call started has ended: exit code and output tail into the result and on the card. */
  onJobFinished(job: Pick<Job, 'id' | 'status' | 'result' | 'error'>): void {
    const repos = this.opts.repos;
    const row = repos.confirmations.byJob(job.id);
    if (!row?.result || row.result.job_status) return;
    const code = (job.result as { exit_code?: unknown } | null)?.exit_code;
    const lines = (repos.jobs?.logs(job.id) ?? [])
      .map((l) => l.line.replace(/^(out|err)\| /, ''))
      .filter((l) => !/^attempt \d+/.test(l));
    let tail = lines.slice(-TAIL_LINES).join('\n');
    if (tail.length > TAIL_CHARS) tail = `…${tail.slice(-TAIL_CHARS + 1)}`;
    const result: ConfirmationResult = {
      ...row.result,
      job_status: job.status,
      exit_code: typeof code === 'number' ? code : null,
      output_tail: tail || (job.error ?? null),
    };
    const updated = repos.confirmations.update(row.inbox_item_id, { result }) ?? row;
    this.cardResult(updated);
    this.wake(row.inbox_item_id);
  }

  /** Expires a pending request past its TTL (closed with a note); true when it is (now) expired. */
  private expire(row: ConfirmationRow): boolean {
    if (row.state === 'expired') return true;
    if (row.state !== 'pending' || !row.request || this.now() <= Date.parse(row.request.expires_at)) return false;
    this.notRun(
      row,
      'expired',
      `the request expired ${row.request.ttl_minutes ?? Math.round(this.ttlMs / 60_000)} min after it was made, before it was approved; it was not executed — the caller must ask again`,
    );
    return true;
  }

  private notRun(row: ConfirmationRow, state: 'expired' | 'invalid', reason: string): ConfirmationRow | undefined {
    const repos = this.opts.repos;
    const updated = repos.confirmations.transition(row.inbox_item_id, 'pending', {
      state,
      reason,
      finished_at: this.iso(),
    });
    if (!updated) return repos.confirmations.get(row.inbox_item_id);
    this.cardResult(updated);
    const item = repos.inbox.get(row.inbox_item_id);
    if (item) this.opts.inbox.closeConfirmation(item, 'system');
    this.wake(row.inbox_item_id);
    return updated;
  }

  /** The outcome on the card: a Result section in the context (replaced when the job ends) and a thread note. */
  private cardResult(row: ConfirmationRow): void {
    const item = this.opts.repos.inbox.get(row.inbox_item_id);
    if (!item || !this.opts.inbox.confirmationOutcome) return;
    const section = resultSection(row);
    const base = item.context.includes(RESULT_MARK)
      ? item.context.slice(0, item.context.indexOf(RESULT_MARK))
      : item.context;
    this.opts.inbox.confirmationOutcome(item, `${base}${RESULT_MARK}${section}`, outcomeLine(row));
  }

  /** The caller's principal for the replay: the same role as when it called (its token may be gone by now). */
  private callerOf(row: ConfirmationRow): Principal | null {
    const repos = this.opts.repos;
    let grant: Grant | null = null;
    if (row.actor === 'controller:global') grant = { kind: 'controller', project: null };
    else if (row.actor.startsWith('controller:')) {
      const project = row.actor.slice('controller:'.length);
      if (repos.projects.get(project)) grant = { kind: 'controller', project };
    } else if (row.actor.startsWith('run:')) {
      const run = repos.runs?.get(row.actor.slice('run:'.length));
      if (run && !TERMINAL_RUN_STATUSES.has(run.status)) grant = { kind: 'run', run: run.id, project: run.project_id };
    }
    if (!grant) return null;
    this.replayGrants.add(grant);
    const sessionId = row.run_id ?? row.request?.run_id;
    const tokenId = row.request?.token_id ?? null;
    const known = tokenId ? repos.apiTokens?.list().find((t) => t.id === tokenId) : undefined;
    const token: ApiToken = known ?? {
      id: tokenId ?? row.inbox_item_id,
      version: 1,
      // Named like the session's own token, so the call still knows the session that made it (`sessionRunId`, VM-2890).
      name: sessionId ? `run ${sessionId}` : `confirmed call ${row.inbox_item_id}`,
      scope: row.actor,
      expires_at: null,
      created_at: row.created_at,
      last_used_at: null,
    };
    return { via: 'token', scope: row.actor, grant, token };
  }

  private issueReplay(principal: Principal): string {
    const now = this.now();
    for (const [k, v] of this.replays) if (v.until < now) this.replays.delete(k);
    const nonce = randomBytes(32).toString('base64url');
    this.replays.set(nonce, { principal, until: now + REPLAY_TTL_MS });
    return nonce;
  }

  /** Whether the master makes this call itself, because the owner approved it (VM-1035). */
  isReplay(grant: Grant | null | undefined): boolean {
    return !!grant && this.replayGrants.has(grant);
  }

  /** The principal of a master replay (one use); undefined for anything else. */
  takeReplay(nonce: string | string[] | undefined): Principal | undefined {
    const key = Array.isArray(nonce) ? nonce[0] : nonce;
    if (!key) return undefined;
    const hit = this.replays.get(key);
    this.replays.delete(key);
    return hit && hit.until >= this.now() ? hit.principal : undefined;
  }

  // ---- Reading the outcome ----

  /**
   * `GET /confirmations/:id`: owners see every one, controllers and runs their own. `reader`: the caller's session.
   * `gone`: whether the caller hung up during the wait (a killed CLI), so it did not get the answer.
   */
  async view(
    id: string,
    grant: Grant | null | undefined,
    waitS = 0,
    reader?: string,
    gone: () => boolean = () => false,
  ): Promise<Confirmation> {
    const subject = subjectOf(grant);
    const load = () => {
      const row = this.opts.repos.confirmations.get(id);
      if (!row || (grant?.kind !== 'owner' && row.actor !== subject?.actor)) {
        throw HttpError.notFound('confirmation not found');
      }
      return row;
    };
    // A request past its expiry reads as expired, not pending (VM-1270), also when it expires during the wait.
    const fresh = () => {
      const r = load();
      return r.state === 'pending' && this.expire(r) ? load() : r;
    };
    let row = fresh();
    const deadline = Date.now() + waitS * 1000;
    while (!this.closing && !gone() && !CONFIRMATION_FINAL.has(row.state) && Date.now() < deadline) {
      const expiresIn = row.request ? Date.parse(row.request.expires_at) - this.now() + 1 : Infinity;
      await this.waitFor(id, Math.max(0, Math.min(deadline - Date.now(), expiresIn)));
      row = fresh();
    }
    // A final outcome the caller read itself is delivered: it is not repeated with the owner's next message. Another
    // chat of the global controller reading it does not count (VM-2362).
    const own = subject && row.actor === subject.actor && (!reader || this.chatOf(reader) === this.chatOfCall(row));
    if (own && !gone() && CONFIRMATION_FINAL.has(row.state) && row.request) {
      this.opts.repos.confirmations.markDelivered(id);
    }
    return this.shape(row);
  }

  private shape(row: ConfirmationRow): Confirmation {
    const path = row.request?.url.replace(/^\/api\/v1/, '') ?? null;
    return {
      id: row.inbox_item_id,
      actor: row.actor,
      operation: row.operation_id,
      method: row.request?.method ?? null,
      path,
      hash: row.fingerprint.slice(0, 12),
      state: row.state,
      created_at: row.created_at,
      expires_at: row.request?.expires_at ?? new Date(Date.parse(row.created_at) + CONFIRM_TTL_MS).toISOString(),
      finished_at: row.finished_at,
      result: row.result,
      reason: row.reason,
    };
  }

  // ---- The card in the session's chat (VM-3111) ----

  /**
   * `GET /runs/:id/confirmations` (owner): the session's calls as cards, oldest first. A controller session also gets
   * the open ones of its chat's ended sessions (their outcome comes to it) and, in the main chat, those of callers
   * without a session.
   */
  cards(runId: string): ConfirmationCard[] {
    const repos = this.opts.repos;
    const run = repos.runs?.get(runId) as Run | undefined;
    if (!run) throw HttpError.notFound('run not found');
    const own = repos.confirmations.byRun(run.id);
    const chat = this.chatOf(run.id);
    const actor = repos.projects.get(run.project_id)?.internal ? 'controller:global' : `controller:${run.project_id}`;
    const inherited =
      run.mode !== 'controller'
        ? []
        : repos.confirmations
            .pendingRequests()
            .filter((r) => r.actor === actor && r.run_id !== run.id)
            .filter((r) => !this.sessionLive(r.run_id) && this.chatOfCall(r) === chat);
    return [...inherited, ...own]
      .map((r) => (this.expire(r) ? (repos.confirmations.get(r.inbox_item_id) ?? r) : r))
      .flatMap((r) => this.card(r) ?? [])
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }

  private card(row: ConfirmationRow): ConfirmationCard | null {
    const item = this.opts.repos.inbox.get(row.inbox_item_id);
    if (!item) return null;
    const base = this.shape(row);
    return {
      ...base,
      // The answer's body is in the inbox card; a list of cards carries errors only.
      result: base.result && { ...base.result, body: row.state === 'failed' ? base.result.body : null },
      run_id: row.run_id,
      title: item.title,
      context: item.context,
      item_status: item.status,
      why: whyOf(row),
      exec: this.execOf(row),
      answer: item.answer
        ? { option: item.answer.option ?? null, text: item.answer.text ?? null, at: item.answer.at }
        : null,
      asked_again_at: row.asked_again_at,
      group: item.group_key ?? null,
    };
  }

  private execOf(row: ConfirmationRow): ConfirmationCard['exec'] {
    if (row.operation_id !== 'execNode' || !row.request) return null;
    const body = (row.request.body ?? {}) as { command?: unknown; as?: unknown };
    if (typeof body.command !== 'string') return null;
    const ref = String((row.request.params as { id?: unknown } | null)?.id ?? '?');
    return {
      command: body.command,
      node: this.opts.repos.nodes?.get(ref)?.name ?? ref,
      as: body.as === 'host' ? 'host' : 'node',
    };
  }

  /**
   * `POST /confirmations/:id/ask-again` (owner): tells the session to make its expired call again. Nothing runs here:
   * the session's new call raises a new card. Once per card.
   */
  async askAgain(id: string): Promise<ConfirmationCard> {
    const repos = this.opts.repos;
    const load = () => {
      const row = repos.confirmations.get(id);
      const card = row && this.card(row);
      if (!row || !card) throw HttpError.notFound('confirmation not found');
      return { row, card };
    };
    const first = load();
    if (!this.expire(first.row)) {
      throw HttpError.conflict(`confirmation ${id} is ${first.row.state}, not expired`, { reason: 'not_expired' });
    }
    const { row, card } = load();
    if (row.asked_again_at || this.telling.has(id)) {
      throw HttpError.conflict(`the session was asked to make call ${id} again already`, { reason: 'asked_again' });
    }
    const run = this.sessionOf(row.run_id);
    if (!run || !this.tell) {
      throw HttpError.conflict('no session made this call; ask for it in the chat', { reason: 'session_ended' });
    }
    this.telling.add(id);
    try {
      await this.tell(
        run,
        `[VibeMachine] The owner asks you to make this call again; its confirmation (inbox ${id}) expired unanswered ` +
          `and it was not executed: ${callText(row, card)}\nIf it is still right, make the call again now: it raises ` +
          `a new card that the owner answers. If something changed, say so instead.`,
      );
      repos.confirmations.markAskedAgain(id);
      repos.confirmations.markDelivered(id);
    } finally {
      this.telling.delete(id);
    }
    return load().card;
  }

  /** The controller or chat session with this id (a dev run's call has no chat to show a card in). */
  private sessionOf(runId: string | null | undefined): Run | undefined {
    const run = runId ? (this.opts.repos.runs?.get(runId) as Run | undefined) : undefined;
    return run && SESSION_MODES.has(run.mode) ? run : undefined;
  }

  private sessionLive(runId: string | null | undefined): boolean {
    const run = this.sessionOf(runId);
    return !!run && !TERMINAL_RUN_STATUSES.has(run.status);
  }

  /** An outcome the session does not have yet; a started job counts once it ended. */
  private untoldRow(id: string): ConfirmationRow | undefined {
    const row = this.opts.repos.confirmations.get(id);
    if (!row?.request || row.delivered_at || !CONFIRMATION_FINAL.has(row.state)) return undefined;
    return row.result?.job_id && !row.result.job_status ? undefined : row;
  }

  private tellLater(id: string): void {
    if (this.closing || !this.tell || this.tellTimers.has(id)) return;
    const row = this.untoldRow(id);
    if (!row || !this.sessionOf(row.run_id)) return;
    const timer = setTimeout(() => {
      this.tellTimers.delete(id);
      void this.tellOutcome(id);
    }, this.opts.tellGraceMs ?? TELL_GRACE_MS);
    timer.unref?.();
    this.tellTimers.set(id, timer);
  }

  /** Sends the outcome to the session that asked; a failure leaves it for {@link tellDue}. */
  private async tellOutcome(id: string): Promise<void> {
    const row = this.untoldRow(id);
    const run = this.sessionOf(row?.run_id);
    if (!row || !run || !this.tell || this.closing || this.telling.has(id)) return;
    // Nobody is left to tell; a controller's outcome goes to its chat's next session.
    if (run.mode === 'chat' && TERMINAL_RUN_STATUSES.has(run.status)) return;
    this.telling.add(id);
    try {
      const next =
        row.state === 'expired'
          ? 'Do not ask again on your own: the owner can have you do it from the card. Go on with what does not need it.'
          : row.state === 'rejected'
            ? 'Do not make this call again unless the owner asks for it. Go on accordingly.'
            : 'The master already did this: do not repeat the call. Go on with your work.';
      const command = this.execOf(row)?.command;
      await this.tell(
        run,
        `[VibeMachine] Outcome of your call that needed the owner's confirmation:\n- ${noteLine(row)}` +
          `${command ? `\n- Command: ${cut(command, 500)}` : ''}\n${next}`,
      );
      this.opts.repos.confirmations.markDelivered(id);
    } catch {
      // Tried again by the sweep.
    } finally {
      this.telling.delete(id);
    }
  }

  /**
   * Outcomes the controller has not seen yet, as context for the owner's next message, when it comes before the
   * outcome's own message; marked delivered, except a job still running (its end is told). Null when there are none. `chat` (VM-2362): the global
   * controller's chat the owner writes in (null = the main chat); it gets the outcomes of its own calls only.
   */
  takeNotes(actor: string, chat: string | null = null): string | null {
    const rows = this.opts.repos.confirmations
      .undelivered(actor)
      .filter((r) => !this.telling.has(r.inbox_item_id) && this.chatOfCall(r) === chat);
    if (!rows.length) return null;
    for (const r of rows) {
      if (this.tell && r.run_id && r.result?.job_id && !r.result.job_status) continue;
      this.opts.repos.confirmations.markDelivered(r.inbox_item_id);
    }
    return [
      "[VibeMachine context] Outcomes of your calls that needed the owner's confirmation (already done by the master, do not repeat them):",
      ...rows.map((r) => `- ${noteLine(r)}`),
    ].join('\n');
  }

  /** The global controller chat whose session made the call; null = the main chat, also for calls of a closed one. */
  private chatOfCall(row: ConfirmationRow): string | null {
    return this.chatOf(row.run_id ?? row.request?.run_id);
  }

  private chatOf(runId: string | undefined): string | null {
    const chat = runId ? (this.opts.repos.runs?.get(runId)?.chat_id ?? null) : null;
    const row = chat ? this.opts.repos.controllerChats?.get(chat) : undefined;
    return row && !row.closed_at ? chat : null;
  }

  private waitFor(id: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(id) ?? new Set<() => void>();
      this.waiters.set(id, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size) this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, Math.min(ms, 1000)));
      set.add(done);
    });
  }

  private wake(id: string): void {
    for (const w of [...(this.waiters.get(id) ?? [])]) w();
    this.tellLater(id);
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const whyOf = (row: ConfirmationRow): string | null =>
  decodeCallContext(row.request?.call_context).why?.trim().slice(0, 2000) || null;

/** One word of a POSIX shell line, whatever it contains. */
const shellWord = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
const plainWord = (text: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : shellWord(text));

/** A fenced block no line of `text` can close. */
function fenced(text: string, lang: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

/**
 * The call in a form the session can repeat exactly (VM-3112): a node command as the `vibem` line with the command as
 * one quoted argument, so that no part of it runs in the session's own shell; another call as its request. A call too
 * long for a message is shown cut and says so.
 */
function callText(row: ConfirmationRow, card: Pick<ConfirmationCard, 'exec' | 'why'>): string {
  const why = card.why ? `\nWhy, as you said: ${cut(card.why, 500)}` : '';
  const body = row.request?.body;
  const text = card.exec
    ? execLine(card.exec, body)
    : `${row.request?.method ?? ''} ${row.request?.url ?? row.operation_id}` +
      (isEmpty(body) ? '' : `\n${JSON.stringify(body, null, 2)}`);
  if (text.length <= CALL_TEXT_MAX) return `\n${fenced(text, card.exec ? 'sh' : 'text')}${why}`;
  return (
    `\n${fenced(cut(text, CALL_TEXT_CUT), 'text')}\n` +
    `This is only the start of the call (${text.length} characters, too long for this message): do not run it as ` +
    `shown. Take the whole call from where you made it; if you no longer have it, say so.${why}`
  );
}

/** The CLI line of a node command, with the options that differ from their defaults. */
function execLine(exec: NonNullable<ConfirmationCard['exec']>, body: unknown): string {
  const b = (body ?? {}) as { timeout_s?: unknown; memory_mb?: unknown; cwd?: unknown };
  const options = [
    `--as ${exec.as}`,
    ...(typeof b.timeout_s === 'number' && b.timeout_s !== NODE_EXEC_DEFAULT_S ? [`--timeout ${b.timeout_s}`] : []),
    ...(typeof b.memory_mb === 'number' && b.memory_mb !== NODE_EXEC_MEMORY_DEFAULT_MB
      ? [`--memory ${b.memory_mb}`]
      : []),
    ...(typeof b.cwd === 'string' ? [`--cwd ${plainWord(b.cwd)}`] : []),
  ];
  return `vibem node exec ${plainWord(exec.node)} ${options.join(' ')} -- ${shellWord(exec.command)}`;
}

/** A node exec's command and where it runs, for the card. */
function commandLine(
  route: RouteDef,
  raw: { params: unknown; body: unknown },
): { command: string; target: string } | null {
  if (route.operationId !== 'execNode') return null;
  const body = (raw.body ?? {}) as { command?: unknown; as?: unknown };
  if (typeof body.command !== 'string') return null;
  const node = String((raw.params as { id?: unknown } | null)?.id ?? '?');
  return {
    command: body.command.length > 1000 ? `${body.command.slice(0, 999)}…` : body.command,
    target: body.as === 'host' ? `**root on the host** of node \`${node}\`` : `the node user of node \`${node}\``,
  };
}

function jobIdOf(body: unknown): string | null {
  const b = body as { job_id?: unknown; job?: { id?: unknown } } | null;
  if (typeof b?.job_id === 'string') return b.job_id;
  if (typeof b?.job?.id === 'string') return b.job.id;
  return null;
}

function capBody(body: unknown): unknown {
  const text = JSON.stringify(body ?? null);
  return text.length > RESULT_BODY_MAX ? { truncated: true, preview: text.slice(0, 2000) } : (body ?? null);
}

function errorOf(body: unknown): string {
  const e = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return e ? `${String(e.code ?? 'error')}: ${String(e.message ?? '')}`.slice(0, 500) : '';
}

/** When the request was made, by the master's clock (as `expires_at` is). */
const madeAt = (r: ConfirmationRequest): number =>
  Date.parse(r.expires_at) - (r.ttl_minutes ?? CONFIRMATION_TTL_MS / 60_000) * 60_000;

const isVersionConflict = (body: unknown): boolean =>
  (body as { error?: { code?: unknown } } | null)?.error?.code === 'version_conflict';

/** The Result section of the card. */
function resultSection(row: ConfirmationRow): string {
  if (row.state === 'expired' || row.state === 'invalid' || row.state === 'rejected') {
    return `: **not executed** (${row.state}) — ${row.reason ?? ''}`;
  }
  const r = row.result;
  if (row.state === 'failed' && !r) return `: **failed** — ${row.reason ?? 'no answer'}`;
  if (!r) return ': running…';
  const lines = [
    `: ${row.state === 'done' ? 'executed' : '**failed**'} at ${row.finished_at ?? ''} — HTTP ${r.status}`,
  ];
  if (row.state === 'failed') {
    lines.push(
      '',
      errorOf(r.body) || shown(r.body),
      '',
      isVersionConflict(r.body)
        ? 'It changed since the call was made, and nothing was overwritten: the caller reads the new version and asks again.'
        : `The approval stays usable for ${CONFIRM_TTL_MS / 3_600_000} h: the caller may repeat exactly this call once it can succeed.`,
    );
  } else if (r.job_id) {
    lines.push(
      '',
      r.job_status
        ? `Job \`${r.job_id}\` ${r.job_status}${r.exit_code !== null && r.exit_code !== undefined ? `, exit code **${r.exit_code}**` : ''}`
        : `Job \`${r.job_id}\` started; its exit code and output follow here when it ends.`,
    );
    if (r.output_tail) lines.push('', '```text', r.output_tail.replace(/```/g, "'''"), '```');
  } else lines.push('', '```json', shown(r.body), '```');
  return lines.join('\n');
}

/** One line for the thread. */
function outcomeLine(row: ConfirmationRow): string {
  const r = row.result;
  if (!r) return `${row.state === 'failed' ? 'Failed' : `Not executed (${row.state})`}: ${row.reason ?? ''}`;
  if (r.job_status)
    return `Job ${r.job_id} ${r.job_status}${typeof r.exit_code === 'number' ? `, exit code ${r.exit_code}` : ''}.`;
  return row.state === 'done'
    ? `Executed on approval: HTTP ${r.status}${r.job_id ? `, job ${r.job_id} started` : ''}.`
    : `Executed on approval and failed: HTTP ${r.status} ${errorOf(r.body)}`;
}

/** One line of the controller's context. */
function noteLine(row: ConfirmationRow): string {
  const call = `${row.request?.method ?? ''} ${row.request?.url.replace(/^\/api\/v1/, '') ?? row.operation_id}`;
  const head = `inbox ${row.inbox_item_id} (${call.trim()})`;
  const r = row.result;
  if (row.state === 'done' && r) {
    const job = r.job_id
      ? `; job ${r.job_id} ${r.job_status ?? 'running'}${typeof r.exit_code === 'number' ? `, exit ${r.exit_code}` : ''}${r.output_tail ? `; output tail:\n${r.output_tail.split('\n').slice(-10).join('\n')}` : ''}`
      : '';
    return `${head}: approved and executed, HTTP ${r.status}${job}. Details: vibem inbox show ${row.inbox_item_id}`;
  }
  if (row.state === 'failed' && r) return `${head}: approved, executed and failed: HTTP ${r.status} ${errorOf(r.body)}`;
  if (row.state === 'failed') return `${head}: approved, but it failed: ${row.reason ?? 'no answer'}`;
  return `${head}: not executed (${row.state}): ${row.reason ?? ''}`;
}

/** The answer of a repeat of an executed call: its stored result, or why it did not run. */
function storedAnswer(id: string, row: ConfirmationRow | undefined): { status: number; body: unknown } {
  if (row && (row.state === 'done' || row.state === 'failed') && row.result) {
    return { status: row.result.status, body: row.result.body };
  }
  if (row?.state === 'rejected') {
    throw new HttpError(403, 'confirmation_rejected', `the owner rejected this call (inbox item ${id})`, {
      inbox_item_id: id,
      ...(row.reason ? { answer: row.reason } : {}),
    });
  }
  throw new HttpError(
    409,
    'confirmation_invalid',
    `confirmation ${id} was not executed${row?.reason ? `: ${row.reason}` : row?.state === 'running' ? ' (it was interrupted)' : ''}`,
    { inbox_item_id: id, ...(row ? { state: row.state } : {}) },
  );
}

/** The audit actor and own project of a confirmable caller: controllers and runs (VM-899); null otherwise. */
function subjectOf(grant: Grant | null | undefined): { actor: string; project: string | null } | null {
  if (grant?.kind === 'controller') return { actor: `controller:${grant.project ?? 'global'}`, project: grant.project };
  if (grant?.kind === 'run') return { actor: `run:${grant.run}`, project: grant.project };
  return null;
}
