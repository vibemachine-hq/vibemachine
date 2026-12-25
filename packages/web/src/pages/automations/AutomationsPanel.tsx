/**
 * Automations (SPEC §17.11, task 357; backend task 159): the rules of a project (Project › Automations) or the global
 * ones (Settings › Automations) as `RuleCard`s — name, enabled switch, WHEN events, IF conditions, THEN action, the
 * last execution — with "From template" / "+ Rule", an editor dialog for every action kind, and the execution log.
 */
import { useMutation, useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type {
  Automation,
  AutomationAction,
  AutomationActionInput,
  AutomationExecution,
  Project,
  Secret,
  SecretInput,
} from '@vibem/shared';
import { TEXT_LIMITS } from '@vibem/shared';
import { WORK_MODES } from '@vibem/shared';
import { Activity, Plus, X, Zap } from 'lucide-react';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { openClean } from '../../lib/openClean.js';
import { ago, fullTime, plural, sameDay } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, faultProps, LoadError, Note, StatusPill } from '../../ui/kit.js';
import { FormMessage } from '../../ui/FormMessage.js';
import { useFormProblems, type FormProblem } from '../../ui/formProblems.js';
import { ROW, RowLink, rowProps } from '../../ui/rowlink.js';
import { SecretField, useSecrets } from '../../ui/SecretField.js';
import { SECRETS_KEY } from '../settings/VaultSettings.js';
import { AREA, Button, Dialog, INPUT, Toggle } from '../controls.js';
import { inTrash } from '../ProjectTrash.js';
import { AutomationRow, AutomationRows, AutomationSection } from './AutomationRow.js';
import {
  ACTION_LABELS,
  actionSummary,
  executionResult,
  formatConditions,
  parseConditions,
  TEMPLATES,
  whenInWords,
  type ActionKind,
  type RuleTemplate,
} from './model.js';
import {
  freeFields,
  newRow,
  rowProblem,
  WHEN_EVENTS,
  whenEvent,
  whenFormOf,
  whenOfForm,
  withEvent,
  type WhenForm,
} from './whenForm.js';

export const AUTOMATIONS_KEY = ['automations'] as const;
export const execKey = (id: string) => ['automations', id, 'executions'] as const;

type Draft = Pick<Automation, 'name' | 'when' | 'then'> & Partial<Pick<Automation, 'enabled' | 'max_per_hour'>>;

/** Executions counted per rule; one more is read, which tells whether there are more (VM-2621). */
const EXECUTIONS_READ = 20;

/** The rules of a project (or the global ones) and the newest executions of each. */
export function useRules(project: Project | null) {
  const all = useQuery({
    queryKey: AUTOMATIONS_KEY,
    queryFn: async () => (await api.ops.listAutomations({ query: { limit: 200 } })).items as Automation[],
  });
  const rules = (all.data ?? []).filter((a) => a.project_id === (project?.id ?? null));
  const executions = useQueries({
    queries: rules.map((r) => ({
      queryKey: execKey(r.id),
      queryFn: async () =>
        (
          await api.ops.listAutomationExecutions({
            params: { id: r.id },
            query: { limit: EXECUTIONS_READ + 1 } as never,
          })
        ).items as AutomationExecution[],
    })),
  });
  return { all, rules, executions };
}

/** Executions of the viewer's today over the rules, each newest first: "7", or "20+" when a rule has more than were read. */
export function executionsToday(perRule: readonly (readonly { started_at: string }[])[], now: string): string {
  const today = perRule.map((list) => list.filter((e) => sameDay(e.started_at, now)).length);
  const count = today.reduce((sum, n) => sum + Math.min(n, EXECUTIONS_READ), 0);
  return `${count}${today.some((n) => n > EXECUTIONS_READ) ? '+' : ''}`;
}

