/**
 * Schema-driven setting controls (task 547, SPEC §5 setting metadata): `SettingInput` renders the widget a config
 * key's metadata asks for — switch, segmented/dropdown, slider + number with unit, duration picker, time and time
 * window pickers, cron with a human preview, chip editors, vault secret picker with inline create, pickers for
 * providers/models/efforts/accounts/nodes/projects/timezones — and JSON only behind "Edit as JSON". `SettingField` is
 * one settings row around it: human label with the key small/mono, help (description, default, effect, example,
 * related, provenance chain), provenance badge, environment override, Reset to the layer below, inline schema
 * validation. Used by platform and project settings (ConfigEditor).
 */
import { ModelPicker } from './ModelPicker.js';
import { useQuery } from '@tanstack/react-query';
import {
  contextShare,
  DEFAULT_CONFIG,
  EFFORTS,
  ISSUE_TRUST_LEVELS,
  MODE_DEFAULT_KEY,
  modeDefaultGroup,
  PROVIDER_EFFORTS,
  PROVIDERS,
  providerName,
  providerOptions,
  runTimings,
  settingMeta,
  settingScope,
  settingNullable,
  shareText,
  SECRET_VALUE_MAX,
  validateSetting,
  valueAtPath,
  type Account,
  type IssueIntakeRule,
  type IssueTrustLevel,
  type Node,
  type Provider,
  type SettingControl,
  type SettingMeta,
  PROVIDER_NAMES,
} from '@vibem/shared';
import { ArrowDown, ArrowUp, ChevronDown, CircleHelp, Plus, X } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { readSecrets } from '../lib/secrets.js';
import { Button, Segmented, Tag, Toggle } from '../pages/controls.js';
import { SECRETS_KEY } from '../pages/settings/VaultSettings.js';
import {
  configIssueText,
  displayValue,
  editText,
  isReadOnly,
  keyLabel,
  numberRange,
  showValue,
  type ConfigLayer,
  type ConfigRow,
} from './config.js';
import { DanglingRefs, useDangling } from './dangling.js';
import { ErrorLine, Pill } from './kit.js';
import { PROVENANCE_WORD, ProvenanceBadge, resetTitle, showsSource } from './Provenance.js';
import { GlossaryText, hasGlossaryTerm } from './Glossary.js';
import { useProjects } from './projects.js';
import { useGitProviders } from './git.js';
import { AccountDot } from './accountColors.js';
import { FieldChangeLine } from './ConfigChanges.js';
import { ExpertOnly, PLAIN_CHOICES, useKitMode } from './simple.js';
import { isImeKey } from './ime.js';
import { BAR_INPUT } from './fields.js';

/**
 * Controls whose field fills the row's value column up to its own cap (`w-full max-w-[420px]`): their wrapper grows, else
 * it shrinks to the input's default ~20 characters and cuts values off (VM-1339: a commit e-mail).
 */
const GROW_KINDS: ReadonlySet<string> = new Set(['text', 'cron', 'slider', 'intake_rules']);

const FIELD = BAR_INPUT;

/** Lets a control read another key (the provider a model or effort belongs to). */
export interface SettingContext {
  valueOf: (path: string) => unknown;
}

const NO_CONTEXT: SettingContext = { valueOf: () => undefined };

/** Metadata of a path; keys the registry does not know get a control guessed from the value. */
export function resolveSetting(path: string, value: unknown): SettingMeta {
  const meta = settingMeta(path);
  if (meta) return meta;
  const control: SettingControl =
    typeof value === 'boolean'
      ? { kind: 'switch' }
      : typeof value === 'number'
        ? { kind: 'number' }
        : typeof value === 'string'
          ? { kind: 'text' }
          : Array.isArray(value) && value.every((v) => typeof v !== 'object' || v === null)
            ? { kind: 'chips' }
            : { kind: 'json' };
  return {
    label: keyLabel(path),
    description: '',
    group: 'advanced',
    basic: false,
    scope: settingScope(path) ?? 'project', // no setting covers it: nothing refuses it in a project
    effect: 'next_run',
    risk: 'normal',
    control,
  };
}

// ── Durations ────────────────────────────────────────────────────────────────────────────────────────────────────

type DurationBase = 'minutes' | 'hours' | 'days';
const DURATION_UNITS: Record<DurationBase, readonly { unit: string; label: string; factor: number }[]> = {
  minutes: [
    { unit: 'm', label: 'min', factor: 1 },
    { unit: 'h', label: 'hours', factor: 60 },
    { unit: 'd', label: 'days', factor: 1440 },
  ],
  hours: [
    { unit: 'h', label: 'hours', factor: 1 },
    { unit: 'd', label: 'days', factor: 24 },
  ],
  days: [{ unit: 'd', label: 'days', factor: 1 }],
};

/** The largest unit that shows `value` (in `base` units) as a whole number: 120 minutes → 2 h. */
export function splitDuration(value: number, base: DurationBase): { amount: number; unit: string } {
  const units = DURATION_UNITS[base];
  for (let i = units.length - 1; i > 0; i--) {
    const u = units[i]!;
    if (value > 0 && value % u.factor === 0) return { amount: value / u.factor, unit: u.unit };
  }
  return { amount: value, unit: units[0]!.unit };
}

/** Quick picks per base unit (in base units). */
const DURATION_PRESETS: Record<DurationBase, readonly number[]> = {
  minutes: [30, 60, 120, 1440],
  hours: [1, 4, 24],
  days: [7, 30, 90],
};

function durationLabel(value: number, base: DurationBase): string {
  const { amount, unit } = splitDuration(value, base);
  return `${amount}${unit}`;
}

// ── Cron ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/**
 * A cron expression with weekday names in its 5th field as numbers (`0 9 * * mon` → `0 9 * * 1`, `mon-fri` → `1-5`,
 * VM-2078), lower-cased; anything else as it is. Cron takes the names in any case.
 */
export function cronWeekdayNumbers(expr: string): string {
  const f = expr.trim().toLowerCase().split(/\s+/);
  if (f.length !== 5) return expr.trim().toLowerCase();
  f[4] = f[4]!.replace(/[a-z]{3}/g, (name) => {
    const n = DAY_NAMES.indexOf(name);
    return n < 0 ? name : String(n);
  });
  return f.join(' ');
}

