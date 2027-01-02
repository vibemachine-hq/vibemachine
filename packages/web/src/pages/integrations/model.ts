/**
 * Integrations page model (task VM-1037, SPEC §17.44.7): the tabs, the providers each tab can add with their presets,
 * and the small texts of a card (health, where a row is managed, who uses it). Pure functions, tested without a DOM.
 */
import {
  githubTokenPermissionsText,
  NOTIFY_EVENTS,
  type NotifyEvent,
  INTEGRATION_EXTRA_SECRET_FIELDS,
  mcpSessionModes,
  INTEGRATION_PROVIDER_KINDS,
  INTEGRATION_ROLE_NAMES,
  INTEGRATION_ROLES,
  INTEGRATION_SETTING_FIELDS,
  roleNeeding,
  notifyRouted,
  POLL_SECONDS_MAX,
  POLL_SECONDS_MIN,
  parseExternalSecretRef,
  type IntegrationEventMode,
  type Integration,
  type IntegrationEvents,
  type IntegrationKind,
  type IntegrationRateLimit,
  type IntegrationProviderInfo,
  type IntegrationRole,
  type IntegrationTestResult,
  type ProjectIntegrations,
  type RunMode,
  type Secret,
  type SecretInput,
  PROVIDER_NAMES,
} from '@vibem/shared';
import type { Tone } from '../../ui/kit.js';
import { projectName } from '../../ui/ProjectsField.js';
import { capitalFirst } from '../../lib/capitalFirst.js';

export interface IntegrationTab {
  /** URL segment: `/integrations/<path>`. */
  path: string;
  label: string;
  kind: IntegrationKind;
  /** One line under the tabs: what this kind is for. */
  blurb: string;
  /** The tab's one add button, named after what it adds (VM-2784). */
  addLabel: string;
  /** Heading over the cards of a tab that shows more than its cards (VM-2806: named after the tab, not 'Other …'). */
  group?: string;
  /** Title of the tab's empty state (VM-2742); the panel tabs have a list of their own. */
  emptyTitle?: string;
  /** Title of the Add dialog on this tab (VM-1250: 'Add an AI provider', not 'Add a ai provider'). */
  addTitle: string;
}

export const INTEGRATION_TABS: readonly IntegrationTab[] = [
  {
    path: 'git',
    label: 'Git',
    kind: 'git',
    blurb: 'Where project repos live: clone, push, merge, webhooks.',
    addLabel: 'Add git provider',
    addTitle: 'Add a git provider',
    group: 'Git integrations',
  },
  {
    path: 'registry',
    label: 'Registry',
    kind: 'registry',
    blurb: 'Container registries that builds push images to.',
    addLabel: 'Add registry',
    addTitle: 'Add a container registry',
    group: 'Registries',
  },
  {
    path: 'notifications',
    label: 'Notifications',
    kind: 'notify',
    blurb: 'Channels that deliver notifications. Which events go where is set in Settings › Notifications.',
    addLabel: 'Add channel',
    addTitle: 'Add a notification channel',
    group: 'Channels',
  },
  {
    path: 'ai',
    label: 'AI',
    kind: 'ai',
    blurb: 'Model providers and accounts that runs use.',
    addLabel: 'Add AI account',
    addTitle: 'Add an AI provider',
    group: 'AI providers',
  },
  {
    path: 'trackers',
    label: 'Trackers',
    kind: 'tracker',
    blurb: 'Issue trackers whose issues become tasks.',
    addLabel: 'Add tracker',
    addTitle: 'Add an issue tracker',
    emptyTitle: 'No issue trackers yet',
  },
  {
    path: 'deploy',
    label: 'Deploy',
    kind: 'deploy',
    blurb: 'Targets that pipelines deploy to.',
    addLabel: 'Add deploy target',
    addTitle: 'Add a deploy target',
    emptyTitle: 'No deploy targets yet',
  },
  {
    path: 'secrets',
    label: 'Secrets',
    kind: 'secrets',
    blurb: 'External secret stores next to the built-in vault.',
    addLabel: 'Add secret store',
    addTitle: 'Add a secret store',
    emptyTitle: 'No external secret stores yet',
  },
  {
    path: 'mcp',
    label: 'MCP',
    kind: 'mcp',
    blurb: 'MCP servers that agents can use.',
    addLabel: 'Add MCP server',
    addTitle: 'Add an MCP server',
    group: 'MCP integrations',
  },
];

/**
 * Tabs that host the page editing their legacy records (VM-1038): Git, Registry, Notifications, AI, MCP. Their cards
 * leave out the rows mirrored from those records (shown by the panel), so nothing is listed twice.
 */
export const PANEL_TABS: ReadonlySet<string> = new Set(['git', 'registry', 'notifications', 'ai', 'mcp']);

/**
 * A mirrored git host that is a registry too (VM-1210): its registry's tokens are set on its card on the Registry tab,
 * which no panel of that tab lists. On the Git tab the list of hosts holds it.
 */
export function needsIntegrationCard(
  i: Pick<Integration, 'provider' | 'migrated_from'> & { kinds?: readonly string[] },
): boolean {
  if (i.migrated_from?.table !== 'git_providers' || !i.kinds?.includes('registry')) return false;
  return (INTEGRATION_EXTRA_SECRET_FIELDS[i.provider]?.length ?? 0) > 0;
}

/** A channel moved over from the retired notification settings: no panel lists it, so it has its card (VM-2800). */
const channelRow = (i: Pick<Integration, 'kinds' | 'migrated_from'>): boolean =>
  i.kinds.includes('notify') && i.migrated_from?.table === 'config';

/**
 * The cards a tab lists: the integrations of its kind, without the panel's mirrored rows (except those the panel
 * cannot fully edit, {@link needsIntegrationCard}); sorted by name. On the Git tab every host is a row of the list
 * (VM-3178; `hosts`: the ids of those without a record), so only an integration that hosts no repos has a card.
 */
