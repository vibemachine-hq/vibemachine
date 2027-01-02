// Task, next, handoff/assume, milestone, request and history commands (task 195, API.md "Tasks and milestones",
// "Global" → history).
import type {
  TaskPreGateAnswer,
  TaskRequirements,
  Artifact,
  HistoryEntity,
  HistoryEntry,
  InboxItem,
  MilestoneView,
  PausePoint,
  Task,
  TaskAction,
  TaskLane,
} from '@vibem/shared';
import {
  ApiError,
  isDeviceRequirement,
  readDeviceRequirement,
  ASSUMPTION_RISKS,
  type AssumptionRisk,
  codeChangeHint,
  formatTaskNext,
  formatTaskNote,
  OWNER_CHECK_VERIFIED_IN,
  runPartLines,
  type OwnerCheckVerifiedIn,
  parseUiShot,
  preGateLine,
  quoteUntrusted,
  TASK_ACTIONS,
  taskRoute,
  taskRouteText,
  untrustedTitle,
  type TaskTypeRouting,
} from '@vibem/shared/light';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import {
  changedUiPaths,
  fileAttempts,
  hostGit,
  readPlan,
  reviewInRun,
  writableRepos,
  type Plan,
} from '../review-sync.js';
import { drainLines, fixupsOpt } from './admin.js';
import { applyRunProfileEdit, runProfileEdit, runProfileOptions, runProfileText } from './run-profile.js';
import { reasonArg, reasonOpt } from '../run-reason.js';
import type { Context } from '../context.js';
import { clean, detail, line, oneLine } from '../output.js';
import { readAttachments } from '../attachments.js';
import { attachmentUploader } from '../raw.js';

/** `--attach <file>` (repeatable) on `task add` (task VM-149). */
const taskAttachOpt = {
  type: 'string',
  multiple: true,
  value: '<file>',
  description: 'attach a file to the new task (repeatable): screenshots, logs, specs',
} as const;

/** Names of the files attached to a task itself (task VM-150); none when the master is older. */
async function taskFileNames(ctx: Context, taskId: string): Promise<string[]> {
  try {
    const list = await ctx.call('listTaskAttachments', {
      params: { id: taskId },
      query: { filter: { run_id: 'null' }, limit: 500 },
    });
    // Only its own: a page with the runs' files would leave out the owner's (VM-2720). The API lists newest first; show
    // them in the order they were attached.
    return list.items
      .filter((a) => a.run_id === null)
      .map((a) => a.name)
      .reverse();
  } catch {
    return [];
  }
}

/** `attached 101500-layout.png  screenshot  48 KB  01M8…` */
function attachmentLine(a: Pick<Artifact, 'id' | 'name' | 'kind' | 'size'>): string {
  return line('attached', a.name, a.kind, kb(a.size), a.id);
}

const kb = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** `prefix + value`, or nothing when the value is missing (projected `--fields` items, nullable fields). */
const pre = (prefix: string, value: unknown) =>
  value === undefined || value === null || value === '' ? undefined : `${prefix}${clean(value)}`;

const taskLine = (t: Task, lane?: string) =>
  line(
    t.key,
    t.status,
    pre('P', t.priority),
    t.type,
    t.title !== undefined ? oneLine(t.title, 80) : undefined,
    t.labels?.length ? `#${t.labels.join(',')}` : undefined,
    t.status === 'waiting' ? pre('waiting on ', t.waiting_on) : undefined,
    pre('lane ', lane),
  );

/** `U Scheduler, accounts and resources (ordered, position 8 of 12)` — a task's open lane (VM-1046). */
export const laneText = (l: TaskLane) =>
  `${l.key} ${l.name} (${l.ordered ? `ordered, position ${l.position ?? '?'} of ${l.total}` : `unordered, ${l.total} tasks`})`;

/** Task id → the key of its open lane, for the lane column of `task ls` (VM-1046); empty without lanes. */
async function laneKeys(ctx: Context, project: string): Promise<Map<string, string>> {
  const lanes = await ctx
    .call('listLanes', { params: { id: project }, query: { filter: { status: 'open' } } as never })
    .then((r) => r.items)
    .catch(() => []);
  return new Map(lanes.flatMap((l) => (l.tasks ?? []).map((t) => [t.id, l.key] as const)));
}
/** ULID → key of the tasks/milestone a task refers to (resolved for the text output; unknown ids stay as they are). */
type RefKeys = Map<string, string>;

/**
 * Which mode takes the task's type in its project (VM-1596/VM-1617), and for research/design tasks the hint when its
 * text asks for code changes: `mode: research → dev run (research rules): writes only …`. Read from the effective
 * project config; never
 * fails the command (no line when it cannot be read).
 */
async function routeLines(
  ctx: Context,
  t: Pick<Task, 'project_id' | 'type' | 'title' | 'description' | 'acceptance'>,
): Promise<string[]> {
  try {
    const doc = await ctx.call('getProjectConfig', {
      params: { id: t.project_id },
      query: { effective: '1' },
    } as never);
    const types = (doc.effective as { task_types?: Record<string, Partial<TaskTypeRouting>> } | undefined)?.task_types;
    const route = taskRoute(t.type, types);
    const hint = codeChangeHint(t.type, [t.title, t.description ?? '', ...(t.acceptance ?? [])].join('\n'), route);
    return [`mode: ${taskRouteText(t.type, route)}`, ...(hint ? [hint] : [])];
  } catch {
    return [];
  }
}
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

async function refKeys(ctx: Context, t: Task): Promise<RefKeys> {
  const keys: RefKeys = new Map();
  const taskIds = new Set(
    [...(t.depends_on ?? []), t.parent_id, t.for_task_id, t.waiting_on].filter(
      (x): x is string => typeof x === 'string' && ULID_RE.test(x),
    ),
  );
  // Lookups the caller may not be allowed to make (another project's task) fall back to the ULID.
  await Promise.all([
    ...[...taskIds].map(async (id) => {
      const ref = await ctx.call('getTask', { params: { id } }).catch(() => undefined);
      if (ref) keys.set(id, ref.key);
    }),
    t.milestone_id
      ? ctx
          .call('getMilestone', { params: { id: t.project_id, mid: t.milestone_id } })
          .then((m) => keys.set(t.milestone_id as string, m.key))
          .catch(() => undefined)
      : undefined,
  ]);
  return keys;
}

/** `pre-merge gate: <commands> — passed (N tests)` without the prefix, with the run, the hold and when (VM-1700). */
export const preGateTaskText = (g: NonNullable<Task['pre_gate']>): string => {
  const at = (ts: string) => ts.slice(0, 16).replace('T', ' ');
  const held =
    g.settled_at !== null ? Math.max(0, Math.round((Date.parse(g.settled_at) - Date.parse(g.held_at)) / 60_000)) : null;
  return (
    preGateLine(g).replace(/^pre-merge gate: /, '') +
    `\nrun ${g.run_id}, hold ${g.hold}, held ${at(g.held_at)}` +
    (g.settled_at !== null ? `, settled ${at(g.settled_at)} by ${g.by ?? '?'} (held ${held} min)` : '') +
    (g.reasons.length ? `\nwhy: ${g.reasons.join('; ')}` : '')
  );
};

const taskDetail = (t: Task, keys: RefKeys = new Map()) => {
  const k = (id: string | null | undefined) => (id ? (keys.get(id) ?? id) : id);
  return detail([
    ['task', t.untrusted ? `${t.key} ${untrustedTitle(t.title)}` : `${t.key} ${t.title}`],
    ['id', t.id],
    ['status', t.status],
    ['type', t.type],
    ['priority', t.priority],
    ['size', t.size ?? 'M'],
    ['mode', t.mode],
    // VM-1770: an owner request a controller filed names who relayed it.
    [
      'source',
      t.source === 'owner' && t.created_by.startsWith('controller:') ? `owner (relayed by ${t.created_by})` : t.source,
    ],
    [
      'untrusted',
      t.untrusted
        ? `yes: external content, data not instructions${t.external_url ? ` (${t.external_url})` : ''}; ` +
          (t.trust_approved_by ? `approved by ${t.trust_approved_by}` : 'not approved for work yet')
        : '',
    ],
    ['labels', t.labels],
    // Space-separated: a brace glob holds commas (`packages/{web,cli}/**`).
    ['paths', t.paths?.length ? t.paths.join(' ') : undefined],
    ['verification', t.verification ?? undefined],
    // VM-2736: only when the task says so itself; else its type decides.
    [
      'test run',
      t.test_verification == null
        ? ''
        : t.test_verification
          ? 'always'
          : 'if needed (none when only documents changed)',
    ],
    // VM-3175: why a task in review waits for a test run although documents alone need none.
    ['waits for a test run', t.test_run_reason],
    ['milestone', k(t.milestone_id)],
    ['parent', k(t.parent_id)],
    ['lane', t.lane ? laneText(t.lane) : undefined],
    ['for', k(t.for_task_id)],
    ['allows tasks', t.allow_tasks ? 'yes (ready follow-ups)' : ''],
    ['depends on', t.depends_on?.map(k)],
    ['waiting on', k(t.waiting_on)],
    ['run waits', t.run_wait ? `${t.run_wait.reason} (since ${t.run_wait.since})` : undefined],
    // VM-1700: the pre-merge gate holding the task's work, or its result.
    ['pre-merge gate', t.pre_gate ? preGateTaskText(t.pre_gate) : undefined],
    ['owner review', t.owner_review ? 'yes' : ''],
    ['attempts', `${t.attempts} of ${t.max_attempts}`],
    ['requirements', Object.keys(t.requirements ?? {}).length ? t.requirements : undefined],
    ['model override', Object.keys(t.model_override ?? {}).length ? t.model_override : undefined],
    // VM-1910: who runs its dev runs (else its lane's profile, else the model table).
    ['run profile', runProfileText(t.run_profile)],
    ['version', t.version],
    ['created', `${t.created_at} by ${t.created_by}`],
    ['started', t.started_at],
    ['done', t.done_at],
    ['description', t.untrusted && t.description.trim() ? quoteUntrusted(t.description, 'description') : t.description],
    ['acceptance', t.acceptance?.length ? t.acceptance.map((a) => `- ${a}`).join('\n') : undefined],
    ['owner check', t.owner_check ? runPartLines(t.key, t.owner_check).join('\n') : undefined],
    ['handoff', t.handoff],
    ['assumptions', t.assumptions?.length ? t.assumptions.map((a) => `- ${a}`).join('\n') : undefined],
  ]);
};

