import { randomBytes, randomUUID } from 'node:crypto';
import type { OperationId, RouteOutput, RouteParamsInput, Routes } from '@vibem/shared';

/**
 * Input of `call`: typed path params; query and body are plain objects validated by the server. Typing them from the
 * route schemas (filter templates, the config patch) made TypeScript give up with TS2590 once the registry grew.
 */
type CallInput<R> = RouteParamsInput<R> & { query?: object; body?: object };
import {
  ApiError,
  CALL_CONTEXT_HEADER,
  createClient,
  encodeCallContext,
  deprecationNotice,
  ROUTE_MANIFEST,
  type RouteMeta,
  suggestNames,
  type RequestOptions,
  type VibemClient,
} from '@vibem/shared/light';
import { isShow, numberOf, UsageError, type Command } from './command.js';
import type { CliIO } from './io.js';
import { outlast } from './outlast.js';
import { clean, json, oneLine } from './output.js';
import type { Settings } from './settings.js';

type Values = Record<string, string | boolean | string[] | undefined>;
type UntypedRequest = (operationId: string, input: unknown, options: RequestOptions) => Promise<unknown>;

/** `helper`: a write beside the entity `--if-version` names (a key generated for a repo): it neither gets nor refuses it. */
type CallOptions = RequestOptions & { helper?: true };

/** `X-Vibem-Confirm` (task 147) when a confirmation id is given. */
function confirmHeader(id: string | undefined): Record<string, string> {
  const v = id?.trim();
  return v ? { 'x-vibem-confirm': v } : {};
}

/**
 * How long a controller's call that needs the owner's approval waits for it by default (task VM-1035): the master
 * executes the call itself when the owner approves, the CLI prints the result as the call's own.
 */
/** Priority words `--priority` takes beside 0-3 (VM-1766). */
export const PRIORITY_WORDS: Readonly<Record<string, number>> = { urgent: 0, high: 1, medium: 2, low: 3 };

export const APPROVAL_WAIT_S = 120;
/** Longest server-side wait of one `GET /confirmations/:id?wait=` (CONFIRMATION_WAIT_MAX_S). */
const APPROVAL_POLL_S = 60;

/** How often a refused owner-only call's chat request is looked at (task VM-1419). */
const OWNER_ACTION_POLL_MS = 3000;
/**
 * The owner applied the call, but its answer reached the session cut (VM-1956) and could not be read again: the
 * command stops here with exit 0 and this note instead of printing fields it does not have.
 */
export class OwnerApplied extends Error {
  override name = 'OwnerApplied';
}
/** Methods an owner_action can carry. */
const OFFERABLE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Options of the CLI itself, not of the call: left out of the command line on the owner's card. */
const OWN_OPTIONS = new Set(['json', 'api', 'help', 'confirm', 'approval-wait', 'why']);

/** `details` of a 403 for an owner-only route (master `ownerOnlyDetails`, task VM-1419). */
export interface OwnerOnlyDetails {
  reason: 'owner_only';
  operation: string;
  method: string;
  path: string;
  body?: unknown;
  /** The call's `If-Match` (VM-2297): the owner's Apply keeps the condition. */
  if_match?: string;
  owner_action: boolean;
  why?: string;
  owner_page?: string;
  actor?: string;
  /** The owner_action card the master filed for it (task VM-1767). */
  owner_action_request?: string;
}

function ownerOnly(err: ApiError): OwnerOnlyDetails | undefined {
  const d = err.details as Partial<OwnerOnlyDetails> | undefined;
  return err.status === 403 && d && typeof d === 'object' && d.reason === 'owner_only' && typeof d.path === 'string'
    ? (d as OwnerOnlyDetails)
    : undefined;
}

/** Statuses worth one more try with the same Idempotency-Key (no response, gateway errors). */
const RETRY_STATUSES = new Set([0, 502, 503, 504]);
const RETRIES = 2;

/** Everything a command needs for one invocation. */
export class Context {
  readonly client: VibemClient;
  /** One id per invocation: `X-Request-Id`, the trace of `traceparent` and the prefix of idempotency keys. */
  readonly invocation = randomUUID();
  private readonly traceId = randomBytes(16).toString('hex');
  private calls = 0;
  /** Deprecated routes already warned about in this invocation (task VM-862). */
  private readonly warned = new Set<string>();
  /** `--if-version` went to a write that checks it (VM-2948). */
  private versionSent = false;

