/**
 * What the repo page needs of the settings a git host has for a repo (VM-3192): words, the edit form's draft and the
 * change it stands for. The draft holds only what the owner touched, so settings nobody named are never sent.
 */
import type {
  RepoRulesetInput,
  RepoRulesetSpec,
  RepoSettingKey,
  RepoSettings,
  RepoSettingsResult,
  RepoSettingState,
  RepoSettingValue,
} from '@vibem/shared';

export type SettingItem = RepoSettingsResult['items'][number];

export const SETTING_LABEL: Record<RepoSettingKey, string> = {
  description: 'Description',
  homepage: 'Web page',
  topics: 'Topics',
  visibility: 'Visibility',
  issues: 'Issues',
  wiki: 'Wiki',
  discussions: 'Discussions',
  merge_commit: 'Merge commits',
  squash_merge: 'Squash merging',
  rebase_merge: 'Rebase merging',
  delete_branch_on_merge: 'Delete branch after merge',
  ci_enabled: 'CI',
  ci_allowed_actions: 'Allowed actions',
  ci_allow_host_actions: "The host's own actions",
  ci_allow_verified_actions: 'Actions of verified creators',
  ci_allowed_patterns: 'Allowed action names',
  ci_token_permissions: 'CI token',
  ci_may_approve_pull_requests: 'CI approves pull requests',
  variables: 'CI variables',
  secrets: 'CI secrets',
  rulesets: 'Rulesets',
};

/** A setting a newer master knows and this page does not. */
export const settingLabel = (key: string): string => SETTING_LABEL[key as RepoSettingKey] ?? key.replace(/_/g, ' ');

export const SWITCHES = ['issues', 'wiki', 'discussions'] as const;
export const MERGE_SWITCHES = ['merge_commit', 'squash_merge', 'rebase_merge', 'delete_branch_on_merge'] as const;
export const CI_SETTINGS = [
  'ci_enabled',
  'ci_allowed_actions',
  'ci_allow_host_actions',
  'ci_allow_verified_actions',
  'ci_allowed_patterns',
  'ci_token_permissions',
  'ci_may_approve_pull_requests',
] as const;

const CI_WORDS: Record<string, string> = { local_only: "only the repo owner's", selected: 'selected ones' };
/** A CI permission in words. */
export const ciText = (v: RepoSettingValue | null): string => (typeof v === 'string' && CI_WORDS[v]) || valueText(v);

const isRuleset = (v: object): v is RepoRulesetSpec => Array.isArray((v as Partial<RepoRulesetSpec>).rules);
const rulesetText = (r: RepoRulesetSpec) =>
  `${r.name} (${r.target}${r.enforcement === 'active' ? '' : `, ${r.enforcement}`})`;

export function valueText(v: RepoSettingValue | null): string {
  if (v === null) return 'not shown';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'string') return v || 'none';
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : rulesetText(x))).join(', ') || 'none';
  if (isRuleset(v)) return rulesetText(v);
  return (
    Object.entries(v)
      .map(([name, value]) => `${name} = ${value}`)
      .join(', ') || 'none'
  );
}

const ENTRY_LABEL: Partial<Record<RepoSettingKey, string>> = {
  variables: 'CI variable',
  secrets: 'CI secret',
  rulesets: 'Ruleset',
};
/** One item of a review or result: the setting, or the entry of it. */
export const itemLabel = (i: Pick<SettingItem, 'setting' | 'name'>): string =>
  i.name === null ? settingLabel(i.setting) : `${ENTRY_LABEL[i.setting] ?? settingLabel(i.setting)} ${i.name}`;
/** Names are only unique within their setting. */
export const itemKey = (i: Pick<SettingItem, 'setting' | 'name'>): string => `${i.setting}:${i.name ?? ''}`;

/** Settings without a value, by state and reason: one line for all that share it. */
export function withoutValue(states: readonly RepoSettingState[]) {
  const groups: { state: RepoSettingState['state']; reason: string | null; settings: RepoSettingKey[] }[] = [];
  for (const s of states) {
    if (s.state === 'ok') continue;
    const group = groups.find((g) => g.state === s.state && g.reason === s.reason);
    if (group) group.settings.push(s.setting);
    else groups.push({ state: s.state, reason: s.reason, settings: [s.setting] });
  }
  return groups;
}

/**
 * An entry of the CI variables or secrets the owner touched: `value` is the variable's text or the name of the vault
 * secret; null = remove it. `added` ones are rows of their own, whose name is typed.
 */