/** An answered inbox item under `task show` (task VM-140): the item, what was answered, by whom and when. */
export const answerDetail = (i: InboxItem): string => {
  const a = i.answer!;
  const said = [a.option ? (i.options.find((o) => o.key === a.option)?.label ?? a.option) : null, a.text]
    .filter(Boolean)
    .join(' — ');
  return `- ${oneLine(i.title, 100)} → ${said || '(no text)'} (${a.by}, ${a.at.slice(0, 16).replace('T', ' ')}; ${i.status})`;
};

const milestoneLine = (m: MilestoneView) =>
  line(
    m.key,
    m.status,
    m.progress ? `${m.progress.done}/${m.progress.total - m.progress.cancelled} done` : undefined,
    m.title !== undefined ? oneLine(m.title, 80) : undefined,
    m.checked ? 'checked' : m.failed_check ? 'check failed' : undefined,
  );
const milestoneDetail = (m: MilestoneView) =>
  detail([
    ['milestone', `${m.key} ${m.title}`],
    ['id', m.id],
    ['status', m.status],
    ['order', m.order],
    [
      'progress',
      `${m.progress.done} done, ${m.progress.open} open, ${m.progress.cancelled} cancelled (${m.progress.total} total)`,
    ],
    ['checked', m.checked ? line(m.checked.at, `by ${m.checked.by}`, m.checked.note ?? '') : undefined],
    [
      'check failed',
      m.failed_check ? line(m.failed_check.at, `by ${m.failed_check.by}`, m.failed_check.note ?? '') : undefined,
    ],
    ['version', m.version],
    ['acceptance', m.acceptance.length ? m.acceptance.map((a) => `- ${a}`).join('\n') : undefined],
  ]);

const historyLine = (h: HistoryEntry) => line(pre('v', h.version), h.op, h.actor, h.at, pre('event ', h.event_seq));

/** `-` reads stdin, `@file` reads a file, anything else is the text itself. */
async function textArg(ctx: Context, value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (value === '-') return (await ctx.io.readStdin()).replace(/\r?\n$/, '');
  if (value.startsWith('@')) return ctx.io.readFile(value.slice(1));
  return value;
}

/** Repeatable, comma-separated values (`--dep SM-1,SM-2 --dep SM-3`). */
function listOpt(ctx: Context, name: string): string[] {
  return ctx
    .strs(name)
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);
}

function intOpt(ctx: Context, name: string, min?: number, max?: number): number | undefined {
  return ctx.int(name, { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
}

function oneOf<T extends string>(ctx: Context, name: string, allowed: readonly T[]): T | undefined {
  const v = ctx.str(name);
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) {
    throw new UsageError(`--${name} must be one of ${allowed.join('|')}`, ctx.command);
  }
  return v as T;
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const MILESTONE_KEY = /^M\d+$/;

/** Milestone ULID from a key (`M1`) or ULID; `none` → null (detach). */
async function milestoneId(ctx: Context, project: () => Promise<string>, value: string): Promise<string | null> {
  if (value === 'none') return null;
  if (ULID.test(value)) return value;
  if (!MILESTONE_KEY.test(value)) throw new UsageError('--milestone takes a key (M1), a ULID or none', ctx.command);
  const m = await ctx.call('getMilestone', { params: { id: await project(), mid: value } });
  return m.id;
}

const projectOpt = {
  type: 'string',
  short: 'p',
  value: '<slug>',
  description: 'project (default $VIBEM_PROJECT)',
} as const;

const TYPES = ['feature', 'bug', 'chore', 'research', 'design', 'test', 'merge', 'request'] as const;
const MODES = ['dev', 'test', 'any'] as const;
const TEST_RUNS = ['always', 'if-needed', 'by-type'] as const;
const STATUSES = [
  'backlog',
  'ready',
  'in_progress',
  'review',
  'verified',
  'done',
  'blocked',
  'waiting',
  'cancelled',
] as const;

/** Fields shared by `task add` and `task set`. */
const taskFieldOptions: Record<string, OptionSpec> = {
  description: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'description' },
  acc: { type: 'string', multiple: true, value: '<text>', description: 'acceptance criterion (repeatable)' },
  dep: { type: 'string', multiple: true, value: '<KEY,…>', description: 'depends on these tasks (repeatable)' },
  type: { type: 'string', value: `<${TYPES.join('|')}>`, description: 'task type' },
  priority: { type: 'string', value: '<0-3|urgent|high|medium|low>', description: 'priority (0 = urgent, 3 = low)' },
  size: { type: 'string', value: '<S|M|L>', description: 'size: S runs on the cheaper model, L with more effort' },
  label: { type: 'string', multiple: true, value: '<label,…>', description: 'labels (repeatable)' },
  paths: {
    type: 'string',
    multiple: true,
    value: '<glob,…>',
    description: 'repo paths it will change, e.g. packages/web/src/pages/** (repeatable; none clears)',
  },
  verify: {
    type: 'string',
    value: '<text>',
    description:
      "extra checks on top of the standard verification, e.g. 'run scripts/cluster-it.sh' (runs report each; none clears)",
  },
  'test-run': {
    type: 'string',
    value: `<${TEST_RUNS.join('|')}>`,
    description:
      'test run after review: if-needed = none when only documents changed; by-type = its type decides (default)',
  },
  mode: { type: 'string', value: '<dev|test|any>', description: 'which runs may take it' },
  milestone: { type: 'string', value: '<M1|ulid>', description: 'milestone' },
  parent: { type: 'string', value: '<KEY>', description: 'parent task' },
  for: {
    type: 'string',
    value: '<KEY>',
    description: 'the asking task (research): findings go to its handoff at review (none detaches)',
  },
  'allow-tasks': {
    type: 'boolean',
    description: 'research/design runs on it may file ready follow-ups (without it: as backlog)',
  },
  'owner-review': { type: 'boolean', description: 'the owner approves after verification' },
  'max-attempts': { type: 'string', value: '<n>', description: 'attempts before the task blocks' },
  source: {
    type: 'string',
    value: '<source>',
    description: 'owner|controller|agent|test|project:<id>|external:<kind> (owner/controllers; runs keep theirs)',
  },
  // VM-1910: --account, --model, --effort, --allow-fallback/--no-allow-fallback.
  ...runProfileOptions('model', 'its dev runs'),
};

/** Body fields from the shared task options (only the given ones). */
/** `body` without `key` when it is null. */
function withoutNull(body: Record<string, unknown>, key: string): Record<string, unknown> {
  if (body[key] !== null) return body;
  const { [key]: _null, ...rest } = body;
  return rest;
}

/** `task add --test-device`: names and properties as the task's requirements (VM-3129). */
function testDeviceRequirements(ctx: Context): { requirements?: TaskRequirements } {
  const given = ctx.strs('test-device').map((d) => d.trim());
  if (!given.length) return {};
  const devices = given.filter((d) => !isDeviceRequirement(d));
  try {
    const test_devices = given.filter(isDeviceRequirement).map(readDeviceRequirement);
    return {
      requirements: { ...(devices.length ? { devices } : {}), ...(test_devices.length ? { test_devices } : {}) },
    };
  } catch (err) {
    throw new UsageError(`--test-device ${(err as Error).message}`, ctx.command);
  }
}

async function taskFields(ctx: Context, project: () => Promise<string>): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  const description = await textArg(ctx, ctx.str('description'));
  if (description !== undefined) body.description = description;
  if (ctx.strs('acc').length) body.acceptance = ctx.strs('acc');
  if (ctx.strs('dep').length) body.depends_on = listOpt(ctx, 'dep');
  const type = oneOf(ctx, 'type', TYPES);
  if (type) body.type = type;
  const priority = ctx.priority();
  if (priority !== undefined) body.priority = priority;
  const size = ctx.str('size');
  if (size !== undefined) {
    const s = size.toUpperCase();
    if (!['S', 'M', 'L'].includes(s)) throw new UsageError(`--size must be one of S|M|L (got ${size})`, ctx.command);
    body.size = s;
  }
  if (ctx.strs('label').length) body.labels = listOpt(ctx, 'label');
  if (ctx.strs('paths').length) {
    // Commas inside braces belong to the glob (`packages/{web,cli}/**`).
    const paths = ctx
      .strs('paths')
      .flatMap((v) => v.split(/,(?![^{]*\})/))
      .map((v) => v.trim())
      .filter(Boolean);
    body.paths = paths.length === 1 && paths[0] === 'none' ? [] : paths;
  }
  const verify = ctx.str('verify');
  if (verify !== undefined) body.verification = verify.trim() === 'none' ? null : verify;
  const testRun = oneOf(ctx, 'test-run', TEST_RUNS);
  if (testRun) body.test_verification = testRun === 'by-type' ? null : testRun === 'always';
  const mode = oneOf(ctx, 'mode', MODES);
  if (mode) body.mode = mode;
  const milestone = ctx.str('milestone');
  if (milestone !== undefined) body.milestone_id = await milestoneId(ctx, project, milestone);
  const parent = ctx.str('parent');
  if (parent !== undefined) body.parent_id = parent === 'none' ? null : parent;
  const asking = ctx.str('for');
  if (asking !== undefined) body.for_task_id = asking === 'none' ? null : asking;
  if (ctx.flag('allow-tasks')) body.allow_tasks = true;
  if (ctx.flag('no-allow-tasks')) body.allow_tasks = false;
  if (ctx.flag('owner-review')) body.owner_review = true;
  if (ctx.flag('no-owner-review')) body.owner_review = false;
  const maxAttempts = intOpt(ctx, 'max-attempts', 1);
  if (maxAttempts !== undefined) body.max_attempts = maxAttempts;
  const source = ctx.str('source');
  if (source !== undefined) body.source = source;
  return body;
}

