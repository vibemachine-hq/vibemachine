// Memory, project state, prompt and search commands (task 196, API.md "Memory", "Projects" (prompts), "Global").
import type {
  Memory,
  MemoryPruneResult,
  Prompt,
  PromptVersion,
  RuleMode,
  SearchHit,
  SimilarDecision,
} from '@vibem/shared';
import { RULE_MODES, RULES_PROMPT, ruleModeOf, rulesPromptName } from '@vibem/shared/light';
import { ApiError, SEARCH_MARK_END, SEARCH_MARK_START } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { clean, line, oneLine } from '../output.js';
import { reasonArg, reasonOpt } from '../run-reason.js';
import { projectOpt, textArg } from './inbox.js';

const memoryLine = (m: Memory) =>
  line(
    m.id,
    m.kind,
    oneLine(m.title, 80),
    m.tags.length > 0 && `#${m.tags.join(' #')}`,
    m.source,
    m.superseded_by && `superseded by ${m.superseded_by}`,
    m.stale_at && `stale: ${oneLine(m.stale_reason ?? 'stale', 80)}`,
    m.created_at,
  );
/**
 * The current decisions most like a new one (VM-1765) and how to mark them superseded by it: the CLI cannot ask, so it
 * names the command.
 */
export function similarLines(id: string, similar: readonly SimilarDecision[]): string[] {
  if (similar.length === 0) return [];
  return [
    `similar current decisions — does the new one supersede any? vibem memory supersede ${id} <id>…`,
    ...similar.map((s) => `  ${line(s.id, oneLine(s.title, 80), s.source, s.created_at)}`),
  ];
}

/** Repeatable, comma-separable list option (`--tag a --tag b,c`). */
function listOf(ctx: Context, name: string): string[] {
  return ctx
    .strs(name)
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);
}

const promptLine = (p: Prompt) =>
  line(p.name, `v${p.version}`, p.scope, p.agent_editable && 'agent-editable', `updated ${p.updated_at}`);

/** `+a -b` line counts of a unified diff (headers excluded). */
function diffStat(diff: string): string {
  let add = 0;
  let del = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) add++;
    else if (l.startsWith('-') && !l.startsWith('---')) del++;
  }
  return `+${add} -${del}`;
}
const versionLine = (v: PromptVersion) =>
  line(`v${v.version}`, clean(v.author), v.created_at, v.version > 1 && diffStat(v.diff));

const promptScope = {
  global: { type: 'boolean', description: 'the global prompt instead of the project one' },
  project: projectOpt,
} as const;

const ruleModeOpt = (description: string) =>
  ({ type: 'string', short: 'm', value: '<dev|test|merge>', description }) as const;

/** `--mode` of the rules commands: null = the common rules. */
function ruleModeArg(ctx: Context): RuleMode | null {
  const mode = ctx.str('mode');
  if (mode === undefined) return null;
  if (!(RULE_MODES as readonly string[]).includes(mode)) {
    throw new UsageError('--mode must be dev, test or merge', ctx.command);
  }
  return mode as RuleMode;
}

const ruleTitle = (name: string) => {
  const mode = ruleModeOf(name);
  return mode ? `${mode} runs` : 'every run';
};

/** A project's own rules prompt (no fallback to the global one: both layers apply). */
async function ownRules(ctx: Context, name: string, query: { history?: true } = {}): Promise<Prompt> {
  const p = await ctx.call('getProjectPrompt', { params: { id: ctx.project(), name }, query });
  if (p.scope !== 'project') throw new UsageError(`the project has no ${name} of its own`, ctx.command);
  return p;
}

async function putRules(ctx: Context, body: string): Promise<Prompt> {
  const name = rulesPromptName(ruleModeArg(ctx));
  return ctx.flag('global')
    ? ctx.call('putGlobalPrompt', { params: { name }, body: { body } })
    : ctx.call('putPrompt', { params: { id: ctx.project(), name }, body: { body } });
}

/** Snippet hits (between U+E000 and U+E001, task VM-359) shown as `**hit**` in the terminal. */
const snippetText = (s: string) => s.replaceAll(SEARCH_MARK_START, '**').replaceAll(SEARCH_MARK_END, '**');
/** `3/5 words` of an any-words hit (task VM-891). */
const wordsShared = (h: SearchHit) => (h.matched !== undefined && h.words ? `${h.matched}/${h.words} words` : null);

const searchLine = (h: SearchHit) =>
  line(
    h.type,
    h.key ?? h.id,
    `${oneLine(h.title, 80)} (${clean(h.status)})`,
    wordsShared(h),
    h.labels?.length ? oneLine(`labels: ${h.labels.join(', ')}`, 80) : null,
    h.snippet ? oneLine(snippetText(h.snippet), 160) : null,
  );

