// Inbox, ask, propose and approve-request commands (task 196, API.md "Inbox, activity").
import { loadProjectSlugs, taskKeys } from './slugs.js';
import type { FollowupView, InboxBulkAction, InboxBulkResult, InboxCreate, InboxItem } from '@vibem/shared';
import { aboutMinutes, ApiError, hideMarkers, recordedWithoutCard } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { ownRun, reasonArg, reasonOpt } from '../run-reason.js';
import { outlast } from '../outlast.js';
import { detail, line, oneLine } from '../output.js';

/** `-` reads stdin, `@file` reads a file, anything else is the text itself. */
export async function textArg(ctx: Context, value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (value === '-') return (await ctx.io.readStdin()).replace(/\r?\n$/, '');
  if (value.startsWith('@')) return ctx.io.readFile(value.slice(1));
  return value;
}

export const projectOpt = {
  type: 'string',
  short: 'p',
  value: '<slug>',
  description: 'project (default $VIBEM_PROJECT)',
} as const;

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

/** Status as shown: an auto-resolved item says which default was applied. */
function statusOf(i: InboxItem): string {
  // Never a card (task VM-3122): not to be counted as one that expired unread.
  if (recordedWithoutCard(i)) return 'recorded(no card)';
  if (i.status === 'expired' && i.answer?.by === 'auto') return `auto-resolved(${i.answer.option ?? '-'})`;
  return i.status;
}

export const inboxLine = (i: InboxItem) =>
  line(
    i.id,
    i.type,
    statusOf(i),
    i.urgency !== 'normal' && i.urgency,
    i.blocking && 'blocking',
    i.gate && `gate:${i.gate}`,
    i.group_key && `group:${i.group_key}`,
    i.cause && `cause:${i.cause}`,
    i.status === 'open' && i.stale_reason && 'stale',
    oneLine(i.title, 80),
    i.status === 'open' && i.auto_resolve_at && `auto ${i.default_option ?? ''} at ${i.auto_resolve_at}`,
    i.muted_until && Date.parse(i.muted_until) > Date.now() && `muted until ${i.muted_until}`,
  );

/** Project slug and task keys instead of ULIDs in `inbox show` (task 303). */
function inboxDetail(i: InboxItem, names: { project?: string; tasks?: string[] } = {}): string[] {
  const answer = i.answer
    ? line(
        i.answer.option,
        i.answer.text && oneLine(i.answer.text, 400),
        `by ${i.answer.by === 'auto' ? 'auto (auto-resolved default)' : i.answer.by}`,
        i.answer.at,
      )
    : undefined;
  return [
    ...detail([
      ['inbox', i.title],
      ['id', i.id],
      ['type', i.type],
      ['status', statusOf(i)],
      ['project', i.project_id ? (names.project ?? i.project_id) : 'global'],
      ['urgency', i.urgency],
      ['blocking', i.blocking ? 'yes' : ''],
      ['gate', i.gate],
      ['tasks', names.tasks ?? i.task_ids],
      ['run', i.run_id],
      ['created', `${i.created_at} by ${i.created_by}`],
      ['place', i.owner_check?.place],
      ['takes', i.owner_check?.minutes && aboutMinutes(i.owner_check.minutes)],
      ['group', i.group_key],
      ['cause', i.cause],
      ['stale', i.stale_reason && `${i.stale_reason} (since ${i.stale_at ?? '?'})`],
      ['default', i.default_option],
      ['recommended', i.recommended_option],
      ['auto resolve at', i.auto_resolve_at],
      ['check', i.dedup_key],
      ['muted until', i.muted_until],
      ['version', i.version],
    ]),
    ...(i.options.length > 0
      ? [
          'options:',
          ...i.options.map(
            (o) =>
              `  ${line(
                `${oneLine(o.key, 50)}: ${oneLine(o.label, 200)}`,
                o.key === i.default_option && '(default)',
                o.key === i.recommended_option && '(recommended)',
                o.description && `- ${oneLine(o.description, 200)}`,
              )}`,
          ),
        ]
      : []),
    ...detail([
      ['context', i.context ? hideMarkers(i.context) || undefined : i.context],
      ['answer', answer],
    ]),
    ...(i.refs?.length
      ? [
          // The items the text names, as they are now (VM-1074): never ask for an answer that exists.
          'names items (live):',
          ...i.refs.map(
            (r) =>
              `  ${r.id}: ${line(
                r.status,
                r.answer && oneLine(r.answer, 200),
                r.answered_by && `by ${r.answered_by}`,
                r.answered_at && r.answered_at.slice(0, 16).replace('T', ' '),
              )} — "${oneLine(r.title, 120)}"`,
          ),
        ]
      : []),
    ...(i.thread.length > 0 ? ['thread:', ...i.thread.map((m) => `  ${line(m.at, m.by, oneLine(m.text, 400))}`)] : []),
  ];
}