  constructor(
    readonly io: CliIO,
    readonly settings: Settings,
    readonly command: Command,
    readonly values: Values,
    readonly args: Record<string, string | string[] | undefined>,
  ) {
    this.client = createClient({
      baseUrl: settings.api,
      ...(settings.token ? { token: settings.token } : {}),
      ...(io.fetch ? { fetch: io.fetch } : {}),
      headers: {
        'x-request-id': this.invocation,
        traceparent: `00-${this.traceId}-${randomBytes(8).toString('hex')}-01`,
        'user-agent': 'vibem-cli',
        // Task 147: a controller repeats a destructive call with the owner's approval (inbox item id).
        ...confirmHeader(typeof values.confirm === 'string' ? values.confirm : io.env.VIBEM_CONFIRM),
        // VM-1767: in a session, what the owner reads on the owner_action card the master files for an owner-only call.
        ...(typeof values.why === 'string' || (io.env.VIBEM_RUN_ID && !command.list && !isShow(command))
          ? this.callContextHeader()
          : {}),
      },
    });
  }

  /** {@link CALL_CONTEXT_HEADER} with `--why`, the command line and the command's name (task VM-1767). */
  private callContextHeader(): Record<string, string> {
    const v = encodeCallContext({
      ...(typeof this.values.why === 'string' ? { why: this.values.why } : {}),
      command: this.commandLine(),
      title: this.command.path.join(' '),
    });
    return v ? { [CALL_CONTEXT_HEADER]: v } : {};
  }

  get json(): boolean {
    return this.values.json === true;
  }

  str(name: string): string | undefined {
    const v = this.values[name];
    return typeof v === 'string' ? v : undefined;
  }

  flag(name: string): boolean {
    return this.values[name] === true;
  }

  strs(name: string): string[] {
    const v = this.values[name];
    const out = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
    // `-p/--project` is an alias of `--projects` on commands scoped by it (task 500).
    if (name === 'projects' && this.command.options?.projects && !this.command.options.project) {
      return [...out, ...this.strs('project')];
    }
    return out;
  }

  /**
   * Values of a repeatable list flag (`multiple`): repeats and comma lists add up — `--status ready --status backlog`
   * = `--status ready,backlog` — trimmed, without duplicates (task VM-854).
   */
  listValues(name: string): string[] {
    const out = this.strs(name)
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter((v) => v !== '');
    return [...new Set(out)];
  }