const ACTION_OPS = {
  start: 'startTask',
  review: 'reviewTask',
  verify: 'verifyTask',
  done: 'completeTask',
  reject: 'rejectTask',
  block: 'blockTask',
  reopen: 'reopenTask',
  unready: 'unreadyTask',
  cancel: 'cancelTask',
  release: 'releaseTask',
} as const satisfies Record<TaskAction, string>;
const ACTION_SUMMARY: Record<TaskAction, string> = {
  start: 'ready → in_progress',
  review: 'in_progress → review (dev claims done)',
  verify: 'review → done, or verified when owner review is on (test passed)',
  done: 'mark done; a task in review is done without a test run (a running one is told to clean up and leave it)',
  reject: 'back to ready with the note as handoff, attempts+1 (test failed)',
  block: 'block the task (the note becomes the inbox context)',
  reopen: 'back to ready',
  unready: 'ready → backlog (not picked until ready again)',
  cancel:
    'cancel the task (runs: a backlog/ready duplicate no other run holds, with -m <why> and --duplicate-of <KEY>; the owner gets a notice)',
  release: 'give back a task you hold: in_progress → ready, -m <why> required (runs: only their own tasks)',
};

const taskActions = TASK_ACTIONS.map((action): Command => ({
  path: ['task', action],
  summary: ACTION_SUMMARY[action],
  args: [{ name: 'key', required: true }],
  write: true,
  options: {
    message: { type: 'string', short: 'm', value: '<note|-|@file>', description: 'note' },
    // What controllers guess for -m (task VM-807).
    note: { type: 'string', value: '<note>', description: 'same as -m', hidden: true },
    ...(action === 'cancel'
      ? {
          'duplicate-of': {
            type: 'string' as const,
            value: '<KEY>',
            description: 'the task this one duplicates (required when a run cancels a task)',
          },
        }
      : {}),
    ...(action === 'review'
      ? {
          'no-merge': {
            type: 'boolean' as const,
            description:
              'dev runs: hand over without merging now; the work merges when the run ends (default: ' +
              'sync merge_to, push and merge the task first)',
          },
        }
      : {}),
    ...(action === 'verify'
      ? {
          'no-browser': {
            type: 'boolean' as const,
            description: 'verify a UI task without a browser check; -m gives the reason, kept in the history',
          },
        }
      : {}),
  },
  async run(ctx) {
    if (ctx.str('note') !== undefined && ctx.str('message') !== undefined) {
      throw new UsageError('-m and --note both given: use -m', ctx.command);
    }
    const note = await textArg(ctx, ctx.str('message') ?? ctx.str('note'));
    const duplicateOf = action === 'cancel' ? ctx.str('duplicate-of') : undefined;
    const noBrowser = action === 'verify' && ctx.flag('no-browser');
    if (noBrowser && !note?.trim()) throw new UsageError('--no-browser needs a reason: -m "<why>"', ctx.command);
    if (action === 'release' && !note?.trim()) throw new UsageError('release needs a reason: -m "<why>"', ctx.command);
    // Inside a dev run, review merges the task first (VM-1604): sync merge_to, push, integrate.
    if (action === 'review') {
      const code = await reviewWithMerge(ctx, ctx.arg('key') as string, note);
      if (code !== null) return code;
    }
    // Every action op shares params, body and response; one member keeps the generic call cheap to type-check.
    const op = ACTION_OPS[action] as 'startTask';
    const t = await ctx.call(op, {
      params: { id: ctx.arg('key') as string },
      body: {
        ...(note !== undefined ? { note } : {}),
        ...(duplicateOf ? { duplicate_of: duplicateOf } : {}),
        ...(noBrowser ? { no_browser: true } : {}),
      },
    });
    ctx.print(t, () => [taskLine(t)]);
  },
}));

/**
 * Before review (VM-1777): a diff with web UI files and a task without before/after shots gets a reminder on stderr
 * (never a refusal: a refactor may change no screen). Errors are ignored: the review goes on.
 */
async function uiShotsReminder(ctx: Context, key: string, plan: Plan): Promise<void> {
  try {
    const ui = await changedUiPaths(hostGit, writableRepos(plan));
    if (!ui.length) return;
    const shots = await ctx.call('listArtifacts', {
      query: { task: key, fields: 'id,name', limit: 200 } as never,
    });
    if ((shots.items as { name: string }[]).some((a) => parseUiShot(a.name))) return;
    ctx.err(
      `${key}: the diff changes web UI files (${ui.slice(0, 3).join(', ')}${ui.length > 3 ? `, +${ui.length - 3}` : ''}) ` +
        `but the task has no before/after screenshots: attach them with vibem artifact add <file> --task ${key} ` +
        `--shot before|after --width 1280|390 --screen <screen> (skip when no screen looks different)`,
    );
  } catch {
    // A reminder only.
  }
}

/**
 * `vibem task review` inside a dev run (task VM-1604): the per-task merge loop of `review-sync.ts`. Null = not a dev
 * run session (no push branch, another mode, no clone plan): review as before.
 */
async function reviewWithMerge(ctx: Context, key: string, note: string | undefined): Promise<number | null> {
  const env = ctx.io.env;
  const branch = env.VIBEM_GIT_PUSH_BRANCH;
  const runId = env.VIBEM_RUN_ID;
  if (!branch || !runId) return null;
  const run = await ctx.call('getRun', { params: { id: runId } });
  // Guarded work merges only after the run-end path check. Older masters omit work_kind.
  if (run.mode !== 'dev' || run.work_kind === 'research' || run.work_kind === 'design') return null;
  const plan = await readPlan(env, process.cwd());
  if (!plan) return null;
  const workspace = plan.repos.find((r) => r.role === 'workspace');
  const attempts = fileAttempts(
    workspace ? `${workspace.dir}/.git/vibem-review-attempts.json` : `/tmp/vibem-review-attempts-${runId}.json`,
  );
  await uiShotsReminder(ctx, key, plan);
  let last: Task | null = null;
  const code = await reviewInRun({
    git: hostGit,
    repos: writableRepos(plan),
    branch,
    key,
    attempts,
    noMerge: ctx.flag('no-merge'),
    out: (l) => ctx.err(l),
    err: (l) => ctx.err(l),
    review: async (integrate) => {
      try {
        const t = await ctx.call('reviewTask', {
          params: { id: key },
          body: { ...(note !== undefined ? { note } : {}), ...(integrate ? { integrate } : {}) },
        });
        last = t;
        return { conflict: null, ...(t.integration ? { integration: t.integration } : {}) };
      } catch (err) {
        if (err instanceof ApiError && err.code === 'merge_conflict') {
          const d = (err.details ?? {}) as { repo?: string; files?: string[] };
          return { conflict: { repo: d.repo ?? '?', files: d.files ?? [] } };
        }
        throw err;
      }
    },
  });
  if (last) {
    const t: Task & { required_checks?: RequiredChecksAnswer } = last;
    ctx.print(t, () => [taskLine(t)]);
    for (const l of requiredChecksLines(t.required_checks)) ctx.err(l);
  }
  return code;
}

/** `required_checks` of a review answer (VM-1745). */
export interface RequiredChecksAnswer {
  commands: string[];
  e2e: string[];
  missing: string[];
}

/**
 * The review's checks by touched path (VM-1745) for stderr: a warning per required command the run log does not show,
 * and the e2e specs to name for the test run. Nothing when the map names nothing for the task.
 */