/** A human line for common 5-field cron expressions; null when it is something else. */
export function describeCron(expr: string): string | null {
  const f = cronWeekdayNumbers(expr).split(/\s+/);
  if (f.length !== 5) return null;
  const [m, h, dom, mon, dow] = f as [string, string, string, string, string];
  const every = /^\*\/(\d+)$/;
  if (every.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*')
    return `every ${every.exec(m)![1]} minutes`;
  if (!/^\d+$/.test(m)) return null;
  if (h === '*' && dom === '*' && mon === '*' && dow === '*') return `every hour at minute ${m}`;
  if (!/^\d+$/.test(h) || mon !== '*') return null;
  const at = `${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
  if (dom === '*' && dow === '*') return `every day at ${at}`;
  if (dom === '*' && dow === '1-5') return `weekdays at ${at}`;
  if (dom === '*' && /^[0-6]$/.test(dow)) return `every ${DAYS[Number(dow)]} at ${at}`;
  if (/^\d+$/.test(dom) && dow === '*') return `on day ${dom} of every month at ${at}`;
  return null;
}

// ── Date-times ───────────────────────────────────────────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, '0');
function localInput(iso: unknown): string {
  if (typeof iso !== 'string') return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ── Inputs ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** The built-in value of a key; of a group's default row (VM-1664), its first mode's (VM-2520). */
export function builtInValue(path: string): unknown {
  const own = valueAtPath(DEFAULT_CONFIG, path);
  if (own !== undefined) return own;
  const segs = path.split('.');
  const at = segs.indexOf(MODE_DEFAULT_KEY);
  const group = at > 0 ? modeDefaultGroup(segs.slice(0, at).join('.')) : undefined;
  return group
    ? valueAtPath(DEFAULT_CONFIG, [...segs.slice(0, at), group.modes[0], ...segs.slice(at + 1)].join('.'))
    : own;
}

/** The value staged when a nullable key's on/off toggle is switched on. */
export function firstValue(control: SettingControl, fallback: unknown): unknown {
  if (fallback !== null && fallback !== undefined) return fallback;
  switch (control.kind) {
    case 'number':
      return control.initial ?? control.min ?? 1;
    case 'slider':
      return control.initial ?? control.min;
    case 'duration':
      return control.unit === 'minutes' ? 60 : 1;
    case 'time':
      return '08:00';
    case 'time_range':
      return control.multiple ? [] : '23:00-08:00';
    case 'datetime':
      return new Date(Date.now() + 3600_000).toISOString();
    case 'switch':
      return false;
    case 'select':
      return control.options[0];
    default:
      return '';
  }
}

/** Kinds where an empty value means `null` (no separate "off" switch). */
const EMPTY_IS_NULL: ReadonlySet<SettingControl['kind']> = new Set([
  'text',
  'secret',
  'timezone',
  'model',
  'json',
  'chips',
  'cron',
  'node',
  'git_provider',
  'project',
  'account',
]);

/** A number being typed: its text, the stored value before the first keystroke and whether a keystroke staged one. */
export interface NumberDraft<T> {
  text: string;
  before: T;
  staged: boolean;
}

/**
 * One keystroke in a number field. An empty (or unreadable) text is not a value: what the keystrokes before it staged
 * is taken back to the value before the edit, else emptying `90` with Backspace would leave `9` to be saved (VM-2522).
 */
export function typeNumber<T>(
  draft: NumberDraft<T> | null,
  text: string,
  stored: T,
): { draft: NumberDraft<T>; emit: { number: number } | { restore: T } | null } {
  const before = draft ? draft.before : stored;
  const n = Number(text);
  if (text.trim() !== '' && Number.isFinite(n)) return { draft: { text, before, staged: true }, emit: { number: n } };
  return { draft: { text, before, staged: false }, emit: draft?.staged ? { restore: before } : null };
}

/** `stored` is the setting's own value (`value` may be a rounded view of it); `onRestore` gets it back unrounded. */
function NumberBox<T>({
  value,
  stored,
  onChange,
  onRestore,
  label,
  min,
  max,
  step,
  disabled,
  width = 'w-24',
}: {
  value: number;
  stored: T;
  onChange: (v: number) => void;
  onRestore: (v: T) => void;
  label: string;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  disabled?: boolean | undefined;
  width?: string;
}) {
  const [draft, setDraft] = useState<NumberDraft<T> | null>(null);
  return (
    <input
      type="number"
      inputMode="decimal"
      aria-label={label}
      value={draft?.text ?? String(value)}
      min={min}
      max={max}
      step={step ?? 'any'}
      disabled={disabled}
      onChange={(e) => {
        const next = typeNumber(draft, e.target.value, stored);
        setDraft(next.draft);
        if (!next.emit) return;
        if ('number' in next.emit) onChange(next.emit.number);
        else onRestore(next.emit.restore);
      }}
      onBlur={() => setDraft(null)}
      className={`${FIELD} ${width} font-mono`}
    />
  );
}

/** A context threshold as shown: `300,000` tokens or `40%` of the window; '' for none. */
export function contextLimitText(value: unknown): string {
  if (typeof value !== 'number' && typeof value !== 'string') return '';
  const share = contextShare(value);
  if (share !== null) return shareText(share);
  return typeof value === 'number' ? value.toLocaleString('en-US') : value;
}

/** What was typed as a context threshold: `300,000`, `300k`, `1.2m` or `40%`; undefined when it is neither. */
export function parseContextLimit(text: string): number | string | undefined {
  const t = text.trim().toLowerCase();
  const share = /^(\d+(?:\.\d+)?)\s*%$/.exec(t);
  if (share) return shareText(Number(share[1]) / 100);
  const tokens = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(t.replace(/(\d)[, _](?=\d{3}(?!\d))/g, '$1'));
  if (!tokens) return undefined;
  return Math.round(Number(tokens[1]) * { '': 1, k: 1000, m: 1_000_000 }[tokens[2] as '' | 'k' | 'm']);
}

/**
 * A context threshold (VM-1730, VM-2780): one field for tokens (`300,000`, `300k`) or a share of the model's context
 * window (`40%`). Emptied it is null (no threshold) where the key allows it; text that is no value stages nothing.
 */
export function ContextBox({
  value,
  onChange,
  label,
  nullable = false,
  disabled,
}: {
  value: unknown;
  onChange: (v: unknown) => void;
  label: string;
  nullable?: boolean;
  disabled?: boolean | undefined;
}) {
  const [draft, setDraft] = useState<{ text: string; before: unknown } | null>(null);
  const read = (text: string) => (nullable && text.trim() === '' ? null : parseContextLimit(text));
  const bad = draft !== null && read(draft.text) === undefined;
  return (
    <input
      type="text"
      aria-label={label}
      aria-invalid={bad || undefined}
      title="Tokens, e.g. 300,000 or 300k, or a share of the context window, e.g. 40%"
      placeholder={nullable ? 'none' : undefined}
      value={draft?.text ?? contextLimitText(value)}
      disabled={disabled}
      spellCheck={false}
      onChange={(e) => {
        const before = draft ? draft.before : value;
        setDraft({ text: e.target.value, before });
        const v = read(e.target.value);
        // Never the half-typed number before it (VM-2522).
        onChange(v === undefined ? before : v);
      }}
      onBlur={() => setDraft(null)}
      className={`${FIELD} w-full min-w-0 max-w-28 font-mono ${bad ? 'border-red' : ''}`}
    />
  );
}

function TextBox({
  value,
  onChange,
  label,
  placeholder,
  mono = true,
  multiline = false,
  disabled,
  role,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  placeholder?: string | undefined;
  mono?: boolean;
  multiline?: boolean;
  disabled?: boolean | undefined;
  role?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? value;
  const common = {
    'aria-label': label,
    value: shown,
    placeholder,
    disabled,
    onBlur: () => setDraft(null),
  };
  return multiline ? (
    <textarea
      {...common}
      data-edit-tracked
      rows={Math.min(8, Math.max(2, shown.split('\n').length))}
      onChange={(e) => {
        setDraft(e.target.value);
        onChange(e.target.value);
      }}
      className={`${FIELD} h-auto w-full py-1.5 ${mono ? 'font-mono text-[12px]' : ''}`}
    />
  ) : (
    <input
      {...common}
      type="text"
      role={role}
      spellCheck={false}
      onChange={(e) => {
        setDraft(e.target.value);
        onChange(e.target.value);
      }}
      className={`${FIELD} w-full max-w-[420px] ${mono ? 'font-mono text-[12px]' : ''}`}
    />
  );
}

type PolicyRule = {
  when: Record<string, unknown>;
  set: { provider?: string; model?: string; effort?: string };
  reason: string;
};

const ordinal = (n: number) => {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${tail}`;
};

/** A model rule's conditions in words (VM-2780): "dev runs, from the 3rd attempt". */
export function ruleConditionText(when: Readonly<Record<string, unknown>>): string {
  const list = (key: string) =>
    Array.isArray(when[key]) && when[key].length ? (when[key] as unknown[]).map(String) : null;
  const or = (items: string[]) =>
    items.length > 1 ? `${items.slice(0, -1).join(', ')} or ${items.at(-1)}` : (items[0] ?? '');
  const known = ['modes', 'providers', 'types', 'labels', 'sizes', 'min_attempts', 'min_budget_pct'];
  const modes = list('modes');
  const providers = list('providers');
  const types = list('types');
  const labels = list('labels');
  const sizes = list('sizes');
  const { min_attempts: attempts, min_budget_pct: budget } = when;
  return [
    modes ? `${or(modes)} runs` : 'every run',
    providers ? `on ${or(providers.map(providerName))}` : null,
    types ? `${or(types)} tasks` : null,
    labels ? `label ${or(labels)}` : null,
    sizes ? `size ${or(sizes)}` : null,
    // `min_attempts` counts the attempts before this run.
    typeof attempts === 'number' && attempts > 0 ? `from the ${ordinal(attempts + 1)} attempt` : null,
    typeof budget === 'number' ? `once ${budget}% of the daily budget is spent` : null,
    ...Object.keys(when)
      .filter((k) => !known.includes(k))
      .map((k) => `${k} ${JSON.stringify(when[k])}`),
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * `model_policy.rules` (task VM-100): one card per rule in order — its reason, its conditions (in words, edited as
 * JSON: modes, providers, types, labels, sizes, min_attempts, min_budget_pct) and what it sets with the provider, model (searchable picker, that
 * provider's catalog) and effort pickers; rules move up/down, are added and removed.
 */
function PolicyRules({
  value,
  onChange,
  label,
  disabled,
}: {
  value: unknown;
  onChange: (v: unknown) => void;
  label: string;
  disabled?: boolean | undefined;
}) {
  const rules = (Array.isArray(value) ? value : []) as PolicyRule[];
  const put = (i: number, rule: PolicyRule) => onChange(rules.map((r, j) => (j === i ? rule : r)));
  const setField = (i: number, key: 'provider' | 'model' | 'effort', v: string) => {
    const set = { ...rules[i]!.set };
    if (v) set[key] = v;
    else delete set[key];
    put(i, { ...rules[i]!, set });
  };
  const move = (i: number, d: -1 | 1) => {
    const next = [...rules];
    [next[i], next[i + d]] = [next[i + d]!, next[i]!];
    onChange(next);
  };
  return (
    <div className="flex w-full max-w-[640px] flex-col gap-2" role="group" aria-label={label}>
      {rules.map((r, i) => {
        const n = `${label} ${i + 1}`;
        const provider = (PROVIDERS as readonly string[]).includes(r.set.provider ?? '')
          ? (r.set.provider as Provider)
          : null;
        return (
          <div key={i} className="flex flex-col gap-2 rounded-md border border-bd p-2.5" data-rule={i}>
            <div className="flex min-w-0 items-center gap-2">
              <span className="font-mono text-[12px] text-tx3">{i + 1}</span>
              <input
                aria-label={`${n}: reason`}
                className={`${FIELD} min-w-0 flex-1`}
                value={r.reason}
                maxLength={200}
                disabled={disabled}
                onChange={(e) => put(i, { ...r, reason: e.target.value })}
              />
              <Button square label={`Move ${n} up`} disabled={disabled || i === 0} onClick={() => move(i, -1)}>
                <ArrowUp size={14} aria-hidden="true" />
              </Button>
              <Button
                square
                label={`Move ${n} down`}
                disabled={disabled || i === rules.length - 1}
                onClick={() => move(i, 1)}
              >
                <ArrowDown size={14} aria-hidden="true" />
              </Button>
              <Button
                square
                kind="danger"
                label={`Remove ${n}`}
                disabled={disabled}
                onClick={() => onChange(rules.filter((_, j) => j !== i))}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            </div>
            <div className="flex min-w-0 items-start gap-2 text-[12px] text-tx2">
              <span className="w-12 shrink-0 pt-2">when</span>
              <div className="min-w-0 flex-1">
                <JsonInput
                  value={r.when}
                  onChange={(w) => put(i, { ...r, when: (w ?? {}) as Record<string, unknown> })}
                  label={`${n}: conditions`}
                  words={ruleConditionText(r.when)}
                  disabled={disabled}
                />
              </div>
            </div>
            {/* Provider and effort side by side, the model below at full width: no select wraps alone (VM-734). */}
            <div className="flex min-w-0 flex-wrap items-start gap-2 text-[12px] text-tx2">
              <span className="w-12 shrink-0 pt-2">set</span>
              {/* The two selects share a row; too narrow (phones) they stack at full width, never one alone (VM-745). */}
              <span className="flex min-w-0 flex-1 flex-wrap gap-2">
                <SelectBox
                  grow
                  value={r.set.provider ?? ''}
                  options={['', ...PROVIDERS]}
                  labels={{ '': 'provider: keep' }}
                  onChange={(v) => setField(i, 'provider', v)}
                  label={`${n}: provider`}
                  disabled={disabled}
                />
                <SelectBox
                  grow
                  value={r.set.effort ?? ''}
                  options={['', ...(provider ? PROVIDER_EFFORTS[provider] : EFFORTS)]}
                  labels={{ '': 'effort: keep' }}
                  onChange={(v) => setField(i, 'effort', v)}
                  label={`${n}: effort`}
                  disabled={disabled}
                />
              </span>
              <ModelPicker
                value={r.set.model ?? ''}
                onChange={(v) => setField(i, 'model', v.trim())}
                provider={provider}
                label={`${n}: model`}
                placeholder="model: keep"
                disabled={disabled}
                className="min-w-0 basis-full pl-14"
                inputClassName={FIELD}
              />
            </div>
          </div>
        );
      })}
      <span>
        <Button
          disabled={disabled || rules.length >= 50}
          onClick={() => onChange([...rules, { when: { modes: ['dev'] }, set: {}, reason: 'new rule' }])}
        >
          <Plus size={14} aria-hidden="true" /> Add rule
        </Button>
      </span>
    </div>
  );
}

function SelectBox({
  value,
  options,
  onChange,
  label,
  labels,
  disabled,
  grow = false,
}: {
  value: string;
  options: readonly string[];
  onChange: (v: string) => void;
  label: string;
  labels?: Record<string, string>;
  disabled?: boolean | undefined;
  /** Share the row's width with its siblings (each at least 9rem, wrapping below that) instead of sizing to the text. */
  grow?: boolean;
}) {
  const all = options.includes(value) ? options : [value, ...options];
  // The browser's own arrow is hidden and drawn like the ModelPicker's (same chevron, place and padding), so a
  // select next to a model combobox looks like one control family (VM-745).
  return (
    <span className={`relative inline-flex max-w-[320px] min-w-0 items-center ${grow ? 'flex-1 basis-36' : ''}`}>
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={`${FIELD} ${grow ? 'w-full' : ''} max-w-full cursor-pointer appearance-none pr-8 disabled:cursor-default`}
      >
        {all.map((o) => (
          <option key={o} value={o}>
            {labels?.[o] ?? o}
          </option>
        ))}
      </select>
      <span className="pointer-events-none absolute right-1 flex h-6 w-6 items-center justify-center text-tx3">
        <ChevronDown size={14} aria-hidden="true" />
      </span>
    </span>
  );
}

/**
 * `select` options: ≤ 4 as a segmented control, more as a dropdown. `hints` (VM-1724): one line per option under the
 * control, the chosen one in the text colour.
 */
function Choice({
  value,
  options,
  onChange,
  label,
  labels,
  hints,
  disabled,
}: {
  value: string;
  options: readonly string[];
  onChange: (v: string) => void;
  label: string;
  labels?: Readonly<Record<string, string>>;
  hints?: Readonly<Record<string, string>> | undefined;
  disabled?: boolean | undefined;
}) {
  const control =
    options.length <= 4 && options.includes(value) ? (
      <Segmented
        value={value}
        options={options}
        onChange={onChange}
        label={label}
        labels={labels}
        disabled={!!disabled}
      />
    ) : (
      <SelectBox
        value={value}
        options={options}
        onChange={onChange}
        label={label}
        labels={labels}
        disabled={disabled}
      />
    );
  const lines = hints ? options.filter((o) => hints[o]) : [];
  if (!lines.length) return control;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      {control}
      <ul className="flex max-w-[60ch] min-w-0 flex-col gap-0.5 text-[12px]" data-testid="choice-hints">
        {lines.map((o) => (
          <li key={o} className={`break-words ${o === value ? 'text-tx' : 'text-tx3'}`} data-option={o}>
            <span className="font-medium">{labels?.[o] ?? o}</span>: {hints![o]}
          </li>
        ))}
      </ul>
    </div>
  );
}

function DurationInput({
  value,
  base,
  onChange,
  label,
  disabled,
}: {
  value: number;
  base: DurationBase;
  onChange: (v: number) => void;
  label: string;
  disabled?: boolean | undefined;
}) {
  const split = splitDuration(value, base);
  const [unit, setUnit] = useState(split.unit);
  const units = DURATION_UNITS[base];
  const u = units.find((x) => x.unit === unit) ?? units[0]!;
  const amount = value / u.factor;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <NumberBox
        key={u.unit}
        value={Number.isInteger(amount) ? amount : Number(amount.toFixed(2))}
        stored={value}
        onRestore={onChange}
        onChange={(n) => onChange(Math.round(n * u.factor))}
        label={label}
        min={0}
        disabled={disabled}
      />
      {units.length > 1 ? (
        <select
          aria-label={`${label} unit`}
          value={u.unit}
          disabled={disabled}
          onChange={(e) => setUnit(e.target.value)}
          className={`${FIELD} w-[84px]`}
        >
          {units.map((x) => (
            <option key={x.unit} value={x.unit}>
              {x.label}
            </option>
          ))}
        </select>
      ) : (
        <span className="text-[12px] text-tx3">days</span>
      )}
      <span className="flex gap-1 max-md:hidden">
        {DURATION_PRESETS[base].map((p) => (
          <button
            key={p}
            type="button"
            disabled={disabled}
            aria-pressed={p === value}
            onClick={() => {
              setUnit(splitDuration(p, base).unit);
              onChange(p);
            }}
            className={`h-6 rounded border px-1.5 font-mono text-[11px] ${
              p === value ? 'border-ac text-ac' : 'border-bd text-tx3 hover:text-tx'
            }`}
          >
            {durationLabel(p, base)}
          </button>
        ))}
      </span>
    </span>
  );
}

const RANGE = /^(\d\d:\d\d)-(\d\d:\d\d)$/;

function TimeRange({
  value,
  onChange,
  label,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  disabled?: boolean | undefined;
}) {
  const m = RANGE.exec(value);
  const [from, to] = m ? [m[1]!, m[2]!] : ['', ''];
  // 120 px like the single time input: "11:00 PM" and the picker icon fit in a 12-hour locale (VM-355).
  return (
    <span className="flex items-center gap-1.5">
      <input
        type="time"
        aria-label={`${label} from`}
        value={from}
        disabled={disabled}
        onChange={(e) => e.target.value && onChange(`${e.target.value}-${to || e.target.value}`)}
        className={`${FIELD} w-[120px] font-mono`}
      />
      <span className="text-tx3">–</span>
      <input
        type="time"
        aria-label={`${label} to`}
        value={to}
        disabled={disabled}
        onChange={(e) => e.target.value && onChange(`${from || e.target.value}-${e.target.value}`)}
        className={`${FIELD} w-[120px] font-mono`}
      />
    </span>
  );
}

/**
 * Whether a blurred field was left within the page: a list field then adds the typed entry, also right before a click on
 * Save (VM-2714). Another window or browser tab coming to the front blurs it too, but it stays the active element.
 */
export const leftField = (field: Element): boolean => field.ownerDocument.activeElement !== field;

/**
 * Checkboxes with a description per option (VM-870: the gates). Values the options lack (custom gates, a newer
 * master's) are listed as custom and stay listed once unchecked; new custom values are added below.
 */
function CheckList({
  value,
  options,
  labels,
  descriptions,
  initialCustom,
  onChange,
  label,
  disabled,
}: {
  value: readonly (string | number)[];
  options: readonly string[];
  labels?: Readonly<Record<string, string>> | undefined;
  descriptions: Readonly<Record<string, string>>;
  initialCustom: readonly (string | number)[];
  onChange: (v: (string | number)[]) => void;
  label: string;
  disabled?: boolean | undefined;
}) {
  const [custom, setCustom] = useState<(string | number)[]>(() => [...initialCustom]);
  const [draft, setDraft] = useState('');
  const add = () => {
    const v = draft.trim();
    if (!v) return;
    if (!options.includes(v) && !custom.includes(v)) setCustom((c) => [...c, v]);
    if (!value.includes(v)) onChange([...value, v]);
    setDraft('');
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5" role="group" aria-label={label}>
      <ul className="flex min-w-0 flex-col gap-1">
        {[...options, ...custom].map((o) => {
          const known = options.includes(String(o));
          const on = value.includes(o);
          return (
            <li key={String(o)} className="min-w-0">
              <label className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md px-1 py-1 hover:bg-s2 max-md:py-2">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={on}
                  disabled={disabled}
                  onChange={() => onChange(on ? value.filter((v) => v !== o) : [...value, o])}
                />
                <span className="flex min-w-0 flex-col">
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <span className="text-[13px] text-tx">{labels?.[String(o)] ?? String(o)}</span>
                    <span className="font-mono text-[11px] text-tx3 [overflow-wrap:anywhere]">{String(o)}</span>
                  </span>
                  <span className="text-[12px] text-tx3">
                    {known
                      ? descriptions[String(o)]
                      : 'Custom gate: agents name it in vibem approve-request and wait for your approval.'}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <span className="flex max-w-[420px] gap-1.5">
        <input
          type="text"
          data-role="chip-input"
          aria-label={`Add a custom value to ${label}`}
          placeholder="Custom gate, e.g. send_email"
          value={draft}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => leftField(e.currentTarget) && add()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeKey(e)) {
              e.preventDefault();
              add();
            }
          }}
          className={`${FIELD} flex-1 font-mono text-[12px]`}
        />
        <Button onClick={add} disabled={disabled || !draft.trim()}>
          Add
        </Button>
      </span>
    </div>
  );
}

function ChipsInput({
  value,
  options,
  labels,
  descriptions,
  onChange,
  label,
  disabled,
}: {
  value: readonly (string | number)[];
  options?: readonly string[] | undefined;
  /** Human names (VM-734): shown in the UI font; raw values stay mono. */
  labels?: Readonly<Record<string, string>> | undefined;
  /** A line per option (VM-870): the options become a checkbox list. */
  descriptions?: Readonly<Record<string, string>> | undefined;
  onChange: (v: (string | number)[]) => void;
  label: string;
  disabled?: boolean | undefined;
}) {
  const [draft, setDraft] = useState('');
  // Values this page's option list does not know (a newer master) stay as chips, even once switched off (VM-342).
  const [unknownValues] = useState(() => (options ? value.filter((v) => !options.includes(String(v))) : []));
  if (options && descriptions) {
    return (
      <CheckList
        value={value}
        options={options}
        labels={labels}
        descriptions={descriptions}
        initialCustom={unknownValues}
        onChange={onChange}
        label={label}
        disabled={disabled}
      />
    );
  }
  if (options) {
    return (
      <span className="flex flex-wrap gap-1.5" role="group" aria-label={label}>
        {[...options, ...unknownValues].map((o) => {
          const unknownOption = !options.includes(String(o));
          const on = value.includes(o);
          return (
            <button
              key={String(o)}
              type="button"
              aria-pressed={on}
              disabled={disabled}
              title={unknownOption ? 'unknown to this page' : undefined}
              data-unknown-option={unknownOption ? '' : undefined}
              onClick={() => onChange(on ? value.filter((v) => v !== o) : [...value, o])}
              className={`h-7 rounded-md border px-2 max-md:h-9 ${labels?.[String(o)] ? 'text-[12px]' : 'font-mono text-[11px]'} ${
                on
                  ? 'border-ac bg-[color-mix(in_srgb,var(--ac)_12%,transparent)] text-tx'
                  : 'border-bd text-tx3 hover:text-tx'
              }`}
            >
              {labels?.[String(o)] ?? o}
              {unknownOption ? <span className="ml-1 font-sans text-tx3">unknown to this page</span> : null}
            </button>
          );
        })}
      </span>
    );
  }
  const numeric = value.length > 0 && value.every((v) => typeof v === 'number');
  const add = () => {
    const parts = draft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const items = parts.map((p) => (numeric && Number.isFinite(Number(p)) ? Number(p) : p));
    onChange([...value, ...items.filter((i) => !value.includes(i))]);
    setDraft('');
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-h-6 flex-wrap gap-1.5">
        {value.length === 0 ? <span className="text-[12px] text-tx3">none</span> : null}
        {value.map((t) => (
          <Tag
            key={String(t)}
            removeLabel={`Remove ${t}`}
            onRemove={disabled ? undefined : () => onChange(value.filter((x) => x !== t))}
          >
            {String(t)}
          </Tag>
        ))}
      </div>
      <span className="flex max-w-[420px] gap-1.5">
        <input
          type="text"
          data-role="chip-input"
          aria-label={`Add to ${label}`}
          placeholder="Add… (comma-separated)"
          value={draft}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => leftField(e.currentTarget) && add()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeKey(e)) {
              e.preventDefault();
              add();
            }
          }}
          className={`${FIELD} flex-1 font-mono text-[12px]`}
        />
        <Button onClick={add} disabled={disabled || !draft.trim()}>
          Add
        </Button>
      </span>
    </div>
  );
}