  /**
   * List query of repeatable shorthand flags (task VM-854): per flag, one value → the endpoint's shorthand
   * (`status=ready`), several → `filter[<field>]=a,b` (any of them, the same as `--filter status=a,b`). A flag is
   * `name` (shorthand and filter field alike) or `[flag, shorthand, field]`.
   */
  anyOf(...flags: (string | readonly [string, string, string?])[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const filter: Record<string, string> = {};
    for (const f of flags) {
      const [flag, shorthand, field] = typeof f === 'string' ? [f, f, f] : [f[0], f[1], f[2] ?? f[1]];
      const vs = this.listValues(flag);
      if (vs.length === 1) out[shorthand] = vs[0];
      else if (vs.length > 1) filter[field] = vs.join(',');
    }
    return Object.keys(filter).length > 0 ? { ...out, filter } : out;
  }

  arg(name: string): string | undefined {
    const v = this.args[name];
    return typeof v === 'string' ? v : undefined;
  }

  /**
   * A task priority (VM-1766): 0-3 or its word, urgent|high|medium|low (agents write `--priority high`). Usage error
   * otherwise.
   */
  priority(name = 'priority'): number | undefined {
    const raw = this.str(name);
    if (raw === undefined) return undefined;
    const word = PRIORITY_WORDS[raw.trim().toLowerCase()];
    if (word !== undefined) return word;
    if (/^[0-3]$/.test(raw.trim())) return Number(raw.trim());
    throw new UsageError(`--${name} must be 0-3 or urgent|high|medium|low (0 = urgent; got ${raw})`, this.command);
  }

  int(name: string, opts: { min?: number; max?: number } = {}): number | undefined {
    const raw = this.str(name);
    if (raw === undefined) return undefined;
    const n = numberOf(raw);
    if (!Number.isInteger(n) || (opts.min !== undefined && n < opts.min) || (opts.max !== undefined && n > opts.max)) {
      const range =
        opts.min !== undefined && opts.max !== undefined
          ? ` in ${opts.min}–${opts.max}`
          : opts.min !== undefined
            ? ` ≥ ${opts.min}`
            : opts.max !== undefined
              ? ` ≤ ${opts.max}`
              : '';
      throw new UsageError(`--${name} must be an integer${range}`, this.command);
    }
    return n;
  }

  /** `--project`, else `$VIBEM_PROJECT` / config default; usage error when none. */
  project(): string {
    // Every command that needs a project must also accept -p/--project (task 408): fail loudly in tests, not for users.
    if (!this.command.options?.project) {
      throw new Error(`internal: \`vibem ${this.command.path.join(' ')}\` needs a project but has no --project option`);
    }
    const p = this.str('project') ?? this.settings.project;
    if (!p) throw new UsageError('no project: pass --project <slug> or set VIBEM_PROJECT', this.command);
    return p;
  }

  /** A line on stdout, as plain text ({@link clean}); `io.out` is for output handed through as it is. */
  out(line: string): void {
    this.io.out(clean(line));
  }

  /** A line on stderr, as plain text like {@link out}. */
  err(line: string): void {
    this.io.err(clean(line));
  }

  /**
   * Hint on stderr when `ref` (what the user typed) is a former name of the entity the master answered with
   * (task VM-46: renamed accounts and git providers still resolve under their old name for a while).
   */
  renamedHint(kind: string, ref: string, name: string | undefined): void {
    if (!name || ref === name || /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(ref)) return;
    this.err(`note: ${kind} ${ref} was renamed to ${name}; use the new name (the old one may stop working)`);
  }

  /**
   * Prints `value` as JSON with --json, else the given lines. On show commands (task VM-808) `--fields a,b` prints only
   * those fields (one line two spaces apart like lists, an object with --json) and `--field <name>` one raw value;
   * `virtual` adds fields only these flags see (`config get <path> --field value`).
   */
  print(value: unknown, lines: () => string[], virtual: Record<string, unknown> = {}): void {
    if (isShow(this.command)) {
      const field = this.str('field');
      const fields = this.str('fields');
      if (field !== undefined && fields !== undefined) {
        throw new UsageError('--field and --fields: use one of them', this.command);
      }
      if (field !== undefined) {
        this.io.out(rawValue(pickField(value, field, virtual, this.command)));
        return;
      }
      if (fields !== undefined) {
        const names = fields
          .split(',')
          .map((f) => f.trim())
          .filter((f) => f !== '');
        if (names.length === 0) throw new UsageError('--fields: name at least one field (a,b)', this.command);
        const picked = Object.fromEntries(names.map((n) => [n, pickField(value, n, virtual, this.command)]));
        this.io.out(this.json ? json(picked) : fieldsLine(picked, names));
        return;
      }
    }
    if (this.json) this.io.out(json(value));
    else for (const l of lines()) this.out(l);
  }

  /**
   * `print` for an answer that may name failed items although the call itself worked (VM-2237), and the exit code to
   * return: 1 when `failed`. The caller works it out from the answer, never inside `lines`: --json does not call it.
   */
  printOutcome(value: unknown, failed: boolean, lines: () => string[]): number {
    this.print(value, lines);
    return failed ? 1 : 0;
  }

  /**
   * Calls an operation: `--if-version` becomes If-Match on writes that check a version, writes (POST, PATCH, PUT, DELETE; VM-2004) carry an
   * Idempotency-Key unique per call of this invocation and reused for the retries (network failures, 502–504), so a
   * retry never runs twice.
   */
  call<K extends OperationId>(
    operationId: K,
    input?: CallInput<Routes[K]>,
    options?: CallOptions,
  ): Promise<RouteOutput<Routes[K]>>;
  // The implementation is untyped; the overload above gives callers the per-operation types.
  async call(operationId: OperationId, input?: unknown, { helper, ...options }: CallOptions = {}): Promise<unknown> {
    const meta = ROUTE_MANIFEST[operationId];
    // A deprecated command already warned (one line); its own routes do not warn again (VM-819 aliases).
    if (meta.deprecated && !this.command.deprecated && !this.warned.has(operationId)) {
      this.warned.add(operationId);
      this.err(`warning: ${deprecationNotice(`${meta.method} ${meta.path}`, meta.deprecated)}`);
    }
    const ifVersion = options.ifVersion === undefined && !helper ? this.versionFor(meta) : undefined;
    const req: RequestOptions = {
      ...options,
      ...(ifVersion !== undefined ? { ifVersion } : {}),
      idempotencyKey: options.idempotencyKey ?? `${this.invocation}-${++this.calls}`,
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const request = this.client.request as unknown as UntypedRequest;
        return await request(operationId, input ?? {}, req);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'confirmation_required') return this.awaitApproval(err);
        if (err instanceof ApiError && ownerOnly(err))
          return this.offerOwnerAction(err, ownerOnly(err)!, operationId, input);
        if (!(err instanceof ApiError) || !RETRY_STATUSES.has(err.status) || attempt >= RETRIES) throw err;
      }
    }
  }

  /**
   * `--if-version` for one call: only a write that checks a version gets it (VM-2948). Another write is refused while no
   * call has checked the version yet, before it changes anything; after one it is a follow-up of the checked write.
   */
  private versionFor(meta: RouteMeta): number | undefined {
    const version = this.command.write === true ? this.int('if-version', { min: 1 }) : undefined;
    if (version === undefined || meta.method === 'GET') return undefined;
    if (meta.ifMatch) {
      this.versionSent = true;
      return version;
    }
    if (this.versionSent) return undefined;
    throw new UsageError(
      `--if-version: ${meta.method} ${meta.path} has no version to check; nothing was changed, repeat without it`,
      this.command,
    );
  }

  /** Seconds to wait for an approval: --approval-wait, $VIBEM_APPROVAL_WAIT, else 120 for controllers (VM-1035). */
  approvalWait(actor: string | undefined): number {
    const own = this.command.approvalWaitOption;
    const raw = this.str('approval-wait') ?? (own ? this.str(own) : undefined) ?? this.io.env.VIBEM_APPROVAL_WAIT;
    if (raw !== undefined && raw !== '') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 3600) {
        throw new UsageError('--approval-wait must be an integer in 0–3600 (seconds)', this.command);
      }
      return n;
    }
    return actor?.startsWith('controller:') ? APPROVAL_WAIT_S : 0;
  }

  /**
   * A call that needs the owner's confirmation (409 `confirmation_required`, task VM-1035): when the master executes it
   * on approval, waits for the owner's answer (up to {@link approvalWait}) and returns the executed call's answer as
   * this call's own — or throws its error, the rejection or `confirmation_pending` after the wait.
   */
  private async awaitApproval(err: ApiError): Promise<unknown> {
    const d = (err.details ?? {}) as {
      inbox_item_id?: unknown;
      executes_on_approval?: unknown;
      actor?: unknown;
      in_chat?: unknown;
    };
    // A session's call (VM-3111): the owner has it as a card in the chat, a late outcome comes as a message.
    const inChat = d.in_chat === true;
    const id = typeof d.inbox_item_id === 'string' ? d.inbox_item_id : undefined;
    const waitS = id && d.executes_on_approval === true ? this.approvalWait(String(d.actor ?? '')) : 0;
    if (!id || waitS <= 0) throw err;
    this.err(
      `vibem: waiting up to ${waitS}s for the owner's approval of inbox item ${id}` +
        `${inChat ? ', a card in this chat and in the Inbox' : ''} (the master runs the call)`,
    );
    // The server does the waiting (`?wait=`, it answers early once the call ran): the budget counts what was asked.
    // The clock counts too: a master that is away (VM-2381) uses the budget up without having waited.
    const now = this.io.now ?? Date.now;
    const deadline = now() + waitS * 1000;
    const patient = outlast(this.io, deadline);
    let left = waitS;
    for (;;) {
      const c = await patient(async () => {
        left = Math.max(0, Math.min(left, Math.ceil((deadline - now()) / 1000)));
        const wait = Math.min(APPROVAL_POLL_S, left);
        const answer = await this.call('getConfirmation', { params: { id }, query: { wait } });
        left -= wait;
        return answer;
      });
      if (c.state === 'done' || c.state === 'failed') {
        const r = c.result;
        if (r && r.status >= 200 && r.status < 300) {
          this.err(`vibem: approved; executed (inbox item ${id})`);
          return r.body;
        }
        const e = (r?.body as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
        // No answer (a master restart cut the call off) or a stale version: repeating the approved call cannot help.
        const usable = r && e?.code !== 'version_conflict';
        throw new ApiError(
          r?.status ?? 500,
          e?.code ?? 'internal',
          `approved, but the call failed: ${e?.message ?? c.reason ?? 'no answer'} (inbox item ${id}${usable ? `; the approval stays usable: repeat with --confirm ${id}` : ''})`,
          e?.details,
        );
      }
      if (c.state === 'rejected') {
        throw new ApiError(403, 'confirmation_rejected', `${c.reason ?? 'the owner rejected it'} (inbox item ${id})`, {
          inbox_item_id: id,
        });
      }
      if (c.state === 'expired' || c.state === 'invalid') {
        throw new ApiError(409, 'confirmation_invalid', `not executed: ${c.reason ?? c.state} (inbox item ${id})`, {
          inbox_item_id: id,
        });
      }
      if (left <= 0) {
        throw new ApiError(
          409,
          'confirmation_pending',
          `pending approval ${id}: the owner has not answered yet; the master runs the call when they approve — do not repeat it (${inChat ? 'the outcome comes to you as a message; also' : 'result'}: vibem inbox show ${id})`,
          { inbox_item_id: id },
        );
      }
    }
  }

  /** The command line of this invocation, as typed (re-quoted where needed). */
  commandLine(): string {
    const quote = (v: string) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
    const words = ['vibem', ...this.command.path];
    for (const v of Object.values(this.args)) {
      for (const a of Array.isArray(v) ? v : v === undefined ? [] : [v]) words.push(quote(a));
    }
    for (const [k, v] of Object.entries(this.values)) {
      if (v === undefined || v === false || OWN_OPTIONS.has(k)) continue;
      for (const one of Array.isArray(v) ? v : [v])
        words.push(one === true ? `--${k}` : `--${k} ${quote(String(one))}`);
    }
    return words.join(' ');
  }

  /**
   * An owner-only call refused to a session's token (403 `owner_only`, task VM-1419): in a controller or chat session
   * it becomes an `owner_action` chat request with the exact call; the CLI waits for the owner like an approval
   * (`--approval-wait`, `$VIBEM_APPROVAL_WAIT`, 120 s for controllers) and returns the applied call's result as this
   * call's own. Calls a chat cannot carry, and callers outside a session (or sessions without chat requests), keep the
   * 403 — {@link describeError} names the owner's page.
   */
  private async offerOwnerAction(
    err: ApiError,
    d: OwnerOnlyDetails,
    operationId: OperationId,
    input: unknown,
  ): Promise<unknown> {
    const runId = this.io.env.VIBEM_RUN_ID;
    if (!runId || d.owner_action !== true || !OFFERABLE_METHODS.has(d.method)) throw err;
    const line = this.commandLine();
    let req: { id: string };
    // The master filed the card itself (VM-1767): wait for that one.
    if (typeof d.owner_action_request === 'string') req = { id: d.owner_action_request };
    else
      try {
        req = await this.call('createChatRequest', {
          params: { id: runId },
          body: {
            kind: 'owner_action',
            spec: {
              title: `${this.command.path.join(' ')}: ${d.method} ${d.path}`.slice(0, 200),
              method: d.method,
              path: d.path,
              ...(d.body !== undefined ? { body: d.body } : {}),
              ...(d.if_match ? { if_match: d.if_match } : {}),
              what: `\`${line.slice(0, 2000)}\` (${d.operation}, owner only)`,
              why: this.str('why') ?? `My session's token may not make this owner-only call (${d.operation}).`,
            },
          },
        });
      } catch {
        // Not a session with chat requests (a dev run) or the master refused the card: the original refusal stands.
        throw err;
      }
    this.err(`vibem: ${d.method} ${d.path} is owner only; asked the owner in the chat (owner_action ${req.id})`);
    const waitS = this.approvalWait(d.actor);
    const sleep = this.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const now = this.io.now ?? Date.now;
    const deadline = now() + waitS * 1000;
    const patient = outlast(this.io, deadline);
    if (waitS > 0) this.err(`vibem: waiting up to ${waitS}s for the owner to apply or reject it`);
    for (;;) {
      if (waitS > 0) {
        const c = await patient(() => this.call('getChatRequest', { params: { id: req.id } }));
        if (c.state === 'answered') {
          const a = (c.answer ?? {}) as {
            decision?: string;
            status?: number;
            result?: unknown;
            error?: { code: string; message: string };
            reason?: string;
          };
          if (a.decision === 'applied') {
            this.err(`vibem: applied by the owner (${req.id})`);
            return this.appliedResult(a.result, operationId, input, req.id);
          }
          if (a.decision === 'rejected') {
            throw new ApiError(
              403,
              'owner_action_rejected',
              `the owner rejected it: ${a.reason ?? 'no reason'} (${req.id})`,
              {
                chat_request_id: req.id,
              },
            );
          }
          throw new ApiError(
            a.status ?? 500,
            a.error?.code ?? 'internal',
            `the owner applied it, but the call failed: ${a.error?.message ?? 'no answer'} (${req.id})`,
            { chat_request_id: req.id },
          );
        }
        if (c.state !== 'pending') {
          throw new ApiError(
            409,
            'owner_action_closed',
            `owner_action ${req.id} ${c.state}${c.summary ? `: ${c.summary}` : ''}`,
            {
              chat_request_id: req.id,
            },
          );
        }
      }
      if (now() >= deadline) {
        throw new ApiError(
          409,
          'owner_action_pending',
          `owner_action ${req.id} waits for the owner; the answer arrives as a message in this session — do not repeat the call (vibem chat requests)`,
          { chat_request_id: req.id },
        );
      }
      await sleep(OWNER_ACTION_POLL_MS);
    }
  }

  /**
   * The answer of an owner-applied call as the command expects it (VM-1956): the chat carries at most
   * `OWNER_ACTION_RESULT_MAX` characters of it, so a long answer (an integration, a config) arrives cut to a string.
   * A PATCH or PUT whose resource has a GET on the same path reads it again; when that is not possible the command
   * ends with {@link OwnerApplied} (exit 0) instead of reading fields of a string.
   */
  private async appliedResult(
    result: unknown,
    operationId: OperationId,
    input: unknown,
    requestId: string,
  ): Promise<unknown> {
    const cut = typeof result === 'string' && result.endsWith('…');
    const meta = ROUTE_MANIFEST[operationId];
    if (!cut && result !== undefined) return result;
    const read =
      meta.method === 'PATCH' || meta.method === 'PUT'
        ? Object.values(ROUTE_MANIFEST).find((r) => r.method === 'GET' && r.path === meta.path)
        : undefined;
    if (read) {
      const params = (input as { params?: unknown } | undefined)?.params;
      try {
        const call = this.call.bind(this) as (op: OperationId, input: unknown) => Promise<unknown>;
        return await call(read.operationId as OperationId, params !== undefined ? { params } : {});
      } catch {
        // This token may not read it (a chat session): fall through.
      }
    }
    if (!cut) return result;
    throw new OwnerApplied(
      `applied by the owner (${requestId}); its answer is longer than a chat carries${read ? ' and this session may not read it back' : ''}: the owner's page shows the result (vibem chat requests)`,
    );
  }

  /**
   * One list page; a 429 (the per-token rate limit, 300/min by default) waits and tries again up to
   * {@link RATE_LIMIT_RETRIES} times (VM-1768: `--all --json` exports of big lists hit it), with a note on stderr.
   */
  private async backoff429<T>(fetchPage: () => Promise<T>, done: number): Promise<T> {
    const sleep = this.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetchPage();
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 429 || attempt >= RATE_LIMIT_RETRIES) throw err;
        const after = Number((err.details as { retry_after_s?: unknown } | undefined)?.retry_after_s);
        const waitS = Math.min(
          RATE_LIMIT_MAX_WAIT_S,
          Math.max(Number.isFinite(after) && after > 0 ? Math.ceil(after) : 0, 2 ** attempt),
        );
        this.err(
          `vibem: rate limited after ${done} item${done === 1 ? '' : 's'}; waiting ${waitS}s (try ${attempt + 1} of ${RATE_LIMIT_RETRIES})`,
        );
        await sleep(waitS * 1000);
      }
    }
  }

  /** List query from the list flags (`filter[field][op]=value`, `fields=a,b`, limit, cursor). */
  listQuery(): Record<string, unknown> {
    const filter: Record<string, Record<string, string>> = {};
    for (const raw of this.strs('filter')) {
      const m = /^([A-Za-z_][\w.]*)(?:\[(\w+)\])?=(.*)$/s.exec(raw);
      if (!m) throw new UsageError(`--filter ${raw}: expected field=value or field[op]=value`, this.command);
      const [, field, op, value] = m as unknown as [string, string, string | undefined, string];
      const ops = (filter[field] ??= {});
      const key = op ?? 'eq';
      // Never the last one silently (VM-854, VM-2293); two comparisons of one field (a range) are fine.
      if (ops[key] !== undefined && ops[key] !== value) {
        const name = `${field}${op ? `[${op}]` : ''}`;
        const hint = key === 'eq' || key === 'ne' ? `; several values: --filter ${name}=${ops[key]},${value}` : '';
        throw new UsageError(`--filter ${name} is given twice${hint}`, this.command);
      }
      ops[key] = value;
    }
    const limit = this.int('limit', { min: 1, max: 500 });
    return {
      ...(limit !== undefined ? { limit } : {}),
      ...(this.str('cursor') ? { cursor: this.str('cursor') } : {}),
      ...(this.str('fields') ? { fields: this.str('fields') } : {}),
      ...(Object.keys(filter).length > 0 ? { filter } : {}),
    };
  }

  /**
   * Fetches a list page (every page with `--all`) and prints it: `--json` → `{items, next_cursor}`, else one line
   * per item and a hint with the next cursor.
   */
  async list<T>(
    fetchPage: (query: Record<string, unknown>) => Promise<{ items: T[]; next_cursor: string | null }>,
    format: (item: T) => string,
    extraQuery: Record<string, unknown> = {},
  ): Promise<T[]> {
    const query = mergeQuery(extraQuery, this.listQuery(), this.command);
    const items: T[] = [];
    let next: string | null = null;
    for (let page = 0; page < 1000; page++) {
      const res = await this.backoff429(() => fetchPage(next ? { ...query, cursor: next } : query), items.length);
      items.push(...res.items);
      next = res.next_cursor;
      if (!this.flag('all') || !next) break;
    }
    if (this.json) {
      this.io.out(json({ items, next_cursor: next }));
    } else {
      // With --fields the items are partial: print exactly the chosen fields instead of the compact format.
      const fields = this.str('fields')
        ?.split(',')
        .map((f) => f.trim())
        .filter((f) => f !== '');
      const print = fields && fields.length > 0 ? (item: T) => fieldsLine(item, fields) : format;
      for (const item of items) this.out(print(item));
      // On stderr, and loud (task VM-854): a script grepping stdout sees this page only — say how to get the rest.
      if (next) {
        this.err(
          `more: --cursor ${next}  (only ${items.length} item${items.length === 1 ? '' : 's'} shown, more exist: use --all for every page)`,
        );
      }
    }
    return items;
  }
}

