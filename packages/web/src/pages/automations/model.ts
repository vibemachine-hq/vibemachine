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
  script: 'Run a script',
  deploy: 'Deploy',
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

/** "deploy dev", "create task “Fix {{data.run.id}}”", "webhook https://…". */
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
    case 'script':
      return `script: ${a.command}`;
    case 'deploy':
      return `deploy ${a.environment}`;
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
  if (str('deployment_id')) return { text: `deployment ${str('status') ?? ''}`.trim(), link: null };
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
    key: 'redeploy-dev',
    label: 'Redeploy dev after a successful dev run',
    rule: {
      name: 'Redeploy dev after a successful dev run',
      when: { events: ['run.ended'], if: { 'data.run.mode': 'dev', 'data.run.status': 'succeeded' } },
      then: { kind: 'deploy', environment: 'dev' },
    },
  },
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