export interface EntryDraft {
  name: string;
  value: string | null;
  added?: boolean;
}
export type Enforcement = RepoRulesetSpec['enforcement'];

type Collection = 'variables' | 'secrets' | 'rulesets';
/** What the owner touched, as the fields hold it (lists as typed); `undefined` = leave it alone. */
export type SettingsDraft = Partial<Record<Exclude<RepoSettingKey, Collection>, string | boolean | undefined>> & {
  variables?: EntryDraft[];
  secrets?: EntryDraft[];
  rulesets?: {
    /** Rulesets of the host by name. */
    enforcement: Record<string, Enforcement>;
    imported: RepoRulesetInput[];
  };
};
export type SettingsProblems = Partial<Record<RepoSettingKey, string>>;

export const parseTopics = (text: string): string[] =>
  [...new Set(text.toLowerCase().split(/[\s,]+/))].filter(Boolean).sort();

/** One per line. */
export const parsePatterns = (text: string): string[] =>
  [...new Set(text.split('\n').map((l) => l.trim()))].filter(Boolean).sort();

const MAX_TOPICS = 20;
/** They mean something only while the allowed actions are the selected ones. */
export const SELECTED_ONLY: readonly RepoSettingKey[] = [
  'ci_allow_host_actions',
  'ci_allow_verified_actions',
  'ci_allowed_patterns',
];

/** A value of a setting as the host has it; undefined = it has none or does not show it. */
const shown = (states: readonly RepoSettingState[], key: RepoSettingKey) => {
  const s = states.find((x) => x.setting === key);
  return s?.state === 'ok' ? (s.value ?? undefined) : undefined;
};
export const hostVariables = (states: readonly RepoSettingState[]) =>
  (shown(states, 'variables') ?? {}) as Record<string, string>;
export const hostSecrets = (states: readonly RepoSettingState[]) => (shown(states, 'secrets') ?? []) as string[];
export const hostRulesets = (states: readonly RepoSettingState[]) =>
  (shown(states, 'rulesets') ?? []) as RepoRulesetSpec[];

export const allowsSelected = (states: readonly RepoSettingState[], draft: SettingsDraft): boolean =>
  (draft.ci_allowed_actions ?? shown(states, 'ci_allowed_actions')) === 'selected';

/** The named entries of a draft, or what is wrong with the first bad one. Rows left empty do not count. */
function draftEntries(
  entries: readonly EntryDraft[],
  missing: string | null,
): { values: Map<string, string | null>; problem?: string } {
  const values = new Map<string, string | null>();
  let problem: string | undefined;
  for (const e of entries) {
    const name = e.name.trim().toUpperCase();
    if (e.added && !name && !e.value) continue;
    if (!name) problem ??= 'A new entry needs a name.';
    else if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(name))
      problem ??= `"${name}" is no name: letters, digits and "_", not starting with a digit.`;
    else if (values.has(name)) problem ??= `${name} is here twice.`;
    else if (e.value === '' && missing) problem ??= `${name}: ${missing}`;
    values.set(name, e.value);
  }
  return { values, ...(problem ? { problem } : {}) };
}

/** The rulesets of a JSON file: one as a git host exports it, or a list of them. Throws what is wrong with it. */
export function parseRulesets(text: string): RepoRulesetInput[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('This is no JSON file.');
  }
  const list = (Array.isArray(data) ? data : [data]) as Partial<RepoRulesetInput>[];
  const good = list.every(
    (r) =>
      r && typeof r === 'object' && typeof r.name === 'string' && r.target && r.enforcement && Array.isArray(r.rules),
  );
  if (!list.length || !good) throw new Error('No ruleset in it: expected name, target, enforcement and rules.');
  return list as RepoRulesetInput[];
}

/** The later import of a name replaces the earlier one. */
export const addRulesets = (had: readonly RepoRulesetInput[], more: readonly RepoRulesetInput[]) => [
  ...new Map([...had, ...more].map((r) => [r.name, r])).values(),
];