/** Waits before the next try of a list page refused with 429 (VM-1768): Retry-After, at least 2^n s, at most 60 s. */
const RATE_LIMIT_RETRIES = 6;
const RATE_LIMIT_MAX_WAIT_S = 60;

/**
 * Shorthand query + the list flags' query; `filter` objects are merged (a multi-value shorthand is a filter, task
 * VM-854). The same field from both — a one-value shorthand (`status=ready`, VM-912) or a multi-value one
 * (`filter[status]`) and `--filter status=…` — is a usage error, never ANDed or one silently winning.
 */
export function mergeQuery(
  extra: Record<string, unknown>,
  list: Record<string, unknown>,
  command?: Command,
): Record<string, unknown> {
  const a = extra.filter as Record<string, unknown> | undefined;
  const b = list.filter as Record<string, unknown> | undefined;
  if (b) {
    for (const field of Object.keys(b)) {
      if ((a && field in a) || (field !== 'filter' && extra[field] !== undefined))
        throw new UsageError(`${field} is filtered twice (a flag and --filter ${field}=…): use one of them`, command);
    }
  }
  if (!a || !b) return { ...extra, ...list, ...(a || b ? { filter: a ?? b } : {}) };
  return { ...extra, ...list, filter: { ...a, ...b } };
}

