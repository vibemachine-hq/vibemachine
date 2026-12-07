// Chat requests (task VM-994, API.md "Runs"): a controller or chat session asks the owner through an inline window in
// its chat; the answer comes back as a message (and to `--wait`).
import type { ChatRequest, ChatRequestCreate, FollowUpWhenInput, PlanResultStatus } from '@vibem/shared';
import { FOLLOW_UP_RESULT_ITEM, parseFollowUpWhen } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { line, oneLine } from '../output.js';
import { textArg } from './inbox.js';

/** How long `vibem chat request --wait` waits by default (seconds), and how often it looks. */
const WAIT_S = 3600;
const POLL_MS = 3000;

/** PLAN_RESULT_STATUSES of the shared schemas, kept here so the CLI does not load zod for it. */
const PLAN_RESULT_STATUSES: readonly PlanResultStatus[] = ['applied', 'failed', 'skipped'];

const runOpt = {
  type: 'string',
  value: '<run-id>',
  description: 'the session (default $VIBEM_RUN_ID: your own)',
} as const;

function runOf(ctx: Context): string {
  const id = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
  if (!id) throw new UsageError('no session: pass --run <id> (inside a session $VIBEM_RUN_ID is set)', ctx.command);
  return id;
}

async function jsonArg(ctx: Context, name: string, raw: string | undefined): Promise<Record<string, unknown>> {
  const text = await textArg(ctx, raw);
  let value: unknown;
  try {
    value = JSON.parse(text ?? '');
  } catch {
    throw new UsageError(`${name}: expected a JSON object (text, - for stdin or @file)`, ctx.command);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UsageError(`${name}: expected a JSON object`, ctx.command);
  }
  return value as Record<string, unknown>;
}

const requestLine = (r: ChatRequest) =>
  line(
    r.id,
    r.kind,
    r.state,
    oneLine(String((r.spec as { title?: unknown; name?: unknown }).title ?? (r.spec as { name?: unknown }).name ?? '')),
    r.summary && `→ ${oneLine(r.summary)}`,
  );

/**
 * Waits until the owner answered (exit 0, the request with its answer printed) or it was cancelled, expired or is
 * still open at the timeout (exit 1). Progress goes to stderr so `--json` output stays the request.
 */
async function waitForAnswer(ctx: Context, req: ChatRequest): Promise<number> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + (ctx.int('timeout', { min: 1 }) ?? WAIT_S) * 1000;
  ctx.io.err(`waiting for the owner to answer ${req.id} in the chat…`);
  for (;;) {
    const current = await ctx.call('getChatRequest', { params: { id: req.id } });
    if (current.state === 'answered') {
      ctx.print(current, () => [JSON.stringify(current.answer)]);
      return 0;
    }
    if (current.state !== 'pending') {
      ctx.io.err(`vibem: chat request ${current.id} ${current.state}${current.summary ? `: ${current.summary}` : ''}`);
      return 1;
    }
    if (now() >= deadline) {
      ctx.io.err(
        `vibem: no answer after the timeout; the request stays open in the chat and its answer arrives as a message ` +
          `(vibem chat requests)`,
      );
      return 1;
    }
    await sleep(POLL_MS);
  }
}

