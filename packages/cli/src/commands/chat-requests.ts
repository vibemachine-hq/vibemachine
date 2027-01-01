// Chat requests (task VM-994, API.md "Runs"): a controller or chat session asks the owner through an inline window in
// its chat; the answer comes back as a message (and to `--wait`).
import type { ChatRequest, ChatRequestCreate, FollowUpWhenInput, PlanResultStatus } from '@vibem/shared';
import { FOLLOW_UP_RESULT_ITEM, parseFollowUpWhen } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { outlast } from '../outlast.js';
import { AttachmentError, readAttachments } from '../attachments.js';
import { attachmentUploader } from '../raw.js';
import { line, oneLine } from '../output.js';
import { textArg } from './inbox.js';

/** How long `vibem chat request --wait` waits by default (seconds), and how often it looks. */
const WAIT_S = 3600;
const POLL_MS = 3000;

/** PLAN_RESULT_STATUSES of the shared schemas, kept here so the CLI does not load zod for it. */
const PLAN_RESULT_STATUSES: readonly PlanResultStatus[] = ['applied', 'failed', 'skipped'];

/** Datasets `vibem chat table|chart --dataset` names (CHAT_DATASET_NAMES of the shared schemas, without zod). */
const DATASETS = ['account_usage', 'account_limits', 'node_history', 'run_stats'] as const;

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