/** The chosen fields of an item, in the given order, two spaces apart (`-` for a missing or null value). */
export function fieldsLine(item: unknown, fields: readonly string[]): string {
  const rec = (item ?? {}) as Record<string, unknown>;
  return fields
    .map((f) => {
      const v = rec[f];
      if (v === undefined || v === null || v === '') return '-';
      return oneLine(typeof v === 'object' ? JSON.stringify(v) : v);
    })
    .join('  ');
}

const own = (o: unknown, k: string): o is Record<string, unknown> =>
  o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);

/**
 * A field of a shown entity (task VM-808): a virtual field, a top-level key (a null value is a value), else a dotted
 * path into nested objects (`data.prompt_builder.test.extra`, `steps.0.title`). A name that is none of them is a usage
 * error listing the valid names at the level where the path stopped.
 */
export function pickField(
  value: unknown,
  name: string,
  virtual: Record<string, unknown> = {},
  command?: Command,
): unknown {
  if (own(virtual, name)) return virtual[name];
  if (own(value, name)) return value[name];
  let cur: unknown = value;
  const parts = name.split('.');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (own(cur, part)) {
      cur = cur[part];
      continue;
    }
    const at = parts.slice(0, i).join('.');
    const keys = cur !== null && typeof cur === 'object' ? Object.keys(cur) : [];
    const valid = i === 0 ? [...Object.keys(virtual), ...keys] : keys.map((k) => `${at}.${k}`);
    const where = i === 0 ? '' : ` (${at} is ${keys.length ? 'an object without it' : 'not an object'})`;
    const near = suggestNames(i === 0 ? name : `${at}.${part}`, valid);
    throw new UsageError(
      `unknown field ${name}${where}${near.length ? ` (did you mean ${near.join(', ')}?)` : ''}${valid.length ? `; valid fields: ${valid.join(', ')}` : ''}`,
      command,
    );
  }
  return cur;
}