/** The change a draft stands for against what the host has, and what is wrong with its fields. */
export function draftChange(
  states: readonly RepoSettingState[],
  draft: SettingsDraft,
): { settings: RepoSettings; problems: SettingsProblems } {
  const settings: Partial<Record<RepoSettingKey, unknown>> = {};
  const problems: SettingsProblems = {};
  for (const s of states) {
    if (s.state === 'unsupported') continue;
    if (s.setting === 'variables' || s.setting === 'secrets' || s.setting === 'rulesets') {
      const { value, problem } = collectionChange(states, draft, s.setting);
      if (problem) problems[s.setting] = problem;
      if (value) settings[s.setting] = value;
      continue;
    }
    const raw = draft[s.setting];
    if (raw === undefined || (SELECTED_ONLY.includes(s.setting) && !allowsSelected(states, draft))) continue;
    const to =
      typeof raw === 'boolean'
        ? raw
        : s.setting === 'topics'
          ? parseTopics(raw)
          : s.setting === 'ci_allowed_patterns'
            ? parsePatterns(raw)
            : raw.trim();
    if (s.state === 'ok' && JSON.stringify(to) === JSON.stringify(s.value)) continue;
    // An empty field of a value the host does not show is untouched, not "clear it".
    if (s.state === 'unreadable' && (to === '' || (Array.isArray(to) && !to.length))) continue;
    if (s.setting === 'homepage' && to !== '' && !/^https?:\/\/[^\s]+$/i.test(String(to)))
      problems.homepage = 'An http(s) address, or empty for none.';
    if (s.setting === 'topics' && Array.isArray(to)) {
      const bad = to.find((t) => !/^[a-z0-9][a-z0-9-]{0,49}$/.test(t));
      if (bad) problems.topics = `"${bad}" is no topic: lowercase letters, digits and "-", at most 50.`;
      else if (to.length > MAX_TOPICS) problems.topics = `At most ${MAX_TOPICS} topics; these are ${to.length}.`;
    }
    settings[s.setting] = to;
  }
  return { settings: settings as RepoSettings, problems };
}

/** The change of one setting that holds entries: only the entries that differ from the host's. */
function collectionChange(
  states: readonly RepoSettingState[],
  draft: SettingsDraft,
  setting: Collection,
): { value?: unknown; problem?: string } {
  const filled = (o: Record<string, unknown>) => (Object.keys(o).length ? { value: o } : {});
  if (setting === 'rulesets') {
    const { enforcement = {}, imported = [] } = draft.rulesets ?? {};
    const switched = hostRulesets(states)
      .filter((r) => enforcement[r.name] && enforcement[r.name] !== r.enforcement)
      .filter((r) => !imported.some((i) => i.name === r.name))
      // Bypass list and conditions are left out: they stay as the host has them.
      .map((r) => ({ name: r.name, target: r.target, enforcement: enforcement[r.name], rules: r.rules }));
    const list = [...switched, ...imported];
    return list.length ? { value: list } : {};
  }
  if (setting === 'variables') {
    const have = hostVariables(states);
    const { values, problem } = draftEntries(draft.variables ?? [], null);
    const changed = [...values].filter(([name, v]) => (have[name] ?? null) !== v);
    return { ...filled(Object.fromEntries(changed)), ...(problem ? { problem } : {}) };
  }
  const { values, problem } = draftEntries(draft.secrets ?? [], 'choose a secret of the vault.');
  const refs = [...values].map(([name, v]) => [name, v === null ? null : { secret: v }]);
  return { ...filled(Object.fromEntries(refs)), ...(problem ? { problem } : {}) };
}

/**
 * The reviewed changes the host does not have yet: exactly these are sent. A review names no source of a secret, so
 * that comes from `asked`, the change the review was made for.
 */
export function toApply(items: readonly SettingItem[], asked: RepoSettings): RepoSettings {
  const out: Record<string, unknown> = {};
  for (const { setting, name, to, outcome } of items) {
    if (outcome !== 'would_change') continue;
    if (setting === 'rulesets') out.rulesets = [...((out.rulesets as unknown[]) ?? []), to];
    else if (setting === 'variables' || setting === 'secrets')
      out[setting] = {
        ...(out[setting] as object | undefined),
        [name!]: setting === 'secrets' ? (asked.secrets?.[name!] ?? null) : to,
      };
    else out[setting] = to;
  }
  return out as RepoSettings;
}

/** Becomes readable for everyone. */
export const makesPublic = (items: readonly SettingItem[]): boolean =>
  items.some((i) => i.setting === 'visibility' && i.to === 'public' && i.outcome === 'would_change');

export const notApplied = (items: readonly SettingItem[]): SettingItem[] =>
  items.filter((i) => i.outcome !== 'applied' && i.outcome !== 'unchanged');

