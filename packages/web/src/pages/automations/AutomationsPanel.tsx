/**
 * Automations (SPEC §17.11, task 357; backend task 159): the rules of a project (Project › Automations) or the global
 * ones (Settings › Automations) as `RuleCard`s — name, enabled switch, WHEN events, IF conditions, THEN action, the
 * last execution — with "From template" / "+ Rule", an editor dialog for every action kind, and the execution log.
 */
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Automation,
  AutomationAction,
  AutomationActionInput,
  AutomationExecution,
  Environment,
  Project,
  Secret,
  SecretInput,
} from '@vibem/shared';
import { WORK_MODES } from '@vibem/shared';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill, StatusPill } from '../../ui/kit.js';
import { ROW, RowLink, rowProps } from '../../ui/rowlink.js';
import { SecretField, useSecrets } from '../../ui/SecretField.js';
import { SECRETS_KEY } from '../settings/VaultSettings.js';
import { AREA, Button, Dialog, INPUT, Toggle } from '../controls.js';
import { envKey } from '../environments/EnvironmentsSection.js';
import {
  ACTION_LABELS,
  actionSummary,
  executionResult,
  formatConditions,
  parseConditions,
  TEMPLATES,
  type ActionKind,
  type RuleTemplate,
} from './model.js';

export const AUTOMATIONS_KEY = ['automations'] as const;
const execKey = (id: string) => ['automations', id, 'executions'] as const;

type Draft = Pick<Automation, 'name' | 'when' | 'then'> & Partial<Pick<Automation, 'enabled' | 'max_per_hour'>>;

export function AutomationsPanel({ project }: { project: Project | null }) {
  const qc = useQueryClient();
  const all = useQuery({
    queryKey: AUTOMATIONS_KEY,
    queryFn: async () => (await api.ops.listAutomations({ query: { limit: 200 } })).items as Automation[],
  });
  const rules = (all.data ?? []).filter((a) => a.project_id === (project?.id ?? null));
  const executions = useQueries({
    queries: rules.map((r) => ({
      queryKey: execKey(r.id),
      queryFn: async () =>
        (await api.ops.listAutomationExecutions({ params: { id: r.id }, query: { limit: 20 } as never }))
          .items as AutomationExecution[],
    })),
  });
  useEventListener((e) => {
    if (!e.type.startsWith('automation')) return;
    void qc.invalidateQueries({ queryKey: AUTOMATIONS_KEY });
  });
  const [editing, setEditing] = useState<{ rule: Automation | null; draft: Draft } | null>(null);
  const [templates, setTemplates] = useState(false);
  const log = rules
    .flatMap((r, i) => (executions[i]?.data ?? []).map((e) => ({ e, rule: r })))
    .sort((a, b) => b.e.started_at.localeCompare(a.e.started_at))
    .slice(0, 30);
  const blank: Draft = { name: '', when: { events: ['run.ended'] }, then: { kind: 'create_task', title: '' } };
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Automations">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-semibold">Automations</h2>
        <span className="text-[12px] text-tx3">
          {`${rules.length} rule${rules.length === 1 ? '' : 's'} · ${project ? 'this project' : 'every project'}`}
        </span>
        <span className="ml-auto flex gap-2">
          <Button onClick={() => setTemplates(true)}>From template</Button>
          {/* The add actions share the secondary style (VM-426, DESIGN §4 Button: one primary per view). */}
          <Button onClick={() => setEditing({ rule: null, draft: blank })} label="Add rule">
            <Plus size={14} aria-hidden="true" />
            <span>Rule</span>
          </Button>
        </span>
      </div>
      {all.error ? (
        <Note tone="red">{errorMessage(all.error)}</Note>
      ) : all.isPending ? (
        <Note>Loading…</Note>
      ) : rules.length === 0 ? (
        <Card>
          <p className="px-4 py-5 text-[13px] text-tx2">
            No rules yet. A rule reacts to events — <span className="text-tx">when a dev run succeeds, deploy dev</span>
            ; <span className="text-tx">when a run fails, ask me</span> — and logs every execution below.
          </p>
        </Card>
      ) : (
        <div className="grid min-w-0 grid-cols-2 gap-3 max-lg:grid-cols-1">
          {rules.map((r, i) => (
            <RuleCard
              key={r.id}
              rule={r}
              last={executions[i]?.data?.[0]}
              onEdit={() => setEditing({ rule: r, draft: r })}
            />
          ))}
        </div>
      )}
      <ExecutionLog entries={log} />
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
    </section>
  );
}