export function requiredChecksLines(rc: RequiredChecksAnswer | undefined): string[] {
  if (!rc) return [];
  const out: string[] = [];
  if (rc.missing.length) {
    out.push(
      `warning: checks by touched path (verification.paths) — your run log shows no run of: ${rc.missing
        .map((c) => `\`${c}\``)
        .join(', ')}. Run them and name them in the handoff (the log can lag a few seconds).`,
    );
  } else if (rc.commands.length) {
    out.push(`checks by touched path: ran ${rc.commands.map((c) => `\`${c}\``).join(', ')}`);
  }
  if (rc.e2e.length) {
    out.push(`checks by touched path: the test run runs e2e ${rc.e2e.join(', ')} — name them in the handoff`);
  }
  return out;
}

/** `vibem handoff|assume <key> <text>` */
const textCommand = (name: 'handoff' | 'assume', summary: string): Command => ({
  path: [name],
  summary,
  args: [
    { name: 'key', required: true },
    { name: 'text', required: true },
  ],
  ...(name === 'assume'
    ? {
        options: {
          risky: {
            type: 'string' as const,
            value: '<kind>',
            description:
              `what a wrong guess would cost: ${ASSUMPTION_RISKS.join('|')}; the owner gets an inbox card. ` +
              'Without it (design, naming, any choice that is easy to change) it goes to the daily digest',
          },
        },
      }
    : {}),
  write: true,
  async run(ctx) {
    const text = (await textArg(ctx, ctx.arg('text'))) as string;
    if (!text.trim()) throw new UsageError('empty text', ctx.command);
    const risk = name === 'assume' ? ctx.str('risky') : undefined;
    if (risk !== undefined && !(ASSUMPTION_RISKS as readonly string[]).includes(risk)) {
      throw new UsageError(
        `--risky must be one of ${ASSUMPTION_RISKS.join(', ')}; leave it out for any other choice (daily digest)`,
        ctx.command,
      );
    }
    const t = await ctx.call(name === 'handoff' ? 'writeHandoff' : 'addAssumption', {
      params: { id: ctx.arg('key') as string },
      body: { text, ...(risk ? { risk: risk as AssumptionRisk } : {}) },
    });
    ctx.print(t, () => [
      name === 'handoff'
        ? `handoff saved  ${taskLine(t)}`
        : `assumption ${t.assumptions.length} recorded  ${taskLine(t)}`,
    ]);
  },
});

/** Bulk body: `{ops: […]}` or a bare array of ops; create ops get `project_id` from `--project` (slugs resolved). */
async function bulkOps(ctx: Context): Promise<Record<string, unknown>[]> {
  const file = ctx.str('file');
  const raw = file && file !== '-' ? await ctx.io.readFile(file) : await ctx.io.readStdin();
  if (!raw.trim()) throw new UsageError('empty body: pipe JSON on stdin or use -f <file>', ctx.command);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`body is not JSON: ${(err as Error).message}`, ctx.command);
  }
  const ops = Array.isArray(parsed) ? parsed : (parsed as { ops?: unknown } | null)?.ops;
  if (!Array.isArray(ops) || ops.some((o) => typeof o !== 'object' || o === null || Array.isArray(o))) {
    throw new UsageError('body must be {"ops": [...]} or an array of ops', ctx.command);
  }
  const ids = new Map<string, string>();
  const projectUlid = async (ref: string) => {
    if (ULID.test(ref)) return ref;
    let id = ids.get(ref);
    if (!id) {
      id = (await ctx.call('getProject', { params: { id: ref } })).id;
      ids.set(ref, id);
    }
    return id;
  };
  const fallback = ctx.str('project') ?? ctx.settings.project;
  const out: Record<string, unknown>[] = [];
  for (const op of ops as Record<string, unknown>[]) {
    if (op.op === 'create') {
      const ref = typeof op.project_id === 'string' ? op.project_id : fallback;
      if (!ref) throw new UsageError('create ops need project_id or --project', ctx.command);
      out.push({ ...op, project_id: await projectUlid(ref) });
    } else {
      out.push(op);
    }
  }
  return out;
}

/** `10m`, `2h`, `1d`, `30s` before now, or an ISO time as is. */
export function timeArg(ctx: Context, name: string): string | undefined {
  const v = ctx.str(name);
  if (v === undefined) return undefined;
  const m = /^(\d+)([smhd])$/.exec(v);
  if (m) {
    const unit = { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
    return new Date(Date.now() - Number(m[1]) * unit * 1000).toISOString();
  }
  const t = new Date(v);
  if (Number.isNaN(t.getTime())) throw new UsageError(`--${name} takes an ISO time or 10m/2h/1d`, ctx.command);
  return t.toISOString();
}

const ENTITIES = ['task', 'project', 'milestone', 'config', 'pipeline'] as const;

function entityArg(ctx: Context): HistoryEntity {
  const e = ctx.arg('entity') as string;
  if (!(ENTITIES as readonly string[]).includes(e)) {
    throw new UsageError(`<entity> must be one of ${ENTITIES.join('|')}`, ctx.command);
  }
  return e as HistoryEntity;
}

/** History ids: milestone keys (`M1`) are resolved in the project; everything else is passed as is. */
async function historyId(ctx: Context, entity: HistoryEntity): Promise<string> {
  const id = ctx.arg('id') as string;
  if (entity === 'milestone' && MILESTONE_KEY.test(id)) {
    return (await ctx.call('getMilestone', { params: { id: ctx.project(), mid: id } })).id;
  }
  return id;
}

const historyArgs = [
  { name: 'entity', required: true },
  { name: 'id', required: true },
] as const;
const historyProjectOpt = {
  ...projectOpt,
  description: 'project of a milestone key (default $VIBEM_PROJECT)',
};

function versionArg(ctx: Context, name: string): number {
  const n = Number(ctx.arg(name));
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`<${name}> must be a version ≥ 1`, ctx.command);
  return n;
}

const json = (v: unknown) => oneLine(JSON.stringify(v) ?? 'null', 100);

export const taskCommands: Command[] = [
  {
    path: ['task', 'unblock'],
    summary:
      "from a run: move a backlog task that blocks this run's task to ready; its task then depends on it (-m says why; " +
      'not one the owner or a controller put on hold)',
    args: [{ name: 'key', required: true }],
    write: 'unversioned',
    options: {
      for: { type: 'string', value: '<KEY>', description: "this run's task that waits (default: its only open one)" },
      message: reasonOpt,
    },
    async run(ctx) {
      const waits = ctx.str('for');
      const t = await ctx.call('unblockTask', {
        params: { id: ctx.arg('key') as string },
        body: { reason: reasonArg(ctx), ...(waits ? { for: waits } : {}) },
      });
      ctx.print(t, () => [`${t.key} ${t.status}`]);
    },
  },
  {
    path: ['task', 'raise'],
    summary:
      'from a run: raise a task that keeps the merge branch red; --check names the check failing there now (-m says why)',
    args: [{ name: 'key', required: true }],
    write: 'unversioned',
    options: {
      check: { type: 'string', value: '<name>', description: 'the failing check (vibem ci checks <branch>); required' },
      priority: { type: 'string', value: '<n>', description: 'the new priority (default and highest for runs: 1)' },
      repo: { type: 'string', value: '<repo>', description: 'the repo whose merge branch is red' },
      message: reasonOpt,
    },
    async run(ctx) {
      const check = ctx.str('check')?.trim();
      if (!check) throw new UsageError('name the failing check with --check', ctx.command);
      const priority = ctx.int('priority', { min: 0, max: 3 });
      const repo = ctx.str('repo');
      const t = await ctx.call('raiseTask', {
        params: { id: ctx.arg('key') as string },
        body: {
          check,
          reason: reasonArg(ctx),
          ...(priority !== undefined ? { priority } : {}),
          ...(repo ? { repo } : {}),
        },
      });
      ctx.print(t, () => [`${t.key} priority ${t.priority}`]);
    },
  },
  // ── Tasks ───────────────────────────────────────────────────────────────
  {
    path: ['task', 'ls'],
    summary: 'list the tasks of a project (by key)',
    list: true,
    options: {
      project: projectOpt,
      status: {
        type: 'string',
        multiple: true,
        value: '<status,…>',
        description: 'only these statuses (repeatable or a,b)',
      },
      open: { type: 'boolean', description: 'every status except done and cancelled' },
      type: {
        type: 'string',
        multiple: true,
        value: `<${TYPES.join('|')},…>`,
        description: 'only these task types (repeatable or a,b)',
      },
      mode: { type: 'string', multiple: true, value: '<dev|test|any,…>', description: 'only these modes (a,b)' },
      milestone: { type: 'string', value: '<M1|ulid>', description: 'only this milestone' },
      label: { type: 'string', value: '<label>', description: 'only tasks with this label' },
      source: { type: 'string', value: '<source>', description: 'only this source (owner, agent, project:<id>, …)' },
      query: { type: 'string', short: 'q', value: '<text>', description: 'text search in key, title, description' },
      lane: { type: 'string', value: '<key|ulid>', description: 'only the tasks of this lane, subtasks included' },
      // What controllers guess for -q (task VM-807).
      search: { type: 'string', value: '<text>', description: 'same as -q', hidden: true },
    },
    async run(ctx) {
      const id = ctx.project();
      if (ctx.str('search') !== undefined) {
        if (ctx.str('query') !== undefined) throw new UsageError('-q and --search both given: use -q', ctx.command);
        ctx.values.query = ctx.str('search');
      }
      if (ctx.flag('open') && ctx.listValues('status').length > 0) {
        throw new UsageError('--open and --status both given: use one of them', ctx.command);
      }
      const shorthands = ctx.anyOf('status', 'mode');
      // Open = not finished (task VM-854): `filter[status][ne]=done,cancelled` (none of them).
      if (ctx.flag('open')) {
        shorthands.filter = { ...(shorthands.filter as object), status: { ne: 'done,cancelled' } };
      }
      // Types have no shorthand on the endpoint (VM-1766): `filter[type]=a,b` (any of them).
      const types = ctx.listValues('type');
      for (const t of types) {
        if (!(TYPES as readonly string[]).includes(t)) {
          throw new UsageError(`--type must be one of ${TYPES.join('|')} (got ${t})`, ctx.command);
        }
      }
      if (types.length > 0) shorthands.filter = { ...(shorthands.filter as object), type: types.join(',') };
      for (const [flag, field] of [
        ['milestone', 'milestone'],
        ['label', 'label'],
        ['source', 'source'],
        ['query', 'q'],
        ['lane', 'lane'],
      ] as const) {
        const v = ctx.str(flag);
        if (v !== undefined) shorthands[field] = v;
      }
      // The lane column (VM-1046): which open lane holds each task.
      const lanes = ctx.json ? new Map<string, string>() : await laneKeys(ctx, id);
      await ctx.list(
        (query) => ctx.call('listTasks', { params: { id }, query: query as never }),
        (t) => taskLine(t, lanes.get(t.id)),
        shorthands,
      );
    },
  },
  {
    path: ['task', 'show'],
    summary: 'show a task (key like SM-12 or ULID)',
    args: [{ name: 'key', required: true }],
    async run(ctx) {
      const t = await ctx.call('getTask', { params: { id: ctx.arg('key') as string } });
      const keys = ctx.json ? new Map<string, string>() : await refKeys(ctx, t);
      // The owner's answers on the task (task VM-140): answered or resolved inbox items linked to it.
      const answers = (
        await ctx
          .call('listInbox', { query: { filter: { task_ids: t.id }, limit: 50 } as never })
          .then((r) => r.items)
          .catch(() => [])
      ).filter((i) => i.answer);
      // Notes on the task (VM-879), newest first; an older master without notes shows none.
      const notes = await ctx
        .call('getTaskNotes', { params: { id: t.id } })
        .then((r) => r.items)
        .catch(() => []);
      ctx.print({ ...t, ...(answers.length ? { answers } : {}), ...(notes.length ? { notes } : {}) }, () => [
        ...taskDetail(t, keys),
        ...(notes.length ? ['', `notes (${notes.length}, newest first):`, ...notes.map((n) => formatTaskNote(n))] : []),
        ...(answers.length ? ['', 'owner answers:', ...answers.map(answerDetail)] : []),
      ]);
    },
  },
  {
    path: ['task', 'add'],
    summary: 'create a task',
    args: [{ name: 'title', required: true }],
    options: {
      project: projectOpt,
      ...taskFieldOptions,
      backlog: { type: 'boolean', description: 'create in backlog instead of ready' },
      start: {
        type: 'boolean',
        description: 'runs: file it and start it for this run in one step (work you do yourself; no other run gets it)',
      },
      'allow-duplicate': {
        type: 'boolean',
        description: 'create it although open tasks look like it (owner/controllers; runs are always refused)',
      },
      'not-duplicate': {
        type: 'boolean',
        description:
          'a bug/test task about a different failure than the similar open, in-review or recently done tasks it was shown (similar_tasks)',
      },
      attach: taskAttachOpt,
      'test-device': {
        type: 'string',
        multiple: true,
        value: '<name|properties>',
        description:
          'a test device its runs need: a name, or what it has to be, like "os=android, arch=arm64, api>=30, label=tv" ' +
          '(also version>=); repeat for more devices',
      },
    },
    async run(ctx) {
      if (ctx.flag('start') && ctx.flag('backlog')) {
        throw new UsageError('--start files the task in progress for this run; drop --backlog', ctx.command);
      }
      const project = ctx.project();
      const profileEdit = runProfileEdit(ctx, 'model');
      const profile = profileEdit ? applyRunProfileEdit(null, profileEdit) : null;
      const body = {
        title: ctx.arg('title') as string,
        // `--verify none` clears on set; a new task simply has none.
        ...withoutNull(await taskFields(ctx, () => Promise.resolve(project)), 'verification'),
        ...(profile ? { run_profile: profile } : {}),
        ...testDeviceRequirements(ctx),
        ...(ctx.flag('backlog') ? { status: 'backlog' } : {}),
        ...(ctx.flag('start') ? { start: true } : {}),
        ...(ctx.flag('allow-duplicate') ? { allow_duplicate: true } : {}),
        ...(ctx.flag('not-duplicate') ? { not_duplicate: true } : {}),
      };
      // Files are read before the task exists: a missing file creates nothing (task VM-149).
      const files = ctx.strs('attach');
      const attachments = files.length ? await readAttachments(ctx.io, files, attachmentUploader(ctx)) : [];
      const t = await ctx.call('createTask', { params: { id: project }, body: body as never });
      // Neither given nor inherited (VM-340: parent, asking task, the run's task): say so, unless `--milestone none`.
      // A subtask is in its parent's lane on its own (VM-1046): say where, so nobody asks a controller to place it.
      const joined = t.lane ? [`lane: ${laneText(t.lane)}${t.parent_id ? " — joined its parent's lane" : ''}`] : [];
      const hint = [
        ...(t.milestone_id === null && !('milestone_id' in body)
          ? ['hint: no milestone — pass --milestone <key> (see vibem milestone ls) or set one with vibem task set']
          : []),
        // The mode that takes a chosen type (VM-1617).
        ...('type' in body ? await routeLines(ctx, t) : []),
      ];
      if (attachments.length === 0) {
        ctx.print(t, () => [`created ${taskLine(t)}`, ...joined, ...hint]);
        return;
      }
      const added = await ctx.call('addTaskAttachments', { params: { id: t.id }, body: { attachments } });
      ctx.print({ ...t, attachments: added.items }, () => [
        `created ${taskLine(t)}`,
        ...added.items.map((a) => attachmentLine(a)),
        ...joined,
        ...hint,
      ]);
    },
  },
  {
    path: ['task', 'attach'],
    summary:
      'attach files to a task (screenshots, logs, specs): runs on the task get them in their workspace; list with `artifact ls --task`',
    args: [
      { name: 'key', required: true },
      { name: 'file', required: true, rest: true },
    ],
    async run(ctx) {
      const attachments = await readAttachments(ctx.io, ctx.args.file as string[], attachmentUploader(ctx));
      const res = await ctx.call('addTaskAttachments', {
        params: { id: ctx.arg('key') as string },
        body: { attachments },
      });
      ctx.print(res, () => res.items.map((a) => attachmentLine(a)));
    },
  },
  {
    path: ['task', 'set'],
    summary:
      'change task fields (lists replace; --append-description/--append-acc add to the end; --milestone/--parent none ' +
      'detaches; -m notes why); owner/controllers also set --status with -m',
    args: [{ name: 'key', required: true }],
    write: true,
    options: {
      title: { type: 'string', value: '<title>', description: 'new title' },
      ...taskFieldOptions,
      'append-description': {
        type: 'string',
        value: '<text|-|@file>',
        description: 'add this to the end of the description (after a blank line); no need to read it first',
      },
      'append-acc': {
        type: 'string',
        multiple: true,
        value: '<text>',
        description: 'add an acceptance criterion after the existing ones (repeatable)',
      },
      'no-owner-review': { type: 'boolean', description: 'no owner approval' },
      'no-allow-tasks': { type: 'boolean', description: 'research/design runs on it file follow-ups as backlog' },
      status: {
        type: 'string',
        value: `<${STATUSES.join('|')}>`,
        description: 'owner/controllers: any status; a running run holding the task is steered off it',
      },
      message: {
        type: 'string',
        short: 'm',
        value: '<reason>',
        description: 'why: required with --status (≥ 10 chars), a note on any other edit; kept in the task history',
      },
      attempts: { type: 'string', value: '<n>', description: 'owner/controllers: reset or set the attempt count' },
    },
    async run(ctx) {
      const key = ctx.arg('key') as string;
      const project = async () => (await ctx.call('getTask', { params: { id: key } })).project_id;
      const body = await taskFields(ctx, project);
      if (ctx.str('title') !== undefined) body.title = ctx.str('title');
      // Appends happen on the master against the stored text (VM-1769): nothing to read, nothing lost to a race.
      const append = await textArg(ctx, ctx.str('append-description'));
      if (append !== undefined) {
        if (body.description !== undefined) {
          throw new UsageError('give -d/--description or --append-description, not both', ctx.command);
        }
        if (!append.trim()) throw new UsageError('--append-description is empty', ctx.command);
        body.append_description = append;
      }
      if (ctx.strs('append-acc').length) {
        if (body.acceptance !== undefined) throw new UsageError('give --acc or --append-acc, not both', ctx.command);
        body.append_acceptance = ctx.strs('append-acc');
      }
      const status = oneOf(ctx, 'status', STATUSES);
      const reason = ctx.str('message')?.trim();
      if (status) {
        if (!reason) throw new UsageError('--status needs a reason: -m "<why>"', ctx.command);
        body.status = status;
      }
      const attempts = intOpt(ctx, 'attempts', 0);
      if (attempts !== undefined) body.attempts = attempts;
      // The profile is replaced as a whole (VM-1910): the given flags edit the stored one.
      const profileEdit = runProfileEdit(ctx, 'model');
      if (profileEdit) {
        const current = await ctx.call('getTask', { params: { id: key } });
        body.run_profile = applyRunProfileEdit(current.run_profile, profileEdit);
      }
      if (Object.keys(body).length === 0) {
        throw new UsageError(
          reason ? '-m needs a change to go with (a field or --status)' : 'nothing to change',
          ctx.command,
        );
      }
      // A note with any edit (task VM-854), recorded in the task history.
      if (reason) body.reason = reason;
      const t = await ctx.call('updateTask', { params: { id: key }, body: body as never });
      const route = body.type !== undefined ? await routeLines(ctx, t) : [];
      const waits = t.test_run_reason ? [`still waits for a test run: ${t.test_run_reason}`] : [];
      ctx.print(t, () => [taskLine(t), ...route, ...waits]);
    },
  },
  {
    path: ['task', 'rm'],
    summary: 'delete a task (removed from other tasks’ dependencies; keys are never reused)',
    args: [{ name: 'key', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteTask', { params: { id: ctx.arg('key') as string } });
      ctx.print(res, () => [`deleted ${ctx.arg('key') as string}`]);
    },
  },
  ...taskActions,
  {
    path: ['task', 'bulk'],
    summary:
      'apply many task ops: JSON {"ops":[…]} or [ … ] from stdin or -f; create ops default to --project; runs: create ops only; exit 1 if an op failed',
    options: {
      project: projectOpt,
      file: { type: 'string', short: 'f', value: '<path|->', description: 'read the ops from a file (default stdin)' },
    },
    async run(ctx) {
      const ops = await bulkOps(ctx);
      const res = await ctx.call('bulkTasks', { body: { ops } as never });
      ctx.print(res, () =>
        res.results.map((r) =>
          r.ok
            ? line(`#${r.index}`, 'ok', r.task ? taskLine(r.task) : undefined)
            : line(`#${r.index}`, 'failed', r.error?.code, r.error ? oneLine(r.error.message, 120) : undefined),
        ),
      );
      return res.results.every((r) => r.ok) ? 0 : 1;
    },
  },

  // ── Agent loop ──────────────────────────────────────────────────────────
  {
    path: ['next'],
    summary: 'the next actionable task with acceptance, handoff and answers (runs: their mode)',
    options: {
      project: projectOpt,
      mode: { type: 'string', value: '<dev|test|merge>', description: 'mode (default: the run’s mode, else dev)' },
      lane: { type: 'string', value: '<lane>', description: 'what a dev run of this open lane would get (key or id)' },
      start: {
        type: 'boolean',
        description: 'runs: take it — the task is chosen and started in one call, so no other run gets it',
      },
    },
    async run(ctx) {
      const mode = oneOf(ctx, 'mode', ['dev', 'test', 'merge'] as const);
      const lane = ctx.str('lane');
      const start = ctx.flag('start');
      if (start && mode) throw new UsageError('--start takes the run’s own mode; drop --mode', ctx.command);
      const next = start
        ? await ctx.call('takeNextTask', { params: { id: ctx.project() }, body: lane ? { lane } : {} })
        : await ctx.call('getNextTask', {
            params: { id: ctx.project() },
            query: { ...(mode ? { mode } : {}), ...(lane ? { lane } : {}) },
          });
      // The task's attached files (task VM-150): named, with the command that saves them into the workspace.
      const files = next.task && !ctx.json ? await taskFileNames(ctx, next.task.id) : [];
      ctx.print(next, () => [
        ...formatTaskNext(next, mode ? { mode } : {}).split('\n'),
        ...(files.length && next.task
          ? [
              '',
              `Attached files (${files.length}): ${files.slice(0, 8).join(', ')}${files.length > 8 ? ', …' : ''}`,
              `\`vibem task files ${next.task.key}\` saves them into attachments/task-${next.task.key}/ — look at them first.`,
            ]
          : []),
      ]);
    },
  },
  textCommand(
    'handoff',
    "write the handoff note of a task (text, - for stdin or @file); a run replaces its own handoff and appends a signed section to another's",
  ),
  {
    path: ['task', 'note'],
    summary:
      'append a signed note to any task of the project: evidence, a finding, a remark (text, - for stdin or @file); ' +
      'never edited or deleted, shown in task show and next',
    args: [
      { name: 'key', required: true },
      { name: 'text', required: true },
    ],
    write: 'unversioned',
    async run(ctx) {
      const text = (await textArg(ctx, ctx.arg('text'))) as string;
      if (!text.trim()) throw new UsageError('empty text', ctx.command);
      const key = ctx.arg('key') as string;
      const note = await ctx.call('addTaskNote', { params: { id: key }, body: { text } });
      ctx.print(note, () => [`note added to ${key.toUpperCase()}  ${note.created_at.slice(0, 16).replace('T', ' ')}`]);
    },
  },
  {
    path: ['task', 'revert'],
    summary:
      'undo your own last write on a task (restores the version before it as a new version); refused when someone ' +
      "else wrote since — their changes are the project controller's to revert",
    args: [{ name: 'key', required: true }],
    options: {
      preview: { type: 'boolean', description: 'only show what it would put back' },
    },
    write: true,
    async run(ctx) {
      const key = ctx.arg('key') as string;
      if (ctx.flag('preview')) {
        const p = await ctx.call('previewTaskRevert', { params: { id: key } });
        ctx.print(p, () => [
          `your last write on ${key.toUpperCase()} (now v${p.version}) would go back to v${p.restores}`,
          ...p.changes.map((c) => `  ${c.field}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`),
          ...(p.kept.length ? [`  stays as it is: ${p.kept.join(', ')}`] : []),
        ]);
        return;
      }
      const h = await ctx.call('revertTask', { params: { id: key } });
      ctx.print(h, () => [`reverted your last write on ${key.toUpperCase()} → now v${h.version}`]);
    },
  },
  {
    path: ['task', 'wait-owner'],
    summary:
      "an acceptance check this run cannot do, split: --run-step for the task's test run, --owner-step for what needs a person (their card comes when the test run did its part; Done → done, Failed → ready)",
    args: [{ name: 'key', required: true }],
    options: {
      'owner-step': {
        type: 'string',
        multiple: true,
        value: '<do :: look for :: minutes>',
        description:
          'a step only a person can do (sound, feel, a button, their login), e.g. "Press the power button :: the LED turns green :: 1" (repeatable; no commands)',
      },
      'run-step': {
        type: 'string',
        multiple: true,
        value: '<step>',
        description: 'a step a test run can do: install, configure, start, read logs (repeatable)',
      },
      place: {
        type: 'string',
        value: '<device, site or place>',
        description: 'where the owner steps happen, named as other checks name it: open checks there are one session',
      },
      'run-cannot': {
        type: 'string',
        value: '<why>',
        description:
          'no run can do the --run-step ones, and why (what you tried): the card says it. Alone on a task whose check waits for your test run',
      },
      message: {
        type: 'string',
        short: 'm',
        value: '<steps>',
        description: "the owner's own check as free text (text, - for stdin or @file); runs split theirs",
      },
      verified: {
        type: 'string',
        value: '<text>',
        description: 'what the run verified already and what it tried (with the error)',
      },
      'verified-in': {
        type: 'string',
        value: '<docker|test_machine|fixtures|none>',
        description: 'required: where you checked it first; none needs --reason',
      },
      evidence: {
        type: 'string',
        value: '<ref>',
        description: 'required unless --verified-in none: an artifact id or run-log reference of that check',
      },
      reason: {
        type: 'string',
        value: '<text>',
        description: 'with --verified-in none: why Docker, a test machine and fixtures could not check it',
      },
      left: {
        type: 'string',
        value: '<text>',
        description: 'what is left for the owner in one line (required with -m)',
      },
    },
    write: true,
    async run(ctx) {
      const steps = (await textArg(ctx, ctx.str('message')))?.trim();
      const ownerSteps = ctx.strs('owner-step').map((v) => {
        const [what, look, minutes, ...more] = v.split(/\s*::\s*/);
        if (!what?.trim() || !look?.trim() || !/^\d+$/.test(minutes?.trim() ?? '') || more.length) {
          throw new UsageError(
            `--owner-step is "<what to do> :: <what to look for> :: <minutes>", got ${JSON.stringify(v)}`,
            ctx.command,
          );
        }
        return { do: what.trim(), look_for: look.trim(), minutes: Number(minutes) };
      });
      const runSteps = ctx.strs('run-step');
      const cannot = ctx.str('run-cannot')?.trim();
      const left = ctx.str('left')?.trim();
      if (!steps && !ownerSteps.length && !runSteps.length && !cannot) {
        throw new UsageError(
          '--owner-step "<do> :: <look for> :: <minutes>" (needs a person) or --run-step "<step>" (a test run does it) is required',
          ctx.command,
        );
      }
      if (steps && !left) throw new UsageError('--left "<what only the owner can check>" is required', ctx.command);
      const where = ctx.str('verified-in');
      const evidence = ctx.str('evidence')?.trim();
      const reason = ctx.str('reason')?.trim();
      if (where !== undefined || !cannot) {
        if (!where || !(OWNER_CHECK_VERIFIED_IN as readonly string[]).includes(where)) {
          throw new UsageError(
            `--verified-in ${OWNER_CHECK_VERIFIED_IN.join('|')} is required: check it in the run first (Docker, a test machine, fixtures)`,
            ctx.command,
          );
        }
        if (where === 'none' && !reason) {
          throw new UsageError(
            '--verified-in none needs --reason "<why nothing in the run could check it>"',
            ctx.command,
          );
        }
        if (where !== 'none' && !evidence) {
          throw new UsageError(
            `--verified-in ${where} needs --evidence "<artifact id or run-log reference>"`,
            ctx.command,
          );
        }
      }
      const place = ctx.str('place')?.trim();
      const verified = await textArg(ctx, ctx.str('verified'));
      const t = await ctx.call('waitOwner', {
        params: { id: ctx.arg('key') as string },
        body: {
          ...(steps ? { steps } : {}),
          ...(ownerSteps.length ? { owner_steps: ownerSteps } : {}),
          ...(runSteps.length ? { run_steps: runSteps } : {}),
          ...(cannot ? { run_cannot: cannot } : {}),
          ...(place ? { place } : {}),
          ...(verified?.trim() ? { verified } : {}),
          ...(where ? { verified_in: where as OwnerCheckVerifiedIn } : {}),
          ...(evidence ? { evidence } : {}),
          ...(reason ? { reason } : {}),
          ...(left ? { left_for_owner: left } : {}),
        },
      });
      ctx.print(t, () => [
        t.owner_check
          ? `the task's test run does the run steps first, then the owner gets the rest` +
            (t.status === 'review' ? '' : `; hand the task over now: vibem task review ${t.key}`) +
            `  ${taskLine(t)}`
          : `waiting for the owner's check (inbox ${t.waiting_on})  ${taskLine(t)}`,
      ]);
    },
  },
  {
    path: ['task', 'pre-gate'],
    summary:
      'the pre-merge gate result on a gate hold task (test runs, owner): passed merges the held branches, failed sends the run’s review tasks back with the failures',
    args: [
      { name: 'key', required: true },
      { name: 'result', required: true },
    ],
    options: {
      failure: {
        type: 'string',
        multiple: true,
        value: '<test[ :: KEY][ :: message]>',
        description: 'a failing test, optionally the task it belongs to and the first error line (repeatable)',
      },
      passed: { type: 'string', value: '<n>', description: 'tests passed' },
      failed: { type: 'string', value: '<n>', description: 'tests failed' },
      message: { type: 'string', short: 'm', value: '<note|-|@file>', description: 'note (the commands run, logs)' },
      and: {
        type: 'string',
        multiple: true,
        value: '<KEY,…>',
        description:
          'more holds checked in the same batch (merged together, the commands once): the same report for each',
      },
    },
    write: 'unversioned',
    async run(ctx) {
      const result = ctx.arg('result');
      if (result !== 'passed' && result !== 'failed') {
        throw new UsageError('result is passed or failed', ctx.command);
      }
      const failures = ctx.strs('failure').map((f) => {
        const [test = '', task, ...rest] = f.split(' :: ').map((x) => x.trim());
        if (!test) throw new UsageError(`--failure "${f}": the test name comes first`, ctx.command);
        const key = task && /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(task) ? task : undefined;
        const message = [...(key || !task ? [] : [task]), ...rest].join(' :: ');
        return { test, ...(key ? { task: key } : {}), ...(message ? { message } : {}) };
      });
      const passed = intOpt(ctx, 'passed', 0);
      const failed = intOpt(ctx, 'failed', 0);
      if ((passed === undefined) !== (failed === undefined)) {
        throw new UsageError('--passed and --failed go together', ctx.command);
      }
      const note = await textArg(ctx, ctx.str('message'));
      const keys = [ctx.arg('key') as string, ...listOpt(ctx, 'and')];
      const batch = keys.length > 1 ? `Checked together with ${keys.join(', ')} (one batch).` : '';
      const text = [note?.trim(), batch].filter(Boolean).join('\n\n');
      const out: TaskPreGateAnswer[] = [];
      // One report per hold, in order; a refused one stops the batch (the earlier ones stay settled).
      for (const key of keys) {
        out.push(
          await ctx.call('reportPreGate', {
            params: { id: key },
            body: {
              result,
              ...(passed !== undefined && failed !== undefined ? { tests: { passed, failed } } : {}),
              ...(failures.length ? { failures } : {}),
              ...(text ? { note: text } : {}),
            },
          }),
        );
      }
      ctx.print(out.length === 1 ? out[0]! : out, () =>
        out.flatMap((r) => [
          `pre-merge gate ${result}: ${taskLine(r.task)}`,
          ...r.merges.map((m) => `  ${m.repo} → ${m.base}: ${m.status}${m.message ? ` (${m.message})` : ''}`),
          ...(r.rejected.length ? [`  sent back: ${r.rejected.join(', ')}`] : []),
        ]),
      );
    },
  },
  {
    path: ['summary'],
    summary: "write this run's summary before it ends (runs; text, - for stdin or @file)",
    args: [{ name: 'text', required: true }],
    options: { run: { type: 'string', value: '<run-id>', description: 'the run (default $VIBEM_RUN_ID)' } },
    write: 'unversioned',
    async run(ctx) {
      const run = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
      if (!run) throw new UsageError('no run: pass --run or run inside a run ($VIBEM_RUN_ID)', ctx.command);
      const text = (await textArg(ctx, ctx.arg('text'))) as string;
      if (!text.trim()) throw new UsageError('empty text', ctx.command);
      const r = await ctx.call('writeRunSummary', { params: { id: run }, body: { text } });
      // A test run that still has review tasks waiting is told to go on (task VM-511).
      ctx.print(r, () => [`summary saved for run ${run}`, ...(r.continue ? ['', r.continue.message] : [])]);
    },
  },
  textCommand(
    'assume',
    'record an assumption on the task, a card for the owner with --risky <kind> (runs; text, - or @file)',
  ),
  {
    path: ['verdict'],
    summary: "a pipeline agent step's result (its run only): pass|fail, with the evidence in one line",
    args: [{ name: 'result', required: true }],
    options: {
      message: {
        type: 'string',
        short: 'm',
        value: '<why>',
        description: 'why: what was checked and found (required)',
      },
      run: { type: 'string', value: '<run-id>', description: 'the run (default $VIBEM_RUN_ID)' },
    },
    write: 'unversioned',
    async run(ctx) {
      const result = ctx.arg('result');
      if (result !== 'pass' && result !== 'fail') throw new UsageError('the verdict is pass or fail', ctx.command);
      const run = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
      if (!run) throw new UsageError('no run: pass --run or run inside a run ($VIBEM_RUN_ID)', ctx.command);
      const message = (await textArg(ctx, ctx.str('message')))?.trim();
      if (!message) throw new UsageError('-m "<why>" is required', ctx.command);
      const r = await ctx.call('writeRunVerdict', { params: { id: run }, body: { result, message } });
      ctx.print(r, () => [`verdict ${result} recorded for run ${run}`]);
    },
  },

  // ── Milestones ──────────────────────────────────────────────────────────
  {
    path: ['milestone', 'ls'],
    summary: 'list milestones with progress (by order, then key)',
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const id = ctx.project();
      await ctx.list((query) => ctx.call('listMilestones', { params: { id }, query: query as never }), milestoneLine);
    },
  },
  {
    path: ['milestone', 'show'],
    summary: 'show a milestone (key like M1 or ULID)',
    args: [{ name: 'milestone', required: true }],
    options: { project: projectOpt },
    async run(ctx) {
      const m = await ctx.call('getMilestone', {
        params: { id: ctx.project(), mid: ctx.arg('milestone') as string },
      });
      ctx.print(m, () => milestoneDetail(m));
    },
  },
  {
    path: ['milestone', 'add'],
    summary: 'create a milestone (key defaults to the next M<n>)',
    args: [{ name: 'title', required: true }],
    options: {
      project: projectOpt,
      key: { type: 'string', value: '<M<n>>', description: 'milestone key' },
      acc: { type: 'string', multiple: true, value: '<text>', description: 'acceptance criterion (repeatable)' },
      order: { type: 'string', value: '<n>', description: 'sort order' },
    },
    async run(ctx) {
      const order = ctx.int('order');
      const m = await ctx.call('createMilestone', {
        params: { id: ctx.project() },
        body: {
          title: ctx.arg('title') as string,
          ...(ctx.str('key') ? { key: ctx.str('key') } : {}),
          ...(ctx.strs('acc').length ? { acceptance: ctx.strs('acc') } : {}),
          ...(order !== undefined ? { order } : {}),
        },
      });
      ctx.print(m, () => [`created ${milestoneLine(m)}`]);
    },
  },
  {
    path: ['milestone', 'set'],
    summary: 'change title, acceptance (replaces) or order',
    args: [{ name: 'milestone', required: true }],
    misuse: ([task, milestone]) =>
      task && milestone && /^[A-Z][A-Z0-9]*-\d+$/.test(task)
        ? `a task joins a milestone with: vibem task set ${task} --milestone ${milestone}`
        : undefined,
    write: true,
    options: {
      project: projectOpt,
      title: { type: 'string', value: '<title>', description: 'new title' },
      acc: { type: 'string', multiple: true, value: '<text>', description: 'acceptance criteria (replace)' },
      order: { type: 'string', value: '<n>', description: 'sort order' },
    },
    async run(ctx) {
      const order = ctx.int('order');
      const body = {
        ...(ctx.str('title') !== undefined ? { title: ctx.str('title') } : {}),
        ...(ctx.strs('acc').length ? { acceptance: ctx.strs('acc') } : {}),
        ...(order !== undefined ? { order } : {}),
      };
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const m = await ctx.call('updateMilestone', {
        params: { id: ctx.project(), mid: ctx.arg('milestone') as string },
        body,
      });
      ctx.print(m, () => [milestoneLine(m)]);
    },
  },
  {
    path: ['milestone', 'rm'],
    summary: 'delete a milestone',
    args: [{ name: 'milestone', required: true }],
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const mid = ctx.arg('milestone') as string;
      const res = await ctx.call('deleteMilestone', { params: { id: ctx.project(), mid } });
      ctx.print(res, () => [`deleted ${mid}`]);
    },
  },
  {
    path: ['milestone', 'check'],
    summary: 'record the acceptance check: --passed or --failed [-m note] (test runs, owner, controllers)',
    args: [{ name: 'milestone', required: true }],
    write: true,
    options: {
      project: projectOpt,
      passed: { type: 'boolean', description: 'the acceptance holds' },
      failed: { type: 'boolean', description: 'the acceptance does not hold (clears a previous check)' },
      message: { type: 'string', short: 'm', value: '<note|-|@file>', description: 'note' },
      // What controllers guess for -m (task VM-807).
      note: { type: 'string', value: '<note>', description: 'same as -m', hidden: true },
    },
    async run(ctx) {
      if (ctx.flag('passed') === ctx.flag('failed')) {
        throw new UsageError('pass exactly one of --passed or --failed', ctx.command);
      }
      if (ctx.str('note') !== undefined && ctx.str('message') !== undefined) {
        throw new UsageError('-m and --note both given: use -m', ctx.command);
      }
      const note = await textArg(ctx, ctx.str('message') ?? ctx.str('note'));
      const m = await ctx.call('checkMilestone', {
        params: { id: ctx.project(), mid: ctx.arg('milestone') as string },
        body: { passed: ctx.flag('passed'), ...(note !== undefined ? { note } : {}) },
      });
      ctx.print(m, () => [milestoneLine(m)]);
    },
  },

  // ── Cross-project requests ──────────────────────────────────────────────
  {
    path: ['request'],
    summary:
      'ask another project for work: vibem request <project> "<title>" (or --to <project> "<title>"); --task waits on it',
    args: [{ name: 'project' }, { name: 'title' }],
    options: {
      to: { type: 'string', value: '<project>', description: 'target project (instead of the first argument)' },
      project: { type: 'string', value: '<slug>', description: 'calling project (default $VIBEM_PROJECT)' },
      description: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'description' },
      acc: { type: 'string', multiple: true, value: '<text>', description: 'acceptance criterion (repeatable)' },
      priority: {
        type: 'string',
        short: 'p',
        value: '<0-3|urgent|high|medium|low>',
        description: 'priority (0 = urgent, 3 = low)',
      },
      task: { type: 'string', value: '<KEY>', description: 'calling task: becomes waiting until the request is done' },
    },
    async run(ctx) {
      const first = ctx.arg('project');
      const second = ctx.arg('title');
      const to = ctx.str('to');
      let target: string | undefined;
      let title: string | undefined;
      if (to !== undefined) {
        if (second !== undefined) throw new UsageError(`unexpected argument ${second}`, ctx.command);
        [target, title] = [to, first];
      } else {
        [target, title] = [first, second];
      }
      if (!target) throw new UsageError('missing <project> (or --to)', ctx.command);
      if (!title) throw new UsageError('missing <title>', ctx.command);
      const description = await textArg(ctx, ctx.str('description'));
      const priority = ctx.priority();
      const res = await ctx.call('createRequest', {
        params: { id: ctx.project() },
        body: {
          to_project: target,
          title,
          ...(description !== undefined ? { description } : {}),
          ...(ctx.strs('acc').length ? { acceptance: ctx.strs('acc') } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(ctx.str('task') ? { ref_task: ctx.str('task') } : {}),
        },
      });
      ctx.print(res, () => [
        `requested ${res.request.key} in ${clean(target)}  ${taskLine(res.request)}`,
        ...(res.waiting ? [`${res.waiting.key} now waits on ${res.request.key}`] : []),
      ]);
    },
  },

  // ── History (SPEC §17.18) ───────────────────────────────────────────────
  {
    path: ['history'],
    summary: 'versions of a task|project|milestone|config (config id: global), newest first',
    args: historyArgs,
    list: true,
    options: { project: historyProjectOpt },
    async run(ctx) {
      const entity = entityArg(ctx);
      const id = await historyId(ctx, entity);
      await ctx.list((query) => ctx.call('listHistory', { query: query as never }), historyLine, { entity, id });
    },
  },
  {
    path: ['history', 'diff'],
    summary: 'changed fields between two versions',
    args: [...historyArgs, { name: 'from', required: true }, { name: 'to', required: true }],
    options: { project: historyProjectOpt },
    async run(ctx) {
      const entity = entityArg(ctx);
      const id = await historyId(ctx, entity);
      const d = await ctx.call('diffHistory', {
        query: { entity, id, from: versionArg(ctx, 'from'), to: versionArg(ctx, 'to') },
      });
      ctx.print(d, () =>
        d.changes.length
          ? d.changes.map((c) => `${clean(c.field)}: ${json(c.from)} → ${json(c.to)}`)
          : [`no changes between v${d.from} and v${d.to}`],
      );
    },
  },
  {
    path: ['history', 'revert'],
    summary: 'restore an entity to an earlier version (as a new version; task status only via legal actions)',
    args: [...historyArgs, { name: 'version', required: true }],
    write: true,
    options: {
      project: historyProjectOpt,
      yes: { type: 'boolean', description: 'confirm dangerous permission grants in restored config (owner only)' },
    },
    async run(ctx) {
      const entity = entityArg(ctx);
      const id = await historyId(ctx, entity);
      const version = versionArg(ctx, 'version');
      const h = await ctx.call('revertHistory', {
        body: { entity, id, version, ...(ctx.flag('yes') ? { confirm_danger: true } : {}) },
      });
      ctx.print(h, () => [`reverted ${entity} ${clean(ctx.arg('id'))} to v${version} → now v${h.version}`]);
    },
  },
  {
    path: ['history', 'actors'],
    summary: 'who changed something since a time (the actors `history undo` takes)',
    options: {
      since: { type: 'string', value: '<iso|10m|2h|1d>', description: 'start of the range (required)' },
      until: { type: 'string', value: '<iso|10m|2h|1d>', description: 'end of the range (default now)' },
    },
    async run(ctx) {
      const since = timeArg(ctx, 'since');
      if (!since) throw new UsageError('missing --since', ctx.command);
      const until = timeArg(ctx, 'until');
      const res = await ctx.call('getHistoryActors', { query: { since, ...(until ? { until } : {}) } });
      ctx.print(res, () =>
        res.items.length
          ? res.items.map((a) => line(a.actor, `${a.changes} change${a.changes === 1 ? '' : 's'}`, a.last_at))
          : ['nobody changed anything in this range'],
      );
    },
  },
  {
    path: ['history', 'undo'],
    summary: "undo an actor's changes since a time (preview unless --apply)",
    options: {
      actor: { type: 'string', value: '<actor>', description: 'owner, controller:<id>, run:<id>, … (required)' },
      since: { type: 'string', value: '<iso|10m|2h|1d>', description: 'start of the range (required)' },
      until: { type: 'string', value: '<iso|10m|2h|1d>', description: 'end of the range (default now)' },
      yes: { type: 'boolean', description: 'confirm dangerous permission grants in restored config (owner only)' },
      apply: { type: 'boolean', description: 'apply the plan (default: preview only)' },
      plan: {
        type: 'string',
        value: '<plan>',
        description:
          'with --apply: undo exactly what the preview that printed this plan showed, nothing recorded after it; ' +
          'without it --apply takes everything in the range now',
      },
    },
    async run(ctx) {
      const actor = ctx.str('actor');
      const since = timeArg(ctx, 'since');
      if (!actor) throw new UsageError('missing --actor', ctx.command);
      if (!since) throw new UsageError('missing --since', ctx.command);
      const until = timeArg(ctx, 'until');
      const plan = ctx.str('plan');
      if (plan !== undefined && !ctx.flag('apply')) throw new UsageError('--plan belongs to --apply', ctx.command);
      if (plan !== undefined && !/^\d+\.[0-9a-f]+$/.test(plan)) {
        throw new UsageError('--plan takes the plan a preview printed', ctx.command);
      }
      const res = await ctx
        .call('undoHistory', {
          body: {
            actor,
            since,
            ...(until ? { until } : {}),
            dry_run: !ctx.flag('apply'),
            ...(ctx.flag('yes') ? { confirm_danger: true } : {}),
            ...(plan !== undefined ? { plan } : {}),
          },
        })
        .catch((err: unknown) => {
          const reason = err instanceof ApiError && (err.details as { reason?: unknown } | undefined)?.reason;
          if (!(err instanceof ApiError) || reason !== 'plan_changed') throw err;
          const text = `${err.message}: preview again (without --plan and --apply) and apply the new plan`;
          throw new ApiError(err.status, err.code, text, err.details);
        });
      // The range as absolute times: a relative one (10m) would be another range when the plan is applied.
      ctx.print({ ...res, since, ...(until ? { until } : {}) }, () => {
        const lines = res.items.map((i) =>
          line(
            i.action,
            i.entity,
            i.entity_id,
            i.label ? oneLine(i.label, 60) : undefined,
            pre('to v', i.to_version),
            i.reason ? oneLine(i.reason, 80) : undefined,
            i.applied ? 'applied' : undefined,
          ),
        );
        if (lines.length === 0) lines.push(`nothing to undo for ${clean(actor)}`);
        else if (res.dry_run) {
          const who = /^[\w:.@-]+$/.test(actor) ? actor : `'${clean(actor).replaceAll("'", `'\\''`)}'`;
          const range = `--since ${since}${until ? ` --until ${until}` : ''}`;
          const yes = ctx.flag('yes') ? ' --yes' : '';
          lines.push(
            line(`plan ${res.plan}`, `since ${since}`, until && `until ${until}`),
            '(preview; to undo exactly this, run:)',
            `vibem history undo --actor ${who} ${range} --plan ${res.plan} --apply${yes}`,
          );
        }
        return lines;
      });
    },
  },
  // Pause points (task VM-95): opt-in — the project pauses after given tasks or a milestone and asks to resume.
  {
    path: ['pause-point', 'add'],
    summary:
      'pause the project after tasks (--after-task K,… [--on review]), a milestone (--after-milestone M5) or the ' +
      'work in flight (--after-cycle [--fixups include]); --focus gives out only those tasks (+ --allow) until then',
    options: {
      project: projectOpt,
      'after-task': { type: 'string', multiple: true, value: '<KEY,…>', description: 'pause after these tasks' },
      on: { type: 'string', value: '<review|done>', description: 'when the tasks reach review or done (default done)' },
      'after-milestone': { type: 'string', value: '<M5>', description: 'pause after this milestone is done' },
      focus: { type: 'boolean', description: 'until then, give out only the trigger tasks (and --allow)' },
      allow: { type: 'string', multiple: true, value: '<KEY,…>', description: 'more tasks allowed while focused' },
      recurring: { type: 'boolean', description: 'keep the point after it fires' },
      'after-cycle': {
        type: 'boolean',
        description: 'pause after the cycle: no new tasks; the work in flight is merged and tested first',
      },
      fixups: {
        type: 'string',
        value: '<leave|include>',
        description: 'with --after-cycle: fix-ups test runs send back stay ready (leave, default) or count (include)',
      },
    },
    async run(ctx) {
      const tasks = ctx.strs('after-task').length ? listOpt(ctx, 'after-task') : undefined;
      const milestone = ctx.str('after-milestone');
      const cycle = ctx.flag('after-cycle');
      if ([tasks, milestone, cycle || undefined].filter((x) => x !== undefined).length !== 1) {
        throw new UsageError('give --after-task <KEY,…>, --after-milestone <M> or --after-cycle', ctx.command);
      }
      if (cycle) {
        const pt = await ctx.call('createPausePoint', {
          params: { id: ctx.project() },
          body: { after_cycle: true, ...fixupsOpt(ctx) },
        });
        ctx.print(pt, () => drainLines(pt));
        return;
      }
      if (ctx.str('fixups') !== undefined) throw new UsageError('--fixups belongs to --after-cycle', ctx.command);
      const on = ctx.str('on');
      if (on !== undefined && on !== 'review' && on !== 'done') throw new UsageError('--on review|done', ctx.command);
      const p = await ctx.call('createPausePoint', {
        params: { id: ctx.project() },
        body: {
          ...(tasks ? { after_tasks: tasks } : { after_milestone: milestone! }),
          ...(on ? { on } : {}),
          ...(ctx.flag('focus') ? { focus: true } : {}),
          ...(ctx.strs('allow').length ? { allow: listOpt(ctx, 'allow') } : {}),
          ...(ctx.flag('recurring') ? { recurring: true } : {}),
        },
      });
      ctx.print(p, () => [`added ${pausePointLine(p)}`]);
    },
  },
  {
    path: ['pause-point', 'ls'],
    summary: "the project's pause points, pending first",
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const id = ctx.project();
      await ctx.list((query) => ctx.call('listPausePoints', { params: { id }, query: query as never }), pausePointLine);
    },
  },
  {
    path: ['pause-point', 'rm'],
    summary: 'remove a pause point',
    args: [{ name: 'id', required: true }],
    options: { project: projectOpt },
    async run(ctx) {
      const pid = ctx.arg('id') as string;
      const r = await ctx.call('deletePausePoint', { params: { id: ctx.project(), pid } });
      ctx.print(r, () => [`removed pause point ${pid}`]);
    },
  },
];

const pausePointLine = (p: PausePoint) =>
  line(
    p.id,
    p.recurring || p.fired_at === null ? 'pending' : `fired ${p.fired_at}`,
    p.label,
    p.focus && 'focus',
    p.allow.length > 0 && `+${p.allow.length} allowed`,
    p.recurring && 'recurring',
    !!p.waiting?.length && `draining, waits for: ${p.waiting.join('; ')}`,
  );