export function cardsFor<I extends Pick<Integration, 'name' | 'kinds' | 'migrated_from' | 'provider'>>(
  tab: Pick<IntegrationTab, 'path' | 'kind'>,
  rows: readonly (I & { id?: string })[],
  hosts: ReadonlySet<string> = new Set(),
): I[] {
  const git = tab.path === 'git';
  return rows
    .filter(
      (i) =>
        i.kinds.includes(tab.kind) &&
        !(git && (i.migrated_from !== null || hosts.has(i.id ?? ''))) &&
        !(PANEL_TABS.has(tab.path) && i.migrated_from !== null && !needsIntegrationCard(i) && !channelRow(i)),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The other tabs an integration is listed on, e.g. a Gitea's Registry card: `Git, Trackers`; null = only this one. */
export function alsoOn(kinds: readonly IntegrationKind[], tab: Pick<IntegrationTab, 'kind'>): string | null {
  const others = INTEGRATION_TABS.filter((t) => t.kind !== tab.kind && kinds.includes(t.kind));
  return others.length ? others.map((t) => t.label).join(', ') : null;
}

/** Query key of a project's roles (`GET /projects/:id/integrations`). */
export const projectRolesKey = (id: string) => ['integrations', 'project-roles', id] as const;

/** The tab of a URL segment; null = unknown (the page redirects to Git). */
export function tabOf(segment: string | undefined): IntegrationTab | null {
  return INTEGRATION_TABS.find((t) => t.path === segment) ?? null;
}

/** Display names of providers; unknown ones show as written. */
export const PROVIDER_LABEL: Readonly<Record<string, string>> = {
  vibemachine: 'VibeMachine (built-in)',
  gitea: 'Gitea',
  forgejo: 'Forgejo',
  github: 'GitHub Enterprise Server',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
  oci: 'OCI registry',
  harbor: 'Harbor',
  ghcr: 'GitHub Container Registry',
  dockerhub: 'Docker Hub',
  webpush: 'Web push',
  ntfy: 'ntfy',
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
  matrix: 'Matrix',
  smtp: 'Email (SMTP)',
  webhook: 'Webhook',
  ...PROVIDER_NAMES,
  ollama: 'Ollama',
  jira: 'Jira',
  plane: 'Plane',
  ssh: 'SSH host',
  docker: 'Docker host',
  portainer: 'Portainer',
  kubernetes: 'Kubernetes',
  vault: 'HashiCorp Vault',
  mcp: 'MCP server',
  fake: 'Fake (test)',
};

export const providerLabel = (p: string): string => PROVIDER_LABEL[p] ?? p;

/**
 * One choice in the add dialog: a provider, or a preset of one (a fixed URL, e.g. Codeberg = Forgejo at
 * codeberg.org). `id` is unique within a tab.
 */
export interface ProviderChoice {
  id: string;
  label: string;
  provider: string;
  /** Prefilled URL (presets) or the provider's usual one. */
  url: string;
  /** The provider needs a URL (self-hosted or a fixed public one). */
  needsUrl: boolean;
  /** A URL that only some credentials need (VM-2703: a Kubernetes token, not a kubeconfig): offered, not required. */
  optionalUrl?: boolean;
  /** This master has no connection test for the provider (VM-2703). */
  untestable?: boolean;
  /** Auth methods offered, first = default. */
  auth: readonly AuthChoice[];
  /** Provider settings the dialog asks for (VM-1176). */
  settings: readonly SettingField[];
  /** Further secrets the dialog asks for, stored as `auth.extra.<key>` (VM-1210, e.g. a GitHub App's key). */
  extraSecrets?: readonly ExtraSecretField[];
  /** Settings a preset fixes (e.g. its owner); merged under the fields. */
  presetSettings?: Readonly<Record<string, unknown>>;
}

/** One provider setting of the dialog (VM-1176): `GET /integration-providers` `settings_fields`. */
export type SettingField = NonNullable<IntegrationProviderInfo['settings_fields']>[number];

/** The provider's settings fields: the master's list, else the shared table (older masters, no list loaded). */
export function settingFieldsOf(i: Pick<IntegrationProviderInfo, 'provider' | 'settings_fields'>): SettingField[] {
  if (i.settings_fields) return [...i.settings_fields];
  return (INTEGRATION_SETTING_FIELDS[i.provider] ?? []).map((f) => ({
    key: f.key,
    label: f.label,
    help: f.help ?? null,
    placeholder: f.placeholder ?? null,
    required: f.required ?? false,
    ...(f.options ? { options: [...f.options] } : {}),
    ...(f.boolean ? { boolean: true } : {}),
  }));
}

/**
 * Whether the chosen sign-in needs a different kind of secret than the stored one (VM-1304): switching to or from
 * GitHub App sign-in turns a token into an App private key or back, so the stored secret is neither offered nor kept.
 */
export function secretKindChanges(stored: string | null | undefined, method: string): boolean {
  return !!stored && method !== stored && (method === 'app' || stored === 'app');
}

/**
 * The settings fields as the chosen sign-in reads them (VM-1232): with GitHub App sign-in the App id and the owner are
 * required for every git call and the App's key is the credential above, so their token-mode hints ("only for MCP
 * servers", "empty = the token's own user") would mislead.
 */
export function fieldsForMethod(fields: readonly SettingField[], method: string): SettingField[] {
  if (method !== 'app') return [...fields];
  return fields.map((f) =>
    f.key === 'app_id'
      ? {
          ...f,
          required: true,
          help: 'The App whose private key is above: every git call uses a short-lived installation token minted from it.',
        }
      : f.key === 'owner'
        ? {
            ...f,
            required: true,
            help: "Organization or user the App is installed on; it holds the projects' repositories.",
          }
        : f,
  );
}

/**
 * Whether the git form folds a field under "More options" (VM-2784): what the chosen sign-in does not need. With a
 * token the GitHub App's fields only serve MCP servers in run containers (VM-1210), and a git host's registry fields
 * belong to its Registry role. Keys are settings and `auth.extra` ones; other tabs show every field.
 */
export function foldedField(kind: IntegrationKind, method: string, key: string): boolean {
  if (kind !== 'git' && kind !== 'tracker') return false;
  if (key.startsWith('app_')) return method !== 'app';
  return /^(?:registry|pull)(?:_|$)/.test(key);
}

/**
 * Why the "Command in run containers" form cannot be saved for this integration (VM-1210), as the API would answer
 * (`run_tokens_unsupported`): the provider mints no per-run tokens, or the row lacks their setup (a GitHub App). Null =
 * it can, or an older master that does not say (the API still checks on save).
 */
export function runTokensProblem(i: Pick<Integration, 'run_tokens' | 'provider'>): string | null {
  if (i.run_tokens === undefined) return null;
  if (i.run_tokens === null) return 'This provider cannot mint per-run tokens: use a remote or a stdio server.';
  if (i.run_tokens.problem === null) return null;
  const fix =
    i.provider === 'github'
      ? ' Add the GitHub App id and its private key with Edit on this integration.'
      : ' Complete the setup with Edit on this integration.';
  return `${capitalFirst(i.run_tokens.problem)}.${fix}`;
}

/** One further secret of the dialog (VM-1210): `GET /integration-providers` `extra_secret_fields`. */
export type ExtraSecretField = NonNullable<IntegrationProviderInfo['extra_secret_fields']>[number];

/** The provider's extra secret fields: the master's list, else the shared table (older masters, no list loaded). */
export function extraSecretFieldsOf(
  i: Pick<IntegrationProviderInfo, 'provider' | 'extra_secret_fields'>,
): ExtraSecretField[] {
  if (i.extra_secret_fields) return [...i.extra_secret_fields];
  return (INTEGRATION_EXTRA_SECRET_FIELDS[i.provider] ?? []).map((f) => ({
    key: f.key,
    label: f.label,
    help: f.help ?? null,
    multiline: f.multiline ?? false,
  }));
}

/**
 * The `auth.extra` to write after the dialog's extra secret fields (VM-1210), or undefined when nothing changed. The API
 * replaces the whole map, so kept entries are sent by their current names; a removed one is left out.
 */
export function extraSecretsPatch(
  current: Readonly<Record<string, string>>,
  inputs: Readonly<Record<string, SecretInput | null>>,
  removed: ReadonlySet<string>,
): Record<string, SecretInput> | undefined {
  const changed = Object.values(inputs).some((v) => v !== null) || [...removed].some((k) => k in current);
  if (!changed) return undefined;
  const next: Record<string, SecretInput> = {};
  for (const [k, v] of Object.entries(current)) if (!removed.has(k)) next[k] = v;
  for (const [k, v] of Object.entries(inputs)) if (v !== null) next[k] = v;
  return next;
}

/**
 * Text values of the fields from stored settings: a list of strings as `a, b` (email recipients), an on/off field as
 * `'true'` or `''` (VM-1692); other non-strings and absent keys → ''.
 */
export function settingValues(
  fields: readonly SettingField[],
  settings: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    fields.map((f) => {
      const v = settings?.[f.key];
      if (f.boolean) return [f.key, v === true || v === 'true' ? 'true' : ''];
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return [f.key, v.join(', ')];
      return [f.key, typeof v === 'string' ? v : ''];
    }),
  );
}

/** A required field left empty: its message; null = fine. */
export function settingProblem(field: SettingField, value: string): string | null {
  if (field.required && !value.trim()) return `${field.label} is required.`;
  if (value.length > 255) return `${field.label} is at most 255 characters.`;
  if (field.options && value.trim() && !field.options.includes(value.trim())) {
    return `${field.label} is one of ${field.options.join(', ')}.`;
  }
  return null;
}

/**
 * A refused save's settings problems by field (VM-1340): the API answers `settings.<key>: <why>` (in
 * `details.problems`, else `;`-joined in the message); those of a field the dialog shows go under that field, the rest
 * stay one message. `rest` is null when every problem has its field.
 */
export function settingErrorsOf(
  err: unknown,
  keys: readonly string[],
): { fields: Record<string, string>; rest: string | null } {
  const details = (err as { details?: { problems?: unknown } } | null)?.details;
  const message = err instanceof Error ? err.message : String(err);
  const problems =
    Array.isArray(details?.problems) && details.problems.every((p) => typeof p === 'string')
      ? (details.problems as string[])
      : message.split('; ');
  const fields: Record<string, string> = {};
  const rest: string[] = [];
  for (const p of problems) {
    const m = /^settings\.([A-Za-z0-9_-]+)(?:[.[][^:]*)?:?\s+(.+)$/.exec(p);
    if (m && keys.includes(m[1]!) && !fields[m[1]!]) {
      const why = m[2]!.trim();
      fields[m[1]!] = /[.!?)]$/.test(why) ? why : `${why}.`;
    } else rest.push(p);
  }
  if (!Object.keys(fields).length) return { fields, rest: message };
  return { fields, rest: rest.length ? rest.join('; ') : null };
}

/** Two settings objects hold the same keys and values (key order aside). */
export function sameSettings(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  const norm = (o: Readonly<Record<string, unknown>>) =>
    JSON.stringify(Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1)));
  return norm(a) === norm(b);
}