export const chatRequestCommands: Command[] = [
  {
    path: ['chat', 'request'],
    summary:
      'ask the owner through a window in your chat (controller and chat sessions): kind text = {title, text?, ' +
      'placeholder?, options?}; kind secret = {name, type: ssh_private_key|token|user_password|text, ' +
      'scope?: project|global, description?, public_key_hint?, project?} — you get only {name, scope, type, ' +
      'public_key?}, never the value; kind questions = {title, text?, questions: [{id, question, options?, multi?, ' +
      'recommended?, other?, required?}]} for decisions (one question per item, options plus an Other answer, all ' +
      'answered at once) → {answers: {<id>: {selected, other?}}}; kind form = {title, text?, fields: [{id, label, ' +
      'type: text|number|select|toggle|node|project|repo|integration|secret|file, required?, options?, default?, …}]} ' +
      '→ {values: {<id>: …}}, pickers give names, files arrive as attachments of the answer message; kind ' +
      'owner_action = {title, method: POST|PUT|PATCH|DELETE, path (/api/v1/…), body?, what, why?, risk?: ' +
      'low|medium|high, diff?} for an owner-only change: the owner applies it with their rights (or rejects it with a ' +
      'reason) → {decision: applied|failed|rejected, status?, result?, error?, reason?}; kind plan = {title, text?, ' +
      'items: [{id, kind: task|lane|config|memory|inbox_answer|other, title, details?, fields?: [{key, value, ' +
      'options?, multiline?, readonly?}], checked?}]} for several tasks or changes → {approved: [{id, kind, title, ' +
      'fields, edited}], declined}: apply exactly the approved items with their edits, then vibem chat result; kind ' +
      'diff = {title, target: config|prompt|lane|pipeline|other, subject, format?: text|yaml|json|markdown, before, ' +
      'after, what?, risk?, apply?: {method, path, body}} → {decision: approved|applied|failed|rejected}: with apply ' +
      "the owner's Apply makes that owner-only call, without it make the change yourself after approved and report " +
      'it with vibem chat result <id> change applied|failed; kind progress = {ref: {type: job|run, id}, title?, ' +
      'what?} (or vibem chat progress) for a live card of a job or run you started, answered by the master when it ' +
      'ends; kind follow_up = {when: {on: time|cron|run_pushed|run_ended|task_review|task_merged|task_verified|' +
      'task_done|inbox_answered|job_finished|deployed, …}, instruction, title?} (or vibem chat follow-up) to be woken ' +
      'later with the instruction; the answer ' +
      'arrives as a message with a summary line and the answer as JSON',
    args: [
      { name: 'kind', required: true },
      { name: 'spec', required: true },
    ],
    options: {
      run: runOpt,
      wait: { type: 'boolean', description: 'wait for the answer and print it (exit 1: cancelled, expired, timeout)' },
      timeout: { type: 'string', value: '<seconds>', description: `how long --wait waits (default ${WAIT_S})` },
      expires: {
        type: 'string',
        value: '<seconds>',
        description: 'expire unanswered after this long (default 7 days, at most 30)',
      },
    },
    async run(ctx) {
      const expires = ctx.int('expires', { min: 60 });
      const body: ChatRequestCreate = {
        kind: ctx.arg('kind') as ChatRequestCreate['kind'],
        spec: await jsonArg(ctx, 'spec', ctx.arg('spec')),
        ...(expires !== undefined ? { expires_in_s: expires } : {}),
      };
      const req = await ctx.call('createChatRequest', { params: { id: runOf(ctx) }, body });
      if (ctx.flag('wait')) return waitForAnswer(ctx, req);
      ctx.print(req, () => [`${req.id} pending — the answer arrives as a message in this session`]);
    },
  },
  {
    path: ['chat', 'progress'],
    summary:
      'show a job or run you started (a package sync, a node update, a manual run) as a live card in your chat: ' +
      'status, progress, the last log lines, Stop/Retry/Open for the owner; when it ends you get a message ' +
      '"[chat request <id> finished] <title> → <outcome>" with the outcome as JSON (a Retry by the owner follows the ' +
      'retried job or the new run and sends the next outcome)',
    args: [
      { name: 'type', required: true },
      { name: 'id', required: true },
    ],
    options: {
      run: runOpt,
      title: { type: 'string', value: '<text>', description: 'one line (default: Job <kind> / Run <mode>)' },
      note: { type: 'string', short: 'm', value: '<text>', description: 'what it is for (markdown)' },
    },
    async run(ctx) {
      const type = ctx.arg('type') as string;
      if (type !== 'job' && type !== 'run') throw new UsageError('type: job or run', ctx.command);
      const title = ctx.str('title');
      const note = ctx.str('note');
      const req = await ctx.call('createChatRequest', {
        params: { id: runOf(ctx) },
        body: {
          kind: 'progress',
          spec: {
            ref: { type, id: ctx.arg('id') as string },
            ...(title ? { title } : {}),
            ...(note ? { what: note } : {}),
          },
        },
      });
      ctx.print(req, () => [`${req.id} ${req.state} — the outcome arrives as a message in this session when it ends`]);
    },
  },
  {
    path: ['chat', 'follow-up'],
    summary:
      'check back later (controller and chat sessions): when the condition holds the instruction arrives as a ' +
      'message "[follow-up <id> fired] <title> → <what happened>" that wakes you, even asleep or after a refresh; the ' +
      'chat shows a card with the condition and Cancel. --when: in:<45m|2h|1d>, at:<ISO time>, cron:<expr>[@<tz>] ' +
      '(next match, once), pushed:<run>, ended:<run>, review:<KEY>, merged:<KEY>, verified:<KEY>, done:<KEY>, ' +
      'answered:<inbox id>, job:<id>, deployed[:<env>]. A condition that can no longer hold (task cancelled) fires ' +
      'as "cannot happen"; unfired it expires after 7 days (or an hour after its time). Report what you did with ' +
      'vibem chat follow-up result <id> "<one line>"',
    args: [{ name: 'instruction', required: true }],
    options: {
      run: runOpt,
      when: { type: 'string', value: '<condition>', description: 'when it fires (see above)' },
      title: { type: 'string', value: '<text>', description: 'one line (default: Follow-up: <condition>)' },
      expires: {
        type: 'string',
        value: '<seconds>',
        description: 'stop waiting after this long (default 7 days or an hour after its time, at most 30 days)',
      },
    },
    async run(ctx) {
      const raw = ctx.str('when');
      if (!raw) throw new UsageError('--when <condition> is required', ctx.command);
      let when: FollowUpWhenInput;
      try {
        when = parseFollowUpWhen(raw, (ctx.io.now ?? Date.now)());
      } catch (err) {
        throw new UsageError((err as Error).message, ctx.command);
      }
      const instruction = await textArg(ctx, ctx.arg('instruction'));
      if (!instruction?.trim()) throw new UsageError('instruction: what to do when it fires', ctx.command);
      const title = ctx.str('title');
      const expires = ctx.int('expires', { min: 60 });
      const req = await ctx.call('createChatRequest', {
        params: { id: runOf(ctx) },
        body: {
          kind: 'follow_up',
          spec: { when, instruction, ...(title ? { title } : {}) },
          ...(expires !== undefined ? { expires_in_s: expires } : {}),
        },
      });
      ctx.print(req, () => [
        `${req.id} waiting for ${oneLine(raw)}; the instruction arrives as a message when it fires`,
      ]);
    },
  },
  {
    path: ['chat', 'follow-up', 'result'],
    summary:
      'record what you did when a follow-up fired, shown on its card (post it in the chat too); again replaces it',
    args: [
      { name: 'id', required: true },
      { name: 'text', required: true },
    ],
    options: {
      failed: { type: 'boolean', description: 'it did not work' },
      skipped: { type: 'boolean', description: 'nothing to do after all' },
    },
    async run(ctx) {
      const note = oneLine((await textArg(ctx, ctx.arg('text'))) ?? '', 500);
      if (!note) throw new UsageError('text: the result in one line', ctx.command);
      const status: PlanResultStatus = ctx.flag('failed') ? 'failed' : ctx.flag('skipped') ? 'skipped' : 'applied';
      const r = await ctx.call('reportChatRequestResults', {
        params: { id: ctx.arg('id') as string },
        body: { results: [{ item: FOLLOW_UP_RESULT_ITEM, status, note }] },
      });
      ctx.print(r, () => [requestLine(r)]);
    },
  },
  {
    path: ['chat', 'requests'],
    summary: "a session's chat requests, oldest first",
    options: {
      run: runOpt,
      state: { type: 'string', value: '<states>', description: 'pending, answered, cancelled, expired (comma list)' },
    },
    async run(ctx) {
      const state = ctx.str('state');
      const r = await ctx.call('getRunChatRequests', {
        params: { id: runOf(ctx) },
        ...(state ? { query: { state } } : {}),
      });
      ctx.print(r, () => (r.items.length ? r.items.map(requestLine) : ['no chat requests']));
    },
  },
  {
    path: ['chat', 'answer'],
    summary:
      'answer a pending chat request (owner): the answer as JSON, e.g. {"text": "eu-west"} for a text request, ' +
      '{"answers": {"db": {"selected": ["postgres"]}}} for questions, {"values": {"host": "web-1"}} for a form, ' +
      '{"decision": "apply"} or {"decision": "reject", "reason": "…"} for an owner action, ' +
      '{"items": [{"id": "a", "approved": true, "fields": {"priority": 1}}]} for a plan',
    args: [
      { name: 'id', required: true },
      { name: 'answer', required: true },
    ],
    async run(ctx) {
      const answer = await jsonArg(ctx, 'answer', ctx.arg('answer'));
      const r = await ctx.call('answerChatRequest', { params: { id: ctx.arg('id') as string }, body: { answer } });
      ctx.print(r, () => [requestLine(r)]);
    },
  },
  {
    path: ['chat', 'result'],
    summary:
      'report what became of an approved item of your answered plan request, or of an approved diff (item change), ' +
      'shown in its window: status ' +
      'applied, failed or skipped, with what it became (--ref VM-12) or why (-m); again for the same item replaces it',
    args: [
      { name: 'id', required: true },
      { name: 'item', required: true },
      { name: 'status', required: true },
    ],
    options: {
      ref: { type: 'string', value: '<ref>', description: 'what it became, e.g. VM-12' },
      note: { type: 'string', short: 'm', value: '<text>', description: 'why it failed or was skipped' },
    },
    async run(ctx) {
      const status = ctx.arg('status') as string;
      if (!(PLAN_RESULT_STATUSES as readonly string[]).includes(status)) {
        throw new UsageError(`status: one of ${PLAN_RESULT_STATUSES.join(', ')}`, ctx.command);
      }
      const ref = ctx.str('ref');
      const note = ctx.str('note');
      const r = await ctx.call('reportChatRequestResults', {
        params: { id: ctx.arg('id') as string },
        body: {
          results: [
            {
              item: ctx.arg('item') as string,
              status: status as PlanResultStatus,
              ...(ref ? { ref } : {}),
              ...(note ? { note } : {}),
            },
          ],
        },
      });
      ctx.print(r, () => [requestLine(r)]);
    },
  },
  {
    path: ['chat', 'cancel'],
    summary: 'withdraw your chat request, or (owner) dismiss one: the session is told',
    args: [{ name: 'id', required: true }],
    options: { reason: { type: 'string', short: 'm', value: '<text>', description: 'why' } },
    async run(ctx) {
      const reason = ctx.str('reason');
      const r = await ctx.call('cancelChatRequest', {
        params: { id: ctx.arg('id') as string },
        body: reason ? { reason } : {},
      });
      ctx.print(r, () => [requestLine(r)]);
    },
  },
];
