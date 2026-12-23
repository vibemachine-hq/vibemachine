/**
 * Automations UI model (task 357): conditions as editable text, one-line summaries of actions and results, templates.
 */
import type { Automation, AutomationAction, AutomationExecution, AutomationWhen } from '@vibem/shared';

export type ActionKind = AutomationAction['kind'];

export const ACTION_LABELS: Record<ActionKind, string> = {
  create_task: 'Create a task',
  inbox: 'Ask in the inbox',
  start_run: 'Start a run',
  webhook: 'Call a webhook',
};

type Scalar = string | number | boolean | null;
type Conditions = NonNullable<AutomationWhen['if']>;

function scalar(text: string): Scalar {
  const t = text.trim();
  if (t === 'null') return null;
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t.replace(/^"(.*)"$/, '$1');
}

function show(v: Scalar): string {
  return v === null ? 'null' : String(v);
}

/** `path = value` or `path = a, b` per line → the `if` record; errors name the line. */
export function parseConditions(text: string): { value: Conditions | undefined; error: string | null } {
  const out: Conditions = {};
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const [i, line] of lines.entries()) {
    const m = /^([A-Za-z0-9_.]+)\s*=\s*(.*)$/.exec(line);
    if (!m) return { value: undefined, error: `Line ${i + 1}: write path = value (e.g. data.run.mode = dev)` };
    const path = m[1]!;
    if (!/^(type|actor|project_id|run_id|task_id|node_id|data(\.[A-Za-z0-9_]+)*)$/.test(path)) {
      return { value: undefined, error: `Line ${i + 1}: ${path} is not an event path (type, actor, data.…)` };
    }
    const raw = m[2]!.split(',').map((v) => v.trim());
    if (raw.some((v) => v === '')) {
      return { value: undefined, error: `Line ${i + 1}: ${path} needs a value (e.g. ${path} = dev)` };
    }
    const values = raw.map(scalar);
    out[path] = values.length > 1 ? values : values[0]!;
  }
  return { value: lines.length ? out : undefined, error: null };
}

export function formatConditions(cond: Conditions | undefined): string {
  return Object.entries(cond ?? {})
    .map(([k, v]) => `${k} = ${Array.isArray(v) ? v.map(show).join(', ') : show(v)}`)
    .join('\n');
}

const orList = (v: Scalar | Scalar[]) =>
  (Array.isArray(v) ? v : [v]).map((x) => (x === null ? 'none' : show(x))).join(' or ');

/** How a run ended, after "a dev run …". */
const RUN_END: Record<string, string> = { lost: 'was lost', stopped: 'was stopped' };
/** Events in words; the others show their type's words ("on repo pushed"). */
const EVENT_WORDS: Record<string, string> = {
  run: 'on any run event',
  task: 'on any task event',
  'task.created': 'when a task is created',
  'task.updated': 'when a task changes',
  'inbox.created': 'when an inbox item arrives',
  'inbox.answered': 'when an inbox item is answered',
};
const RUN_EVENTS: Record<string, string> = {
  'run.ended': 'ended',
  'run.started': 'started',
  'run.queued': 'was queued',
};

/**
 * When a rule fires, in words (VM-2761): "after a dev run succeeded", "when a task becomes done · if task type is bug".
 * Conditions the sentence does not cover follow as "if …", so nothing of the rule is left out.
 */