/** `--opt key=label` (also `key:label`); the key ends at the first `=` or `:`. */
function parseOptions(ctx: Context): { key: string; label: string }[] {
  return ctx.strs('opt').map((raw) => {
    const m = /^([^=:]+)[=:](.+)$/s.exec(raw);
    if (!m) throw new UsageError(`--opt ${raw}: expected key=label`, ctx.command);
    return { key: (m[1] as string).trim(), label: (m[2] as string).trim() };
  });
}

/** `30` / `30m` / `2h` / `1d` → minutes; `never` → null (no auto-resolve). */
export function parseDuration(raw: string): number | null | undefined {
  if (/^(never|none|off)$/i.test(raw)) return null;
  const m = /^(\d+)\s*(m|min|h|d)?$/i.exec(raw.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'm').toLowerCase();
  return unit === 'h' ? n * 60 : unit === 'd' ? n * 1440 : n;
}

/** The item's project as a ULID: `--global` → null, `--project`/`$VIBEM_PROJECT` (slugs are resolved), else omitted. */
async function itemProject(ctx: Context): Promise<{ project_id?: string | null }> {
  if (ctx.flag('global')) return { project_id: null };
  const p = ctx.str('project') ?? ctx.settings.project;
  if (!p) return {};
  if (ULID.test(p)) return { project_id: p.toUpperCase() };
  return { project_id: (await ctx.call('getProject', { params: { id: p } })).id };
}

const createOptions = {
  project: projectOpt,
  global: { type: 'boolean', description: 'a global item (no project)' },
  task: { type: 'string', short: 't', multiple: true, value: '<KEY>', description: 'linked task (repeatable)' },
  urgent: { type: 'boolean', description: 'urgency urgent' },
  low: { type: 'boolean', description: 'urgency low' },
  blocking: { type: 'boolean', description: 'block the linked tasks until answered' },
  opt: { type: 'string', multiple: true, value: '<key=label>', description: 'an answer option (repeatable)' },
} as const;

async function createItem(ctx: Context, body: InboxCreate): Promise<InboxItem> {
  if (ctx.flag('urgent') && ctx.flag('low')) throw new UsageError('--urgent and --low exclude each other', ctx.command);
  const tasks = ctx
    .strs('task')
    .flatMap((t) => t.split(','))
    .map((t) => t.trim())
    .filter(Boolean);
  const options = parseOptions(ctx);
  const full: InboxCreate = {
    ...body,
    ...(await itemProject(ctx)),
    ...(options.length > 0 ? { options: [...(body.options ?? []), ...options] } : {}),
    ...(tasks.length > 0 ? { task_ids: tasks } : {}),
    ...(ctx.flag('urgent') ? { urgency: 'urgent' as const } : ctx.flag('low') ? { urgency: 'low' as const } : {}),
    ...(ctx.flag('blocking') ? { blocking: true } : {}),
  };
  const item = await ctx.call('createInboxItem', { body: full });
  ctx.print(item, () => [`created ${inboxLine(item)}`]);
  return item;
}

/** How long `vibem approve-request` waits for the owner by default (seconds). */
const APPROVAL_WAIT_S = 3600;
const APPROVAL_POLL_MS = 5000;

/**
 * Waits for the owner's answer on an approval (task 53): 0 when approved, 1 when rejected, dismissed or still open at
 * the timeout. Progress goes to stderr so `--json` output stays the item.
 */
async function waitForApproval(ctx: Context, item: InboxItem): Promise<number> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + (ctx.int('timeout', { min: 1 }) ?? APPROVAL_WAIT_S) * 1000;
  const patient = outlast(ctx.io, deadline);
  ctx.err(`waiting for the owner to answer ${item.id} (gate ${item.gate ?? '-'})…`);
  for (;;) {
    const current = await patient(() => ctx.call('getInboxItem', { params: { id: item.id } }));
    const answer = current.answer;
    if (answer?.option === 'approve') {
      const line = `approved by ${answer.by}${answer.text ? `: ${answer.text}` : ''}`;
      // With --json stdout stays the item (VM-2007): the line goes to stderr like the other progress.
      if (ctx.json) ctx.err(line);
      else ctx.out(line);
      return 0;
    }
    if (answer || current.status === 'resolved') {
      const said = answer ? [answer.option, answer.text].filter(Boolean).join(': ') || 'answered' : 'dismissed';
      ctx.err(`vibem: not approved (${said}) — do not perform the gated action`);
      return 1;
    }
    if (now() >= deadline) {
      ctx.err(
        `vibem: no answer after the timeout; the request stays open (vibem inbox show ${item.id}; ` +
          'continue with other work and check back)',
      );
      return 1;
    }
    await sleep(APPROVAL_POLL_MS);
  }
}

