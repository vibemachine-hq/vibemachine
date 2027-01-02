/**
 * The CI part and the rulesets of the "Repository settings" dialog (VM-3198): permissions, variables, secrets chosen from
 * the vault by name, and rulesets switched on and off or imported from a JSON file. Each group is folded: most edits
 * are about the repo itself.
 */
import type { RepoSettingState } from '@vibem/shared';
import { Plus, Trash2, Undo2 } from 'lucide-react';
import { useId, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../../lib/api.js';
import { MONO_AREA } from '../../ui/fields.js';
import { ErrorLine, LoadError } from '../../ui/kit.js';
import { useSecrets } from '../../ui/SecretField.js';
import { Button, INPUT } from '../controls.js';
import {
  addRulesets,
  allowsSelected,
  CI_SETTINGS,
  ciText,
  ENFORCEMENT,
  hostRulesets,
  hostSecrets,
  hostVariables,
  parseRulesets,
  settingLabel,
  type Enforcement,
  type EntryDraft,
  type SettingsDraft,
  type SettingsProblems,
} from './hostSettings.js';
import { WRAP } from './repoHost.js';

type Change = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => void;

const HINT = `text-[11px] text-tx3 ${WRAP}`;
const HIDDEN = 'The host does not show them now; you can still set one by its name.';
/** A ruleset file is a few KB. */
const MAX_FILE = 1024 * 1024;

/** A switch; one the host does not show is on, off or left alone, never a box that looks switched off. */
export function SwitchField({
  state: s,
  draft: d,
  disabled,
  onChange,
}: {
  state: RepoSettingState;
  draft: string | boolean | undefined;
  disabled: boolean;
  onChange: (value: boolean | undefined) => void;
}) {
  if (s.state === 'unreadable') {
    return (
      <label className="flex min-w-0 flex-wrap items-center gap-2 text-[13px]">
        {settingLabel(s.setting)}
        <select
          disabled={disabled}
          value={d === undefined ? '' : d ? 'on' : 'off'}
          onChange={(e) => onChange(e.target.value ? e.target.value === 'on' : undefined)}
          className={`${INPUT} w-auto!`}
        >
          <option value="">Not shown; leave it</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
      </label>
    );
  }
  return (
    <label className="flex min-w-0 items-center gap-2 text-[13px] max-md:min-h-11">
      <input
        type="checkbox"
        disabled={disabled}
        checked={typeof d === 'boolean' ? d : s.value === true}
        onChange={(e) => onChange(e.target.checked)}
      />
      {settingLabel(s.setting)}
    </label>
  );
}

const countOf = (s: RepoSettingState, list: readonly unknown[]) => (s.state === 'unreadable' ? undefined : list.length);

function Group({
  title,
  count,
  problem,
  children,
}: {
  title: string;
  /** Absent while the host does not show them: that is not none. */
  count?: number | undefined;
  problem?: string | undefined;
  children: ReactNode;
}) {
  return (
    <details className="min-w-0 rounded-md border border-bd">
      <summary className="cursor-pointer px-3 py-2 text-[13px] font-semibold max-md:py-3">
        {title}
        {count === undefined ? null : <span className="font-normal text-tx3">{` ${count}`}</span>}
      </summary>
      <div className="flex min-w-0 flex-col gap-3 px-3 pb-3">
        {children}
        {problem ? <p className={`text-[12px] text-red ${WRAP}`}>{problem}</p> : null}
      </div>
    </details>
  );
}

export function CiFields({
  states,
  draft,
  problems,
  projectId,
  disabled,
  onChange,
}: {
  states: readonly RepoSettingState[];
  draft: SettingsDraft;
  problems: SettingsProblems;
  projectId: string;
  disabled: boolean;
  onChange: Change;
}) {
  const id = useId();
  const has = (key: RepoSettingState['setting']) =>
    states.find((s) => s.setting === key && s.state !== 'unsupported') ?? null;
  const toggle = (key: (typeof CI_SETTINGS)[number]) => {
    const s = has(key);
    return s ? (
      <SwitchField state={s} draft={draft[key]} disabled={disabled} onChange={(v) => onChange(key, v)} />
    ) : null;
  };
  const choice = (key: 'ci_allowed_actions' | 'ci_token_permissions', options: readonly string[], hint: string) => {
    const s = has(key);
    const d = draft[key];
    return s ? (
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-[12px] text-tx3">{settingLabel(key)}</span>
        <select
          className={INPUT}
          disabled={disabled}
          value={typeof d === 'string' ? d : typeof s.value === 'string' ? s.value : ''}
          onChange={(e) => onChange(key, e.target.value || undefined)}
        >
          {s.value === null ? <option value="">Not shown; leave it</option> : null}
          {options.map((o) => (
            <option key={o} value={o}>
              {ciText(o)}
            </option>
          ))}
        </select>
        <span className={HINT}>{hint}</span>
      </label>
    ) : null;
  };
  const patterns = has('ci_allowed_patterns');
  const variables = has('variables');
  const secrets = has('secrets');
  return (
    <>
      {CI_SETTINGS.some(has) ? (
        <Group title="CI permissions">
          {toggle('ci_enabled')}
          {choice('ci_allowed_actions', ['all', 'local_only', 'selected'], 'Actions a workflow may use.')}
          {allowsSelected(states, draft) ? (
            <div className="flex min-w-0 flex-col gap-2 border-l-2 border-bd pl-3">
              {toggle('ci_allow_host_actions')}
              {toggle('ci_allow_verified_actions')}
              {patterns ? (
                <div className="flex min-w-0 flex-col gap-1">
                  <label htmlFor={`${id}-patterns`} className="text-[12px] text-tx3">
                    {settingLabel('ci_allowed_patterns')}
                  </label>
                  <textarea
                    id={`${id}-patterns`}
                    rows={3}
                    spellCheck={false}
                    autoCapitalize="none"
                    disabled={disabled}
                    className={MONO_AREA}
                    value={
                      typeof draft.ci_allowed_patterns === 'string'
                        ? draft.ci_allowed_patterns
                        : Array.isArray(patterns.value)
                          ? patterns.value.join('\n')
                          : ''
                    }
                    onChange={(e) => onChange('ci_allowed_patterns', e.target.value)}
                  />
                  <span className={HINT}>One per line, e.g. owner/name@v1 or owner/*.</span>
                </div>
              ) : null}
            </div>
          ) : null}
          {choice('ci_token_permissions', ['read', 'write'], 'What the token of a CI job may do by default.')}
          {toggle('ci_may_approve_pull_requests')}
        </Group>
      ) : null}
      {variables ? (
        <Group
          title="CI variables"
          count={countOf(variables, Object.keys(hostVariables(states)))}
          problem={problems.variables}
        >
          {variables.state === 'unreadable' ? <p className={HINT}>{HIDDEN}</p> : null}
          <Entries
            what="variable"
            have={Object.keys(hostVariables(states))}
            entries={draft.variables ?? []}
            disabled={disabled}
            onChange={(v) => onChange('variables', v)}
            render={(name, value, set) => {
              const text = value ?? hostVariables(states)[name] ?? '';
              return (
                <textarea
                  aria-label={`Value of ${name || 'the new variable'}`}
                  // A longer value shows whole lines, not one and a half.
                  rows={text.length > 30 || text.includes('\n') ? 3 : 1}
                  spellCheck={false}
                  autoCapitalize="none"
                  disabled={disabled}
                  className={`${MONO_AREA} min-h-9!`}
                  value={text}
                  onChange={(e) => set(e.target.value)}
                />
              );
            }}
          />
        </Group>
      ) : null}
      {secrets ? (
        <Group title="CI secrets" count={countOf(secrets, hostSecrets(states))} problem={problems.secrets}>
          <p className={HINT}>
            Filled from a secret of the vault. The host never shows a value; whoever can change a workflow of this repo
            can read it there.
          </p>
          {secrets.state === 'unreadable' ? <p className={HINT}>{HIDDEN}</p> : null}
          <SecretEntries
            projectId={projectId}
            have={hostSecrets(states)}
            entries={draft.secrets ?? []}
            disabled={disabled}
            onChange={(v) => onChange('secrets', v)}
          />
        </Group>
      ) : null}
    </>
  );
}

function SecretEntries({
  projectId,
  ...rest
}: {
  projectId: string;
  have: readonly string[];
  entries: readonly EntryDraft[];
  disabled: boolean;
  onChange: (entries: EntryDraft[]) => void;
}) {
  const vault = useSecrets();
  const names = (vault.data ?? [])
    .filter((s) => !s.project_ids.length || s.project_ids.includes(projectId))
    .map((s) => s.name);
  return (
    <>
      {vault.error && !vault.data ? (
        <div className="-mx-4 -my-3">
          <LoadError
            what="the vault secrets"
            error={vault.error}
            retrying={vault.isFetching}
            onRetry={() => void vault.refetch()}
          />
        </div>
      ) : null}
      {vault.data && !names.length ? <p className={HINT}>The vault has no secret for this project yet.</p> : null}
      <Entries
        {...rest}
        what="secret"
        render={(name, value, set) => (
          <select
            aria-label={`Vault secret for ${name || 'the new secret'}`}
            disabled={rest.disabled || !vault.data}
            className={INPUT}
            value={value ?? ''}
            onChange={(e) => set(e.target.value || undefined)}
          >
            <option value="">
              {vault.isPending ? 'Loading the vault…' : rest.have.includes(name) ? 'Set; leave it' : 'Choose…'}
            </option>
            {names.map((n) => (
              <option key={n} value={n}>
                {rest.have.includes(name) ? `Replace with ${n}` : n}
              </option>
            ))}
          </select>
        )}
      />
    </>
  );
}

/** The host's entries, each to change or remove, and rows for new ones. */
function Entries({
  what,
  have,
  entries,
  disabled,
  onChange,
  render,
}: {
  what: 'variable' | 'secret';
  have: readonly string[];
  entries: readonly EntryDraft[];
  disabled: boolean;
  onChange: (entries: EntryDraft[]) => void;
  /** The value's field; `undefined` = back to what the host has. */
  render: (name: string, value: string | null | undefined, set: (v: string | undefined) => void) => ReactNode;
}) {
  const touch = (name: string, value: string | null | undefined) => {
    const rest = entries.filter((e) => e.added || e.name !== name);
    onChange(value === undefined ? rest : [...rest, { name, value }]);
  };
  const edit = (at: number, patch: Partial<EntryDraft>) =>
    onChange(entries.map((e, i) => (i === at ? { ...e, ...patch } : e)));
  const square = (label: string, icon: ReactNode, onClick: () => void) => (
    <Button square label={label} title={label} disabled={disabled} onClick={onClick}>
      {icon}
    </Button>
  );
  const ROW =
    'grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]';
  const VALUE = 'min-w-0 max-sm:col-span-2 max-sm:row-start-2';
  return (
    <>
      {have.length || entries.length ? (
        <ul className="flex min-w-0 flex-col gap-3" aria-label={`CI ${what}s`}>
          {have.map((name) => {
            const e = entries.find((x) => !x.added && x.name === name);
            const removed = e?.value === null;
            return (
              <li key={name} className={ROW}>
                <span
                  className={`self-center font-mono text-[12px] ${removed ? 'text-tx3 line-through' : 'text-tx'} ${WRAP}`}
                >
                  {name}
                </span>
                <span className={`${VALUE} ${removed ? 'self-center text-[12px] text-tx2' : ''}`}>
                  {removed ? 'Will be removed' : render(name, e?.value, (v) => touch(name, v))}
                </span>
                {removed
                  ? square(`Keep ${name}`, <Undo2 size={13} aria-hidden="true" />, () => touch(name, undefined))
                  : square(`Remove ${name}`, <Trash2 size={13} aria-hidden="true" />, () => touch(name, null))}
              </li>
            );
          })}
          {entries.map((e, i) =>
            e.added ? (
              <li key={`new-${i}`} className={ROW}>
                <input
                  type="text"
                  aria-label={`Name of the new ${what}`}
                  placeholder="NAME"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  disabled={disabled}
                  className={`${INPUT} font-mono`}
                  value={e.name}
                  onChange={(x) => edit(i, { name: x.target.value.toUpperCase() })}
                />
                <span className={VALUE}>{render(e.name, e.value, (v) => edit(i, { value: v ?? '' }))}</span>
                {square(`Drop the new ${what} ${e.name}`.trim(), <Trash2 size={13} aria-hidden="true" />, () =>
                  onChange(entries.filter((_, n) => n !== i)),
                )}
              </li>
            ) : null,
          )}
        </ul>
      ) : null}
      <div>
        <Button disabled={disabled} onClick={() => onChange([...entries, { name: '', value: '', added: true }])}>
          <Plus size={13} aria-hidden="true" />
          {`Add ${what}`}
        </Button>
      </div>
    </>
  );
}

export function RulesetFields({
  states,
  draft,
  problem,
  disabled,
  onChange,
}: {
  states: readonly RepoSettingState[];
  draft: SettingsDraft;
  problem?: string | undefined;
  disabled: boolean;
  onChange: (value: SettingsDraft['rulesets']) => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const state = states.find((s) => s.setting === 'rulesets');
  if (!state || state.state === 'unsupported') return null;
  const sets = hostRulesets(states);
  const { enforcement, imported } = draft.rulesets ?? { enforcement: {}, imported: [] };
  const pick = async (files: File[]) => {
    setError(null);
    let all = imported;
    for (const f of files) {
      try {
        if (f.size > MAX_FILE) throw new Error('The file is larger than 1 MiB.');
        all = addRulesets(all, parseRulesets(await f.text()));
      } catch (err) {
        setError(`${f.name}: ${errorMessage(err)}`);
      }
    }
    onChange({ enforcement, imported: all });
  };
  const title = (name: string, more: string) => (
    <span className={`self-center text-[13px] ${WRAP}`}>
      <span className="text-tx">{name}</span>
      <span className="text-tx3">{` ${more}`}</span>
    </span>
  );
  const ROW = 'grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-2';
  return (
    <Group title="Rulesets" count={countOf(state, sets)} problem={problem}>
      {state.state === 'unreadable' ? <p className={HINT}>The host does not show them now.</p> : null}
      {sets.length || imported.length ? (
        <ul className="flex min-w-0 flex-col gap-2" aria-label="Rulesets">
          {sets
            .filter((r) => !imported.some((i) => i.name === r.name))
            .map((r) => (
              <li key={r.name} className={ROW}>
                {title(r.name, `(${r.target}, ${r.rules.length} rule${r.rules.length === 1 ? '' : 's'})`)}
                <select
                  aria-label={`Enforcement of ${r.name}`}
                  disabled={disabled}
                  className={`${INPUT} w-auto!`}
                  value={enforcement[r.name] ?? r.enforcement}
                  onChange={(e) =>
                    onChange({ enforcement: { ...enforcement, [r.name]: e.target.value as Enforcement }, imported })
                  }
                >
                  {Object.entries(ENFORCEMENT).map(([value, text]) => (
                    <option key={value} value={value}>
                      {text}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          {imported.map((r) => (
            <li key={`import ${r.name}`} className={ROW}>
              {title(r.name, sets.some((s) => s.name === r.name) ? '(updated from the file)' : '(new, from the file)')}
              <Button
                square
                label={`Drop the import of ${r.name}`}
                title={`Drop the import of ${r.name}`}
                disabled={disabled}
                onClick={() => onChange({ enforcement, imported: imported.filter((x) => x !== r) })}
              >
                <Trash2 size={13} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex min-w-0 flex-col gap-1">
        <div>
          <Button disabled={disabled} onClick={() => file.current?.click()}>
            Import JSON…
          </Button>
          <input
            ref={file}
            type="file"
            hidden
            multiple
            accept="application/json,.json"
            aria-label="Ruleset files"
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              // The same file can be picked again after it was changed.
              e.target.value = '';
              if (files.length) void pick(files);
            }}
          />
        </div>
        <span className={HINT}>
          A ruleset as the git host exports it. One with the name of an existing ruleset updates it.
        </span>
        {error ? <ErrorLine className="text-[12px]">{error}</ErrorLine> : null}
      </div>
    </Group>
  );
}