/** The Automation tab's last line (VM-1445): how many rule executions today, all of them in Activity. */
export function ExecutionLogLine({ project }: { project: Project | null }) {
  const { all, rules, executions } = useRules(project);
  const known = all.data !== undefined && executions.every((x) => x.data !== undefined);
  const failed = (all.isError && !all.data) || executions.some((x) => x.isError && !x.data);
  const count = executionsToday(
    rules.map((_, i) => executions[i]?.data ?? []),
    new Date().toISOString(),
  );
  return (
    <p className="flex flex-wrap items-center gap-2 text-[12px] text-tx2" aria-label="Execution log">
      <Activity size={13} className="text-tx3" aria-hidden="true" />
      <span>{`Execution log: ${known ? `${count} today` : failed ? 'not loaded' : '…'}`}</span>
      <Link to="/activity" className="text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center">
        all in Activity →
      </Link>
    </p>
  );
}

export function AutomationsPanel({
  project,
  log = true,
}: {
  project: Project | null;
  /** The execution log under the rules (Settings › Automations); the Automation tab has one line instead (VM-1445). */
  log?: boolean;
}) {
  const { all, rules, executions } = useRules(project);
  const [editing, setEditing] = useState<{ rule: Automation | null; draft: Draft } | null>(null);
  const [templates, setTemplates] = useState(false);
  const entries = rules
    .flatMap((r, i) => (executions[i]?.data ?? []).map((e) => ({ e, rule: r })))
    .sort((a, b) => b.e.started_at.localeCompare(a.e.started_at))
    .slice(0, 30);
  const blank: Draft = { name: '', when: { events: ['run.ended'] }, then: { kind: 'create_task', title: '' } };
  const none = all.data !== undefined && rules.length === 0;
  // The add actions share the secondary style (VM-426, DESIGN §4 Button: one primary per view).
  // The trash is read-only (VM-3034): nothing to add, switch or change until the project is restored.
  const trashed = project !== null && inTrash(project);
  const add = trashed ? null : (
    <>
      <Button onClick={() => setTemplates(true)}>From template</Button>
      <Button onClick={() => setEditing({ rule: null, draft: blank })} label="Add rule">
        <Plus size={14} aria-hidden="true" />
        <span>Rule</span>
      </Button>
    </>
  );
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <AutomationSection
        id="Automations"
        title="Rules"
        count={`${rules.length ? `${rules.length} · ` : ''}${project ? 'this project' : 'every project'}`}
        actions={none ? undefined : add}
        empty={
          none ? (
            <>
              <span>
                No rules yet. A rule reacts to events: when a dev run succeeds, start a test run; when a run fails, ask
                me.
              </span>
              {add}
            </>
          ) : undefined
        }
      >
        {all.error && !all.data ? (
          <LoadError what="the rules" error={all.error} retrying={all.isFetching} onRetry={() => void all.refetch()} />
        ) : all.isPending ? (
          <Note>Loading…</Note>
        ) : (
          <AutomationRows label="Rule list">
            {rules.map((r, i) => (
              <RuleRow
                key={r.id}
                rule={r}
                trashed={trashed}
                last={executions[i]?.data?.[0]}
                ran={executions[i]?.data ? 'known' : executions[i]?.isError ? 'failed' : 'loading'}
                onEdit={() => setEditing({ rule: r, draft: r })}
              />
            ))}
          </AutomationRows>
        )}
      </AutomationSection>
      {log ? <ExecutionLog entries={entries} known={all.data !== undefined} executions={executions} /> : null}
      {templates ? (
        <TemplatePicker
          onClose={() => setTemplates(false)}
          onPick={(t) => {
            setTemplates(false);
            setEditing({ rule: null, draft: t.rule });
          }}
        />
      ) : null}
      {editing ? (
        <RuleDialog project={project} rule={editing.rule} draft={editing.draft} onClose={() => setEditing(null)} />
      ) : null}
    </div>
  );
}