/** Items that no longer wait for an answer (task VM-927). */
const settled = (i: InboxItem) => i.status !== 'open';

/**
 * Waits until every listed item — or every item of a question group — is answered, auto-resolved or resolved
 * (task VM-927): a run that asked a group continues once all its questions are answered. Prints each answer as it
 * arrives (stderr) and the answers at the end (stdout; `--json`: the items).
 */
async function waitForAnswers(ctx: Context, ids: readonly string[], group: string | undefined): Promise<number> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + (ctx.int('timeout', { min: 1 }) ?? APPROVAL_WAIT_S) * 1000;
  const patient = outlast(ctx.io, deadline);
  const project = ctx.str('project') ?? ctx.settings.project;
  const load = async (): Promise<InboxItem[]> => {
    const byId = await Promise.all(ids.map((id) => ctx.call('getInboxItem', { params: { id } })));
    if (!group) return byId;
    const page = await ctx.call('listInbox', {
      query: { group, limit: 200, ...(project ? { project } : {}) } as never,
    });
    const seen = new Set(byId.map((i) => i.id));
    return [...byId, ...page.items.filter((i) => !seen.has(i.id))];
  };
  const told = new Set<string>();
  let items = await patient(load);
  if (items.length === 0) {
    ctx.err(`vibem: no inbox items${group ? ` in group ${group}` : ''}`);
    return 1;
  }
  ctx.err(`waiting for answers to ${items.length} item(s)${group ? ` of group ${group}` : ''}…`);
  for (;;) {
    for (const i of items.filter(settled)) {
      if (told.has(i.id)) continue;
      told.add(i.id);
      ctx.err(`answered ${i.id} ${oneLine(i.title, 60)}: ${answerText(i)}`);
    }
    const open = items.filter((i) => !settled(i));
    if (open.length === 0) {
      ctx.print(items, () => items.map((i) => `${i.id}  ${oneLine(i.title, 60)} → ${answerText(i)}`));
      return 0;
    }
    if (now() >= deadline) {
      ctx.err(
        `vibem: ${open.length} of ${items.length} still open after the timeout (${open.map((i) => i.id).join(', ')}); ` +
          'continue with other work and check back',
      );
      return 1;
    }
    await sleep(APPROVAL_POLL_MS);
    items = await patient(load);
  }
}

/** One line of an item's outcome. */
function answerText(i: InboxItem): string {
  const a = i.answer;
  if (!a) return i.status;
  const label = i.options.find((o) => o.key === a.option)?.label;
  const said = [a.option && (label ? `${a.option} (${oneLine(label, 60)})` : a.option), a.text && oneLine(a.text, 200)]
    .filter(Boolean)
    .join(': ');
  return `${said || i.status} by ${a.by}`;
}

/** `vibem inbox bulk` action names (task VM-933). */
const BULK_ACTIONS: Record<string, InboxBulkAction> = {
  ack: 'acknowledge',
  acknowledge: 'acknowledge',
  accept: 'accept_recommended',
  accept_recommended: 'accept_recommended',
  resolve: 'resolve',
  discuss: 'discuss',
};
/** Items per bulk call (the API's maximum). */
const BULK_CHUNK = 200;

/** Every open item of the selection, all pages. */
async function openItems(
  ctx: Context,
  sel: { project: string | undefined; group: string | undefined; types: string[] },
): Promise<InboxItem[]> {
  const out: InboxItem[] = [];
  let cursor: string | null = null;
  do {
    const page: { items: InboxItem[]; next_cursor: string | null } = await ctx.call('listInbox', {
      query: {
        status: 'open',
        limit: 200,
        ...(sel.project ? { project: sel.project } : {}),
        ...(sel.group ? { group: sel.group } : {}),
        ...(sel.types.length === 1 ? { type: sel.types[0] } : {}),
        ...(sel.types.length > 1 ? { filter: { type: sel.types.join(',') } } : {}),
        ...(cursor ? { cursor } : {}),
      } as never,
    });
    out.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor);
  return out;
}