/**
 * The settings after the dialog's fields (VM-1176): a filled field is stored trimmed, an empty one removed; other keys
 * stay as they are.
 */
export function withSettingFields(
  current: Readonly<Record<string, unknown>>,
  fields: readonly SettingField[],
  values: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  for (const f of fields) {
    const v = (values[f.key] ?? '').trim();
    if (f.boolean) {
      if (v === 'true') next[f.key] = true;
      else delete next[f.key];
    } else if (v) next[f.key] = v;
    else delete next[f.key];
  }
  return next;
}

/** Sign-in choices of the dialog; `approle` = HashiCorp Vault's role id + secret id (VM-852). */
/** `app` = a GitHub App: its private key is the secret, app id and owner are settings (VM-1159). */
export type AuthChoice = 'token' | 'basic' | 'approle' | 'app' | 'none';

/**
 * Presets (§17.44.2): public services that are a provider at a fixed URL, offered only on the tabs of their `kinds`
 * (VM-1250: a git host's preset does not lead the Registry tab just because its provider also serves a registry).
 */
const PRESETS: readonly (Omit<ProviderChoice, 'needsUrl' | 'auth' | 'settings'> & {
  auth?: readonly AuthChoice[];
  kinds: readonly IntegrationKind[];
})[] = [
  { id: 'github.com', label: 'GitHub.com', provider: 'github', url: 'https://github.com', kinds: ['git', 'tracker'] },
  { id: 'codeberg', label: 'Codeberg', provider: 'forgejo', url: 'https://codeberg.org', kinds: ['git', 'tracker'] },
  { id: 'gitlab.com', label: 'GitLab.com', provider: 'gitlab', url: 'https://gitlab.com', kinds: ['git', 'tracker'] },
  {
    id: 'ntfy.sh',
    label: 'ntfy.sh',
    provider: 'ntfy',
    url: 'https://ntfy.sh',
    auth: ['none', 'token'],
    kinds: ['notify'],
  },
];

/** A preset's option text: its provider in parentheses unless the label already names it ('Codeberg (Forgejo)', 'GitHub.com'). */
export function presetLabel(label: string, provider: string): string {
  if (label === 'GitHub.com' && provider === 'github') return label;
  const name = providerLabel(provider);
  return label.toLowerCase().startsWith(name.toLowerCase()) ? label : `${label} (${name})`;
}

export interface TokenGuide {
  href: string;
  scopes: string;
  /** What else decides which token to create: other token kinds, what a weaker one cannot do. */
  note?: string;
}

/** Official token creation page and least useful scopes for a provider's git and review integration. */
export function tokenGuideFor(provider: string, url: string): TokenGuide | null {
  const origin = url.replace(/\/$/, '');
  switch (provider) {
    case 'github':
      return {
        href: `${origin}/settings/tokens/new`,
        scopes: 'repo (classic token)',
        note: `Add delete_repo to let it delete repos too. Fine-grained tokens need ${githubTokenPermissionsText()}; repo settings also use Variables and Secrets (read and write). The pipeline step check_ci fails with fine-grained tokens.`,
      };
    case 'gitlab':
      return origin
        ? {
            href: `${origin}/-/user_settings/personal_access_tokens`,
            scopes: 'api',
            note: 'A group token needs the Maintainer role in the group.',
          }
        : null;
    case 'gitea':
    case 'forgejo':
      return origin
        ? {
            href: `${origin}/user/settings/applications`,
            scopes: 'read:repository, write:repository, read:issue, write:issue',
            ...(provider === 'gitea'
              ? { note: "With a site admin's token each run gets its own token for its project's repos only." }
              : {}),
          }
        : null;
    case 'bitbucket':
      return {
        href: 'https://bitbucket.org/account/settings/api-tokens',
        scopes:
          'read:repository:bitbucket, write:repository:bitbucket, read:pullrequest:bitbucket, write:pullrequest:bitbucket',
      };
    default:
      return null;
  }
}