/** One raw value for `--field`: strings unquoted, null/missing as an empty line, objects and arrays as JSON. */
export function rawValue(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') return json(v);
  return clean(v);
}

/** Exit code of a call refused because another run holds the task (409 `taken_by_run`, VM-1893). */
export const TAKEN_EXIT = 4;

/** Human error lines for an API error (validation paths, current version on conflicts, auth hints). */
export function describeError(err: ApiError): string[] {
  const lines = [`error: ${err.code}: ${err.message}`];
  const details = err.details as Record<string, unknown> | unknown[] | undefined;
  if (Array.isArray(details)) {
    for (const d of details.slice(0, 10)) {
      const issue = d as { path?: unknown; message?: unknown };
      if (issue && typeof issue === 'object' && 'message' in issue) {
        lines.push(`  ${String(issue.path ?? '')}${issue.path ? ': ' : ''}${String(issue.message)}`);
      }
    }
  } else if (details && typeof details === 'object') {
    const current = (details as { current?: { version?: unknown } }).current;
    if (err.code === 'version_conflict' && current && typeof current === 'object' && 'version' in current) {
      lines.push(`  current version: ${String(current.version)} (retry with --if-version ${String(current.version)})`);
    }
    // A registry prune beyond the policy (task VM-317): the preview, then the flag that confirms it.
    const pv = details as { reason?: unknown; preview?: unknown };
    if (pv.reason === 'confirmation_required') {
      for (const v of (Array.isArray(pv.preview) ? pv.preview : []).slice(0, 20) as {
        repository?: string;
        digest?: string;
        tags?: string[];
      }[]) {
        lines.push(`  ${v.repository ?? ''}@${String(v.digest ?? '').slice(0, 19)}  ${(v.tags ?? []).join(', ')}`);
      }
      lines.push('  hint: add --yes to delete them');
    }
    // A duplicate task (task VM-1021): the open tasks it looks like; the owner/controllers may create it anyway.
    const dup = details as { candidates?: unknown };
    if ((err.code === 'duplicate_task' || err.code === 'possible_duplicate') && Array.isArray(dup.candidates)) {
      for (const c of dup.candidates as { key?: string; status?: string; score?: number; title?: string }[]) {
        lines.push(`  ${c.key ?? ''}  ${c.status ?? ''}  ${String(c.score ?? '')}  ${c.title ?? ''}`);
      }
      lines.push(
        err.code === 'possible_duplicate'
          ? '  hint: add --allow-duplicate to create it anyway'
          : '  hint: work on that task (or add to it) instead of filing a new one',
      );
    }
    // An owner-only call (task VM-1419): what the owner uses, or how a session asks for it.
    const oo = details as Partial<OwnerOnlyDetails>;
    if (oo.reason === 'owner_only') {
      lines.push(`  call: ${String(oo.method)} ${String(oo.path)} (${String(oo.operation)})`);
      lines.push(
        oo.owner_action === false
          ? `  hint: a chat request cannot carry it (${String(oo.why)}); the owner uses ${String(oo.owner_page)}`
          : '  hint: only the owner may make it; in a controller or chat session the CLI asks the owner in the chat (owner_action)',
      );
    }
    // Only the node's allocatable resources are taken (task VM-177): the owner may start it anyway.
    const d = details as { forceable?: unknown; force_node?: unknown };
    if (d.forceable === true) {
      lines.push(
        `  hint: only the allocatable resources are taken; add --force to start it anyway on ${String(d.force_node)} (overcommit, may be OOM-killed)`,
      );
    }
  }
  // Another run holds the task (VM-1893): leave it, whatever the agent planned to do with it.
  if (err.code === 'taken_by_run') {
    const held = (details ?? {}) as { key?: unknown; run_id?: unknown; mode?: unknown; action?: unknown };
    // A refused start (VM-1895): one line that names the holder and says what to do, first, so `2>&1 | head` shows it.
    if (held.action === 'start' && typeof held.run_id === 'string') {
      const key = typeof held.key === 'string' ? held.key : 'the task';
      lines.unshift(`${key} is held by run ${held.run_id} (${String(held.mode ?? 'run')}): take another task`);
    }
    lines.push('  hint: do not work on this task, hand it over or review it; take another with `vibem next --start`');
  }
  if (err.status === 401) lines.push('  hint: set VIBEM_TOKEN or run `vibem login`');
  if (err.status === 0) lines.push('  hint: is the master running? check VIBEM_API or --api');
  return lines;
}