/** One line per item, then the counts. */
function bulkLines(r: InboxBulkResult): string[] {
  const verb = r.dry_run ? 'would apply' : 'applied';
  const lines = r.results.map((x) =>
    line(
      x.outcome === 'applied' ? verb : x.outcome,
      x.id,
      x.type ?? '-',
      x.option && `option:${x.option}`,
      x.title && oneLine(x.title, 70),
      x.message && `(${oneLine(x.message, 200)})`,
    ),
  );
  lines.push(
    `${r.dry_run ? 'dry run: ' : ''}${r.applied} ${r.dry_run ? 'would apply' : 'applied'}, ${r.skipped} skipped, ` +
      `${r.failed} failed${r.run_ids?.length ? ` · controller sessions ${r.run_ids.join(', ')}` : ''}`,
  );
  return lines;
}

const listOptions = {
  status: {
    type: 'string',
    short: 's',
    multiple: true,
    value: '<status,…>',
    description: 'open|answered|resolved|expired (repeatable or a,b)',
  },
  type: {
    type: 'string',
    multiple: true,
    value: '<type,…>',
    description: 'question|decision|approval|blocked|owner_task|proposal|health|limit|node (a,b)',
  },
  urgency: { type: 'string', multiple: true, value: '<urgency,…>', description: 'low|normal|urgent (a,b)' },
  project: { ...projectOpt, value: '<slug|global>', description: 'only this project, or global (default all)' },
  group: { type: 'string', value: '<group>', description: 'only the questions of this group' },
  cause: {
    type: 'string',
    multiple: true,
    value: '<cause,…>',
    description: 'run requests of this cause: missing_right|platform|decision|config|other (a,b)',
  },
} as const;

function listInbox(ctx: Context, mine: boolean): Promise<InboxItem[]> {
  const project = ctx.str('project');
  const group = ctx.str('group');
  const extra = {
    ...ctx.anyOf('status', 'type', 'urgency', 'cause'),
    ...(project ? { project } : {}),
    ...(group ? { group } : {}),
    ...(mine ? { mine: true } : {}),
  };
  return ctx.list((query) => ctx.call('listInbox', { query: query as never }), inboxLine, extra);
}