/** Providers that need no URL (a hosted API with one address, or nothing to reach). */
const NO_URL = new Set(['webpush', 'claude', 'codex', 'telegram', 'discord', 'slack', 'dockerhub', 'ghcr', 'ssh']);
/** Providers whose URL depends on the credential. */
const OPTIONAL_URL = new Set(['kubernetes']);
/**
 * Deploy targets whose secret is a file with line breaks (VM-2703): the label and hint of its multi-line field.
 */
export const FILE_SECRET: Readonly<Record<string, { label: string; hint: string }>> = {
  docker: {
    label: 'Private key',
    hint: 'The SSH private key for ssh://, or the TLS client key (PEM) for tcp://.',
  },
  ssh: { label: 'Private key', hint: 'The SSH private key that signs in on the host.' },
  kubernetes: {
    label: 'Kubeconfig or token',
    hint: 'A kubeconfig file, or a service-account token (then fill in the URL and the CA certificate).',
  },
};
/** Providers whose usual address is fixed. */
const DEFAULT_URL: Readonly<Record<string, string>> = {
  github: 'https://github.com',
  gitlab: 'https://gitlab.com',
  bitbucket: 'https://bitbucket.org',
};
const AUTH: Readonly<Record<string, readonly AuthChoice[]>> = {
  webpush: ['none'],
  oci: ['basic', 'token', 'none'],
  harbor: ['basic', 'token'],
  dockerhub: ['basic', 'token'],
  ghcr: ['basic', 'token'],
  ntfy: ['none', 'token', 'basic'],
  smtp: ['basic'],
  webhook: ['none', 'token'],
  mcp: ['none', 'token'],
  vault: ['token', 'approle'],
  github: ['token', 'app'],
  fake: ['token', 'basic', 'none'],
};
/** Not added here: the built-in host, and AI accounts (they need a login flow: Integrations › AI accounts). */
const NOT_ADDABLE = new Set(['vibemachine', 'webpush', 'claude', 'codex']);

/**
 * What the add dialog offers on a tab: the presets of the tab's kind first (ours, then adapters'), then every provider
 * serving the kind — the master's list (`GET /integration-providers`: spec table plus registered adapters, e.g. a test
 * adapter), else the spec table — alphabetically by label. An adapter's auth methods and URL need win over the
 * defaults here.
 */