/** `--open`, `--status` and `--any` of `vibem search` (task VM-891) as `GET /search` query fields. */
function searchFilters(ctx: Context): { open?: boolean; status?: string; match?: 'any'; min_match?: number } {
  const status = ctx.str('status');
  if (ctx.flag('open') && status !== undefined) {
    throw new UsageError('--open and --status both given: use one of them', ctx.command);
  }
  const min = ctx.int('min-match', { min: 1, max: 32 });
  if (min !== undefined && !ctx.flag('any')) throw new UsageError('--min-match needs --any', ctx.command);
  return {
    ...(ctx.flag('open') ? { open: true } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(ctx.flag('any') ? { match: 'any' as const } : {}),
    ...(min !== undefined ? { min_match: min } : {}),
  };
}

const memoryListOptions: Command['options'] = {
  project: projectOpt,
  kind: {
    type: 'string',
    short: 'k',
    multiple: true,
    value: '<kind,…>',
    description: 'only these kinds (repeatable or a,b)',
  },
  tag: {
    type: 'string',
    multiple: true,
    value: '<tag,…>',
    description: 'only entries with one of these tags (a,b)',
  },
  superseded: { type: 'boolean', description: 'include superseded entries' },
  stale: { type: 'boolean', description: 'include stale entries' },
  retired: { type: 'boolean', description: 'only superseded and stale entries' },
  body: { type: 'boolean', short: 'b', description: 'print the bodies too' },
};

/** `memory search` and `memory ls` (VM-1422: ls = search without a query). */
async function listMemory(ctx: Context): Promise<void> {
  const id = ctx.project();
  const q = ctx.arg('query');
  const extra = {
    ...(q ? { q } : {}),
    ...ctx.anyOf('kind', ['tag', 'tag', 'tags']),
    // `--all` (every page) includes superseded and stale entries too (VM-1595): current ones only by default.
    ...(ctx.flag('superseded') || ctx.flag('all') ? { include_superseded: true } : {}),
    ...(ctx.flag('stale') || ctx.flag('all') ? { include_stale: true } : {}),
    ...(ctx.flag('retired') ? { retired: true } : {}),
  };
  const format = ctx.flag('body')
    ? (m: Memory) => [memoryLine(m), ...(m.body ? clean(m.body).split('\n') : []).map((l) => `  ${l}`)].join('\n')
    : memoryLine;
  await ctx.list((query) => ctx.call('listMemory', { params: { id }, query: query as never }), format, extra);
}

/** A memory entry in full (VM-1422). */
function memoryDetail(m: Memory): string[] {
  return [
    `${m.id}  ${m.kind}`,
    `title: ${clean(m.title)}`,
    ...(m.tags.length > 0 ? [`tags: #${m.tags.join(' #')}`] : []),
    ...(m.task_ids.length > 0 ? [`tasks: ${m.task_ids.join(', ')}`] : []),
    `source: ${m.source}`,
    `created: ${m.created_at}`,
    ...(m.superseded_by ? [`superseded by: ${m.superseded_by}`] : []),
    ...(m.stale_at ? [`stale since ${m.stale_at}: ${clean(m.stale_reason ?? '')}`] : []),
    ...(m.lane_id ? [`lane: ${m.lane_id}`] : []),
    ...(m.until ? [`until: ${m.until}`] : []),
    ...(m.until_task_id ? [`until task: ${m.until_task_id}`] : []),
    ...(m.keep ? ['keep: never goes stale by itself'] : []),
    ...(m.reviewed_at ? [`confirmed: ${m.reviewed_at}`] : []),
    ...(m.body ? ['', ...clean(m.body).split('\n')] : []),
  ];
}

export const knowledgeCommands: Command[] = [
  // ── Memory ──────────────────────────────────────────────────────────────
  {
    path: ['memory', 'add'],
    summary: 'add a memory entry (decision, fact, run_summary, state, note)',
    args: [{ name: 'title', required: true }],
    options: {
      project: projectOpt,
      kind: { type: 'string', short: 'k', value: '<kind>', description: 'decision|fact|run_summary|state|note' },
      body: { type: 'string', short: 'b', value: '<text|-|@file>', description: 'body (markdown)' },
      tag: { type: 'string', multiple: true, value: '<tag>', description: 'tag (repeatable)' },
      task: { type: 'string', short: 't', multiple: true, value: '<KEY>', description: 'linked task (repeatable)' },
      supersedes: {
        type: 'string',
        multiple: true,
        value: '<id>',
        description: 'an entry this one replaces (repeatable; a decision answers with similar ones)',
      },
      lane: {
        type: 'string',
        value: '<lane>',
        description: 'the lane it is about: a decision goes stale when it closes',
      },
      until: {
        type: 'string',
        value: '<date|KEY>',
        description: 'expiry: stale after this date (YYYY-MM-DD) or once this task is done or cancelled',
      },
      keep: { type: 'boolean', description: 'durable: never goes stale by itself (its linked tasks finishing)' },
      source: { type: 'string', value: '<source>', description: 'agent|owner|controller (default from the token)' },
    },
    async run(ctx) {
      const kind = ctx.str('kind');
      if (!kind) throw new UsageError('missing --kind', ctx.command);
      const body = await textArg(ctx, ctx.str('body'));
      const tags = listOf(ctx, 'tag');
      const tasks = listOf(ctx, 'task');
      const supersedes = listOf(ctx, 'supersedes');
      const m = await ctx.call('createMemory', {
        params: { id: ctx.project() },
        body: {
          kind: kind as Memory['kind'],
          title: ctx.arg('title') as string,
          ...(body !== undefined ? { body } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          ...(tasks.length > 0 ? { task_ids: tasks } : {}),
          ...(supersedes.length === 1 ? { supersedes: supersedes[0] } : supersedes.length > 1 ? { supersedes } : {}),
          ...(ctx.str('lane') ? { lane: ctx.str('lane') } : {}),
          ...(ctx.str('until') ? { until: ctx.str('until') } : {}),
          ...(ctx.flag('keep') ? { keep: true } : {}),
          ...(ctx.str('source') ? { source: ctx.str('source') as Memory['source'] } : {}),
        },
      });
      ctx.print(m, () => [`added ${memoryLine(m)}`, ...similarLines(m.id, m.similar ?? [])]);
    },
  },
  {
    path: ['memory', 'similar'],
    summary: 'current decisions most like a draft decision, to supersede, best first',
    args: [{ name: 'title', required: true }],
    options: {
      project: projectOpt,
      body: { type: 'string', short: 'b', value: '<text|-|@file>', description: 'draft body' },
    },
    async run(ctx) {
      const body = await textArg(ctx, ctx.str('body'));
      const res = await ctx.call('similarMemory', {
        params: { id: ctx.project() },
        query: { title: ctx.arg('title') as string, ...(body !== undefined ? { body: body.slice(0, 4000) } : {}) },
      });
      ctx.print(res, () =>
        res.items.length === 0
          ? ['no similar current decision']
          : res.items.map((s) => line(s.id, oneLine(s.title, 80), s.source, s.created_at)),
      );
    },
  },
  {
    path: ['memory', 'prune'],
    summary:
      'delete memory entries of one kind (older than N days, only retired ones): lists them first; --dry-run stops ' +
      'there; a controller asks the owner once',
    write: 'unversioned',
    options: {
      project: projectOpt,
      kind: { type: 'string', short: 'k', value: '<kind>', description: 'decision|fact|run_summary|state|note' },
      'older-than': { type: 'string', value: '<days>', description: 'only entries written more than <days> days ago' },
      stale: { type: 'boolean', description: 'only retired entries (superseded or stale)' },
      'dry-run': { type: 'boolean', description: 'list what would be deleted, delete nothing' },
    },
    async run(ctx) {
      const kind = ctx.str('kind');
      if (!kind) throw new UsageError('missing --kind', ctx.command);
      const olderThan = ctx.int('older-than', { min: 1, max: 3650 });
      const id = ctx.project();
      const body = {
        kind: kind as Memory['kind'],
        ...(olderThan !== undefined ? { older_than_days: olderThan } : {}),
        ...(ctx.flag('stale') ? { stale: true } : {}),
      };
      const preview = await ctx.call('pruneMemory', { params: { id }, body: { ...body, dry_run: true } });
      const listing = (r: MemoryPruneResult) => [
        ...r.items.map((i) => line(i.id, i.kind, oneLine(i.title, 80), i.retired && 'retired', i.created_at)),
        ...(r.count > r.items.length ? [`… and ${r.count - r.items.length} more`] : []),
      ];
      if (ctx.flag('dry-run') || preview.count === 0) {
        ctx.print(preview, () => [
          ...listing(preview),
          preview.count === 0 ? 'nothing to delete' : `would delete ${preview.count} (dry run)`,
        ]);
        return;
      }
      ctx.err(`deleting ${preview.count} ${preview.count === 1 ? 'entry' : 'entries'}:`);
      for (const l of listing(preview)) ctx.err(l);
      const done = await ctx.call('pruneMemory', { params: { id }, body: { ...body, dry_run: false } });
      ctx.print(done, () => [`deleted ${done.count}`]);
    },
  },
  {
    path: ['memory', 'supersede'],
    summary: 'mark older entries as replaced by a newer one, e.g. the similar decisions memory add named',
    args: [
      { name: 'new', required: true },
      { name: 'old', required: true, rest: true },
    ],
    async run(ctx) {
      const raw = ctx.args['old'];
      const ids = (Array.isArray(raw) ? raw : raw ? [raw] : []).flatMap((v) => v.split(',')).filter(Boolean);
      const res = await ctx.call('supersedeMemory', { params: { id: ctx.arg('new') as string }, body: { ids } });
      ctx.print(res, () => res.items.map(memoryLine));
    },
  },
  {
    path: ['memory', 'search'],
    summary: 'search project memory (words prefix-matched, best first; no query = newest first)',
    args: [{ name: 'query' }],
    list: true,
    options: memoryListOptions,
    run: listMemory,
  },
  {
    path: ['memory', 'ls'],
    summary: 'list project memory, newest first (memory search without a query)',
    list: true,
    options: memoryListOptions,
    run: listMemory,
  },
  {
    path: ['memory', 'show'],
    summary: 'print a memory entry in full: kind, title, body, tags, tasks, source, dates',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const m = await ctx.call('getMemory', { params: { id: ctx.arg('id') as string } });
      ctx.print(m, () => memoryDetail(m));
    },
  },
  {
    path: ['memory', 'set'],
    summary: 'change a memory entry (title, body, tags, tasks, superseded-by, stale/current, expiry, lane)',
    args: [{ name: 'id', required: true }],
    write: true,
    options: {
      title: { type: 'string', value: '<title>', description: 'new title' },
      body: { type: 'string', short: 'b', value: '<text|-|@file>', description: 'new body' },
      tag: { type: 'string', multiple: true, value: '<tag>', description: 'tags (replace; repeatable)' },
      task: { type: 'string', short: 't', multiple: true, value: '<KEY>', description: 'linked tasks (replace)' },
      'superseded-by': { type: 'string', value: '<id|none>', description: 'newer entry (none = current again)' },
      'no-tags': { type: 'boolean', description: 'remove every tag' },
      stale: { type: 'boolean', description: 'mark it stale by hand (out of run prompts, still searchable)' },
      current: { type: 'boolean', description: 'un-stale it: current again, and it never goes stale by itself' },
      keep: { type: 'boolean', description: 'never goes stale by itself' },
      'no-keep': { type: 'boolean', description: 'may go stale by itself again' },
      until: { type: 'string', value: '<date|KEY|none>', description: 'expiry: a date, a task or none' },
      lane: { type: 'string', value: '<lane|none>', description: 'the lane it is about, or none' },
    },
    async run(ctx) {
      const body: Record<string, unknown> = {};
      if (ctx.str('title') !== undefined) body.title = ctx.str('title');
      const text = await textArg(ctx, ctx.str('body'));
      if (text !== undefined) body.body = text;
      const tags = listOf(ctx, 'tag');
      if (tags.length > 0) body.tags = tags;
      if (ctx.flag('no-tags')) body.tags = [];
      const tasks = listOf(ctx, 'task');
      if (tasks.length > 0) body.task_ids = tasks;
      const sup = ctx.str('superseded-by');
      if (sup !== undefined) body.superseded_by = sup === 'none' || sup === 'null' ? null : sup;
      if (ctx.flag('stale') && ctx.flag('current')) throw new UsageError('--stale or --current, not both', ctx.command);
      if (ctx.flag('keep') && ctx.flag('no-keep')) throw new UsageError('--keep or --no-keep, not both', ctx.command);
      if (ctx.flag('stale')) body.stale = true;
      if (ctx.flag('current')) body.stale = false;
      if (ctx.flag('keep')) body.keep = true;
      if (ctx.flag('no-keep')) body.keep = false;
      const until = ctx.str('until');
      if (until !== undefined) body.until = until === 'none' ? null : until;
      const lane = ctx.str('lane');
      if (lane !== undefined) body.lane = lane === 'none' ? null : lane;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const m = await ctx.call('updateMemory', { params: { id: ctx.arg('id') as string }, body });
      ctx.print(m, () => [memoryLine(m)]);
    },
  },
  {
    path: ['memory', 'review'],
    summary: 'facts due for review: they go stale within 7 days unless confirmed, soonest first',
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const id = ctx.project();
      await ctx.list(
        (query) => ctx.call('listMemory', { params: { id }, query: query as never }),
        (m: Memory) => line(m.id, oneLine(m.title, 100), m.reviewed_at ? `confirmed ${m.reviewed_at}` : m.created_at),
        { review: true },
      );
    },
  },
  {
    path: ['memory', 'confirm'],
    summary:
      'confirm an entry is still true: restarts its review clock; a fact stale for want of review is current again',
    args: [{ name: 'id', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const m = await ctx.call('confirmMemory', { params: { id: ctx.arg('id') as string } });
      ctx.print(m, () => [`confirmed ${memoryLine(m)}`]);
    },
  },
  {
    path: ['memory', 'rm'],
    summary: 'delete a memory entry',
    args: [{ name: 'id', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteMemory', { params: { id: ctx.arg('id') as string } });
      ctx.print(res, () => [`deleted ${ctx.arg('id') as string}`]);
    },
  },
  {
    path: ['memory', 'fix'],
    summary: 'from a run: change an entry this run created itself (-m says why)',
    args: [{ name: 'id', required: true }],
    write: 'unversioned',
    options: {
      title: { type: 'string', value: '<title>', description: 'new title' },
      body: { type: 'string', short: 'b', value: '<text|-|@file>', description: 'new body' },
      tag: { type: 'string', multiple: true, value: '<tag>', description: 'tags (replace; repeatable)' },
      message: reasonOpt,
    },
    async run(ctx) {
      const patch: Record<string, unknown> = {};
      if (ctx.str('title') !== undefined) patch.title = ctx.str('title');
      const text = await textArg(ctx, ctx.str('body'));
      if (text !== undefined) patch.body = text;
      const tags = listOf(ctx, 'tag');
      if (tags.length > 0) patch.tags = tags;
      if (Object.keys(patch).length === 0) throw new UsageError('nothing to change', ctx.command);
      const reason = reasonArg(ctx);
      const r = await ctx.call('editOwnMemory', { params: { id: ctx.arg('id') as string }, body: { patch, reason } });
      ctx.print(r, () => (r.memory ? [memoryLine(r.memory)] : []));
    },
  },
  {
    path: ['memory', 'drop'],
    summary: 'from a run: delete an entry this run created itself (-m says why)',
    args: [{ name: 'id', required: true }],
    write: 'unversioned',
    options: { message: reasonOpt },
    async run(ctx) {
      const id = ctx.arg('id') as string;
      const r = await ctx.call('editOwnMemory', { params: { id }, body: { delete: true, reason: reasonArg(ctx) } });
      ctx.print(r, () => [`deleted ${id}`]);
    },
  },
  {
    path: ['memory', 'export'],
    summary: 'write state, decisions and changelog into the workspace repo (docs/vibemachine/)',
    options: { project: projectOpt },
    async run(ctx) {
      const res = await ctx.call('exportMemory', { params: { id: ctx.project() } });
      ctx.print(res, () => [
        res.commit ? `exported ${res.files.length} files in ${res.commit}` : 'unchanged (no commit)',
        ...res.files.map((f) => `  ${clean(f)}`),
      ]);
    },
  },

  // ── Project state ───────────────────────────────────────────────────────
  {
    path: ['state'],
    summary: 'print the project state document; --set - (stdin) or --set <file> replaces it',
    write: true,
    options: {
      project: projectOpt,
      set: { type: 'string', value: '<-|file>', description: 'new state from stdin (-) or a file' },
    },
    async run(ctx) {
      const id = ctx.project();
      const src = ctx.str('set');
      if (src !== undefined) {
        const text = (src === '-' ? await ctx.io.readStdin() : await ctx.io.readFile(src)).replace(/\r?\n$/, '');
        if (!text.trim()) throw new UsageError('empty state', ctx.command);
        const s = await ctx.call('putProjectState', { params: { id }, body: { body: text } });
        ctx.print(s, () => [`state updated ${s.updated_at ?? ''}`.trim()]);
        return;
      }
      const s = await ctx.call('getProjectState', { params: { id } });
      ctx.print(s, () => (s.updated_at ? clean(s.body).split('\n') : ['(no state yet)']));
    },
  },

  // ── Prompts ─────────────────────────────────────────────────────────────
  {
    path: ['prompt', 'ls'],
    summary: 'list the prompts a project runs with (own + inherited global, scope column) or --global',
    list: true,
    options: promptScope,
    async run(ctx) {
      if (ctx.flag('global')) {
        await ctx.list((query) => ctx.call('listGlobalPrompts', { query: query as never }), promptLine);
      } else {
        const id = ctx.project();
        await ctx.list(
          (query) => ctx.call('listProjectPrompts', { params: { id }, query: query as never }),
          promptLine,
        );
      }
    },
  },
  {
    path: ['prompt', 'preview'],
    summary:
      'the harness a run of the mode gets (prompt builder: config prompt_builder.*); --blocks lists blocks, tokens, sources',
    options: {
      ...promptScope,
      mode: { type: 'string', short: 'm', value: '<dev|test|merge>', description: 'run mode (default dev)' },
      blocks: { type: 'boolean', description: 'list the blocks instead of the text' },
    },
    async run(ctx) {
      const mode = ctx.str('mode') ?? 'dev';
      if (!['dev', 'test', 'merge'].includes(mode))
        throw new UsageError('--mode must be dev, test or merge', ctx.command);
      const query = { mode: mode as 'dev' | 'test' | 'merge' };
      const p = ctx.flag('global')
        ? await ctx.call('getHarness', { query })
        : await ctx.call('getProjectHarness', { params: { id: ctx.project() }, query });
      ctx.print(p, () => {
        const head = `${p.mode} harness  ~${p.tokens} tokens  ${p.base ? `base: edited ${p.base.scope} prompt v${p.base.version}` : 'base: built-in blocks'}`;
        if (!ctx.flag('blocks')) return [...p.text.replace(/\n$/, '').split('\n')];
        return [
          head,
          ...p.blocks.map((b) =>
            line(b.id, `~${b.tokens}`, b.sources.map((s) => `${s.path} (${s.source})`).join(', ') || 'default'),
          ),
          ...(p.context ?? []).map((c) =>
            line(
              `context.${c.name}`,
              c.budget_tokens > 0 ? `≤${c.budget_tokens}` : 'off',
              `${c.where === 'node' ? 'node, after checkout' : 'master'}; ${c.path} (${c.source})`,
            ),
          ),
        ];
      });
    },
  },
  {
    path: ['prompt', 'show'],
    summary: 'print a prompt (project prompts fall back to the global one); --history lists versions',
    args: [{ name: 'name', required: true }],
    options: {
      ...promptScope,
      version: { type: 'string', value: '<n>', description: 'that version instead of the current one' },
      history: { type: 'boolean', description: 'the versions (newest first) instead of the body' },
    },
    async run(ctx) {
      const name = ctx.arg('name') as string;
      const version = ctx.int('version', { min: 1 });
      const query = {
        ...(version !== undefined ? { version } : {}),
        ...(ctx.flag('history') ? { history: true } : {}),
      };
      const p = ctx.flag('global')
        ? await ctx.call('getGlobalPrompt', { params: { name }, query })
        : await ctx.call('getProjectPrompt', { params: { id: ctx.project(), name }, query });
      ctx.print(p, () => [
        promptLine(p),
        ...(ctx.flag('history') ? (p.versions ?? []).map(versionLine) : clean(p.body).split('\n')),
      ]);
    },
  },
  {
    path: ['prompt', 'edit'],
    summary: 'set a prompt body from a file or stdin (-f -) and/or --agent-editable true|false',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      ...promptScope,
      file: { type: 'string', short: 'f', value: '<file|->', description: 'new body from a file or stdin (-)' },
      'agent-editable': { type: 'string', value: '<true|false>', description: 'whether runs may edit it' },
    },
    async run(ctx) {
      const name = ctx.arg('name') as string;
      const global = ctx.flag('global');
      const file = ctx.str('file');
      const rawEditable = ctx.str('agent-editable');
      if (rawEditable !== undefined && rawEditable !== 'true' && rawEditable !== 'false') {
        throw new UsageError('--agent-editable must be true or false', ctx.command);
      }
      if (file === undefined && rawEditable === undefined) throw new UsageError('nothing to change', ctx.command);
      let body: string;
      if (file !== undefined) {
        body = file === '-' ? await ctx.io.readStdin() : await ctx.io.readFile(file);
        if (!body.trim()) throw new UsageError('empty prompt body', ctx.command);
      } else {
        // A flag-only change keeps the body (no new version).
        const current = global
          ? await ctx.call('getGlobalPrompt', { params: { name } })
          : await ctx.call('getProjectPrompt', { params: { id: ctx.project(), name } });
        body = current.body;
      }
      const put = { body, ...(rawEditable !== undefined ? { agent_editable: rawEditable === 'true' } : {}) };
      const p = global
        ? await ctx.call('putGlobalPrompt', { params: { name }, body: put })
        : await ctx.call('putPrompt', { params: { id: ctx.project(), name }, body: put });
      ctx.print(p, () => [promptLine(p)]);
    },
  },
  {
    path: ['prompt', 'revert'],
    summary: 'append a version with the body of an earlier version',
    args: [
      { name: 'name', required: true },
      { name: 'version', required: true },
    ],
    write: true,
    options: promptScope,
    async run(ctx) {
      const name = ctx.arg('name') as string;
      const version = Number(ctx.arg('version'));
      if (!Number.isInteger(version) || version < 1) {
        throw new UsageError('<version> must be an integer ≥ 1', ctx.command);
      }
      const p = ctx.flag('global')
        ? await ctx.call('revertGlobalPrompt', { params: { name }, body: { version } })
        : await ctx.call('revertPrompt', { params: { id: ctx.project(), name }, body: { version } });
      ctx.print(p, () => [`reverted ${promptLine(p)}`]);
    },
  },
  {
    path: ['prompt', 'rm'],
    summary: 'delete a project prompt so the project follows the global prompt of that name again',
    args: [{ name: 'name', required: true }],
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const name = ctx.arg('name') as string;
      const r = await ctx.call('deletePrompt', { params: { id: ctx.project(), name } });
      ctx.print(r, () => [
        `deleted ${r.deleted.name} (project, was v${r.deleted.version}; history archived in the activity log)`,
        r.effective ? `now follows ${promptLine(r.effective)}` : `no global prompt ${r.deleted.name}: none in effect`,
      ]);
    },
  },

  // ── Rules (the versioned prompts `rules` / `rules.<mode>` of a layer) ────
  {
    path: ['rules', 'show'],
    summary:
      'the rules runs get: common and per mode, the global ones and the project ones (--global: only the global ones)',
    options: {
      ...promptScope,
      mode: ruleModeOpt('only the rules of this mode (common rules always show)'),
    },
    async run(ctx) {
      const only = ruleModeArg(ctx);
      const names = [RULES_PROMPT, ...RULE_MODES.filter((m) => !only || m === only).map((m) => rulesPromptName(m))];
      // Each rules prompt by its name (VM-1975): a listing has pages, and the rules may sit past the first one.
      const found = async (get: () => Promise<Prompt>): Promise<Prompt | null> => {
        try {
          return await get();
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) return null;
          throw err;
        }
      };
      const project = ctx.flag('global') ? null : ctx.project();
      const rules: Prompt[] = [];
      // Common then per mode; per name the global layer, then the project's own.
      for (const name of names) {
        const global = await found(() => ctx.call('getGlobalPrompt', { params: { name } }));
        if (global) rules.push(global);
        if (project === null) continue;
        const own = await found(() => ctx.call('getProjectPrompt', { params: { id: project, name } }));
        if (own?.scope === 'project') rules.push(own);
      }
      ctx.print({ items: rules }, () =>
        rules.length === 0
          ? ['(no rules)']
          : rules.flatMap((p, i) => [
              ...(i > 0 ? [''] : []),
              `── ${ruleTitle(p.name)} (${p.scope}, v${p.version}) ──`,
              ...(p.body.trim() ? clean(p.body).split('\n') : ['(empty)']),
            ]),
      );
    },
  },
  {
    path: ['rules', 'set'],
    summary: 'set the rules of a layer from a file or stdin (-f -): common, or --mode dev|test|merge; a new version',
    write: true,
    options: {
      ...promptScope,
      mode: ruleModeOpt('the rules of runs of this mode (default: the common rules of every run)'),
      file: { type: 'string', short: 'f', value: '<file|->', description: 'the rules text from a file or stdin (-)' },
    },
    async run(ctx) {
      const file = ctx.str('file');
      if (file === undefined) throw new UsageError('give the rules with -f <file|->', ctx.command);
      const body = (file === '-' ? await ctx.io.readStdin() : await ctx.io.readFile(file)).trim();
      if (!body) throw new UsageError('empty rules: use `vibem rules clear`', ctx.command);
      const p = await putRules(ctx, body);
      ctx.print(p, () => [promptLine(p)]);
    },
  },
  {
    path: ['rules', 'clear'],
    summary: 'empty the rules of a layer (common, or --mode); a new version, revertible',
    write: true,
    options: { ...promptScope, mode: ruleModeOpt('the rules of runs of this mode (default: the common rules)') },
    async run(ctx) {
      const p = await putRules(ctx, '');
      ctx.print(p, () => [`cleared ${promptLine(p)}`]);
    },
  },
  {
    path: ['rules', 'history'],
    summary: "the versions of a layer's rules (newest first; common, or --mode)",
    options: { ...promptScope, mode: ruleModeOpt('the rules of runs of this mode (default: the common rules)') },
    async run(ctx) {
      const name = rulesPromptName(ruleModeArg(ctx));
      const query = { history: true } as const;
      const p = ctx.flag('global')
        ? await ctx.call('getGlobalPrompt', { params: { name }, query })
        : await ownRules(ctx, name, query);
      ctx.print(p, () => [promptLine(p), ...(p.versions ?? []).map(versionLine)]);
    },
  },
  {
    path: ['rules', 'revert'],
    summary: "append a version of a layer's rules with the text of an earlier version (common, or --mode)",
    args: [{ name: 'version', required: true }],
    write: true,
    options: { ...promptScope, mode: ruleModeOpt('the rules of runs of this mode (default: the common rules)') },
    async run(ctx) {
      const version = Number(ctx.arg('version'));
      if (!Number.isInteger(version) || version < 1) {
        throw new UsageError('<version> must be an integer ≥ 1', ctx.command);
      }
      const name = rulesPromptName(ruleModeArg(ctx));
      const p = ctx.flag('global')
        ? await ctx.call('revertGlobalPrompt', { params: { name }, body: { version } })
        : await ctx.call('revertPrompt', { params: { id: ctx.project(), name }, body: { version } });
      ctx.print(p, () => [`reverted ${promptLine(p)}`]);
    },
  },

  // ── Search ──────────────────────────────────────────────────────────────
  {
    path: ['search'],
    summary: 'full-text search over tasks, inbox items and memory (best first)',
    args: [{ name: 'query', required: true }],
    options: {
      type: { type: 'string', value: '<task,inbox,memory>', description: 'only these types' },
      project: { ...projectOpt, description: 'only this project (default all)' },
      limit: { type: 'string', short: 'n', value: '<n>', description: 'hits (1-100, default 20)' },
      open: {
        type: 'boolean',
        description: 'only open work: tasks not done or cancelled, open inbox items (memory and runs unfiltered)',
      },
      status: {
        type: 'string',
        value: '<status,…>',
        description: 'only tasks and inbox items with these statuses (memory and runs unfiltered)',
      },
      any: {
        type: 'boolean',
        description: 'any word may match: hits share at least about half the words, more shared words first',
      },
      'min-match': { type: 'string', value: '<n>', description: 'with --any: the fewest words a hit must share' },
    },
    async run(ctx) {
      const limit = ctx.int('limit', { min: 1, max: 100 });
      const res = await ctx.call('search', {
        query: {
          q: ctx.arg('query') as string,
          ...(ctx.str('type') ? { types: ctx.str('type') } : {}),
          ...(ctx.str('project') ? { project: ctx.str('project') } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...searchFilters(ctx),
        },
      });
      ctx.print(res, () => (res.items.length > 0 ? res.items.map(searchLine) : ['(no hits)']));
    },
  },
  {
    path: ['task', 'similar'],
    summary:
      'the open tasks of a project most like a draft (title and description): duplicate check before filing a bug — key, status, title, shared words',
    args: [{ name: 'title', required: true }],
    options: {
      project: projectOpt,
      description: {
        type: 'string',
        short: 'd',
        value: '<text|-|@file>',
        description: 'the draft description: its words count too',
      },
      all: { type: 'boolean', description: 'also done and cancelled tasks' },
      limit: { type: 'string', short: 'n', value: '<n>', description: 'tasks (1-100, default 10)' },
    },
    async run(ctx) {
      const project = ctx.project();
      const title = ctx.arg('title') as string;
      const description = (await textArg(ctx, ctx.str('description'))) ?? '';
      const limit = ctx.int('limit', { min: 1, max: 100 }) ?? 10;
      // A description adds many words: a hit then needs about half of the title's words, not of all of them.
      const titleWords = new Set(title.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).size;
      const res = await ctx.call('search', {
        query: {
          q: `${title} ${description}`.trim().slice(0, 500),
          types: 'task',
          project,
          limit,
          match: 'any' as const,
          ...(description ? { min_match: Math.max(1, Math.min(32, Math.ceil(titleWords / 2))) } : {}),
          ...(ctx.flag('all') ? {} : { open: true }),
        },
      });
      ctx.print(res, () =>
        res.items.length > 0
          ? res.items.map((h) => line(h.key ?? h.id, clean(h.status), oneLine(h.title, 90), wordsShared(h)))
          : [ctx.flag('all') ? '(no similar tasks)' : '(no similar open tasks; --all includes done and cancelled)'],
      );
    },
  },
];