function RuleRow({
  rule,
  trashed,
  last,
  ran,
  onEdit,
}: {
  rule: Automation;
  /** Its project is in the trash. */
  trashed: boolean;
  last: AutomationExecution | undefined;
  /** Whether its executions are read: else no last one does not mean it never ran (VM-2628). */
  ran: 'known' | 'loading' | 'failed';
  onEdit: () => void;
}) {
  const qc = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const [deleteSecrets, setDeleteSecrets] = useState(true);
  // The webhook secret auto-created for this rule that nothing else uses (inline secrets, task VM-82).
  const secrets = useSecrets(removing);
  const owned = ruleSecrets(rule.id, secrets.data);
  const toggle = useMutation({
    mutationFn: () =>
      api.ops.patchAutomation(
        { params: { id: rule.id }, body: { enabled: !rule.enabled } },
        { ifVersion: rule.version },
      ),
    // Awaited: the next press needs the new version.
    onSuccess: () => qc.invalidateQueries({ queryKey: AUTOMATIONS_KEY }),
  });
  const remove = useMutation({
    mutationFn: () =>
      api.ops.deleteAutomation({
        params: { id: rule.id },
        ...(owned.length && deleteSecrets ? { query: { delete_secret: true } } : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: SECRETS_KEY });
      // Drop the deleted rule's executions first: invalidating the prefix would refetch them → 404 (task 436).
      qc.removeQueries({ queryKey: execKey(rule.id) });
      void qc.invalidateQueries({
        queryKey: AUTOMATIONS_KEY,
        predicate: (q) => !(q.queryKey[1] === rule.id),
      });
    },
  });
  const cond = formatConditions(rule.when.if);
  const trigger = [rule.when.events.join(', '), ...(cond ? cond.split('\n') : [])].join(' · ');
  return (
    <AutomationRow
      label={`Rule ${rule.name}`}
      off={!rule.enabled}
      narrow={rule.project_id === null}
      icon={<Zap size={14} aria-hidden="true" />}
      name={<span title={rule.name}>{rule.name}</span>}
      summary={actionSummary(rule.then)}
      trigger={<span title={`${trigger} (at most ${rule.max_per_hour} per hour)`}>{whenInWords(rule.when)}</span>}
      last={
        last ? (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <StatusPill status={last.status} />
            <span className="whitespace-nowrap" title={fullTime(last.started_at)}>
              {ago(last.started_at)}
            </span>
          </span>
        ) : ran === 'known' ? (
          'not triggered'
        ) : ran === 'failed' ? (
          'unknown'
        ) : (
          '…'
        )
      }
      actions={
        <Toggle
          on={rule.enabled}
          disabled={trashed}
          saving={toggle.isPending}
          onChange={() => toggle.mutate()}
          label={`${rule.name} enabled`}
        />
      }
      menuLabel={`${rule.name}: edit, delete`}
      menu={
        trashed
          ? []
          : [
              { label: 'Edit…', aria: `Edit ${rule.name}`, onSelect: onEdit },
              {
                label: 'Delete…',
                aria: `Delete ${rule.name}`,
                danger: true,
                onSelect: () => {
                  openClean(remove);
                  setRemoving(true);
                },
              },
            ]
      }
      extra={
        last?.error || toggle.error ? (
          <span className="text-red">{toggle.error ? errorMessage(toggle.error) : last?.error}</span>
        ) : null
      }
    >
      {removing ? (
        <Dialog
          title={`Delete “${rule.name}”?`}
          onClose={() => setRemoving(false)}
          actions={
            <>
              <Button onClick={() => setRemoving(false)}>Keep</Button>
              <Button kind="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                Delete
              </Button>
            </>
          }
        >
          The rule and its execution log are deleted. Turn it off instead to keep the log.
          {owned.length ? (
            <label className="mt-3 flex items-start gap-2 text-[13px]">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={deleteSecrets}
                onChange={(e) => setDeleteSecrets(e.target.checked)}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                Also delete its signing secret <span className="font-mono">{owned.join(', ')}</span> from the vault
                (created from a pasted value; nothing else uses it)
              </span>
            </label>
          ) : null}
          {remove.error ? <ErrorLine className="mt-2">{errorMessage(remove.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </AutomationRow>
  );
}

function ExecutionLog({
  entries,
  known,
  executions,
}: {
  entries: { e: AutomationExecution; rule: Automation }[];
  /** The rules loaded: without them nothing tells whether they ran (VM-2087). */
  known: boolean;
  /** Each rule's executions (VM-2628: a list that is not read is not an empty one). */
  executions: readonly Pick<UseQueryResult<unknown>, 'data' | 'error' | 'isFetching' | 'refetch'>[];
}) {
  const unread = executions.filter((x) => x.data === undefined);
  const failed = unread.filter((x) => x.error);
  return (
    <Card className="min-w-0">
      <CardHeader
        title="Execution log"
        right={
          <Link to="/activity" className="text-[12px] text-blue hover:underline">
            all in Activity →
          </Link>
        }
      />
      {failed.length ? (
        <LoadError
          what={
            failed.length === executions.length
              ? 'the executions'
              : `the executions of ${plural(failed.length, 'rule')}`
          }
          error={failed[0]!.error}
          retrying={failed.some((x) => x.isFetching)}
          onRetry={() => failed.forEach((x) => void x.refetch())}
        />
      ) : null}
      {entries.length === 0 && failed.length ? null : !known || (entries.length === 0 && unread.length) ? (
        <p className="px-4 py-4 text-[13px] text-tx3">–</p>
      ) : entries.length === 0 ? (
        <p className="px-4 py-4 text-[13px] text-tx3">No executions yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-bd">
          {entries.map(({ e, rule }) => {
            const res = executionResult(e);
            return (
              <li
                key={e.id}
                {...(res.link ? rowProps() : {})}
                className={`${res.link ? ROW : ''} grid grid-cols-[90px_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.6fr)] items-center gap-3 px-4 py-2 text-[13px] max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-1`}
              >
                <span className="text-[12px] text-tx3" title={fullTime(e.started_at)}>
                  {ago(e.started_at)}
                </span>
                <span className="truncate font-[550] max-md:col-start-1 max-md:row-start-2" title={rule.name}>
                  {rule.name}
                </span>
                <span className="truncate font-mono text-[12px] text-tx2 max-md:hidden" title={e.event_type}>
                  {e.event_type}
                </span>
                <span className="flex min-w-0 items-start gap-2 max-md:col-span-2">
                  <span className="shrink-0">
                    <StatusPill status={e.status} />
                  </span>
                  {/* The whole reason, wrapped (VM-417): "… answered 502" is the point of a failure line. */}
                  <span
                    className={`min-w-0 text-[12px] leading-5 [overflow-wrap:anywhere] ${e.status === 'failed' ? 'text-red' : 'text-tx2'}`}
                    title={res.text}
                  >
                    {res.text}
                  </span>
                  {res.link ? (
                    <RowLink className="ml-auto shrink-0 text-[12px] text-blue hover:underline" to={res.link.to}>
                      {res.link.label}
                    </RowLink>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function TemplatePicker({ onClose, onPick }: { onClose: () => void; onPick: (t: RuleTemplate) => void }) {
  return (
    <Dialog title="Start from a template" onClose={onClose} actions={<Button onClick={onClose}>Cancel</Button>}>
      <ul className="flex flex-col gap-2">
        {TEMPLATES.map((t) => (
          <li key={t.key}>
            <button
              type="button"
              onClick={() => onPick(t)}
              className="flex w-full flex-col rounded-md border border-bd px-3 py-2 text-start hover:bg-s2"
            >
              <span className="text-[13px] font-semibold text-tx">{t.label}</span>
              <span className="text-[12px] text-tx3">{`${t.rule.when.events.join(', ')} → ${actionSummary(t.rule.then)}`}</span>
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

/** Secrets auto-created for rule `id` (its pasted webhook secret) that nothing else uses: offered on delete. */
export function ruleSecrets(id: string, secrets: readonly Secret[] | undefined): string[] {
  return (secrets ?? [])
    .filter(
      (s) =>
        s.created_for === `automation:${id}` && (s.used_by ?? []).every((u) => u.kind === 'automation' && u.id === id),
    )
    .map((s) => s.name);
}

/** The action to send: a webhook gets the pasted (`{value}`) or picked (`{secret}`) secret instead of its stored one. */
export function withSecretInput(action: AutomationAction, input: SecretInput | null): AutomationActionInput {
  if (action.kind !== 'webhook' || input === null) return action;
  return { ...action, secret: input };
}

/** Field values of every action kind, so switching kinds keeps what was typed. */
interface ActionFields {
  title: string;
  body: string;
  priority: string;
  urgency: string;
  mode: string;
  url: string;
  secret: string;
  timeout: string;
}

function fieldsOf(a: AutomationAction): ActionFields {
  const f: ActionFields = {
    title: '',
    body: '',
    priority: '',
    urgency: 'normal',
    mode: '',
    url: '',
    secret: '',
    timeout: '',
  };
  switch (a.kind) {
    case 'create_task':
      return { ...f, title: a.title, body: a.description ?? '', priority: a.priority?.toString() ?? '' };
    case 'inbox':
      return { ...f, title: a.title, body: a.context ?? '', urgency: a.urgency ?? 'normal' };
    case 'start_run':
      return { ...f, mode: a.mode ?? '' };
    case 'webhook':
      return { ...f, url: a.url, secret: a.secret ?? '', timeout: a.timeout_seconds?.toString() ?? '' };
  }
}

/** The action from the form, or what is missing. */
export function actionOf(
  kind: ActionKind,
  f: ActionFields,
): { action: AutomationAction | null; problem: string | null } {
  const num = (s: string) => (s.trim() ? Number(s) : undefined);
  switch (kind) {
    case 'create_task':
      if (!f.title.trim()) return { action: null, problem: 'The task needs a title.' };
      return {
        action: {
          kind,
          title: f.title.trim(),
          ...(f.body.trim() ? { description: f.body.trim() } : {}),
          ...(f.priority ? { priority: Number(f.priority) } : {}),
        },
        problem: null,
      };
    case 'inbox':
      if (!f.title.trim()) return { action: null, problem: 'The inbox item needs a title.' };
      return {
        action: {
          kind,
          title: f.title.trim(),
          ...(f.body.trim() ? { context: f.body.trim() } : {}),
          urgency: f.urgency as 'low' | 'normal' | 'urgent',
        },
        problem: null,
      };
    case 'start_run':
      return { action: { kind, ...(f.mode ? { mode: f.mode as 'dev' | 'test' | 'merge' } : {}) }, problem: null };
    case 'webhook':
      if (!/^https?:\/\/\S+$/.test(f.url.trim()))
        return { action: null, problem: 'The webhook URL must start with http(s)://.' };
      if (/^https?:\/\/[^/]*@/.test(f.url.trim())) {
        return { action: null, problem: 'No user:password in the URL — sign the body with a vault secret instead.' };
      }
      return {
        action: {
          kind,
          url: f.url.trim(),
          ...(f.secret.trim() ? { secret: f.secret.trim() } : {}),
          ...(num(f.timeout) ? { timeout_seconds: num(f.timeout)! } : {}),
        },
        problem: null,
      };
  }
}

function RuleDialog({
  project,
  rule,
  draft,
  onClose,
}: {
  project: Project | null;
  rule: Automation | null;
  draft: Draft;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(draft.name);
  // The selects (VM-2768), or null while the events and conditions are written as text.
  const [form, setForm] = useState<WhenForm | null>(() => whenFormOf(draft.when));
  const [events, setEvents] = useState(draft.when.events.join(', '));
  const stored = formatConditions(draft.when.if);
  const [conditions, setConditions] = useState(stored);
  const [kind, setKind] = useState<ActionKind>(draft.then.kind);
  const [fields, setFields] = useState<ActionFields>(fieldsOf(draft.then));
  const [perHour, setPerHour] = useState(String(draft.max_per_hour ?? 20));
  // A pasted or picked webhook signing secret (inline secrets, task VM-82); the stored name stays in `fields.secret`,
  // so switching the source back keeps it (VM-2563).
  const [newSecret, setNewSecret] = useState<SecretInput | null>(null);
  const set = (k: keyof ActionFields) => (v: string) => setFields((f) => ({ ...f, [k]: v }));
  const eventList = events
    .split(/[\s,]+/)
    .map((e) => e.trim())
    .filter(Boolean);
  // Conditions nobody edited go back as they are stored (VM-2616).
  const cond = conditions === stored ? { value: draft.when.if, error: null } : parseConditions(conditions);
  const act = actionOf(kind, fields);
  const perHourN = Number(perHour);
  const perHourProblem =
    !perHour || !Number.isInteger(perHourN) || perHourN < 1 || perHourN > 1000
      ? 'At most per hour: a whole number from 1 to 1000.'
      : null;
  const badEvent = eventList.find((e) => !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(e));
  const eventProblem =
    eventList.length === 0
      ? 'Name at least one event (run.ended, task.updated, …).'
      : badEvent
        ? `“${badEvent}” is not an event type.`
        : null;
  const row = form ? rowProblem(form) : null;
  const problems: FormProblem[] = [
    { field: 'name', text: name.trim() ? null : 'Give the rule a name.' },
    { field: 'events', text: form ? null : eventProblem },
    { field: 'conditions', text: form ? row : cond.error },
    { field: kind === 'webhook' ? 'url' : 'title', text: act.problem },
    { field: 'max_per_hour', text: perHourProblem },
  ].filter((p): p is FormProblem => p.text !== null);
  const { shown, form: fieldsProps, attempt } = useFormProblems(problems);
  const [moreOpen, setMoreOpen] = useState(false);
  const submit = () => {
    // Its problem is not left behind the closed fold.
    if (problems[0]?.field === 'max_per_hour') setMoreOpen(true);
    attempt(() => save.mutate());
  };
  const pickEvent = (type: string) => {
    if (type === WRITE) {
      if (form) {
        const when = whenOfForm(form);
        setEvents(when.events.join(', '));
        setConditions(formatConditions(when.if));
      }
      setForm(null);
      return;
    }
    const rows = form ? form.rows : Object.entries(cond.value ?? {}).map(([path, value]) => ({ path, value }));
    setForm(withEvent(rows, type));
  };
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name: name.trim(),
        when: form ? whenOfForm(form) : { events: eventList, ...(cond.value ? { if: cond.value } : {}) },
        then: withSecretInput(act.action!, newSecret),
        max_per_hour: perHourN,
      };
      return rule
        ? api.ops.patchAutomation({ params: { id: rule.id }, body }, { ifVersion: rule.version })
        : api.ops.createAutomation({ body: { ...body, ...(project ? { project: project.id } : {}) } });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: AUTOMATIONS_KEY });
      void qc.invalidateQueries({ queryKey: SECRETS_KEY }); // a pasted secret was created or rotated
      onClose();
    },
  });
  const placeholders = kind !== 'start_run';
  const errId = `${useId()}-err`;
  const perHourFault = faultProps(save.error, 'max_per_hour', errId);
  const bad = (field: string) => (shown?.field === field ? { 'aria-invalid': true, 'aria-describedby': errId } : {});
  return (
    <Dialog
      title={rule ? `Edit “${rule.name}”` : 'New rule'}
      size="wide"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending} onClick={submit}>
            {rule ? 'Save' : 'Add rule'}
          </Button>
        </>
      }
    >
      <div {...fieldsProps} className="flex flex-col gap-3 text-[12px] text-tx2">
        <label className="flex flex-col gap-1">
          Name
          <input
            value={name}
            data-field="name"
            {...faultProps(save.error, 'name', errId)}
            {...bad('name')}
            maxLength={TEXT_LIMITS.name}
            onChange={(e) => setName(e.target.value)}
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1">
          When
          <select
            value={form ? form.event : WRITE}
            {...faultProps(save.error, 'when', errId)}
            onChange={(e) => pickEvent(e.target.value)}
            className={INPUT}
          >
            {WHEN_EVENTS.map((e) => (
              <option key={e.type} value={e.type}>
                {e.label}
              </option>
            ))}
            <option value={WRITE}>Write it yourself…</option>
          </select>
        </label>
        {form ? (
          <ConditionRows form={form} onChange={setForm} invalid={bad('conditions')} />
        ) : (
          <>
            <label className="flex flex-col gap-1">
              <span>
                Events (any of them; a prefix like <span className="font-mono">task</span> matches all task events)
              </span>
              <input
                value={events}
                data-field="events"
                {...faultProps(save.error, 'when', errId)}
                {...bad('events')}
                onChange={(e) => setEvents(e.target.value)}
                placeholder="run.ended, task.updated"
                className={`${INPUT} font-mono`}
              />
            </label>
            <label className="flex flex-col gap-1">
              Conditions, one per line, all must hold (optional)
              <textarea
                value={conditions}
                data-field="conditions"
                {...faultProps(save.error, 'when', errId)}
                {...bad('conditions')}
                rows={2}
                onChange={(e) => setConditions(e.target.value)}
                placeholder={'data.run.mode = dev\ndata.run.status = succeeded, stopped'}
                className={`${AREA} font-mono`}
              />
            </label>
          </>
        )}
        <label className="flex flex-col gap-1">
          Then
          <select value={kind} onChange={(e) => setKind(e.target.value as ActionKind)} className={INPUT}>
            {(Object.keys(ACTION_LABELS) as ActionKind[]).map((k) => (
              <option key={k} value={k}>
                {ACTION_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <ActionEditor
          kind={kind}
          fields={fields}
          set={set}
          bad={bad}
          newSecret={newSecret}
          onSecret={setNewSecret}
          onRemoveSecret={() => {
            setNewSecret(null);
            set('secret')('');
          }}
        />
        {placeholders ? (
          <p className="text-tx3">
            Text fields take placeholders from the event: <span className="font-mono">{'{{run_id}}'}</span>,{' '}
            <span className="font-mono">{'{{data.run.mode}}'}</span>, <span className="font-mono">{'{{actor}}'}</span>.
          </p>
        ) : null}
        <details
          className="group min-w-0 rounded-md border border-bd"
          // Opens over a value the master refused.
          open={moreOpen || 'aria-invalid' in perHourFault}
          onToggle={(e) => setMoreOpen(e.currentTarget.open)}
        >
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[13px] text-tx max-md:min-h-11">
            <span className="text-tx3 transition-transform group-open:rotate-90" aria-hidden="true">
              ▸
            </span>
            More
            <span className="ml-auto min-w-0 truncate text-[12px] text-tx3 group-open:hidden">
              {moreSummary(kind, fields, perHour)}
            </span>
          </summary>
          <div className="grid min-w-0 grid-cols-2 gap-3 border-t border-bd px-3 py-3">
            {kind === 'create_task' ? (
              <label className="flex min-w-0 flex-col gap-1">
                Priority
                <select value={fields.priority} onChange={(e) => set('priority')(e.target.value)} className={INPUT}>
                  <option value="">default</option>
                  {['0', '1', '2', '3'].map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
            ) : kind === 'inbox' ? (
              <label className="flex min-w-0 flex-col gap-1">
                Urgency
                <select value={fields.urgency} onChange={(e) => set('urgency')(e.target.value)} className={INPUT}>
                  {['low', 'normal', 'urgent'].map((u) => (
                    <option key={u}>{u}</option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="flex min-w-0 flex-col gap-1">
              At most per hour
              <input
                value={perHour}
                data-field="max_per_hour"
                {...perHourFault}
                {...bad('max_per_hour')}
                inputMode="numeric"
                onChange={(e) => setPerHour(e.target.value.replace(/\D/g, ''))}
                className={INPUT}
              />
            </label>
          </div>
        </details>
        <FormMessage id={errId} problem={shown?.text} error={save.error ? errorMessage(save.error) : null} />
      </div>
    </Dialog>
  );
}

/** The When choice that opens the text fields. */
const WRITE = 'write';

/** What the closed More holds: "priority default · at most 20 per hour". */
export function moreSummary(kind: ActionKind, f: Pick<ActionFields, 'priority' | 'urgency'>, perHour: string): string {
  const first =
    kind === 'create_task'
      ? `priority ${f.priority || 'default'} · `
      : kind === 'inbox'
        ? `urgency ${f.urgency} · `
        : '';
  return `${first}at most ${perHour || '–'} per hour`;
}

/** The conditions of the picked event: a field, a value and remove per row; all must hold. */
function ConditionRows({
  form,
  onChange,
  invalid,
}: {
  form: WhenForm;
  onChange: (f: WhenForm) => void;
  invalid: { 'aria-invalid'?: boolean; 'aria-describedby'?: string };
}) {
  const all = whenEvent(form.event)?.fields ?? [];
  const free = freeFields(form);
  const setRow = (i: number, r: WhenForm['rows'][number]) =>
    onChange({ ...form, rows: form.rows.map((x, j) => (j === i ? r : x)) });
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1">Only if (optional{form.rows.length > 1 ? ', all must hold' : ''})</legend>
      {form.rows.map((r, i) => {
        const field = all.find((f) => f.path === r.path)!;
        const empty = r.value === '';
        return (
          <div
            key={r.path}
            className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-2"
          >
            <select
              value={r.path}
              aria-label={`Condition ${i + 1}`}
              onChange={(e) => setRow(i, newRow(all.find((f) => f.path === e.target.value)!))}
              className={INPUT}
            >
              {all
                .filter((f) => f === field || free.includes(f))
                .map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.label}
                  </option>
                ))}
            </select>
            <span>is</span>
            {field.options ? (
              <select
                value={String(r.value)}
                aria-label={`${field.label} is`}
                onChange={(e) =>
                  setRow(i, { ...r, value: field.options!.find((o) => String(o) === e.target.value) ?? null })
                }
                className={INPUT}
              >
                {field.options.map((o) => (
                  <option key={String(o)} value={String(o)}>
                    {String(o).replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={String(r.value)}
                maxLength={500}
                aria-label={`${field.label} is`}
                {...(empty ? { 'data-field': 'conditions', ...invalid } : {})}
                onChange={(e) => setRow(i, { ...r, value: e.target.value })}
                className={INPUT}
              />
            )}
            <Button
              square
              label={`Remove condition ${i + 1}`}
              onClick={() => onChange({ ...form, rows: form.rows.filter((_, j) => j !== i) })}
            >
              <X size={13} aria-hidden="true" />
            </Button>
          </div>
        );
      })}
      {free.length ? (
        <span>
          <Button onClick={() => onChange({ ...form, rows: [...form.rows, newRow(free[0]!)] })}>
            <Plus size={13} aria-hidden="true" /> Condition
          </Button>
        </span>
      ) : null}
    </fieldset>
  );
}

function ActionEditor({
  kind,
  fields: f,
  set,
  bad,
  newSecret,
  onSecret,
  onRemoveSecret,
}: {
  kind: ActionKind;
  fields: ActionFields;
  set: (k: keyof ActionFields) => (v: string) => void;
  /** The marks of a field whose problem is shown. */
  bad: (field: string) => { 'aria-invalid'?: boolean; 'aria-describedby'?: string };
  /** The webhook's signing secret input (inline secrets, task VM-82): a pasted value, or null = keep / none. */
  newSecret: SecretInput | null;
  onSecret: (v: SecretInput | null) => void;
  onRemoveSecret: () => void;
}) {
  const text = (label: string, k: keyof ActionFields, placeholder = '', mono = false) => (
    <label className="flex flex-col gap-1">
      {label}
      <input
        value={f[k]}
        data-field={k}
        {...bad(k)}
        onChange={(e) => set(k)(e.target.value)}
        placeholder={placeholder}
        className={`${INPUT} ${mono ? 'font-mono' : ''}`}
      />
    </label>
  );
  switch (kind) {
    case 'create_task':
    case 'inbox':
      return (
        <>
          {text('Title', 'title', kind === 'inbox' ? 'Run {{run_id}} failed' : 'Look into {{data.reason}}')}
          <label className="flex flex-col gap-1">
            {kind === 'inbox' ? 'Context' : 'Description'}
            <textarea value={f.body} rows={2} onChange={(e) => set('body')(e.target.value)} className={AREA} />
          </label>
        </>
      );
    case 'start_run':
      return (
        <label className="flex max-w-[220px] flex-col gap-1">
          Mode
          <select value={f.mode} onChange={(e) => set('mode')(e.target.value)} className={INPUT}>
            <option value="">auto (merge → due test → dev)</option>
            {WORK_MODES.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
      );
    case 'webhook':
      return (
        <>
          {text('URL', 'url', 'https://example.com/hooks/vibemachine', true)}
          <div className="flex min-w-0 flex-col gap-1">
            <SecretField
              label="Signing secret (optional)"
              current={f.secret || null}
              value={newSecret}
              placeholder="Paste the HMAC key"
              hint="Signs the body: X-VibeMachine-Signature: sha256=<hmac>. A pasted key is stored in the vault as AUTOMATION_<name>_HMAC."
              onChange={onSecret}
            />
            {f.secret || (newSecret && !(typeof newSecret === 'object' && 'value' in newSecret)) ? (
              <span>
                <Button onClick={onRemoveSecret}>Stop signing</Button>
              </span>
            ) : null}
          </div>
          {text('Timeout (seconds)', 'timeout', '10')}
        </>
      );
  }
}