export function whenInWords(when: AutomationWhen): string {
  const cond = { ...when.if };
  const take = (path: string) => {
    const v = cond[path];
    // A missing value (null) does not fit the sentence: it stays a condition.
    if (v === undefined || v === null || (Array.isArray(v) && v.includes(null))) return null;
    delete cond[path];
    return v;
  };
  const only = when.events.length === 1 ? when.events[0]! : null;
  let text: string;
  if (only && RUN_EVENTS[only]) {
    const mode = take('data.run.mode');
    const status = only === 'run.ended' ? take('data.run.status') : null;
    const how =
      status === null
        ? RUN_EVENTS[only]
        : (Array.isArray(status) ? status : [status]).map((s) => RUN_END[String(s)] ?? String(s)).join(' or ');
    text = `after a ${mode === null ? '' : `${orList(mode)} `}run ${how}`;
  } else if (only === 'task.updated' && cond['data.task.status'] !== undefined) {
    const status = take('data.task.status');
    text = status === null ? EVENT_WORDS[only]! : `when a task becomes ${orList(status).replace(/_/g, ' ')}`;
  } else {
    text = when.events
      .map((e) =>
        RUN_EVENTS[e] ? `after a run ${RUN_EVENTS[e]}` : (EVENT_WORDS[e] ?? `on ${e.replace(/[._]/g, ' ')}`),
      )
      .join(' or ');
  }
  const rest = Object.entries(cond).map(
    ([k, v]) => `${k.replace(/^data\./, '').replace(/[._]/g, ' ')} is ${orList(v)}`,
  );
  return rest.length ? `${text} · if ${rest.join(' and ')}` : text;
}

/** "start a test run", "create task “Fix {{data.run.id}}”", "webhook https://…". */
export function actionSummary(a: AutomationAction): string {
  switch (a.kind) {
    case 'create_task':
      return `create task “${a.title}”`;
    case 'inbox':
      return `ask in the inbox “${a.title}”${a.urgency && a.urgency !== 'normal' ? ` (${a.urgency})` : ''}`;
    case 'start_run':
      return a.mode ? `start a ${a.mode} run` : 'start a run (scheduler picks the mode)';
    case 'webhook':
      return `webhook ${a.url}${a.secret ? ' (signed)' : ''}`;
  }
}

/** What an execution produced, as a short text, and the page it links to. */
export function executionResult(e: Pick<AutomationExecution, 'status' | 'result' | 'error' | 'project_id'>): {
  text: string;
  link: { to: string; label: string } | null;
} {
  const r = (e.result ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : null);
  if (e.status === 'failed') return { text: e.error ?? 'failed', link: str('job_id') ? jobLink(str('job_id')!) : null };
  if (e.status === 'skipped') {
    const why = str('reason') === 'max_per_hour' ? `over ${String(r.limit)} per hour` : str('reason');
    // The status pill already says 'skipped' (task 436).
    return { text: why ?? '', link: null };
  }
  if (str('job_id')) return { text: e.status === 'running' ? 'running' : 'done', link: jobLink(str('job_id')!) };
  if (str('run_id')) {
    const to = e.project_id ? `/projects/${e.project_id}/runs/${str('run_id')!}` : null;
    return { text: 'run started', link: to ? { to, label: 'Run' } : null };
  }
  if (str('item_id')) return { text: 'inbox item', link: { to: `/inbox?item=${str('item_id')!}`, label: 'Item' } };
  if (str('task_id')) return { text: 'task created', link: null };
  if (typeof r.http_status === 'number') return { text: `HTTP ${r.http_status}`, link: null };
  return { text: e.status, link: null };
}

function jobLink(id: string) {
  return { to: `/activity/jobs?job=${id}`, label: 'Job log' };
}

export interface RuleTemplate {
  key: string;
  label: string;
  rule: Pick<Automation, 'name' | 'when' | 'then'>;
}

export const TEMPLATES: readonly RuleTemplate[] = [
  {
    key: 'failed-run',
    label: 'Ask me when a run fails',
    rule: {
      name: 'Tell me about failed runs',
      when: { events: ['run.ended'], if: { 'data.run.status': 'failed' } },
      then: { kind: 'inbox', title: 'Run {{run_id}} failed', context: '{{data.reason}}', urgency: 'normal' },
    },
  },
  {
    key: 'webhook-done',
    label: 'Webhook when a task is done',
    rule: {
      name: 'Task done → webhook',
      when: { events: ['task.updated'], if: { 'data.task.status': 'done' } },
      then: { kind: 'webhook', url: 'https://example.com/hooks/vibemachine' },
    },
  },
];