function RuleCard({
  rule,
  last,
  onEdit,
}: {
  rule: Automation;
  last: AutomationExecution | undefined;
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
  // DESIGN RuleCard (VM-426): each clause a bordered chip on s2, its keyword in orange micro caps.
  const row = (k: string, v: React.ReactNode) => (
    <div
      data-clause={k}
      className="flex min-w-0 max-w-full items-start gap-2 self-start rounded-md border border-bd bg-s2 px-2 py-1"
    >
      <span className="w-9 shrink-0 text-[10px] leading-[22px] font-bold tracking-[.06em] text-ac uppercase">{k}</span>
      <span className="min-w-0 py-0.5 break-words">{v}</span>
    </div>
  );
  return (
    <Card className={`flex min-w-0 flex-col ${rule.enabled ? '' : 'opacity-70'}`}>
      <div className="flex flex-wrap items-center gap-2 border-b border-bd px-4 py-2.5">
        {/* Phones: the whole name on its own row, the switch and buttons below it (VM-426). */}
        <span
          className="min-w-0 flex-1 text-[14px] font-semibold break-words max-md:basis-full md:truncate"
          title={rule.name}
        >
          {rule.name}
        </span>
        {/* DESIGN RuleCard: the 34×20 switch (task 436). */}
        <span className="flex items-center gap-1.5 text-[12px] text-tx2">
          <Toggle
            on={rule.enabled}
            disabled={toggle.isPending}
            onChange={() => toggle.mutate()}
            label={`${rule.name} enabled`}
          />
          {rule.enabled ? 'on' : 'off'}
        </span>
        <Button onClick={onEdit} label={`Edit ${rule.name}`} square>
          <Pencil size={13} aria-hidden="true" />
        </Button>
        <Button onClick={() => setRemoving(true)} label={`Delete ${rule.name}`} square>
          <Trash2 size={13} aria-hidden="true" />
        </Button>
      </div>
      <div className="flex flex-col gap-1.5 px-4 py-3 text-[13px]">
        {row(
          'WHEN',
          <span className="flex flex-wrap gap-1">
            {rule.when.events.map((e) => (
              <Pill key={e} tone="tx2" mono>
                {e}
              </Pill>
            ))}
          </span>,
        )}
        {cond
          ? row(
              'IF',
              // One bordered chip per condition (DESIGN RuleCard, task 436).
              <span className="flex flex-wrap gap-1">
                {cond.split('\n').map((c) => (
                  <span
                    key={c}
                    className="inline-flex max-w-full items-center rounded-md border border-bd px-1.5 py-0.5 font-mono text-[12px] break-all text-tx2"
                  >
                    {c}
                  </span>
                ))}
              </span>,
            )
          : null}
        {row('THEN', <span className="text-tx">{actionSummary(rule.then)}</span>)}
      </div>
      <p className="mt-auto border-t border-bd px-4 py-2 text-[12px] text-tx3">
        {last ? (
          <>
            Last: <StatusPill status={last.status} />{' '}
            <span title={fullTime(last.started_at)}>{ago(last.started_at)}</span>
            {last.error ? <span className="ml-1 text-red">{` — ${last.error}`}</span> : null}
          </>
        ) : (
          'Not triggered yet.'
        )}
        <span className="ml-1">{` · at most ${rule.max_per_hour} per hour`}</span>
      </p>
      {toggle.error ? <p className="px-4 pb-2 text-[12px] text-red">{errorMessage(toggle.error)}</p> : null}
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
          {remove.error ? <p className="mt-2 text-red">{errorMessage(remove.error)}</p> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}

function ExecutionLog({ entries }: { entries: { e: AutomationExecution; rule: Automation }[] }) {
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
      {entries.length === 0 ? (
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
              className="flex w-full flex-col rounded-md border border-bd px-3 py-2 text-left hover:bg-s2"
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

/** The action to send: a webhook gets the pasted secret value (`{value}`) instead of its stored name. */
export function withSecretInput(action: AutomationAction, pasted: SecretInput | null): AutomationActionInput {
  if (action.kind !== 'webhook' || pasted === null) return action;
  return { ...action, secret: pasted };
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
  command: string;
  timeout: string;
  environment: string;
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
    command: '',
    timeout: '',
    environment: '',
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
    case 'script':
      return { ...f, command: a.command, timeout: a.timeout_minutes?.toString() ?? '' };
    case 'deploy':
      return { ...f, environment: a.environment };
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
    case 'script':
      if (!f.command.trim()) return { action: null, problem: 'The script needs a command.' };
      return {
        action: { kind, command: f.command.trim(), ...(num(f.timeout) ? { timeout_minutes: num(f.timeout)! } : {}) },
        problem: null,
      };
    case 'deploy':
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(f.environment.trim())) {
        return { action: null, problem: 'Pick the environment to deploy.' };
      }
      return { action: { kind, environment: f.environment.trim() }, problem: null };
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
  const [conditions, setConditions] = useState(formatConditions(draft.when.if));
  const [kind, setKind] = useState<ActionKind>(draft.then.kind);
  const [fields, setFields] = useState<ActionFields>(fieldsOf(draft.then));
  const [perHour, setPerHour] = useState(String(draft.max_per_hour ?? 20));
  // A pasted webhook signing secret (inline secrets, task VM-82); the stored name stays in `fields.secret`.
  const [pastedSecret, setPastedSecret] = useState<SecretInput | null>(null);
  const set = (k: keyof ActionFields) => (v: string) => setFields((f) => ({ ...f, [k]: v }));
  const eventList = events
    .split(/[\s,]+/)
    .map((e) => e.trim())
    .filter(Boolean);
  const cond = parseConditions(conditions);
  const act = actionOf(kind, fields);
  // Deploy picks one of the project's environments; a global rule cannot deploy (task 436).
  const envs = useQuery({
    queryKey: envKey(project?.id ?? ''),
    queryFn: async () =>
      (await api.ops.listEnvironments({ params: { id: project!.id }, query: { limit: 100 } as never }))
        .items as Environment[],
    enabled: Boolean(project) && kind === 'deploy',
  });
  const envNames = project ? (envs.data?.map((e) => e.name) ?? null) : [];
  const perHourN = Number(perHour);
  const perHourProblem =
    !perHour || !Number.isInteger(perHourN) || perHourN < 1 || perHourN > 1000
      ? 'At most per hour: a whole number from 1 to 1000.'
      : null;
  const deployProblem =
    kind !== 'deploy'
      ? null
      : !project
        ? 'Deploy rules belong to a project: add it in the project’s Automations.'
        : envNames && envNames.length === 0
          ? 'This project has no environments yet: add one under Environments first.'
          : null;
  const problem = !name.trim()
    ? 'Give the rule a name.'
    : eventList.length === 0
      ? 'Name at least one event (run.ended, task.updated, …).'
      : eventList.find((e) => !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(e))
        ? `“${eventList.find((e) => !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(e))}” is not an event type.`
        : (cond.error ?? deployProblem ?? act.problem ?? perHourProblem);
  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name: name.trim(),
        when: { events: eventList, ...(cond.value ? { if: cond.value } : {}) },
        then: withSecretInput(act.action!, pastedSecret),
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
  const placeholders = kind !== 'script' && kind !== 'start_run' && kind !== 'deploy';
  return (
    <Dialog
      title={rule ? `Edit “${rule.name}”` : 'New rule'}
      wide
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
          <input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} className={INPUT} />
        </label>
        <label className="flex flex-col gap-1">
          <span>
            When — events (any of them; a prefix like <span className="font-mono">task</span> matches all task events)
          </span>
          <input
            value={events}
            onChange={(e) => setEvents(e.target.value)}
            placeholder="run.ended, task.updated"
            className={`${INPUT} font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1">
          If — conditions, one per line, all must hold (optional)
          <textarea
            value={conditions}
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
          environments={envNames}
          pastedSecret={pastedSecret}
          onSecret={(v) => {
            // A pasted value is sent as {value} on save; a picked vault secret becomes the stored name.
            if (v !== null && typeof v === 'object' && 'value' in v) return setPastedSecret(v);
            setPastedSecret(null);
            if (v !== null) set('secret')(typeof v === 'string' ? v : v.secret);
          }}
          onRemoveSecret={() => {
            setPastedSecret(null);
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
            inputMode="numeric"
            onChange={(e) => setPerHour(e.target.value.replace(/\D/g, ''))}
            className={INPUT}
          />
        </label>
        {problem ? (
          <p className="text-yellow">{problem}</p>
        ) : save.error ? (
          <p className="text-red">{errorMessage(save.error)}</p>
        ) : null}
      </div>
    </Dialog>
  );
}

function ActionEditor({
  kind,
  fields: f,
  set,
  environments,
  pastedSecret,
  onSecret,
  onRemoveSecret,
}: {
  kind: ActionKind;
  fields: ActionFields;
  set: (k: keyof ActionFields) => (v: string) => void;
  /** The project's environment names (null while loading). */
  environments: readonly string[] | null;
  /** The webhook's signing secret input (inline secrets, task VM-82): a pasted value, or null = keep / none. */
  pastedSecret: SecretInput | null;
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
              value={pastedSecret}
              placeholder="Paste the HMAC key"
              hint="Signs the body: X-VibeMachine-Signature: sha256=<hmac>. A pasted key is stored in the vault as AUTOMATION_<name>_HMAC."
              onChange={onSecret}
            />
            {f.secret ? (
              <span>
                <Button onClick={onRemoveSecret}>Stop signing</Button>
              </span>
            ) : null}
          </div>
          {text('Timeout (seconds)', 'timeout', '10')}
        </>
      );
    case 'script':
      return (
        <>
          <label className="flex flex-col gap-1">
            Command
            <textarea
              value={f.command}
              rows={2}
              onChange={(e) => set('command')(e.target.value)}
              placeholder="npm run e2e"
              className={`${AREA} font-mono`}
            />
            <span className="text-tx3">
              Runs with sh -c in a fresh checkout of the repos on a node; used verbatim (no placeholders).
            </span>
          </label>
          {text('Timeout (minutes)', 'timeout', '10')}
        </>
      );
    case 'deploy':
      return (
        <label className="flex max-w-[320px] flex-col gap-1">
          Environment
          <select
            value={f.environment}
            disabled={!environments?.length}
            onChange={(e) => set('environment')(e.target.value)}
            className={`${INPUT} font-mono`}
          >
            <option value="">{environments === null ? 'Loading…' : 'Pick an environment'}</option>
            {(environments ?? []).map((n) => (
              <option key={n}>{n}</option>
            ))}
            {f.environment && environments && !environments.includes(f.environment) ? (
              <option value={f.environment}>{`${f.environment} (missing)`}</option>
            ) : null}
          </select>
        </label>
      );
  }
}