export function TimeRanges({
  value,
  onChange,
  label,
  disabled,
}: {
  value: readonly string[];
  onChange: (v: string[]) => void;
  label: string;
  disabled?: boolean | undefined;
}) {
  return (
    <div className="flex flex-col gap-1.5" role="group" aria-label={label}>
      {value.length === 0 ? <span className="text-[12px] text-tx3">none — any time</span> : null}
      {value.map((r, i) => (
        // The key is the place, not the value: a new key per change would mount a new input mid-typing (VM-2521).
        <span key={i} className="flex items-center gap-1.5">
          <TimeRange
            value={r}
            label={`${label} ${i + 1}`}
            disabled={disabled}
            onChange={(v) => onChange(value.map((x, j) => (j === i ? v : x)))}
          />
          <Button
            square
            label={`Remove window ${i + 1}`}
            disabled={disabled}
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        </span>
      ))}
      <span>
        <Button disabled={disabled} onClick={() => onChange([...value, '09:00-18:00'])}>
          <Plus size={13} aria-hidden="true" /> Add window
        </Button>
      </span>
    </div>
  );
}

/**
 * Why a typed value cannot be saved, or null. A pasted secret (`{"value"}`) is no secret name yet: the master stores it
 * and puts the name in its place before it checks the setting (VM-2989).
 */