/** `2026-12-10 03:00 UTC`. */
const utc = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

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
  const patient = outlast(ctx.io, deadline);
  ctx.err(`waiting for the owner to answer ${req.id} in the chat…`);
  for (;;) {
    const current = await patient(() => ctx.call('getChatRequest', { params: { id: req.id } }));
    if (current.state === 'answered') {
      ctx.print(current, () => [JSON.stringify(current.answer)]);
      return 0;
    }
    if (current.state !== 'pending') {
      ctx.err(`vibem: chat request ${current.id} ${current.state}${current.summary ? `: ${current.summary}` : ''}`);
      return 1;
    }
    if (now() >= deadline) {
      ctx.err(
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
      'later with the instruction; kind login = {flow: device|setup_token, account?, create?, node?} (or vibem chat ' +
      'login) for an account sign-in the owner completes in the chat; kinds table and chart (or vibem chat table|chart) show rows or a dataset inline, ' +
      'nothing comes back; the answer ' +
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
    path: ['chat', 'login'],
    summary:
      'ask the owner to sign in an account from your chat: flow device = a Codex device login of the node ' +
      'account <account>; flow setup-token = a Claude setup-token for the Claude subscription account <account> ' +
      '(re-login) or a new one (--create <name>). The card shows the owner Start, then the sign-in URL, the code, the ' +
      'node and the live status; a setup-token code goes straight to the vault. Account logins are owner-only: you ' +
      'never start one or see a credential. When it is confirmed you get "[chat request <id> answered] … → <account> ' +
      'signed in on <node>"',
    args: [
      { name: 'flow', required: true },
      { name: 'account', required: false },
    ],
    options: {
      run: runOpt,
      node: { type: 'string', value: '<node>', description: 'the node to sign in on (default: the owner picks)' },
      create: { type: 'string', value: '<name>', description: 'setup-token: a new Claude subscription account' },
      priority: { type: 'string', value: '<n>', description: 'with --create: its priority' },
      projects: { type: 'string', value: '<a,b>', description: 'with --create: the projects allowed to use it' },
      title: { type: 'string', value: '<text>', description: 'one line (default from the flow and account)' },
      note: { type: 'string', short: 'm', value: '<text>', description: 'why the login is needed (markdown)' },
      wait: { type: 'boolean', description: 'wait until it is confirmed (exit 1: dismissed, expired, timeout)' },
      timeout: { type: 'string', value: '<seconds>', description: `how long --wait waits (default ${WAIT_S})` },
    },
    async run(ctx) {
      const raw = ctx.arg('flow') as string;
      const flow = raw === 'setup-token' || raw === 'setup_token' ? 'setup_token' : raw === 'device' ? 'device' : null;
      if (!flow) throw new UsageError('flow: device or setup-token', ctx.command);
      const account = ctx.arg('account');
      const create = ctx.str('create');
      if (flow === 'device' && (!account || create)) {
        throw new UsageError('device: name the Codex node account (no --create)', ctx.command);
      }
      if (flow === 'setup_token' && Boolean(account) === Boolean(create)) {
        throw new UsageError('setup-token: give either <account> (re-login) or --create <name>', ctx.command);
      }
      const priority = ctx.int('priority');
      const projects = ctx
        .str('projects')
        ?.split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      const node = ctx.str('node');
      const title = ctx.str('title');
      const note = ctx.str('note');
      const req = await ctx.call('createChatRequest', {
        params: { id: runOf(ctx) },
        body: {
          kind: 'login',
          spec: {
            flow,
            ...(account ? { account } : {}),
            ...(create
              ? {
                  create: {
                    name: create,
                    ...(priority !== undefined ? { priority } : {}),
                    ...(projects?.length ? { allowed_projects: projects } : {}),
                  },
                }
              : {}),
            ...(node ? { node } : {}),
            ...(title ? { title } : {}),
            ...(note ? { what: note } : {}),
          },
        },
      });
      if (ctx.flag('wait')) return waitForAnswer(ctx, req);
      ctx.print(req, () => [`${req.id} pending — the owner signs in from the card; you get a message when it is done`]);
    },
  },
  dataCommand('table'),
  dataCommand('chart'),
  {
    path: ['chat', 'file'],
    summary:
      'hand files to the owner in your chat (controller and chat sessions): one card with name, size, type, Download ' +
      'and a preview of text, JSON and images, e.g. a ruleset JSON to import, a script, an exported report or a ' +
      'binary — use it instead of pasting more than ~30 lines. Stored as artifacts of your session; validated like ' +
      'message attachments (config attachments); a text file with a secret in it is refused and nothing is posted. ' +
      'Nothing comes back to you',
    args: [{ name: 'path', required: true, rest: true }],
    options: {
      run: runOpt,
      title: { type: 'string', short: 't', value: '<text>', description: 'one line (default "Files: <names>")' },
      note: {
        type: 'string',
        short: 'm',
        value: '<text>',
        description: 'what they are and what to do with them (markdown; - for stdin, @file)',
      },
    },
    async run(ctx) {
      const paths = ctx.args.path as string[];
      if (paths.length === 0) throw new UsageError('give at least one file', ctx.command);
      let attachments;
      try {
        attachments = await readAttachments(ctx.io, paths, attachmentUploader(ctx));
      } catch (err) {
        if (err instanceof AttachmentError) throw new UsageError(err.message, ctx.command);
        throw err;
      }
      const title = ctx.str('title');
      const note = await textArg(ctx, ctx.str('note'));
      const req = await ctx.call('sendChatFiles', {
        params: { id: runOf(ctx) },
        body: { attachments, ...(title ? { title } : {}), ...(note ? { note } : {}) },
      });
      ctx.print(req, () => [`${req.id} shown in the chat (${req.summary ?? 'files'})`]);
    },
  },
  {
    path: ['chat', 'follow-up'],
    summary:
      'check back later (controller and chat sessions): when the condition holds the instruction arrives as a ' +
      'message "[follow-up <id> fired] <title> → <what happened>" that wakes you, even asleep or after a refresh; the ' +
      'chat shows a card with the condition and Cancel. --when: in:<45m|2h|1d>, at:<ISO time>, cron:<expr>[@<tz>] ' +
      '(next match, once), pushed:<run>, ended:<run>, review:<KEY>, merged:<KEY>, verified:<KEY>, done:<KEY>, ' +
      'answered:<inbox id>, job:<id>, deployed[:<pipeline>][@<project>] (a succeeded pipeline run of the ' +
      'project; the global controller names any project, without one its global pipelines), ' +
      'ci:<workflow>[@<branch>][#<project>][:<run id>] (a GitHub Actions workflow by its name or file, e.g. Nightly ' +
      'or nightly.yml: the first run of it on the branch that completes after the follow-up is set, also one ' +
      'already queued or running then, so trigger first and follow after; :<run id> waits for that run only, even ' +
      'one already finished; fires with the conclusion, URL and failed jobs; needs a GitHub repo). A condition that can no longer hold (task cancelled) fires ' +
      'as "cannot happen"; unfired it expires after 7 days (or an hour after its time). Report what you did with ' +
      'vibem chat follow-up result <id> "<one line>". List your pending ones with vibem chat follow-up ls [--all], ' +
      'withdraw one with vibem chat follow-up rm <id> -m "<why>"',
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
    path: ['chat', 'follow-up', 'ls'],
    summary:
      'your pending follow-ups (a controller: also those of its earlier sessions, which fire into it): id, condition ' +
      "in words, title, the instruction's first line, created and expiry; --all: every controller session's you may " +
      'see (the global controller: every project). Withdraw one with vibem chat follow-up rm <id> -m "<why>"',
    options: {
      run: runOpt,
      all: { type: 'boolean', description: "also every controller session's you may see, with project and session" },
    },
    async run(ctx) {
      const all = ctx.flag('all');
      const r = await ctx.call('getRunFollowUps', {
        params: { id: runOf(ctx) },
        ...(all ? { query: { all: 'true' } } : {}),
      });
      ctx.print(r, () =>
        r.items.length
          ? r.items.flatMap((f) => [
              line(f.id, oneLine(f.condition), oneLine(f.title)),
              `  ${line(
                `then: ${oneLine(f.instruction_head, 200)}`,
                `· created ${utc(f.created_at)}`,
                `· expires ${utc(f.expires_at)}`,
                all && `· ${oneLine(f.project)} session ${f.run_id}`,
              )}`,
            ])
          : ['no pending follow-ups'],
      );
    },
  },
  {
    path: ['chat', 'follow-up', 'rm'],
    summary:
      'withdraw a pending follow-up (yours, an earlier session of your controller, or with the global controller any ' +
      "controller's): it never fires and its card in the chat shows it withdrawn with the reason",
    args: [{ name: 'id', required: true }],
    options: { reason: { type: 'string', short: 'm', value: '<text>', description: 'why, shown on the card' } },
    async run(ctx) {
      const id = ctx.arg('id') as string;
      const req = await ctx.call('getChatRequest', { params: { id } });
      if (req.kind !== 'follow_up') {
        throw new UsageError(
          `${id} is a ${req.kind} request, not a follow-up (vibem chat cancel withdraws it)`,
          ctx.command,
        );
      }
      const reason = ctx.str('reason');
      const r = await ctx.call('cancelChatRequest', { params: { id }, body: reason ? { reason } : {} });
      ctx.print(r, () => [
        line(r.id, r.state === 'cancelled' ? 'withdrawn' : r.state, r.summary && `→ ${oneLine(r.summary)}`),
      ]);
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
      'report what became of an approved item of your answered plan request, or of an approved diff (item change) ' +
      'or any other answer (item result), ' +
      'shown in its window: status ' +
      'applied, failed or skipped, with what it became (--ref APP-12) or why (-m); again for the same item replaces it',
    args: [
      { name: 'id', required: true },
      { name: 'item', required: true },
      { name: 'status', required: true },
    ],
    options: {
      ref: { type: 'string', value: '<ref>', description: 'what it became, e.g. APP-12' },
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

/**
 * Rows from `--rows`: a JSON array of objects, or CSV with a header line (no quoted commas); CSV values that read as
 * numbers become numbers, empty ones null.
 */
export function parseRows(text: string): Record<string, unknown>[] {
  const t = text.trim();
  if (t.startsWith('[')) {
    const value = JSON.parse(t) as unknown;
    if (!Array.isArray(value) || value.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) {
      throw new Error('a JSON array of objects');
    }
    return value as Record<string, unknown>[];
  }
  const lines = t.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('a JSON array of objects, or CSV with a header line and rows');
  const head = lines[0]!.split(',').map((h) => h.trim());
  return lines.slice(1).map((l) => {
    const cells = l.split(',');
    const row: Record<string, unknown> = {};
    head.forEach((h, i) => {
      const c = (cells[i] ?? '').trim();
      row[h] = c === '' ? null : /^-?\d+(\.\d+)?$/.test(c) ? Number(c) : c;
    });
    return row;
  });
}

function dataCommand(kind: 'table' | 'chart'): Command {
  return {
    path: ['chat', kind],
    summary:
      `show ${kind === 'table' ? 'a sortable table' : 'a chart (line, bar, stacked bars) with tooltips'} inline in your ` +
      'chat (controller and chat sessions): --rows (JSON array of objects or CSV with a header; - for stdin, @file) ' +
      'or --dataset account_usage [--range 24h|7d|30d] [--metric cost|tokens] | account_limits | node_history ' +
      '--node <name> [--range 1h|24h|7d|30d] [--metrics cpu,memory,disk,memory_mb,load1,temperature] | run_stats ' +
      '[--group-by mode|model|node_id|account_id|status|…] [--range]; a dataset is read when the owner looks, no raw ' +
      "rows needed (a project session's usage and run stats are its project's). Nothing comes back to you",
    args: [{ name: 'title', required: true }],
    options: {
      run: runOpt,
      rows: { type: 'string', value: '<json|csv|-|@file>', description: 'the rows' },
      dataset: { type: 'string', value: '<name>', description: DATASETS.join(' | ') },
      columns: {
        type: 'string',
        value: '<json>',
        description: 'columns in order: [{key, label?, format?: text|number|percent|usd|tokens|mb|duration_ms|time}]',
      },
      range: { type: 'string', value: '<range>', description: 'dataset range (1h, 24h, 7d, 30d)' },
      metric: { type: 'string', value: '<cost|tokens>', description: 'account_usage: what is summed' },
      node: { type: 'string', value: '<node>', description: 'node_history: the node (id or name)' },
      metrics: { type: 'string', value: '<a,b>', description: 'node_history: the metrics' },
      'group-by': { type: 'string', value: '<field>', description: 'run_stats: the group field' },
      project: { type: 'string', value: '<slug>', description: 'global controller: one project' },
      note: { type: 'string', short: 'm', value: '<text>', description: 'what it shows (markdown)' },
      ...(kind === 'table'
        ? { sort: { type: 'string', value: '<key[:asc|desc]>', description: 'initial sort' } }
        : {
            type: { type: 'string', value: '<line|bar|stacked>', description: 'chart type' },
            x: { type: 'string', value: '<key>', description: 'the x axis column (default the first)' },
            series: {
              type: 'string',
              value: '<a,b>',
              description: 'value columns drawn (default every number column)',
            },
          }),
    },
    async run(ctx) {
      const rawRows = ctx.str('rows');
      const name = ctx.str('dataset');
      if ((rawRows === undefined) === (name === undefined)) {
        throw new UsageError('give either --rows or --dataset', ctx.command);
      }
      const spec: Record<string, unknown> = { title: ctx.arg('title') };
      const note = ctx.str('note');
      if (note) spec.text = note;
      if (rawRows !== undefined) {
        try {
          spec.rows = parseRows((await textArg(ctx, rawRows)) ?? '');
        } catch (err) {
          throw new UsageError(`--rows: expected ${(err as Error).message}`, ctx.command);
        }
      } else {
        if (!(DATASETS as readonly string[]).includes(name!)) {
          throw new UsageError(`--dataset: one of ${DATASETS.join(', ')}`, ctx.command);
        }
        const list = (v: string | undefined) =>
          v
            ?.split(',')
            .map((x) => x.trim())
            .filter(Boolean);
        const dataset: Record<string, unknown> = { name };
        for (const [opt, key] of [
          ['range', 'range'],
          ['metric', 'metric'],
          ['node', 'node'],
          ['group-by', 'group_by'],
          ['project', 'project'],
        ] as const) {
          const v = ctx.str(opt);
          if (v) dataset[key] = v;
        }
        const metrics = list(ctx.str('metrics'));
        if (metrics?.length) dataset.metrics = metrics;
        spec.dataset = dataset;
      }
      const columns = ctx.str('columns');
      if (columns) {
        try {
          spec.columns = JSON.parse((await textArg(ctx, columns)) ?? '');
        } catch {
          throw new UsageError('--columns: expected a JSON array', ctx.command);
        }
      }
      const sort = ctx.str('sort');
      if (sort) {
        const [key, dir] = sort.split(':');
        spec.sort = { key, ...(dir ? { dir } : {}) };
      }
      for (const opt of ['type', 'x'] as const) {
        const v = kind === 'chart' ? ctx.str(opt) : undefined;
        if (v) spec[opt] = v;
      }
      const series = kind === 'chart' ? ctx.str('series') : undefined;
      if (series)
        spec.series = series
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
      const req = await ctx.call('createChatRequest', { params: { id: runOf(ctx) }, body: { kind, spec } });
      ctx.print(req, () => [`${req.id} shown in the chat (${req.summary ?? kind})`]);
    },
  };
}