export function providerChoices(
  kind: IntegrationKind,
  infos?: readonly IntegrationProviderInfo[] | undefined,
): ProviderChoice[] {
  const list: IntegrationProviderInfo[] = infos
    ? [...infos]
    : Object.entries(INTEGRATION_PROVIDER_KINDS).map(([provider, kinds]) => ({
        provider,
        kinds: [...kinds],
        adapter: false,
        auth_methods: [],
        needs_url: null,
        presets: [],
      }));
  const serving = list.filter((i) => i.kinds.includes(kind) && !NOT_ADDABLE.has(i.provider));
  const authOf = (i: IntegrationProviderInfo): readonly AuthChoice[] => {
    const known = i.auth_methods.filter(
      (m): m is AuthChoice => m === 'token' || m === 'basic' || m === 'approle' || m === 'app' || m === 'none',
    );
    return known.length ? known : (AUTH[i.provider] ?? ['token']);
  };
  const needsUrlOf = (i: IntegrationProviderInfo) => i.needs_url ?? !NO_URL.has(i.provider);
  const plain: ProviderChoice[] = serving
    .map((i) => ({
      id: i.provider,
      label: i.provider === 'github' ? 'GitHub Enterprise Server' : providerLabel(i.provider),
      provider: i.provider,
      url: DEFAULT_URL[i.provider] ?? '',
      needsUrl: needsUrlOf(i) && !OPTIONAL_URL.has(i.provider),
      ...(OPTIONAL_URL.has(i.provider) ? { optionalUrl: true } : {}),
      ...(infos && !i.adapter ? { untestable: true } : {}),
      auth: authOf(i),
      settings: settingFieldsOf(i),
      extraSecrets: extraSecretFieldsOf(i),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const byProvider = new Map(serving.map((i) => [i.provider, i]));
  const presets: ProviderChoice[] = [
    ...PRESETS.filter((x) => x.kinds.includes(kind) && byProvider.has(x.provider)).map(({ kinds: _kinds, ...x }) => ({
      ...x,
      auth: x.auth ?? authOf(byProvider.get(x.provider)!),
      settings: settingFieldsOf(byProvider.get(x.provider)!),
      extraSecrets: extraSecretFieldsOf(byProvider.get(x.provider)!),
    })),
    ...serving.flatMap((i) =>
      i.presets
        .filter((p) => !PRESETS.some((x) => x.id === p.id))
        .map((p) => ({
          id: p.id,
          label: p.label,
          provider: i.provider,
          url: p.url ?? '',
          auth: authOf(i),
          settings: settingFieldsOf(i),
          extraSecrets: extraSecretFieldsOf(i),
          ...(Object.keys(p.settings).length ? { presetSettings: p.settings } : {}),
        })),
    ),
  ].map((x) => ({ ...x, label: presetLabel(x.label, x.provider), needsUrl: true }));
  const choices = [...presets, ...plain];
  if (kind !== 'git') return choices;
  const github = choices.find((c) => c.id === 'github.com');
  return github ? [github, ...choices.filter((c) => c !== github)] : choices;
}

/** Secrets suitable for testing an HTTP git remote: user-created tokens, not VibeMachine's platform credentials. */
export function gitRemoteCredentials(secrets: readonly Secret[]): Secret[] {
  return secrets.filter((secret) => !secret.name.startsWith('VIBEM_'));
}

/** Integrations the master keeps as git provider records (`legacy-bridge.ts`), with that record's name rules. */
const GIT_RECORDS: ReadonlySet<string> = new Set(['gitea', 'github', 'gitlab']);
export const isGitRecord = (provider: string): boolean => GIT_RECORDS.has(provider);
const RESERVED_PROVIDER_NAMES: readonly string[] = ['none', 'builtin', 'gitea'];

/**
 * Why a git provider record cannot have this name (the API's rules), null when it can. Built-in names stay reserved
 * even when not listed (`gitea` = the Gitea of the master's environment, task VM-45).
 */
export function gitProviderNameProblem(name: string): string | null {
  if (RESERVED_PROVIDER_NAMES.includes(name)) {
    return `${name} is reserved for a built-in provider; choose another name.`;
  }
  if (name.length > 40) return `At most 40 characters (${name.length} now).`;
  if (!/^[a-z][a-z0-9-]*$/.test(name)) return 'Lower-case letters, digits and -, starting with a letter.';
  return null;
}

/**
 * A suggested name: the preset or provider id, made unique against the taken names (`github`, `github-2`); a Gitea is
 * `gitea-home`, as `gitea` is reserved.
 */
export function suggestName(choice: Pick<ProviderChoice, 'id' | 'provider'>, taken: readonly string[]): string {
  const id = (choice.id.includes('.') ? choice.provider : choice.id).toLowerCase();
  const base = id === 'gitea' ? 'gitea-home' : id;
  const lower = new Set(taken.map((t) => t.toLowerCase()));
  if (!lower.has(base)) return base;
  for (let i = 2; ; i++) if (!lower.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** Name check of the add/edit form (the server checks again): null = fine. */
export function nameProblem(name: string, taken: readonly string[], current?: string): string | null {
  if (!name) return 'Give it a name.';
  if (name.length > 64) return `At most 64 characters (${name.length} now).`;
  if (name.trim() !== name) return 'No spaces at the start or end.';
  if (name.includes('/')) return 'No "/" in names.';
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(name)) return 'This looks like an id; choose another name.';
  const lower = name.toLowerCase();
  if (lower !== current?.toLowerCase() && taken.some((t) => t.toLowerCase() === lower)) return 'This name is taken.';
  return null;
}

/**
 * Whether the add/edit form shows the URL field. Once edited it stays, also when emptied: a new address is typed into
 * the field the old one was deleted from (VM-2605).
 */
export function showsUrlField(
  choice: Pick<ProviderChoice, 'needsUrl' | 'optionalUrl'> | undefined,
  url: string,
  edited: boolean,
): boolean {
  return Boolean(choice?.needsUrl || choice?.optionalUrl || url || edited);
}

/** URL check: null = fine (empty is fine when the provider needs none). */
export function urlProblem(url: string, needsUrl: boolean): string | null {
  if (!url) return needsUrl ? 'This provider needs a URL.' : null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'Not a valid URL.';
  }
  // A mail server (the email integration) is smtp:// or smtps:// (VM-1693); the adapter checks its own scheme.
  if (!/^(?:https?|smtps?):$/.test(parsed.protocol)) return 'Expected an http(s) URL (smtp(s) for a mail server).';
  if (parsed.username || parsed.password) return 'Put credentials in the secret, not in the URL.';
  return null;
}

export const HEALTH_TONE: Readonly<Record<Integration['health']['state'], Tone>> = {
  ok: 'green',
  degraded: 'yellow',
  failing: 'red',
  unknown: 'tx3',
};

type Capability = Integration['capabilities']['items'][number];

/** A capability the adapter leaves out by design (`not used: the issues are polled`): no problem of this integration. */
export const notUsed = (c: Pick<Capability, 'ok' | 'detail'>): boolean => !c.ok && /^not used\b/i.test(c.detail ?? '');

/**
 * The failed capabilities a role of the integration needs whose reason is a setting, not a scope (VM-2700: a tracker
 * without a project key): the card shows the reason as text, as phones have no hover.
 */
export function lackingReasons(kinds: readonly string[], caps: readonly Capability[]): Capability[] {
  return caps.filter(
    (c) =>
      !c.ok &&
      c.detail &&
      c.missing_scopes.length === 0 &&
      !/^not checked\b/i.test(c.detail) &&
      roleNeeding(c.name, kinds) !== null,
  );
}

/** Health pill text: `ok`, `failing`, `not checked`, `no test yet`. */
export function healthText(i: Pick<Integration, 'health' | 'adapter' | 'enabled'>): string {
  if (!i.enabled) return 'disabled';
  if (!i.adapter && i.health.state === 'unknown') return 'no test yet';
  return i.health.state === 'unknown' ? 'not checked' : i.health.state;
}

/**
 * Where a row is changed when not here (§17.44.8, VM-819): built-in and env rows are fixed (the built-in registry's
 * address and namespace change on the Container registry card, VM-1695).
 * null = editable here.
 */
export function managedElsewhere(i: Pick<Integration, 'source' | 'migrated_from' | 'provider'>): string | null {
  // The built-in registry's address and namespace change on its Container registry card (VM-1695).
  if (i.source === 'builtin' && i.provider === 'vibemachine') {
    return 'Built in: only its registry address and namespace change, on the Container registry card.';
  }
  if (i.source === 'builtin') return 'Built in: cannot be changed or removed.';
  if (i.source === 'env') return "Configured by the master's environment (VIBEM_* variables).";
  const from = i.migrated_from;
  if (from?.table === 'config') {
    // Mirrors of the retired settings (VM-1693/VM-1695) are detached at the next master start.
    return 'Mirrors a retired setting: it becomes editable after the next master start.';
  }
  return null;
}

/**
 * A notify integration the owner added (VM-1353): routed by its own name in Settings › Notifications, unlike the
 * built-in web push row and the rows mirrored from the channel settings (reached through their channel).
 */
export function addedNotify(i: Pick<Integration, 'kinds' | 'source'>): boolean {
  return !notifyRouted(i);
}

/** The events routed to an added notify integration (its name in the event's row of the notification table). */
export function notifyEventsOf(
  name: string,
  n: { routes: Readonly<Record<string, readonly string[]>> } | undefined,
): string[] {
  if (!n) return [];
  return Object.entries(n.routes)
    .filter(([, list]) => list.includes(name))
    .map(([event]) => event);
}

/**
 * The events a notify channel the owner just added is offered right after Add (VM-2194), ticked: what needs the owner
 * soon (blocking or urgent inbox items, approvals), a failed run and a failed health check.
 */
export const ROUTE_AFTER_ADD: readonly NotifyEvent[] = ['inbox_blocking', 'inbox_approval', 'run_failed', 'health'];

/**
 * The global config merge patch that routes `events` to the channel `name` (VM-2194): each event's row keeps what it
 * names now (`routes`, the effective table) and gets `name` once; rows of other events are not written. Null when
 * there is nothing to change.
 */
export function routeToPatch(
  name: string,
  events: Iterable<NotifyEvent>,
  routes: Readonly<Record<string, readonly string[]>> | undefined,
): { notifications: { routes: Record<string, string[]> } } | null {
  const out: Record<string, string[]> = {};
  for (const e of NOTIFY_EVENTS) {
    if (![...events].includes(e)) continue;
    const now = routes?.[e] ?? [];
    if (!now.includes(name)) out[e] = [...now, name];
  }
  return Object.keys(out).length ? { notifications: { routes: out } } : null;
}

/** Whether the Add/Edit dialog says how a notify integration gets notifications (VM-1353: route it by name). */
export function dialogSaysRouteIt(kind: string, entry: Pick<Integration, 'kinds' | 'source'> | null): boolean {
  return kind === 'notify' && (entry === null || addedNotify(entry));
}

/**
 * Providers whose integrations keep their credential in a legacy record (accounts, git providers): the API refuses an
 * external secret ref there (`external_ref_not_allowed`, VM-852) until their migration. Mirrors the master's
 * `LEGACY_CREATE_PROVIDERS`.
 */
const LEGACY_CREDENTIAL_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex', 'gitea', 'github', 'gitlab']);

/**
 * Whether an integration's credential may be an external secret ref (VM-1194, SPEC §17.44.4): not a secrets
 * integration's own credential (no chains), not a legacy-backed row (mirrored from a record or created through one).
 */
export function externalRefAllowed(
  provider: string,
  entry: Pick<Integration, 'kinds' | 'migrated_from'> | null,
): boolean {
  const kinds = entry?.kinds ?? INTEGRATION_PROVIDER_KINDS[provider] ?? [];
  if (kinds.includes('secrets')) return false;
  if (entry?.migrated_from) return false;
  return !LEGACY_CREDENTIAL_PROVIDERS.has(provider);
}

/** The secrets integrations a credential may name (enabled, kind `secrets`, never `self`), sorted by name. */
export function secretSources(
  list: readonly Pick<Integration, 'id' | 'name' | 'kinds' | 'enabled'>[],
  self?: string,
): string[] {
  return list
    .filter((i) => i.kinds.includes('secrets') && i.enabled && i.id !== self)
    .map((i) => i.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * A stored credential ref as a card shows it (VM-1194): an external ref reads "kv/vibem/github#token from vault-main",
 * a vault secret name stays as it is.
 */
export function credentialText(ref: string): { text: string; external: boolean } {
  const p = parseExternalSecretRef(ref);
  return p
    ? { text: `${p.mount}/${p.path}#${p.key} from ${p.integration}`, external: true }
    : { text: ref, external: false };
}

/**
 * A project role as people read it (VM-1250): the Integrations tab of its kind ('Git', 'Trackers', 'Notifications',
 * 'AI'), so the roles card and the tabs name the same thing one way; an unknown role keeps its key, underscores spaced.
 */
export function roleLabel(role: string): string {
  const kind = (INTEGRATION_ROLES as Readonly<Record<string, { kind: IntegrationKind }>>)[role]?.kind;
  return INTEGRATION_TABS.find((t) => t.kind === kind)?.label ?? role.replace(/_/g, ' ');
}

/** Who uses an integration through project roles: `Shop: Git`, grouped per project, in project order. */
export function usedBy(id: string, projects: readonly { name: string; roles?: ProjectIntegrations | undefined }[]) {
  const out: { name: string; roles: string[]; inherited: boolean }[] = [];
  for (const p of projects) {
    const hits = (p.roles?.roles ?? []).filter((r) => r.effective.some((e) => e.id === id));
    if (hits.length === 0) continue;
    out.push({
      name: p.name,
      roles: hits.map((r) => roleLabel(r.role)),
      inherited: hits.every((r) => r.source !== 'project'),
    });
  }
  return out;
}

/**
 * The roles the master refuses to remove an integration under (409 `in_use`, VM-2560): the global default and the
 * projects' own choices that name it. A project that only inherits the default is not a user of its own; a name left
 * out of the effective roles (disabled) still counts.
 */
export function removalBlockers(
  i: Pick<Integration, 'id' | 'name'>,
  projects: readonly { slug: string; name: string; roles?: ProjectIntegrations | undefined }[],
  roles: Readonly<Record<string, unknown>> | undefined,
): { global: IntegrationRole[]; projects: { slug: string; name: string; roles: IntegrationRole[] }[] } {
  const names = (v: unknown) => (Array.isArray(v) ? v.includes(i.name) : v === i.name);
  const uses = (r: ProjectIntegrations['roles'][number]) => names(r.value) || r.effective.some((e) => e.id === i.id);
  const set = (p: { roles?: ProjectIntegrations | undefined }, source: 'project' | 'global') =>
    (p.roles?.roles ?? []).filter((r) => r.source === source && uses(r)).map((r) => r.role);
  const inherited = new Set(projects.flatMap((p) => set(p, 'global')));
  return {
    global: INTEGRATION_ROLE_NAMES.filter((r) => names(roles?.[r]) || inherited.has(r)),
    projects: projects
      .map((p) => ({ slug: p.slug, name: p.name, roles: set(p, 'project') }))
      .filter((p) => p.roles.length > 0),
  };
}

/** Global roles (`integrations.roles.*` of the effective config) that name this integration. */
export function globalRoles(name: string, roles: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!roles) return [];
  return Object.entries(roles)
    .filter(([, v]) => (Array.isArray(v) ? v.includes(name) : v === name))
    .map(([k]) => roleLabel(k));
}

/** `all projects` / `Shop, Docs` / `4 projects`: by name, as the Projects field shows them (VM-3020). */
export function allowedText(
  ids: readonly string[],
  projects: readonly { id: string; name: string; slug: string }[],
): string {
  if (ids.length === 0) return 'all projects';
  return ids.length <= 3 ? ids.map((id) => projectName(id, projects)).join(', ') : `${ids.length} projects`;
}

// ── "MCP for agents" (SPEC §17.44.6, task VM-1057) ─────────────────────────────────────────────────────────────────

/** Run modes that get the generated entry by default (the master's `DEFAULT_MCP_MODES`). */
export const DEFAULT_MCP_MODES: readonly RunMode[] = ['dev', 'test', 'controller', 'chat'];

/** The toggle as the card reads it: the stored `mcp` object with the master's defaults filled in. */
export interface McpToggleView {
  enabled: boolean;
  /**
   * The server's form: remote http, a stdio command in a node sidecar (VM-1058), a command inside run containers with a
   * per-run token (VM-1205), null = none set yet.
   */
  transport: 'http' | 'stdio' | 'container' | null;
  /** Remote Streamable HTTP endpoint; null = none (or a stdio server). */
  url: string | null;
  /** stdio: the command, its arguments and plain env, the credential's env name, the memory cap, the node. */
  command: string | null;
  args: string[];
  env: Record<string, string>;
  credentialEnv: string;
  memoryMb: number;
  node: string | null;
  /** container: the per-run token's env name and lifetime; whether the owner confirmed that a token enters runs. */
  tokenEnv: string;
  ttlMinutes: number;
  tokenConfirmed: boolean;
  authHeader: string;
  authPrefix: string;
  modes: RunMode[];
  toolAllowlist: string[];
  writeTools: boolean;
  /** The owner trusts the server's answers (VM-1306): runs that called it are merged without the owner's review. */
  trustedAnswers: boolean;
  /** A migrated row whose toggle maps a catalog entry (the built-in gitea server): switch only, no server. */
  catalog: string | null;
}

export function mcpView(i: Pick<Integration, 'mcp'>): McpToggleView {
  const m = i.mcp as Record<string, unknown>;
  const server = (m.server ?? null) as {
    transport?: string;
    url?: string;
    auth_header?: string;
    auth_prefix?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    credential_env?: string;
    memory_mb?: number;
    node?: string | null;
    token_env?: string;
    ttl_minutes?: number;
  } | null;
  const inRun = server?.transport === 'container' && typeof server.command === 'string';
  const stdio = (server?.transport === 'stdio' || inRun) && typeof server?.command === 'string';
  return {
    enabled: m.enabled === true,
    transport: inRun ? 'container' : stdio ? 'stdio' : server?.url ? 'http' : null,
    url: stdio ? null : (server?.url ?? null),
    command: stdio ? server.command! : null,
    args: stdio && Array.isArray(server.args) ? server.args : [],
    env: stdio && server.env ? server.env : {},
    credentialEnv: (stdio && server.credential_env) || 'MCP_TOKEN',
    memoryMb: (stdio && server.memory_mb) || MCP_SIDECAR_MEMORY_MB,
    node: stdio && !inRun ? (server.node ?? null) : null,
    tokenEnv: (inRun && server.token_env) || 'MCP_TOKEN',
    ttlMinutes: (inRun && server.ttl_minutes) || MCP_RUN_TOKEN_TTL_MINUTES,
    tokenConfirmed: inRun && !!m.token_in_runs,
    authHeader: server?.auth_header ?? 'Authorization',
    authPrefix: server?.auth_prefix ?? 'Bearer ',
    modes: mcpSessionModes(Array.isArray(m.modes) ? (m.modes as RunMode[]) : DEFAULT_MCP_MODES),
    toolAllowlist: Array.isArray(m.tool_allowlist) ? (m.tool_allowlist as string[]) : [],
    writeTools: m.write_tools === true,
    trustedAnswers: m.trusted_answers === true,
    catalog: typeof m.catalog === 'string' ? m.catalog : null,
  };
}

/** The generated catalog name of an integration's MCP entry (mirrors the master's `integrationMcpName`). */
export function integrationMcpName(name: string): string {
  return `integration-${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`.slice(0, 64);
}

/** The integration a generated MCP catalog entry comes from (`source: integration:<name>`); null for others. */
export function generatedFrom(source: string | undefined | null): string | null {
  return source?.startsWith('integration:') ? source.slice('integration:'.length) || null : null;
}

/** Tool names from the allowlist box: split on commas, spaces and new lines, duplicates dropped. */
export function parseToolList(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

/** What is wrong with a tool allowlist (null = fine); the API takes up to 200 names of 1–100 characters. */
export function toolListProblem(tools: readonly string[]): string | null {
  if (tools.length > 200) return 'At most 200 tools.';
  const long = tools.find((t) => t.length > 100);
  return long ? `Too long: ${long.slice(0, 30)}…` : null;
}

/** Memory cap of a stdio sidecar when none is set (the master's `MCP_SIDECAR_DEFAULT_MEMORY_MB`). */
export const MCP_SIDECAR_MEMORY_MB = 256;

/** Per-run token lifetime when none is set (the master's `MCP_RUN_TOKEN_DEFAULT_TTL_MINUTES`). */
export const MCP_RUN_TOKEN_TTL_MINUTES = 120;

/** The command line of a stdio server as the card shows it. */
export function stdioCommandLine(view: Pick<McpToggleView, 'command' | 'args'>): string {
  return [view.command ?? '', ...view.args.map((a) => (/[\s"']/.test(a) || a === '' ? JSON.stringify(a) : a))]
    .join(' ')
    .trim();
}

/** `K=V` lines of the env box → the env object; the first problem instead when a line is not `NAME=value`. */
export function parseEnvLines(text: string): { env: Record<string, string>; problem: string | null } {
  const env: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    const name = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) return { env, problem: `Not NAME=value: ${line.slice(0, 30)}` };
    env[name] = line.slice(eq + 1);
  }
  return { env, problem: Object.keys(env).length > 64 ? 'At most 64 variables.' : null };
}

/** What is wrong with a stdio server's fields (null = fine); mirrors `IntegrationMcpStdioServer`. */
export function stdioProblem(f: {
  command: string;
  args: readonly string[];
  credentialEnv: string;
  memoryMb: string;
}): string | null {
  if (!f.command.trim()) return 'The command is required.';
  if (f.command.length > 500) return 'The command has at most 500 characters.';
  if (f.args.length > 64) return 'At most 64 arguments.';
  if (f.args.some((a) => a.length > 1000)) return 'An argument has at most 1000 characters.';
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(f.credentialEnv.trim())) {
    return 'The credential variable is an env name, e.g. MCP_TOKEN.';
  }
  const mb = Number(f.memoryMb);
  if (!/^\d+$/.test(f.memoryMb.trim()) || mb < 64 || mb > 4096) return 'Memory: 64–4096 MB.';
  return null;
}

/** What is wrong with a per-run token lifetime (null = fine); mirrors `IntegrationMcpContainerServer.ttl_minutes`. */
export function ttlProblem(text: string): string | null {
  const n = Number(text.trim());
  return /^\d+$/.test(text.trim()) && n >= 10 && n <= 1440 ? null : 'Token lifetime: 10–1440 minutes.';
}

/** What is wrong with the MCP server URL (null = fine); mirrors `IntegrationMcpServer.url`. */
export function mcpUrlProblem(url: string): string | null {
  if (!url) return 'The MCP server URL is required.';
  if (!/^https?:\/\/[^/\s]+/i.test(url)) return 'An http(s) URL, e.g. https://mcp.example.com/mcp.';
  if (/^https?:\/\/[^/]*@/i.test(url)) return 'No credentials in the URL: the integration adds its own.';
  if (url.length > 500) return 'At most 500 characters.';
  try {
    new URL(url);
  } catch {
    return 'Not a valid URL.';
  }
  return null;
}

/** `30 s`, `5 min`, `1 h 30 min` for a poll interval. */
export function intervalText(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

/**
 * How a git integration gets its changes (VM-859): `webhooks`, `polling every 5 min`, `polling off`, with the mode when
 * it is forced (`polling every 5 min (always)`) and the backoff after failed polls.
 */
export function eventsText(e: IntegrationEvents): string {
  if (e.active === 'off') return e.mode === 'webhook' ? 'webhooks' : 'polling off (interval 0)';
  if (e.active === 'webhook') return e.mode === 'webhook' ? 'webhooks only' : 'webhooks (they arrive, no polling)';
  const base = `polling every ${intervalText(e.interval_s)}${e.mode === 'poll' ? ' (always)' : ''}`;
  return e.failures > 0 ? `${base} · backing off after ${e.failures} failed` : base;
}

/** Which polled repos have more branches than a pass reads (VM-2461); null when none. */
export function branchListsText(e: Pick<IntegrationEvents, 'branch_lists_cut'>): string | null {
  const cut = e.branch_lists_cut ?? [];
  if (!cut.length) return null;
  const names = `${cut.slice(0, 3).join(', ')}${cut.length > 3 ? ` and ${cut.length - 3} more` : ''}`;
  return `too many branches in ${names}: only the first 10 pages, the merge and the default branch are watched`;
}

/**
 * The card's webhook line (VM-2195): the last delivery, or that none came since the install (red), and the deliveries
 * refused for a bad signature (yellow); null when there is nothing to say. `agoOf` formats a time as "5 min ago".
 */
export function webhookText(
  e: Pick<
    IntegrationEvents,
    'last_webhook_at' | 'webhook_installed_at' | 'no_delivery_since_install' | 'webhooks_rejected' | 'last_rejected_at'
  >,
  agoOf: (iso: string) => string,
): { tone: Tone; text: string } | null {
  const parts: string[] = [];
  let tone: Tone = 'tx2';
  if (e.no_delivery_since_install && e.webhook_installed_at) {
    parts.push(`no delivery since install (${agoOf(e.webhook_installed_at)})`);
    tone = 'red';
  } else if (e.last_webhook_at) {
    parts.push(`last delivery ${agoOf(e.last_webhook_at)}`);
  } else if (e.webhook_installed_at) {
    parts.push(`installed ${agoOf(e.webhook_installed_at)}, waiting for the first delivery`);
    tone = 'tx3';
  }
  const refused = e.webhooks_rejected ?? 0;
  if (refused > 0) {
    parts.push(
      `${refused} refused for a bad signature${e.last_rejected_at ? ` (last ${agoOf(e.last_rejected_at)})` : ''}: install the webhooks again`,
    );
    if (tone !== 'red') tone = 'yellow';
  }
  return parts.length ? { tone, text: parts.join(' · ') } : null;
}

/** The rate-limit budget line: `4,988 of 5,000 requests left · resets 14:05`; null when the provider sends none. */
export function budgetText(r: IntegrationRateLimit | null, clockOf: (iso: string) => string): string | null {
  if (!r) return null;
  const n = (v: number) => v.toLocaleString('en-US');
  const left =
    r.remaining !== null && r.limit !== null
      ? `${n(r.remaining)} of ${n(r.limit)} requests left`
      : r.remaining !== null
        ? `${n(r.remaining)} requests left`
        : r.low
          ? 'near the limit'
          : `limit ${n(r.limit ?? 0)}`;
  return `${left}${r.reset_at ? ` · resets ${clockOf(r.reset_at)}` : ''}`;
}

/** Tone of the budget: yellow when low, red when nothing is left. */
export function budgetTone(r: IntegrationRateLimit): Tone {
  if (r.remaining === 0) return 'red';
  return r.low ? 'yellow' : 'tx2';
}

/** Labels and hints of the Changes choice (VM-859). */
export const EVENT_MODE_LABEL: Readonly<Record<IntegrationEventMode, string>> = {
  auto: 'Automatic',
  webhook: 'Webhooks',
  poll: 'Polling',
};
export const EVENT_MODE_HINT: Readonly<Record<IntegrationEventMode, string>> = {
  auto: 'Webhooks while they reach this master; projects without a delivery for a day are polled.',
  webhook: 'Only webhooks: choose this when the provider can reach the master.',
  poll: 'Always poll (a master on a LAN that cloud webhooks cannot reach). Conditional requests within the rate limit.',
};

/** Problem of the Poll every field (blank = the global default), or null. */
export function pollSecondsProblem(text: string): string | null {
  if (!text) return null;
  const n = Number(text);
  if (!Number.isInteger(n) || n < POLL_SECONDS_MIN || n > POLL_SECONDS_MAX) {
    return `A whole number from ${POLL_SECONDS_MIN} to ${POLL_SECONDS_MAX}, or blank for the default.`;
  }
  return null;
}

/** An auth header name (letters, digits, dashes), like the API's `auth_header`. */
export function headerProblem(header: string): string | null {
  if (!header) return 'The header name is required.';
  return /^[A-Za-z0-9-]{1,100}$/.test(header) ? null : 'Letters, digits and dashes only.';
}

/** The tab that lists an integration: Git for a git host, else the first tab of its kinds with its card, else its first kind's tab. */
export function tabFor(i: Pick<Integration, 'name' | 'kinds' | 'migrated_from' | 'provider'>): IntegrationTab | null {
  const of = INTEGRATION_TABS.filter((t) => i.kinds.includes(t.kind));
  return of.find((t) => t.path === 'git' || cardsFor(t, [i]).length > 0) ?? of[0] ?? null;
}

/**
 * The settings to send for the Changes choice, keeping the other settings; null when nothing changes (an unchanged
 * edit sends no settings). `auto` and a blank interval are stored as absent keys (the defaults).
 */
export function pollSettings(
  current: Readonly<Record<string, unknown>>,
  mode: IntegrationEventMode,
  seconds: number | null,
): Record<string, unknown> | null {
  const next: Record<string, unknown> = { ...current };
  delete next.events;
  delete next.poll_seconds;
  if (mode !== 'auto') next.events = mode;
  if (seconds !== null && mode !== 'webhook') next.poll_seconds = seconds;
  const same =
    (current.events ?? 'auto') === (next.events ?? 'auto') &&
    (current.poll_seconds ?? null) === (next.poll_seconds ?? null);
  return same ? null : next;
}

/** A status line as a sentence (VM-1250): adapters word failures in lower case ('the registry is unreachable …'). */
export function sentence(text: string): string {
  return capitalFirst(text);
}

/** The Test just pressed: its result (or why the request failed) and what the integration was when it was pressed. */
export interface PressedTest {
  result: IntegrationTestResult | string;
  version: number | undefined;
  /** The integration's stored test at that time. */
  before: string | null;
}

/** A pressed Test's result while it still counts (VM-2561): gone once the integration was changed or tested again. */
export function currentTest(
  test: PressedTest | null,
  entry: Pick<Integration, 'version' | 'last_test'> | undefined,
): PressedTest['result'] | null {
  if (!test) return null;
  if (!entry) return test.result;
  if (test.version !== undefined && entry.version !== test.version) return null;
  const at = typeof test.result === 'string' ? test.before : test.result.tested_at;
  const stored = entry.last_test?.tested_at;
  return stored && (!at || stored > at) ? null : test.result;
}

/**
 * The health error a card shows (VM-1250): none when disabled, and none while the result of a Test just pressed says
 * the same thing (a failed test also becomes the health error, so the card would print it twice).
 */
export function cardHealthError(
  health: { error: string | null },
  enabled: boolean,
  testText: string | null,
): string | null {
  if (!health.error || !enabled) return null;
  return testText !== null && testText.trim() === health.error.trim() ? null : health.error;
}