export const inboxCommands: Command[] = [
  {
    path: ['inbox', 'withdraw'],
    summary: 'from a run: close an open item this run created that is no longer needed (-m says why; never an answer)',
    args: [{ name: 'id', required: true }],
    write: 'unversioned',
    options: { message: reasonOpt },
    async run(ctx) {
      const id = ctx.arg('id') as string;
      const item = await ctx.call('withdrawInboxItem', { params: { id }, body: { reason: reasonArg(ctx) } });
      ctx.print(item, () => [`withdrew ${item.id}: ${item.title}`]);
    },
  },
  {
    path: ['inbox', 'owner-task'],
    summary: 'from a run: create a task for the owner, something only a person can do (-m says why)',
    args: [{ name: 'title', required: true }],
    write: 'unversioned',
    options: {
      details: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'what to do, step by step' },
      task: { type: 'string', multiple: true, value: '<KEY>', description: 'a task it is about (repeatable)' },
      message: reasonOpt,
    },
    async run(ctx) {
      const steps = (await textArg(ctx, ctx.str('details')))?.trim();
      if (!steps) throw new UsageError('say what to do with -d "<steps>"', ctx.command);
      const tasks = ctx.strs('task');
      const item = await ctx.call('createRunOwnerTask', {
        params: { id: ownRun(ctx) },
        body: {
          title: ctx.arg('title') as string,
          steps,
          reason: reasonArg(ctx),
          ...(tasks.length ? { task_ids: tasks } : {}),
        },
      });
      ctx.print(item, () => [`owner task ${item.id}: ${item.title}`]);
    },
  },
  {
    path: ['inbox', 'ls'],
    summary:
      'list inbox items, newest first (expired = auto-resolved with the default; agent decisions: recorded = never was a card)',
    list: true,
    options: listOptions,
    async run(ctx) {
      await listInbox(ctx, false);
    },
  },
  {
    path: ['inbox', 'mine'],
    summary: 'inbox items created by this token (e.g. the questions of this run)',
    list: true,
    options: listOptions,
    async run(ctx) {
      await listInbox(ctx, true);
    },
  },
  {
    path: ['inbox', 'show'],
    summary: 'show an inbox item with options, answer and thread',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const item = await ctx.call('getInboxItem', { params: { id: ctx.arg('id') as string } });
      const slugs = await loadProjectSlugs(ctx, item.project_id !== null);
      const tasks = await taskKeys(ctx, item.task_ids);
      ctx.print(item, () =>
        inboxDetail(item, { ...(item.project_id ? { project: slugs.get(item.project_id) } : {}), tasks }),
      );
    },
  },
  {
    path: ['inbox', 'say'],
    summary: "add a message to an item's thread (text, - for stdin, @file)",
    args: [
      { name: 'id', required: true },
      { name: 'text', required: true },
    ],
    async run(ctx) {
      const text = await textArg(ctx, ctx.arg('text'));
      if (!text?.trim()) throw new UsageError('empty message', ctx.command);
      const item = await ctx.call('addInboxMessage', { params: { id: ctx.arg('id') as string }, body: { text } });
      ctx.print(item, () => [`said ${inboxLine(item)}`]);
    },
  },
  {
    path: ['inbox', 'answer'],
    summary: 'answer an item with an option key and/or a text',
    args: [{ name: 'id', required: true }, { name: 'option' }],
    write: true,
    options: {
      text: { type: 'string', short: 'm', value: '<text|-|@file>', description: 'answer text' },
    },
    async run(ctx) {
      const text = await textArg(ctx, ctx.str('text'));
      const option = ctx.arg('option');
      if (option === undefined && !text?.trim()) throw new UsageError('give an option and/or --text', ctx.command);
      const item = await ctx.call('answerInboxItem', {
        params: { id: ctx.arg('id') as string },
        body: { ...(option !== undefined ? { option } : {}), ...(text?.trim() ? { text } : {}) },
      });
      ctx.print(item, () => [`answered ${inboxLine(item)}`]);
    },
  },
  {
    // Task VM-932: a controller's proposed answer, shown on the card with Apply / Ignore.
    path: ['inbox', 'suggest'],
    summary: 'suggest an answer for the owner to apply (an option key and/or a note); --clear removes it',
    args: [{ name: 'id', required: true }, { name: 'option' }],
    write: 'unversioned',
    options: {
      text: { type: 'string', short: 'm', value: '<text|-|@file>', description: 'the note to answer with' },
      clear: { type: 'boolean', description: 'remove the suggestion' },
    },
    async run(ctx) {
      const id = ctx.arg('id') as string;
      if (ctx.flag('clear')) {
        const item = await ctx.call('dismissInboxSuggestion', { params: { id } });
        ctx.print(item, () => [`suggestion cleared ${inboxLine(item)}`]);
        return;
      }
      const text = await textArg(ctx, ctx.str('text'));
      const option = ctx.arg('option');
      if (option === undefined && !text?.trim()) throw new UsageError('give an option and/or --text', ctx.command);
      const item = await ctx.call('suggestInboxAnswer', {
        params: { id },
        body: { ...(option !== undefined ? { option } : {}), ...(text?.trim() ? { text } : {}) },
      });
      ctx.print(item, () => [`suggested ${inboxLine(item)}`]);
    },
  },
  {
    path: ['inbox', 'resolve'],
    summary: 'resolve an item without answering (-m: with a reason in its thread)',
    args: [{ name: 'id', required: true }],
    write: true,
    options: {
      reason: {
        type: 'string',
        short: 'm',
        value: '<text|-|@file>',
        description: 'why (a thread note; needed to resolve approvals and owner checks)',
      },
    },
    async run(ctx) {
      const id = ctx.arg('id') as string;
      const reason = (await textArg(ctx, ctx.str('reason')))?.trim();
      if (reason) {
        // VM-1768: the reason travels like `inbox bulk resolve <id> -m` (the single route takes none).
        const res = await ctx.call('bulkInboxItems', { body: { action: 'resolve', ids: [id], reason } });
        const r = res.results[0];
        if (r?.outcome !== 'applied' || !r.item) {
          throw new ApiError(
            r?.code === 'not_found' ? 404 : 409,
            r?.code ?? 'not_resolved',
            `not resolved: ${r?.message ?? r?.outcome ?? 'no result'}`,
          );
        }
        ctx.print(r.item, () => [`resolved ${inboxLine(r.item!)}`]);
        return;
      }
      const item = await ctx.call('resolveInboxItem', { params: { id } });
      ctx.print(item, () => [`resolved ${inboxLine(item)}`]);
    },
  },
  {
    path: ['inbox', 'ack'],
    summary:
      '"Got it" on system health items: resolved as acknowledged; each check stays quiet until it ' +
      'recovers (at most 24 h)',
    args: [{ name: 'id', required: true, rest: true }],
    write: 'unversioned',
    async run(ctx) {
      const ids = ctx.args.id as string[];
      const res = await ctx.call('acknowledgeInboxItems', { body: { ids } });
      ctx.print(res, () => res.items.map((i) => `acknowledged ${inboxLine(i)}`));
    },
  },
  {
    path: ['inbox', 'bulk'],
    summary:
      'one action on many items: ack (assumptions, health, digests, updates), accept (the recommended, else ' +
      'default option of questions/decisions/assumptions), resolve (gated approvals and owner checks only with ' +
      '--reason), discuss (together, one message per controller). Items by id or by --type/--project/--group/--stale; ' +
      'per-item results; gated approvals and owner checks are never approved in bulk',
    args: [
      { name: 'action', required: true },
      { name: 'id', rest: true },
    ],
    options: {
      type: listOptions.type,
      project: listOptions.project,
      group: listOptions.group,
      stale: { type: 'boolean', description: 'only items marked stale' },
      reason: {
        type: 'string',
        short: 'm',
        value: '<text>',
        description: 'one reason for all items (thread note; needed to resolve approvals and owner checks)',
      },
      'dry-run': { type: 'boolean', description: 'only show what would happen' },
    },
    write: 'unversioned',
    async run(ctx) {
      const action = BULK_ACTIONS[ctx.arg('action') ?? ''];
      if (!action) {
        throw new UsageError(
          `unknown action ${ctx.arg('action')}: ${Object.keys(BULK_ACTIONS).join('|')}`,
          ctx.command,
        );
      }
      let ids = (ctx.args.id as string[] | undefined) ?? [];
      const project = ctx.str('project');
      const group = ctx.str('group');
      const types = ctx.listValues('type');
      const stale = ctx.flag('stale');
      if (ids.length === 0) {
        if (!project && !group && types.length === 0 && !stale) {
          throw new UsageError('name item ids or select them with --type, --project, --group or --stale', ctx.command);
        }
        ids = (await openItems(ctx, { project, group, types }))
          .filter((i) => !stale || !!i.stale_reason)
          .map((i) => i.id);
        if (ids.length === 0) {
          ctx.print({ action, dry_run: ctx.flag('dry-run'), applied: 0, skipped: 0, failed: 0, results: [] }, () => [
            'no matching open items',
          ]);
          return;
        }
      }
      const reason = await textArg(ctx, ctx.str('reason'));
      const total: InboxBulkResult = {
        action,
        dry_run: ctx.flag('dry-run'),
        applied: 0,
        skipped: 0,
        failed: 0,
        results: [],
        ...(action === 'discuss' ? { run_ids: [] } : {}),
      };
      for (let i = 0; i < ids.length; i += BULK_CHUNK) {
        const res = await ctx.call('bulkInboxItems', {
          body: {
            action,
            ids: ids.slice(i, i + BULK_CHUNK),
            ...(reason?.trim() ? { reason } : {}),
            ...(total.dry_run ? { dry_run: true } : {}),
          },
        });
        total.applied += res.applied;
        total.skipped += res.skipped;
        total.failed += res.failed;
        total.results.push(...res.results);
        if (res.run_ids) total.run_ids!.push(...res.run_ids);
      }
      ctx.print(total, () => bulkLines(total));
      return total.failed > 0 ? 1 : undefined;
    },
  },
  {
    path: ['inbox', 'clear-stale'],
    summary:
      'resolve every open stale item (tasks done or cancelled, the asking run ended, answered elsewhere) with ' +
      'a note',
    options: { project: { ...projectOpt, value: '<slug|global>', description: 'only this project (default all)' } },
    write: 'unversioned',
    async run(ctx) {
      const project = ctx.str('project');
      const res = await ctx.call('clearStaleInboxItems', { body: project ? { project } : {} });
      ctx.print(res, () =>
        res.items.length === 0
          ? ['no stale items']
          : res.items.map((i) => `resolved ${inboxLine(i)}  (${i.stale_reason ?? 'stale'})`),
      );
    },
  },
  {
    path: ['inbox', 'mute'],
    summary:
      "mute a system health item's check for <duration> (30m, 2h, 1d; max 30d; 0 lifts it): resolves the item, no new " +
      'item for the check until then',
    args: [
      { name: 'id', required: true },
      { name: 'duration', required: true },
    ],
    write: true,
    async run(ctx) {
      const raw = ctx.arg('duration') as string;
      const minutes = /^(0|off|none)$/i.test(raw.trim()) ? 0 : parseDuration(raw);
      if (minutes === undefined || minutes === null) {
        throw new UsageError(`duration ${raw}: expected e.g. 30m, 2h, 1d, or 0 to unmute`, ctx.command);
      }
      const item = await ctx.call('muteInboxItem', { params: { id: ctx.arg('id') as string }, body: { minutes } });
      ctx.print(item, () => [`${minutes === 0 ? 'unmuted' : 'muted'} ${inboxLine(item)}`]);
    },
  },
  {
    path: ['inbox', 'discuss'],
    summary: 'hand the item to its controller (project, or global for global items) as a chat message',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const res = await ctx.call('discussInboxItem', { params: { id: ctx.arg('id') as string } });
      ctx.print(res, () => [
        res.run_id
          ? `discussing ${ctx.arg('id') as string} with the controller (vibem run log ${res.run_id})`
          : `discussing ${ctx.arg('id') as string} (noted in its thread)`,
      ]);
    },
  },
  {
    path: ['inbox', 'take'],
    summary: 'danger mode: hand an owner check to the global controller, which runs it and answers with evidence',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const res = await ctx.call('takeInboxItem', { params: { id: ctx.arg('id') as string } });
      ctx.print(res, () => [`the global controller took ${ctx.arg('id') as string} (vibem run log ${res.run_id})`]);
    },
  },
  {
    path: ['inbox', 'wait'],
    summary:
      'wait until the given items, or every question of --group, are answered: exit 0 = all answered ' +
      '(also by auto-resolve), 1 = still open at the timeout',
    args: [{ name: 'id', rest: true }],
    options: {
      group: { type: 'string', value: '<group>', description: 'every item of this question group' },
      project: { ...projectOpt, value: '<slug>', description: 'project of --group (default $VIBEM_PROJECT)' },
      timeout: { type: 'string', value: '<seconds>', description: `how long to wait (default ${APPROVAL_WAIT_S})` },
    },
    async run(ctx) {
      const ids = (ctx.args.id as string[] | undefined) ?? [];
      const group = ctx.str('group');
      if (ids.length === 0 && !group) throw new UsageError('give item ids or --group', ctx.command);
      return waitForAnswers(ctx, ids, group);
    },
  },
  {
    path: ['ask'],
    summary:
      'ask the owner ONE question (its own options, default, recommendation; related questions: one ask each with ' +
      'the same --group)',
    args: [{ name: 'question', required: true }],
    options: {
      ...createOptions,
      default: { type: 'string', value: '<key>', description: 'default option (assumed until answered)' },
      recommend: { type: 'string', value: '<key>', description: 'the option you recommend' },
      group: {
        type: 'string',
        value: '<group>',
        description: 'question group: related questions share it, e.g. APP-12-ai-setup',
      },
      'auto-resolve': {
        type: 'string',
        value: '<duration>',
        description: 'apply the default after 30m/2h/1d (never = off; default from config)',
      },
      context: { type: 'string', short: 'c', value: '<text|-|@file>', description: 'context (markdown)' },
      type: { type: 'string', value: '<type>', description: 'question (default)|decision|blocked|owner_task' },
    },
    async run(ctx) {
      const rawAuto = ctx.str('auto-resolve');
      const auto = rawAuto === undefined ? undefined : parseDuration(rawAuto);
      if (rawAuto !== undefined && auto === undefined) {
        throw new UsageError(`--auto-resolve ${rawAuto}: expected e.g. 30m, 2h, 1d or never`, ctx.command);
      }
      const context = await textArg(ctx, ctx.str('context'));
      await createItem(ctx, {
        type: (ctx.str('type') ?? 'question') as InboxCreate['type'],
        title: ctx.arg('question') as string,
        ...(context !== undefined ? { context } : {}),
        ...(ctx.str('default') ? { default: ctx.str('default') } : {}),
        ...(ctx.str('recommend') ? { recommended: ctx.str('recommend') } : {}),
        ...(ctx.str('group') ? { group: ctx.str('group') } : {}),
        ...(auto !== undefined ? { auto_resolve_after: auto } : {}),
      });
    },
  },
  {
    path: ['followup'],
    summary:
      'file a deferred follow-up: a backlog task that fires when a task merges, is deployed or an item is answered ' +
      '— not a controller request',
    args: [{ name: 'what', required: true }],
    options: {
      project: projectOpt,
      description: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'details (markdown)' },
      when: {
        type: 'string',
        value: '<trigger>',
        description:
          "merged:<KEY> (done) | deployed:<KEY> (the running master contains the task's merge commit; in a project " +
          'the master is not built from: any succeeded pipeline run after it) | deployed:<KEY>@<pipeline> (a run of ' +
          'that pipeline succeeded after the task was done) | answered:<inbox id>',
      },
      for: {
        type: 'string',
        value: 'dev|controller',
        description: 'dev (default): becomes ready; controller: a message',
      },
    },
    async run(ctx) {
      const when = ctx.str('when');
      if (!when)
        throw new UsageError(
          '--when is required: merged:<KEY>, deployed:<KEY>[@<pipeline>] or answered:<id>',
          ctx.command,
        );
      const target = ctx.str('for');
      if (target !== undefined && target !== 'dev' && target !== 'controller') {
        throw new UsageError('--for must be dev or controller', ctx.command);
      }
      const description = await textArg(ctx, ctx.str('description'));
      const r = await ctx.call('addFollowup', {
        params: { id: ctx.project() },
        body: {
          title: ctx.arg('what') as string,
          when,
          ...(description !== undefined ? { description } : {}),
          ...(target ? { for: target } : {}),
        },
      });
      ctx.print(r, () => [
        `follow-up ${r.task.key} ${r.followup.status} (${r.followup.when}, for ${r.followup.for}): ${r.task.title}`,
      ]);
    },
  },
  {
    path: ['followup', 'ls'],
    summary: "the project's deferred follow-ups: what waits for what, and what fired",
    list: true,
    options: {
      project: projectOpt,
      status: { type: 'string', value: 'waiting|fired|cancelled', description: 'only this status' },
    },
    async run(ctx) {
      const id = ctx.project();
      const status = ctx.str('status');
      await ctx.list(
        (query) =>
          ctx.call('listFollowups', {
            params: { id },
            query: { ...query, ...(status ? { status } : {}) } as never,
          }),
        (f: FollowupView) => line(f.task_id, f.status, f.when, `for ${f.for}`, oneLine(f.ref?.title ?? '(gone)', 60)),
      );
    },
  },
  {
    path: ['notice'],
    summary: 'post a heads-up or information nobody has to answer (no controller turn, no push) — not a question',
    args: [{ name: 'text', required: true }],
    options: {
      project: projectOpt,
      lane: {
        type: 'string',
        value: '<lane>',
        description: "an open lane (key): shown in the run context of the lane's dev runs until its next merge",
      },
      task: {
        type: 'string',
        short: 't',
        multiple: true,
        value: '<KEY>',
        description: 'a task it concerns (repeatable): linked, and added to the task as a note',
      },
    },
    async run(ctx) {
      const text = (await textArg(ctx, ctx.arg('text') as string)) ?? '';
      if (!text.trim()) throw new UsageError('the notice is empty', ctx.command);
      const tasks = ctx
        .strs('task')
        .flatMap((t) => t.split(','))
        .map((t) => t.trim())
        .filter(Boolean);
      const lane = ctx.str('lane');
      const item = await ctx.call('addNotice', {
        params: { id: ctx.project() },
        body: { text, ...(lane ? { lane } : {}), ...(tasks.length ? { tasks } : {}) },
      });
      ctx.print(item, () => [`posted ${inboxLine(item)}`]);
    },
  },
  {
    path: ['propose'],
    summary: 'propose something to the owner (a proposal inbox item)',
    args: [{ name: 'title', required: true }],
    options: {
      ...createOptions,
      description: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'the proposal (markdown)' },
    },
    async run(ctx) {
      const context = await textArg(ctx, ctx.str('description'));
      await createItem(ctx, {
        type: 'proposal',
        title: ctx.arg('title') as string,
        ...(context !== undefined ? { context } : {}),
      });
    },
  },
  {
    path: ['approve-request'],
    summary:
      'ask the owner to approve a gated action (publish, delete_data, …; config gates) and wait for the answer: exit 0 = approved',
    args: [
      { name: 'gate', required: true },
      { name: 'what', required: true },
    ],
    options: {
      ...createOptions,
      description: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'details (markdown)' },
      'no-wait': { type: 'boolean', description: 'create the request and return at once' },
      timeout: { type: 'string', value: '<seconds>', description: `how long to wait (default ${APPROVAL_WAIT_S})` },
    },
    async run(ctx) {
      const context = await textArg(ctx, ctx.str('description'));
      const item = await createItem(ctx, {
        type: 'approval',
        gate: ctx.arg('gate') as string,
        title: ctx.arg('what') as string,
        ...(context !== undefined ? { context } : {}),
        ...(ctx.strs('opt').length === 0
          ? {
              options: [
                { key: 'approve', label: 'Approve' },
                { key: 'reject', label: 'Reject' },
              ],
            }
          : {}),
      });
      return ctx.flag('no-wait') ? 0 : waitForApproval(ctx, item);
    },
  },
];
