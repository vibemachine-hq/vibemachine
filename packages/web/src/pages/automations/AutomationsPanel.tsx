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
import { Activity, Plus, Zap } from 'lucide-react';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime, plural, sameDay } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, faultProps, LoadError, Note, StatusPill } from '../../ui/kit.js';
import { ROW, RowLink, rowProps } from '../../ui/rowlink.js';
import { SecretField, useSecrets } from '../../ui/SecretField.js';
import { SECRETS_KEY } from '../settings/VaultSettings.js';
import { AREA, Button, Dialog, INPUT, Toggle } from '../controls.js';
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
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <AutomationSection
        id="Automations"
        title="Rules"
        count={`${all.data ? `${rules.length} · ` : ''}${project ? 'this project' : 'every project'}`}
        actions={
          <>
            <Button onClick={() => setTemplates(true)}>From template</Button>
            {/* The add actions share the secondary style (VM-426, DESIGN §4 Button: one primary per view). */}
            <Button onClick={() => setEditing({ rule: null, draft: blank })} label="Add rule">
              <Plus size={14} aria-hidden="true" />
              <span>Rule</span>
            </Button>
          </>
        }
        empty={
          all.isPending || all.error || rules.length > 0 ? undefined : (
            <span>
              No rules yet. A rule reacts to events —{' '}
              <span className="text-tx">when a dev run succeeds, start a test run</span>;{' '}
              <span className="text-tx">when a run fails, ask me</span>.
            </span>
          )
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
  last,
  ran,
  onEdit,
}: {
  rule: Automation;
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
    onSuccess: () => void qc.invalidateQueries({ queryKey: AUTOMATIONS_KEY }),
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
          disabled={toggle.isPending}
          onChange={() => toggle.mutate()}
          label={`${rule.name} enabled`}
        />
      }
      menuLabel={`${rule.name}: edit, delete`}
      menu={[
        { label: 'Edit…', aria: `Edit ${rule.name}`, onSelect: onEdit },
        { label: 'Delete…', aria: `Delete ${rule.name}`, danger: true, onSelect: () => setRemoving(true) },
      ]}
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
  const problem = !name.trim()
    ? 'Give the rule a name.'
    : eventList.length === 0
      ? 'Name at least one event (run.ended, task.updated, …).'
      : eventList.find((e) => !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(e))
        ? `“${eventList.find((e) => !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(e))}” is not an event type.`
        : (cond.error ?? act.problem ?? perHourProblem);
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name: name.trim(),
        when: { events: eventList, ...(cond.value ? { if: cond.value } : {}) },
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
  return (
    <Dialog
      title={rule ? `Edit “${rule.name}”` : 'New rule'}
      size="wide"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={save.isPending || problem !== null} onClick={() => save.mutate()}>
            {rule ? 'Save' : 'Add rule'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[12px] text-tx2">
        <label className="flex flex-col gap-1">
          Name
          <input
            value={name}
            {...faultProps(save.error, 'name', errId)}
            maxLength={TEXT_LIMITS.name}
            onChange={(e) => setName(e.target.value)}
            className={INPUT}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span>
            When — events (any of them; a prefix like <span className="font-mono">task</span> matches all task events)
          </span>
          <input
            value={events}
            {...faultProps(save.error, 'when', errId)}
            onChange={(e) => setEvents(e.target.value)}
            placeholder="run.ended, task.updated"
            className={`${INPUT} font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1">
          If — conditions, one per line, all must hold (optional)
          <textarea
            value={conditions}
            {...faultProps(save.error, 'when', errId)}
            rows={2}
            onChange={(e) => setConditions(e.target.value)}
            placeholder={'data.run.mode = dev\ndata.run.status = succeeded, stopped'}
            className={`${AREA} font-mono`}
          />
        </label>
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
        <label className="flex max-w-[220px] flex-col gap-1">
          At most per hour
          <input
            value={perHour}
            {...faultProps(save.error, 'max_per_hour', errId)}
            inputMode="numeric"
            onChange={(e) => setPerHour(e.target.value.replace(/\D/g, ''))}
            className={INPUT}
          />
        </label>
        {problem ? (
          <p className="text-yellow">{problem}</p>
        ) : save.error ? (
          <ErrorLine id={errId}>{errorMessage(save.error)}</ErrorLine>
        ) : null}
      </div>
    </Dialog>
  );
}

function ActionEditor({
  kind,
  fields: f,
  set,
  newSecret,
  onSecret,
  onRemoveSecret,
}: {
  kind: ActionKind;
  fields: ActionFields;
  set: (k: keyof ActionFields) => (v: string) => void;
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
          {kind === 'inbox' ? (
            <label className="flex max-w-[220px] flex-col gap-1">
              Urgency
              <select value={f.urgency} onChange={(e) => set('urgency')(e.target.value)} className={INPUT}>
                {['low', 'normal', 'urgent'].map((u) => (
                  <option key={u}>{u}</option>
                ))}
              </select>
            </label>
          ) : (
            <label className="flex max-w-[220px] flex-col gap-1">
              Priority
              <select value={f.priority} onChange={(e) => set('priority')(e.target.value)} className={INPUT}>
                <option value="">default</option>
                {['0', '1', '2', '3'].map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
          )}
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