export function settingProblem(path: string, kind: SettingControl['kind'], v: unknown): string | null {
  if (kind === 'secret' && typeof v === 'object' && v !== null && 'value' in v) {
    const text = String(v.value).trim();
    return !text ? 'paste a value' : text.length > SECRET_VALUE_MAX ? 'the value is too long' : null;
  }
  return validateSetting(path, v);
}

/** The secret a row had before a value was typed over it: the last one chosen, else (an edit kept from before) the stored one. */
export function secretBeforePaste(value: unknown, last: string | null | undefined, saved: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return null;
  return last !== undefined ? last : typeof saved === 'string' ? saved : null;
}

/**
 * A secret-name setting: pick a vault secret (or none), or paste a value in place — staged as `{"value"}` and stored
 * in the vault by the master on save (inline secrets, task VM-67). An emptied box and "Use existing secret" give the
 * secret chosen before back (VM-2611); only choosing none in the list clears it.
 */
function SecretPicker({
  value,
  saved,
  onChange,
  label,
  nullLabel,
  disabled,
}: {
  value: unknown;
  /** The stored value, for a pasted one kept from before this row was shown. */
  saved?: unknown;
  onChange: (v: unknown) => void;
  label: string;
  nullLabel: string;
  disabled?: boolean | undefined;
}) {
  const pasted = typeof value === 'object' && value !== null && 'value' in value ? String(value.value) : null;
  const [pasting, setPasting] = useState(pasted !== null);
  const last = useRef<string | null | undefined>(undefined);
  const before = secretBeforePaste(value, last.current, saved);
  useEffect(() => {
    last.current = before;
  }, [before]);
  // Saved or undone: the row shows the secret it names, not an empty box. An emptied box stays for the next value.
  const typed = useRef(false);
  useEffect(() => {
    if (typed.current && pasted === null) setPasting(false);
    typed.current = pasted !== null;
  }, [pasted]);
  const secrets = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: readSecrets,
  });
  const name = typeof value === 'string' ? value : null;
  const names = (secrets.data ?? []).map((s) => s.name);
  if (name && !names.includes(name)) names.unshift(name);
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {pasting ? (
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${label}: paste the value`}
          placeholder="Paste value (stored in the vault)"
          value={pasted ?? ''}
          disabled={disabled}
          onChange={(e) => {
            if (!e.target.value) typed.current = false;
            onChange(e.target.value ? { value: e.target.value } : before);
          }}
          className={`${FIELD} max-w-[320px] font-mono text-[12px]`}
        />
      ) : (
        <select
          aria-label={label}
          value={name ?? ''}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value || null)}
          className={`${FIELD} max-w-[320px] font-mono text-[12px]`}
        >
          <option value="">{nullLabel}</option>
          {names.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      )}
      <Button
        disabled={disabled}
        onClick={() => {
          if (pasting && pasted !== null) onChange(before);
          setPasting((p) => !p);
        }}
      >
        {pasting ? 'Use existing secret' : 'Paste value'}
      </Button>
    </span>
  );
}

function AccountPicker({
  value,
  multiple,
  onChange,
  label,
  disabled,
  empty = 'no order — by priority',
}: {
  value: unknown;
  multiple: boolean;
  onChange: (v: unknown) => void;
  label: string;
  disabled?: boolean | undefined;
  /** What an empty list means (VM-503: a mode's list falls back to the common order). */
  empty?: string | undefined;
}) {
  const accounts = useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
  });
  const names = (accounts.data ?? []).map((a) => a.name);
  // The account's colour beside its name (task VM-348); a name no account has gets no dot (see the missing list).
  const colorOf = (n: string) => accounts.data?.find((a) => a.name === n)?.color;
  if (!multiple) {
    const one = typeof value === 'string' ? value : '';
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        {colorOf(one) !== undefined ? <AccountDot color={colorOf(one)} size={10} /> : null}
        <SelectBox
          value={one}
          options={['', ...names]}
          labels={{ '': 'none' }}
          onChange={(v) => onChange(v || null)}
          label={label}
          disabled={disabled}
        />
      </span>
    );
  }
  const list = Array.isArray(value) ? (value as string[]) : [];
  const rest = names.filter((n) => !list.includes(n));
  const move = (i: number, d: number) => {
    const next = [...list];
    const [x] = next.splice(i, 1);
    next.splice(i + d, 0, x!);
    onChange(next);
  };
  return (
    <div className="flex flex-col gap-1" role="group" aria-label={label}>
      <ol className="flex flex-col gap-1">
        {list.length === 0 ? <li className="text-[12px] text-tx3">{empty}</li> : null}
        {list.map((n, i) => (
          <li key={n} className="flex items-center gap-1.5">
            <span className="w-5 text-right font-mono text-[11px] text-tx3">{i + 1}</span>
            {colorOf(n) !== undefined ? <AccountDot color={colorOf(n)} /> : null}
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-tx">{n}</span>
            <Button square label={`Move ${n} up`} disabled={disabled || i === 0} onClick={() => move(i, -1)}>
              <ArrowUp size={13} aria-hidden="true" />
            </Button>
            <Button
              square
              label={`Move ${n} down`}
              disabled={disabled || i === list.length - 1}
              onClick={() => move(i, 1)}
            >
              <ArrowDown size={13} aria-hidden="true" />
            </Button>
            <Button
              square
              label={`Remove ${n}`}
              disabled={disabled}
              onClick={() => onChange(list.filter((x) => x !== n))}
            >
              <X size={13} aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ol>
      {rest.length ? (
        <select
          aria-label={`Add to ${label}`}
          value=""
          disabled={disabled}
          onChange={(e) => e.target.value && onChange([...list, e.target.value])}
          className={`${FIELD} max-w-[260px]`}
        >
          <option value="">Add account…</option>
          {rest.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}

function NodePicker(props: {
  value: unknown;
  onChange: (v: unknown) => void;
  label: string;
  disabled?: boolean | undefined;
}) {
  const nodes = useQuery({
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
  });
  const names = (nodes.data ?? []).map((n) => n.name);
  return (
    <SelectBox
      value={typeof props.value === 'string' ? props.value : ''}
      options={['', ...names]}
      labels={{ '': 'any node' }}
      onChange={(v) => props.onChange(v || null)}
      label={props.label}
      disabled={props.disabled}
    />
  );
}

/** A configured git provider by name (VM-732); a name no provider has any more stays selectable as it is. */
function GitProviderPicker(props: {
  value: unknown;
  onChange: (v: unknown) => void;
  label: string;
  disabled?: boolean | undefined;
  gitea: boolean;
  nullLabel: string;
}) {
  const providers = useGitProviders();
  const current = typeof props.value === 'string' ? props.value : '';
  const names = (providers.data ?? []).filter((g) => !props.gitea || g.kind === 'gitea').map((g) => g.name);
  const options = ['', ...names, ...(current && !names.includes(current) ? [current] : [])];
  return (
    <SelectBox
      value={current}
      options={options}
      labels={{
        '': props.nullLabel,
        ...(current && !names.includes(current) ? { [current]: `${current} (unknown)` } : {}),
      }}
      onChange={(v) => props.onChange(v || null)}
      label={props.label}
      disabled={props.disabled}
    />
  );
}

function ProjectPicker(props: {
  value: unknown;
  onChange: (v: unknown) => void;
  label: string;
  disabled?: boolean | undefined;
  multiple?: boolean | undefined;
}) {
  const projects = useProjects();
  const slugs = (projects.data ?? []).map((p) => p.slug);
  if (props.multiple) {
    // Toggle chips of the projects (VM-561); a slug no project has any more stays as an 'unknown' chip.
    if (!projects.data) return <span className="text-[12px] text-tx3">Loading projects…</span>;
    return (
      <ChipsInput
        value={Array.isArray(props.value) ? (props.value as string[]) : []}
        options={slugs}
        onChange={props.onChange}
        label={props.label}
        disabled={props.disabled}
      />
    );
  }
  return (
    <SelectBox
      value={typeof props.value === 'string' ? props.value : ''}
      options={['', ...slugs]}
      labels={{ '': 'none' }}
      onChange={(v) => props.onChange(v || null)}
      label={props.label}
      disabled={props.disabled}
    />
  );
}

function timezones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
}

/** Who files the issue, as the start of a rule's sentence. */
const INTAKE_WHO: Record<IssueTrustLevel, string> = {
  owner: 'The repo owner',
  collaborator: 'Collaborators',
  contributor: 'Past contributors',
  anyone: 'Everyone',
};
/** What happens, as its end; `auto` in two: where the task goes is part of the choice. */
const INTAKE_THEN = {
  backlog: 'becomes a task at once',
  ready: 'becomes a ready task',
  confirm: 'you are asked first',
  ignore: 'is ignored',
};
type IntakeThen = keyof typeof INTAKE_THEN;
const intakeThen = (r: IssueIntakeRule): IntakeThen => (r.mode === 'auto' ? (r.status ?? 'backlog') : r.mode);

/** The further conditions of a rule, set as JSON only; null = none. */
function intakeOnly(r: IssueIntakeRule): string | null {
  const parts = [
    r.labels?.length ? `with the label ${r.labels.join(' or ')}` : '',
    r.repos?.length ? `in ${r.repos.join(' or ')}` : '',
    r.trust === 'contributor' && (r.min_merged_prs ?? 1) > 1 ? `from ${r.min_merged_prs} merged pull requests` : '',
  ].filter(Boolean);
  return parts.length ? `Only ${parts.join(', ')}` : null;
}

/** A rule for everybody without a further condition: the rules after it never match. */
const intakeCatchAll = (r: IssueIntakeRule) => r.trust === 'anyone' && !intakeOnly(r);

/**
 * `integrations.issue_intake.rules` (VM-2803): one line per rule in words, tried from the top, with a select for who
 * and one for what happens. Labels, repos and the order are JSON, in expert mode behind a link.
 */
function IntakeRules({
  value,
  onChange,
  label,
  disabled,
}: {
  value: unknown;
  onChange: (v: unknown) => void;
  label: string;
  disabled?: boolean | undefined;
}) {
  const expert = useKitMode() !== 'simple';
  const rules = (Array.isArray(value) ? value : []) as IssueIntakeRule[];
  const put = (i: number, rule: IssueIntakeRule) => onChange(rules.map((r, j) => (j === i ? rule : r)));
  const setThen = (i: number, then: IntakeThen) => {
    const { status: _status, ...rest } = rules[i]!;
    put(i, then === 'confirm' || then === 'ignore' ? { ...rest, mode: then } : { ...rest, mode: 'auto', status: then });
  };
  const add = () => {
    const last = rules.findIndex(intakeCatchAll);
    const at = last < 0 ? rules.length : last;
    const free = (['collaborator', 'contributor', 'owner'] as const).find((t) => !rules.some((r) => r.trust === t));
    onChange([...rules.slice(0, at), { trust: free ?? 'contributor', mode: 'confirm' }, ...rules.slice(at)]);
  };
  return (
    <div className="flex w-full max-w-[640px] min-w-0 flex-col gap-2 max-md:gap-4" role="group" aria-label={label}>
      {rules.map((r, i) => {
        const n = `${label} ${i + 1}`;
        const only = intakeOnly(r);
        return (
          <div key={i} className="flex min-w-0 flex-col gap-1" data-rule={i}>
            <div className="flex min-w-0 items-start gap-2">
              <span className="flex min-w-0 flex-1 flex-wrap gap-2">
                <SelectBox
                  grow
                  value={r.trust}
                  options={ISSUE_TRUST_LEVELS}
                  labels={{ ...INTAKE_WHO, ...(i > 0 ? { anyone: 'Everyone else' } : {}) }}
                  onChange={(v) => put(i, { ...r, trust: v as IssueTrustLevel })}
                  label={`${n}: who`}
                  disabled={disabled}
                />
                <SelectBox
                  grow
                  value={intakeThen(r)}
                  options={Object.keys(INTAKE_THEN)}
                  labels={INTAKE_THEN}
                  onChange={(v) => setThen(i, v as IntakeThen)}
                  label={`${n}: what happens`}
                  disabled={disabled}
                />
              </span>
              <Button
                square
                label={`Remove ${n}`}
                disabled={disabled}
                onClick={() => onChange(rules.filter((_, j) => j !== i))}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            </div>
            {only ? <span className="text-[12px] [overflow-wrap:anywhere] text-tx3">{only}</span> : null}
          </div>
        );
      })}
      {rules.some(intakeCatchAll) ? null : (
        <span className="text-[12px] text-tx3">
          {rules.length ? 'Issues of everyone else are ignored.' : 'No rule: every new issue is ignored.'}
        </span>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <Button disabled={disabled || rules.length >= 50} onClick={add}>
          <Plus size={14} aria-hidden="true" /> Add rule
        </Button>
        {expert ? <JsonInput link value={value} onChange={onChange} label={label} disabled={disabled} /> : null}
      </div>
    </div>
  );
}

function JsonInput({
  value,
  onChange,
  label,
  words,
  link = false,
  disabled,
}: {
  value: unknown;
  onChange: (v: unknown) => void;
  label: string;
  /** The value in words, shown instead of its JSON until it is edited. */
  words?: string;
  /** Closed it is only a text link: the value is shown by the form it belongs to. */
  link?: boolean;
  disabled?: boolean | undefined;
}) {
  const [text, setText] = useState<string | null>(null);
  let parsed: { ok: true; value: unknown } | { ok: false } = { ok: false };
  if (text !== null) {
    try {
      parsed = { ok: true, value: text.trim() === '' ? null : JSON.parse(text) };
    } catch {
      parsed = { ok: false };
    }
  }
  if (text === null && link) {
    return (
      <button
        type="button"
        className="text-[12px] text-blue hover:underline disabled:opacity-50 max-md:min-h-11"
        disabled={disabled}
        onClick={() => setText(editText(value))}
      >
        Edit as JSON
      </button>
    );
  }
  if (text === null) {
    return (
      <span className="flex min-w-0 items-center gap-2">
        {/* Wraps (up to three lines) instead of an ellipsis: a rule's conditions are short JSON (VM-734). */}
        <span
          className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${words ? 'text-[13px] text-tx' : 'line-clamp-3 font-mono text-[12px] text-tx2'}`}
          title={showValue(value)}
        >
          {words ?? displayValue('', value)}
        </span>
        <Button disabled={disabled} onClick={() => setText(editText(value))}>
          Edit as JSON
        </Button>
      </span>
    );
  }
  return (
    <div className="flex w-full flex-col gap-1.5">
      <textarea
        aria-label={`${label} as JSON`}
        value={text}
        rows={Math.min(12, Math.max(3, text.split('\n').length))}
        onChange={(e) => setText(e.target.value)}
        className={`${FIELD} h-auto w-full py-2 font-mono text-[12px]`}
      />
      <span className="flex items-center gap-2">
        <span className="flex-1 text-[12px]">
          {parsed.ok ? null : <span className="text-red">Not valid JSON.</span>}
        </span>
        <Button onClick={() => setText(null)}>Cancel</Button>
        <Button
          kind="primary"
          disabled={!parsed.ok}
          onClick={() => {
            if (!parsed.ok) return;
            onChange(parsed.value);
            setText(null);
          }}
        >
          Apply
        </Button>
      </span>
    </div>
  );
}