/** The draft after an apply: what the host took is done, the rest stays for another try. */
export function draftLeft(draft: SettingsDraft, items: readonly SettingItem[]): SettingsDraft {
  const left = new Set(notApplied(items).map(itemKey));
  const { variables, secrets, rulesets, ...flat } = draft;
  const stays = (setting: Collection) => (e: { name: string }) =>
    left.has(itemKey({ setting, name: setting === 'rulesets' ? e.name : e.name.trim().toUpperCase() }));
  const keep = (setting: 'variables' | 'secrets', list: EntryDraft[] | undefined) =>
    list ? { [setting]: list.filter(stays(setting)) } : {};
  return {
    ...Object.fromEntries(Object.entries(flat).filter(([k]) => left.has(`${k}:`))),
    ...keep('variables', variables),
    ...keep('secrets', secrets),
    ...(rulesets
      ? {
          rulesets: {
            enforcement: Object.fromEntries(
              Object.entries(rulesets.enforcement).filter(([name]) => stays('rulesets')({ name })),
            ),
            imported: rulesets.imported.filter(stays('rulesets')),
          },
        }
      : {}),
  };
}

/** Order of lists and fields does not count, nor whether an empty or switched-off field is named (as on the master). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).sort().join(',')}]`;
  if (!v || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  const fields = Object.entries(v)
    .filter(([, x]) => x !== undefined && x !== null && x !== false && !(Array.isArray(x) && !x.length))
    .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`);
  return `{${fields.sort().join(',')}}`;
}

export const ENFORCEMENT: Record<Enforcement, string> = {
  active: 'active',
  evaluate: 'only reports',
  disabled: 'off',
};

/** What a ruleset change does, one line each. */
export function rulesetDiff(from: RepoRulesetSpec | null, to: RepoRulesetSpec): string[] {
  const json = (v: unknown) => (v === undefined || v === null ? 'not set' : JSON.stringify(v));
  const rule = (r: RepoRulesetSpec['rules'][number]) => r.type.replace(/_/g, ' ');
  const details = (r: RepoRulesetSpec['rules'][number]) =>
    r.parameters && Object.keys(r.parameters).length ? ` ${JSON.stringify(r.parameters)}` : '';
  const out: string[] = [];
  if (!from) out.push(`New, for ${to.target === 'branch' ? 'branches' : to.target === 'tag' ? 'tags' : 'pushes'}`);
  else if (from.target !== to.target) out.push(`Target: ${from.target} → ${to.target}`);
  if (from?.enforcement !== to.enforcement)
    out.push(
      `Enforcement: ${from ? `${ENFORCEMENT[from.enforcement]} → ` : ''}${ENFORCEMENT[to.enforcement] ?? to.enforcement}`,
    );
  // A type may occur more than once: the n-th of the one list belongs to the n-th of the other.
  const left = [...(from?.rules ?? [])];
  for (const r of to.rules) {
    const at = left.findIndex((x) => x.type === r.type);
    const was = at < 0 ? undefined : left.splice(at, 1)[0]!;
    if (!was) {
      out.push(`Add rule: ${rule(r)}${details(r)}`);
      continue;
    }
    for (const k of new Set([...Object.keys(was.parameters ?? {}), ...Object.keys(r.parameters ?? {})])) {
      const [a, b] = [was.parameters?.[k], r.parameters?.[k]];
      if (canonical({ k: a }) !== canonical({ k: b }))
        out.push(`${rule(r)}, ${k.replace(/_/g, ' ')}: ${json(a)} → ${json(b)}`);
    }
  }
  for (const r of left) out.push(`Remove rule: ${rule(r)}${details(r)}`);
  if (canonical({ k: from?.conditions }) !== canonical({ k: to.conditions }))
    out.push(`Applies to: ${from ? `${json(from.conditions)} → ` : ''}${json(to.conditions)}`);
  if (canonical({ k: from?.bypass_actors }) !== canonical({ k: to.bypass_actors }))
    out.push(`May bypass: ${from ? `${json(from.bypass_actors)} → ` : ''}${json(to.bypass_actors)}`);
  return out;
}

export const OUTCOME = {
  unchanged: { text: 'no change', tone: 'gray' },
  would_change: { text: 'will change', tone: 'blue' },
  applied: { text: 'applied', tone: 'green' },
  refused: { text: 'refused', tone: 'red' },
  failed: { text: 'no clear answer', tone: 'yellow' },
  unsupported: { text: 'not supported', tone: 'gray' },
} as const satisfies Record<SettingItem['outcome'], { text: string; tone: string }>;

export function resultLine(items: readonly SettingItem[]): string {
  const applied = items.filter((i) => i.outcome === 'applied').length;
  const open = notApplied(items).length;
  const settings = (n: number) => `${n} setting${n === 1 ? '' : 's'}`;
  if (!open) return applied ? `${settings(applied)} applied.` : 'The host had these values already.';
  return `${applied ? settings(applied) : 'Nothing'} applied, ${open} not. The reason is below.`;
}
