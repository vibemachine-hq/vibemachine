/**
 * What the repo page needs of the settings a git host has for a repo (VM-3192): words, the edit form's draft and the
 * change it stands for. The draft holds only what the owner touched, so settings nobody named are never sent.
 */
import type {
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
/** Shown only (VM-3189); changed with `vibem repo settings set`. */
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

/** What the owner touched, as the fields hold it (topics as typed); `undefined` = leave it alone. */
export type SettingsDraft = Partial<Record<RepoSettingKey, string | boolean | undefined>>;

export const parseTopics = (text: string): string[] =>
  [...new Set(text.toLowerCase().split(/[\s,]+/))].filter(Boolean).sort();

const MAX_TOPICS = 20;

/** The change a draft stands for against what the host has, and what is wrong with its fields. */
export function draftChange(
  states: readonly RepoSettingState[],
  draft: SettingsDraft,
): { settings: RepoSettings; problems: Partial<Record<RepoSettingKey, string>> } {
  const settings: Partial<Record<RepoSettingKey, RepoSettingValue>> = {};
  const problems: Partial<Record<RepoSettingKey, string>> = {};
  for (const s of states) {
    const raw = draft[s.setting];
    if (raw === undefined || s.state === 'unsupported') continue;
    const to = typeof raw === 'boolean' ? raw : s.setting === 'topics' ? parseTopics(raw) : raw.trim();
    if (s.state === 'ok' && JSON.stringify(to) === JSON.stringify(s.value)) continue;
    // An empty field of a value the host does not show is untouched, not "clear it".
    if (s.state === 'unreadable' && (to === '' || (Array.isArray(to) && !to.length))) continue;
    if (s.setting === 'homepage' && to !== '' && !/^https?:\/\/[^\s]+$/i.test(String(to)))
      problems.homepage = 'An http(s) address, or empty for none.';
    if (Array.isArray(to)) {
      const bad = to.find((t) => !/^[a-z0-9][a-z0-9-]{0,49}$/.test(t));
      if (bad) problems.topics = `"${bad}" is no topic: lowercase letters, digits and "-", at most 50.`;
      else if (to.length > MAX_TOPICS) problems.topics = `At most ${MAX_TOPICS} topics; these are ${to.length}.`;
    }
    settings[s.setting] = to;
  }
  return { settings: settings as RepoSettings, problems };
}

/** The reviewed settings the host does not have yet: exactly these are sent. */
export const toApply = (items: readonly SettingItem[]): RepoSettings =>
  Object.fromEntries(items.filter((i) => i.outcome === 'would_change').map((i) => [i.setting, i.to])) as RepoSettings;

/** Becomes readable for everyone. */
export const makesPublic = (items: readonly SettingItem[]): boolean =>
  items.some((i) => i.setting === 'visibility' && i.to === 'public' && i.outcome === 'would_change');

export const notApplied = (items: readonly SettingItem[]): SettingItem[] =>
  items.filter((i) => i.outcome !== 'applied' && i.outcome !== 'unchanged');

/** The draft after an apply: what the host took is done, the rest stays for another try. */
export function draftLeft(draft: SettingsDraft, items: readonly SettingItem[]): SettingsDraft {
  const left = new Set(notApplied(items).map((i) => i.setting));
  return Object.fromEntries(Object.entries(draft).filter(([k]) => left.has(k as RepoSettingKey)));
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