/** The provider a model/effort control belongs to: `providerPath`, else the sibling `provider` key. */
function providerFor(path: string, control: SettingControl, ctx: SettingContext): Provider | null {
  const named = control.kind === 'model' ? control.providerPath : undefined;
  // A cell of the model table (`models.<row>.<provider>.*`, VM-1675): the provider is the column itself.
  const fromPath = /^models\.[^.]+\.([^.]+)\./.exec(path)?.[1];
  const p = named
    ? (PROVIDERS as readonly string[]).includes(named)
      ? named
      : ctx.valueOf(named)
    : (fromPath ?? ctx.valueOf(path.replace(/[^.]+$/, 'provider')));
  return typeof p === 'string' && (PROVIDERS as readonly string[]).includes(p) ? (p as Provider) : null;
}

/** The value of a nullable switch's choice (task VM-406): Default = null (follow), On = true, Off = false. */
export function triStateValue(choice: string): boolean | null {
  return choice === '' ? null : choice === 'on';
}

/** An optional feature's value that counts as off (VM-1740): unset, empty text, list or object, or a switch off. */
export function featureOff(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

/** The widget of one setting (`data-control` = the metadata control kind). */
export function SettingInput({
  path,
  meta,
  value,
  saved,
  onChange,
  ctx = NO_CONTEXT,
  disabled,
  compact = false,
}: {
  path: string;
  meta: SettingMeta;
  value: unknown;
  /** The stored value while `value` is an unsaved edit of it. */
  saved?: unknown;
  onChange: (v: unknown) => void;
  ctx?: SettingContext;
  disabled?: boolean | undefined;
  /** A cell of a table (VM-2775): the model picker fills it and keeps its hint in the hover title. */
  compact?: boolean;
}) {
  const c = meta.control;
  const label = meta.label;
  const plainChoices = useKitMode() === 'simple' ? PLAIN_CHOICES[path] : undefined;
  const nullable = settingNullable(path);
  const nullLabel = meta.nullLabel ?? 'not set';
  const fromText = (v: string) => onChange(v === '' && nullable ? null : v);
  // An optional feature while off (VM-1740): one line instead of its form until it is turned on.
  const [opened, setOpened] = useState(false);
  const toggled = nullable && !EMPTY_IS_NULL.has(c.kind) && c.kind !== 'switch';
  if (meta.feature && !opened && featureOff(value)) {
    return (
      <span data-control={c.kind} data-feature="off" className="flex min-h-8 min-w-0 items-center gap-2">
        <span className="text-[12px] text-tx3">Off</span>
        <Button
          label={`Turn on ${label}`}
          disabled={!!disabled}
          onClick={() => {
            if (toggled) onChange(firstValue(c, builtInValue(path)));
            else if (c.kind === 'switch') onChange(true);
            else setOpened(true);
          }}
        >
          Turn on
        </Button>
      </span>
    );
  }
  let widget: ReactNode;
  switch (c.kind) {
    case 'switch':
      // A nullable switch (task VM-406): null follows something else, so three states — Default (the state it follows,
      // like Settings › Notifications shows it), On, Off; Default stores null again.
      if (nullable) {
        const follows = meta.inherits ? ctx.valueOf(meta.inherits) : undefined;
        const dflt = typeof follows === 'boolean' ? `Default (${follows ? 'on' : 'off'})` : `Default: ${nullLabel}`;
        widget = (
          <Choice
            value={value === true ? 'on' : value === false ? 'off' : ''}
            options={['', 'on', 'off']}
            onChange={(v) => onChange(triStateValue(v))}
            label={label}
            labels={{ '': dflt, on: 'On', off: 'Off' }}
            disabled={disabled}
          />
        );
        break;
      }
      widget = (
        <Toggle
          on={value === true}
          label={label}
          onChange={onChange}
          disabled={disabled}
          danger={meta.risk === 'dangerous'}
        />
      );
      break;
    case 'select':
      // A stored `on`/`off` is a switch like every other yes or no (VM-2814).
      if (isOnOff(c)) {
        widget = (
          <Toggle
            on={value === 'on'}
            label={label}
            onChange={(v) => onChange(v ? 'on' : 'off')}
            disabled={disabled}
            danger={meta.risk === 'dangerous'}
          />
        );
        break;
      }
      widget = (
        <Choice
          value={String(value ?? '')}
          options={c.options}
          onChange={onChange}
          label={label}
          disabled={disabled}
          {...((plainChoices ?? c.labels) ? { labels: plainChoices ?? c.labels } : {})}
          hints={c.hints}
        />
      );
      break;
    case 'provider':
      widget = (
        <Choice
          value={String(value ?? '')}
          options={providerOptions(c)}
          onChange={onChange}
          label={label}
          disabled={disabled}
          labels={{ ...PROVIDER_NAMES, none: 'none' }}
        />
      );
      break;
    case 'effort': {
      const prov = providerFor(path, c, ctx);
      widget = (
        <SelectBox
          value={String(value ?? '')}
          options={prov ? PROVIDER_EFFORTS[prov] : EFFORTS}
          onChange={onChange}
          label={label}
          disabled={disabled}
          grow={compact}
        />
      );
      break;
    }
    case 'model': {
      // Task 560: searchable catalog dropdown, any other id may be typed (warned, checked on the next run).
      widget = (
        <ModelPicker
          value={typeof value === 'string' ? value : ''}
          onChange={fromText}
          provider={providerFor(path, c, ctx)}
          label={label}
          placeholder={meta.example ?? nullLabel}
          disabled={disabled}
          className={compact ? 'w-full' : 'w-[320px] max-w-full'}
          inputClassName={FIELD}
          compact={compact}
        />
      );
      break;
    }
    case 'slider': {
      const n = typeof value === 'number' ? value : c.min;
      widget = (
        <span className="flex w-full max-w-[420px] items-center gap-2">
          <input
            type="range"
            aria-label={`${label} slider`}
            min={c.min}
            max={c.max}
            step={c.step}
            value={Math.min(c.max, Math.max(c.min, n))}
            disabled={disabled}
            onChange={(e) => onChange(Number(e.target.value))}
            className="min-w-0 flex-1 accent-[var(--ac)]"
          />
          <NumberBox
            value={n}
            stored={value}
            onRestore={onChange}
            onChange={onChange}
            label={label}
            min={c.min}
            step={c.step}
            disabled={disabled}
          />
          {meta.unit ? <span className="text-[12px] text-tx3">{meta.unit}</span> : null}
        </span>
      );
      break;
    }
    case 'number':
      widget = (
        <span className="flex items-center gap-2">
          <NumberBox
            value={typeof value === 'number' ? value : (c.min ?? 0)}
            stored={value}
            onRestore={onChange}
            onChange={onChange}
            label={label}
            min={c.min}
            max={c.max}
            step={c.step}
            disabled={disabled}
          />
          {meta.unit ? <span className="text-[12px] text-tx3">{meta.unit}</span> : null}
          {/* The allowed range before saving (VM-2096): the master refuses anything outside it. */}
          {numberRange(c.min, c.max) ? (
            <span className="text-[12px] text-tx3" data-testid="number-range">
              {`(${numberRange(c.min, c.max)})`}
            </span>
          ) : null}
        </span>
      );
      break;
    case 'duration':
      widget = (
        <DurationInput
          value={typeof value === 'number' ? value : 0}
          base={c.unit}
          onChange={onChange}
          label={label}
          disabled={disabled}
        />
      );
      break;
    case 'time':
      widget = (
        <input
          type="time"
          aria-label={label}
          value={typeof value === 'string' ? value : ''}
          disabled={disabled}
          onChange={(e) => e.target.value && onChange(e.target.value)}
          className={`${FIELD} w-[120px] font-mono`}
        />
      );
      break;
    case 'time_range':
      widget = c.multiple ? (
        <TimeRanges
          value={Array.isArray(value) ? (value as string[]) : []}
          onChange={onChange}
          label={label}
          disabled={disabled}
        />
      ) : (
        <TimeRange
          value={typeof value === 'string' ? value : ''}
          onChange={onChange}
          label={label}
          disabled={disabled}
        />
      );
      break;
    case 'datetime':
      widget = (
        <input
          type="datetime-local"
          aria-label={label}
          value={localInput(value)}
          disabled={disabled}
          onChange={(e) => e.target.value && onChange(new Date(e.target.value).toISOString())}
          className={`${FIELD} w-[220px] font-mono`}
        />
      );
      break;
    case 'cron': {
      const human = typeof value === 'string' ? describeCron(value) : null;
      widget = (
        <span className="flex w-full flex-col gap-1">
          <TextBox
            value={typeof value === 'string' ? value : ''}
            onChange={fromText}
            label={label}
            placeholder="0 2 * * *"
            role="textbox"
            disabled={disabled}
          />
          <span className="text-[12px] text-tx3">{human ?? (value ? 'custom schedule' : nullLabel)}</span>
        </span>
      );
      break;
    }
    case 'chips':
      widget = (
        <ChipsInput
          value={Array.isArray(value) ? (value as (string | number)[]) : []}
          options={c.options}
          labels={c.labels}
          descriptions={c.descriptions}
          onChange={onChange}
          label={label}
          disabled={disabled}
        />
      );
      break;
    case 'secret':
      widget = (
        <SecretPicker
          value={value}
          saved={saved}
          onChange={onChange}
          label={label}
          nullLabel={nullLabel}
          disabled={disabled}
        />
      );
      break;
    case 'account':
      widget = (
        <AccountPicker
          value={value}
          multiple={!!c.multiple}
          onChange={onChange}
          label={label}
          disabled={disabled}
          empty={c.empty}
        />
      );
      break;
    case 'node':
      widget = <NodePicker value={value} onChange={onChange} label={label} disabled={disabled} />;
      break;
    case 'git_provider':
      widget = (
        <GitProviderPicker
          value={value}
          onChange={onChange}
          label={label}
          disabled={disabled}
          gitea={c.gitea === true}
          nullLabel={nullLabel}
        />
      );
      break;
    case 'project':
      widget = (
        <ProjectPicker value={value} onChange={onChange} label={label} disabled={disabled} multiple={c.multiple} />
      );
      break;
    case 'timezone':
      widget = (
        <SelectBox
          value={typeof value === 'string' ? value : ''}
          options={['', ...timezones()]}
          labels={{ '': nullLabel }}
          onChange={(v) => onChange(v || null)}
          label={label}
          disabled={disabled}
        />
      );
      break;
    case 'json':
      widget = <JsonInput value={value} onChange={onChange} label={label} disabled={disabled} />;
      break;
    case 'policy_rules':
      widget = <PolicyRules value={value} onChange={onChange} label={label} disabled={disabled} />;
      break;
    case 'intake_rules':
      widget = <IntakeRules value={value} onChange={onChange} label={label} disabled={disabled} />;
      break;
    case 'context':
      widget = <ContextBox value={value} onChange={onChange} label={label} nullable={nullable} disabled={disabled} />;
      break;
    case 'text':
      widget = (
        <TextBox
          value={typeof value === 'string' ? value : ''}
          onChange={fromText}
          label={label}
          placeholder={value === null ? nullLabel : meta.example}
          multiline={!!c.multiline}
          disabled={disabled}
        />
      );
      break;
  }
  const grow = GROW_KINDS.has(c.kind) ? 'flex-1 basis-56' : '';
  // A nullable key whose control cannot express "empty": an explicit on/off in front (off = null).
  if (toggled) {
    const on = value !== null && value !== undefined;
    const dflt = builtInValue(path);
    return (
      <span data-control={c.kind} className={`flex min-w-0 items-center gap-2 ${grow || 'flex-wrap'}`}>
        <Toggle
          on={on}
          label={`${label}: set`}
          disabled={disabled}
          onChange={(v) => onChange(v ? firstValue(c, dflt) : null)}
        />
        {on ? widget : <span className="text-[12px] text-tx3">{nullLabel}</span>}
      </span>
    );
  }
  return (
    <span data-control={c.kind} className={`flex min-w-0 flex-wrap items-center gap-2 ${grow}`}>
      {widget}
    </span>
  );
}

// ── The row ──────────────────────────────────────────────────────────────────────────────────────────────────────

const EFFECT: Record<SettingMeta['effect'], string> = {
  immediate: 'immediately',
  next_run: 'from the next run',
  restart: 'after a master restart',
};

/** A select of just `on` and `off` (`cluster.scheduler`): shown as a switch. */
const isOnOff = (c: SettingControl): boolean => c.kind === 'select' && c.options.join() === 'on,off';

export type SettingEdit = { kind: 'set'; value: unknown; invalid?: string } | { kind: 'reset' };

/**
 * What a valid value chosen in a row's control does: a new edit, `undo` when it is the row's own value again, or `null`
 * when the row's edit has it already. A folded default's row carries its staged value (`foldModeRows`), so the same
 * value once more — a list entry typed twice — is no way back to the saved one (VM-3002).
 */
export function changeOf(
  rowValue: unknown,
  edit: SettingEdit | undefined,
  value: unknown,
): SettingEdit | 'undo' | null {
  const same = (other: unknown) => JSON.stringify(other) === JSON.stringify(value);
  if (edit?.kind === 'set' && same(edit.value)) return null;
  return same(rowValue) ? 'undo' : { kind: 'set', value };
}

/**
 * One setting: label, key, help, provenance, the control and Reset. Changes go to `onEdit` (staged by the page's
 * Save bar); a value the schema refuses is staged as `invalid` with the schema's message: the control keeps the typed
 * text and the Save bar refuses to save until it is fixed or undone (task VM-282).
 */
/**
 * What a setting's value derives (VM-1601): a run length's last minutes without new tasks and its time-left warning,
 * from the value shown (an unsaved edit included); null for every other key.
 */
export function derivedHint(path: string, value: unknown): string | null {
  if (!/^modes\.[^.]+\.max_run_minutes$/.test(path) || typeof value !== 'number' || value <= 0) return null;
  const t = runTimings(value);
  const last = t.min_minutes_for_new_task
    ? `no new task in the last ${t.min_minutes_for_new_task} min`
    : 'new tasks until the end (too short for a margin)';
  const warn = t.warn_before_minutes
    ? `time-left warning ${t.warn_before_minutes} min before the end`
    : 'no time-left warning';
  return `Derived: ${last} · ${warn}`;
}

/**
 * Enter or Space on the setting's label opens where the value comes from — only when the label itself has the focus:
 * a glossary term inside it is a button of its own, and its keys open its hint (VM-1992).
 */
export function labelKey(
  e: Pick<KeyboardEvent, 'key' | 'target' | 'currentTarget' | 'preventDefault'>,
  onSelect: () => void,
) {
  if (e.target !== e.currentTarget) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    onSelect();
  }
}

export function SettingField({
  row,
  layer,
  edit,
  serverError,
  selected = false,
  onSelect,
  onEdit,
  onUndo,
  ctx = NO_CONTEXT,
  hint,
  dangerHref = '/settings/security',
  inheritHref,
  explain,
  saving = false,
}: {
  /**
   * A save of this layer is running (until the refetched document lands, VM-650): the control and Reset/Undo are
   * disabled — an edit against the old document's value would be compared with a stale value and dropped.
   */
  saving?: boolean;
  /** Shown under the row while it is selected: the explain panel, where the label opens it in place (VM-405). */
  explain?: ReactNode;
  /** Where the Danger-zone keys are switched (platform Security or the project's Danger zone). */
  dangerHref?: string;
  /** Project pages: link to the platform value of a key this project inherits (task 550). */
  inheritHref?: ((path: string) => string) | undefined;
  row: ConfigRow;
  /** A line under the control. */
  hint?: ReactNode;
  /** The layer this page edits. */
  layer: 'global' | 'project';
  edit: SettingEdit | undefined;
  serverError?: string | undefined;
  selected?: boolean;
  onSelect?: (() => void) | undefined;
  onEdit: (edit: SettingEdit) => void;
  onUndo: () => void;
  ctx?: SettingContext;
}) {
  const meta = resolveSetting(row.path, row.value);
  const [help, setHelp] = useState(false);
  const own = row.source === layer;
  const lower = row.overridden.at(-1);
  const value = edit ? (edit.kind === 'set' ? edit.value : lower?.value) : row.value;
  const readOnly = isReadOnly(row.path);
  const dflt = valueAtPath(DEFAULT_CONFIG, row.path);
  const change = (v: unknown) => {
    const err = settingProblem(row.path, meta.control.kind, v);
    // In plain words with the unit (VM-2096): "at most 100 MB", not "Too big: expected number to be <=100".
    if (err) return onEdit({ kind: 'set', value: v, invalid: configIssueText(row.path, err) });
    const next = changeOf(row.value, edit, v);
    if (next === 'undo') onUndo();
    else if (next) onEdit(next);
  };
  const source: ConfigLayer = edit ? (edit.kind === 'set' ? layer : (lower?.source ?? 'default')) : row.source;
  const danger = meta.risk === 'dangerous';
  // Simple mode (VM-2206): no raw key or `careful` pill; `dangerous` and Reset/Undo stay, the label's tooltip and the
  // search still know the key. The provenance badge stands only on changed rows (VM-2882), in simple mode only on a
  // project's; a click on the label and its help name the source of any value.
  const plainRow = useKitMode() === 'simple';
  const badge = (!plainRow || layer === 'project') && showsSource(source, value, dflt, row.overridden);
  // The label's last word goes with the help icon (VM-734); the space between stays outside both spans.
  const cut = meta.label.lastIndexOf(' ');
  const labelHead = cut > 0 ? meta.label.slice(0, cut) : '';
  const labelTail = cut > 0 ? meta.label.slice(cut + 1) : meta.label;
  // One button whose name is the whole label; the last word repeats the click without a second role, hidden from
  // screen readers unless it is a glossary term: that is a button of its own and takes the focus (VM-2693). A span, not a
  // button: a button is always inline-block, so a long label would push the help icon to its own line.
  const labelText = (text: string, main: boolean) =>
    !onSelect ? (
      <span className="text-[13px] break-words text-tx">
        <GlossaryText>{text}</GlossaryText>
      </span>
    ) : main ? (
      <span
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={(e) => labelKey(e, onSelect)}
        aria-expanded={selected}
        aria-label={meta.label}
        className="cursor-pointer text-[13px] break-words text-tx hover:underline"
        title={`${row.path} — where the value comes from`}
      >
        <GlossaryText>{text}</GlossaryText>
      </span>
    ) : (
      <span
        aria-hidden={hasGlossaryTerm(text) ? undefined : true}
        onClick={onSelect}
        className="cursor-pointer text-[13px] text-tx hover:underline"
        title={`${row.path} — where the value comes from`}
      >
        <GlossaryText>{text}</GlossaryText>
      </span>
    );
  const resetLabel = resetTitle(layer);
  const shownError = (edit?.kind === 'set' ? edit.invalid : undefined) ?? serverError;
  // Names no account, secret, MCP server or skill answers to (task VM-235).
  const dangling = useDangling(row.path);
  return (
    <li
      data-setting={row.path}
      className={`flex flex-col gap-1.5 px-4 py-2.5 ${selected ? 'bg-s2' : ''}`}
      style={
        edit
          ? { boxShadow: 'inset 3px 0 0 var(--ac)' }
          : danger
            ? { boxShadow: 'inset 3px 0 0 color-mix(in srgb, var(--red) 70%, transparent)' }
            : undefined
      }
    >
      {/* Narrow: label + badges, the control below; wide (container ≥ 42rem): label | control | badges. */}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 @2xl:grid-cols-[minmax(180px,32%)_minmax(0,1fr)_auto]">
        <div className="flex min-w-0 flex-col @2xl:pt-1">
          <span className="min-w-0 leading-5 [&>*]:align-middle">
            {labelHead ? <>{labelText(labelHead, true)} </> : null}
            {/* The last word and the help icon never break apart (VM-734: a lone '?' on its own line). */}
            <span className="whitespace-nowrap [&>*]:align-middle">
              {labelText(labelTail, !labelHead)}
              <button
                type="button"
                aria-label={`Help: ${meta.label}`}
                aria-expanded={help}
                onClick={() => setHelp((h) => !h)}
                className={`ml-1 inline-flex size-5 shrink-0 items-center justify-center rounded text-tx3 hover:text-tx max-md:size-7 ${help ? 'text-tx' : ''}`}
              >
                <CircleHelp size={13} aria-hidden="true" />
              </button>
            </span>
          </span>
          {/* Wraps at the dots instead of an ellipsis in the label column (VM-734). */}
          <ExpertOnly>
            <span className="font-mono text-[11px] break-words text-tx3">
              {row.path.split('.').map((seg, i) => (
                <Fragment key={i}>
                  {i ? '.' : ''}
                  {i ? <wbr /> : null}
                  {seg}
                </Fragment>
              ))}
            </span>
          </ExpertOnly>
          {layer === 'project' && !readOnly && source === 'global' && inheritHref ? (
            // Phones: padded, so the value control under it does not cover its 44 px hit area (VM-1900).
            <span className="text-[11px]">
              <Link
                to={inheritHref(row.path)}
                className="text-tx3 hover:text-tx hover:underline max-md:inline-block max-md:py-2"
              >
                Platform setting →
              </Link>
            </span>
          ) : null}
        </div>
        <span className="flex shrink-0 items-center gap-1.5 @2xl:col-start-3 @2xl:row-start-1 @2xl:min-h-8">
          {/* The risk pill sits with the badges, so every risky row has the same shape whatever its label length
              (VM-731: 'dangerous' was inline after short labels and wrapped under long ones). */}
          {danger || (meta.risk === 'careful' && !plainRow) ? (
            <Pill tone={danger ? 'red' : 'yellow'}>{danger ? 'dangerous' : 'careful'}</Pill>
          ) : null}
          {row.env_override ? <Pill tone="yellow">env</Pill> : null}
          {badge ? <ProvenanceBadge source={source} /> : null}
          {edit ? (
            <Button onClick={onUndo} disabled={saving}>
              Undo
            </Button>
          ) : own && !readOnly ? (
            <Button onClick={() => onEdit({ kind: 'reset' })} title={resetLabel} disabled={saving}>
              Reset
            </Button>
          ) : null}
        </span>
        <div className="col-span-2 min-w-0 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1">
          {readOnly ? (
            <span className="flex min-h-8 items-center gap-2 text-[12px]">
              <span className="font-mono text-tx">{displayValue(row.path, row.value)}</span>
              <Link to={dangerHref} className="text-blue hover:underline">
                Danger zone
              </Link>
            </span>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <SettingInput
                path={row.path}
                meta={meta}
                value={value}
                saved={row.value}
                onChange={change}
                ctx={ctx}
                disabled={!!row.env_override || saving}
              />
              {/* A switch has one other state: its old one needs no mention (VM-2814). */}
              {own &&
              !edit &&
              lower &&
              !isOnOff(meta.control) &&
              meta.control.kind !== 'switch' &&
              showValue(lower.value) !== showValue(row.value) ? (
                <span
                  className="min-w-0 truncate font-mono text-[11px] text-tx3 line-through max-md:hidden"
                  title={`${PROVENANCE_WORD[lower.source]} value`}
                >
                  {displayValue(row.path, lower.value)}
                </span>
              ) : null}
            </div>
          )}
        </div>
      </div>
      {(hint ?? derivedHint(row.path, value)) ? (
        <div className="max-w-[72ch] text-[12px] text-tx3 empty:hidden">{hint ?? derivedHint(row.path, value)}</div>
      ) : null}
      {/* Who changed it in this layer and when, with Revert (VM-1751; only inside a Settings page's provider). */}
      <FieldChangeLine path={row.path} hasReset={own && !readOnly} />
      {dangling.length ? (
        <DanglingRefs refs={dangling} value={value} onRemove={change} disabled={readOnly || !!row.env_override} />
      ) : null}
      {row.env_override ? (
        <p className="text-[12px] font-semibold text-yellow">
          {`Overridden by the environment (${row.env_override.name}): ${showValue(row.env_override.value)} — the stored value has no effect.`}
        </p>
      ) : null}
      {shownError ? <ErrorLine className="text-[12px]">{shownError}</ErrorLine> : null}
      {help ? (
        <section
          aria-label={`About ${meta.label}`}
          className="flex flex-col gap-1.5 rounded-md border border-bd bg-s1 px-3 py-2 text-[12px] text-tx2"
        >
          {meta.description ? <p className="text-[13px] text-tx">{meta.description}</p> : null}
          <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-0.5 max-md:grid-cols-1">
            <dt className="text-tx3">Default</dt>
            <dd className="font-mono break-all">{displayValue(row.path, dflt)}</dd>
            <dt className="text-tx3">Takes effect</dt>
            <dd>{EFFECT[meta.effect]}</dd>
            {meta.example ? (
              <>
                <dt className="text-tx3">Example</dt>
                <dd className="font-mono break-all">{meta.example}</dd>
              </>
            ) : null}
            {meta.related?.length ? (
              <>
                <dt className="text-tx3">Related</dt>
                <dd className="flex flex-wrap gap-x-2">
                  {/* Links to the key on this page (VM-734); a pattern (`models.*.*.model`) stays text. */}
                  {meta.related.map((r) =>
                    r.includes('*') ? (
                      <span key={r} className="font-mono">
                        {r}
                      </span>
                    ) : (
                      <Link
                        key={r}
                        to={`?setting=${encodeURIComponent(r)}`}
                        className="font-mono text-blue hover:underline"
                      >
                        {r}
                      </Link>
                    ),
                  )}
                </dd>
              </>
            ) : null}
            <dt className="text-tx3">Value from</dt>
            <dd className="flex flex-wrap items-center gap-1.5">
              {[...row.overridden, { source: row.source, value: row.value }].map((c, i, all) => (
                <span key={`${c.source}-${i}`} className="inline-flex items-center gap-1">
                  <ProvenanceBadge source={c.source} />
                  <span className={`font-mono ${i === all.length - 1 ? 'text-ac' : 'text-tx3 line-through'}`}>
                    {displayValue(row.path, c.value)}
                  </span>
                </span>
              ))}
            </dd>
          </dl>
        </section>
      ) : null}
      {selected && explain ? (
        <div data-testid="explain-panel" className="rounded-md border border-bd bg-s1">
          {explain}
        </div>
      ) : null}
    </li>
  );
}
