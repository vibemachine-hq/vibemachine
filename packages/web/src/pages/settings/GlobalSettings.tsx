/**
 * Settings (tasks 326, 376; DESIGN §5 `GlobalSettings`, mockup GlobalSettings.dc.html): `SettingsSubNav` in the mockups'
 * order — General (typed cards), Security (password, sessions, Danger zone; task 370), Git (provider, remote test, SSH
 * host keys), Tools (catalog, preinstall, policies), Packages, MCP, Skills (M5), Prompt builder, Notifications, Preview
 * DNS, Secrets (names only; values write-only), API tokens (secret shown once), Updates & backups (M8), About — plus
 * "All keys": every config key with provenance, Override/Reset and explain. Config changes from any section share
 * one sticky Save bar (one versioned patch).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiToken, ApiTokenCreated, ConfigDocument, Project, Secret } from '@vibem/shared';
import { Copy, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { GLOBAL_CONFIG_SECTIONS, rowsOf, sectionRows, type ConfigRow } from '../../ui/config.js';
import {
  ConfigSaveBar,
  ConfigSectionPanel,
  SettingsSubNav,
  useConfigEditing,
  type ConfigEditing,
} from '../../ui/ConfigEditor.js';
import { useCopied } from '../../ui/clipboard.js';
import { ago, fullTime } from '../../ui/format.js';
import { useProjects } from '../../ui/projects.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { AboutSettings } from './AboutSettings.js';
import { GeneralSettings } from './GeneralSettings.js';
import { GitSettings } from './GitSettings.js';
import { PreviewDnsSettings } from './PreviewDnsSettings.js';
import { SecuritySettings } from './SecuritySettings.js';
import { ToolsSettings } from './ToolsSettings.js';
import { McpSettings } from '../mcp/McpSettings.js';
import { PromptBuilder } from '../prompts/PromptBuilder.js';
import { PackagesPanel } from '../packages/PackagesPanel.js';

export const GLOBAL_CONFIG_KEY = ['config', 'global', 'explain'] as const;
export const SECRETS_KEY = ['secrets', 'list'] as const;
export const TOKENS_KEY = ['tokens', 'list'] as const;

type SectionKey =
  | 'general'
  | 'security'
  | 'git'
  | 'tools'
  | 'packages'
  | 'mcp'
  | 'skills'
  | 'prompts'
  | 'notifications'
  | 'preview'
  | 'secrets'
  | 'tokens'
  | 'updates'
  | 'about'
  | 'advanced';

/** The mockups' 14 sections (task 376), then "All keys" for every config key (DESIGN.md § Settings deviations). */
export const SETTINGS_NAV: { key: SectionKey; label: string }[] = [
  { key: 'general', label: 'General' },
  { key: 'security', label: 'Security' },
  { key: 'git', label: 'Git' },
  { key: 'tools', label: 'Tools' },
  { key: 'packages', label: 'Packages' },
  { key: 'mcp', label: 'MCP' },
  { key: 'skills', label: 'Skills' },
  { key: 'prompts', label: 'Prompt builder' },
  { key: 'notifications', label: 'Notifications' },
  { key: 'preview', label: 'Preview DNS' },
  { key: 'secrets', label: 'Secrets' },
  { key: 'tokens', label: 'API tokens' },
  { key: 'updates', label: 'Updates & backups' },
  { key: 'about', label: 'About' },
  { key: 'advanced', label: 'All keys' },
];
/** Old links: the Danger zone lives in Security; the former config-only sections are groups of All keys. */
const ALIASES: Record<string, SectionKey> = {
  // `account` was the Security section's key until task 392.
  account: 'security',
  danger: 'security',
  models: 'advanced',
  limits: 'advanced',
  other: 'advanced',
};

/** Sections of later milestones: a placeholder naming the task. */
const LATER: Partial<Record<SectionKey, { what: string; milestone: string; tasks: string }>> = {
  skills: {
    what: 'Built-in and custom skills, versions and delivery to runs',
    milestone: 'M5',
    tasks: 'tasks 145, 148',
  },
  updates: {
    what: 'Self-update of the master and nodes, backups and restore',
    milestone: 'M8',
    tasks: 'tasks 101, 141',
  },
};

export function useGlobalConfigExplain() {
  return useQuery({
    queryKey: GLOBAL_CONFIG_KEY,
    queryFn: () => api.ops.getConfig({ query: { effective: true, explain: true } as never }) as Promise<ConfigDocument>,
  });
}

/** Sections whose content is built from the config document (they wait for it). */
const NEEDS_CONFIG: readonly SectionKey[] = ['general', 'tools', 'notifications', 'preview', 'git', 'advanced'];

export function GlobalSettings() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('section');
  const section: SectionKey =
    raw && ALIASES[raw] ? ALIASES[raw] : SETTINGS_NAV.some((n) => n.key === raw) ? (raw as SectionKey) : 'general';
  const doc = useGlobalConfigExplain();
  const editing = useConfigEditing(doc.data, (body, version) =>
    api.ops.patchConfig({ body: body as never }, { ifVersion: version }),
  );
  const rows = rowsOf(doc.data);
  const overrides = rows.filter((r) => r.source === 'global').length;
  const go = (k: SectionKey) => {
    const next = new URLSearchParams(params);
    if (k === 'general') next.delete('section');
    else next.set('section', k);
    setParams(next, { replace: true });
  };
  const later = LATER[section];
  return (
    <div className="mx-auto flex w-full max-w-[1240px] min-w-0 gap-5 max-md:flex-col max-md:gap-3">
      <SettingsSubNav<SectionKey>
        value={section}
        onChange={go}
        history="/history?entity=config"
        items={SETTINGS_NAV.map((n) => ({
          ...n,
          badge:
            n.key === 'advanced' && overrides ? (
              <span className="font-mono text-[11px] text-tx2" title="Global overrides">
                {overrides}
              </span>
            ) : LATER[n.key] ? (
              <span className="text-[11px] text-tx3">{LATER[n.key]!.milestone}</span>
            ) : undefined,
        }))}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {NEEDS_CONFIG.includes(section) && doc.error ? (
          <Note tone="red">{errorMessage(doc.error)}</Note>
        ) : NEEDS_CONFIG.includes(section) && !doc.data ? (
          <Note>Loading…</Note>
        ) : section === 'general' ? (
          <GeneralSettings rows={rows} editing={editing} />
        ) : section === 'tools' ? (
          <ToolsSettings rows={rows} editing={editing} />
        ) : section === 'preview' ? (
          <PreviewDnsSettings rows={rows} editing={editing} />
        ) : section === 'git' ? (
          <>
            <GitSettings />
            <ConfigGroup rows={rows} editing={editing} keyName="git" />
          </>
        ) : section === 'notifications' ? (
          <ConfigGroup rows={rows} editing={editing} keyName="notifications" />
        ) : section === 'advanced' ? (
          <AllKeys rows={rows} editing={editing} />
        ) : section === 'mcp' ? (
          <McpSettings />
        ) : section === 'packages' ? (
          <PackagesPanel project={null} />
        ) : section === 'prompts' ? (
          <PromptBuilder project={null} doc={doc.data} configKey={GLOBAL_CONFIG_KEY} />
        ) : section === 'secrets' ? (
          <Secrets />
        ) : section === 'tokens' ? (
          <Tokens />
        ) : section === 'about' ? (
          <AboutSettings />
        ) : later ? (
          <Card>
            <CardHeader title={SETTINGS_NAV.find((n) => n.key === section)!.label} />
            <p className="px-4 py-3 text-[13px] text-tx2">
              {later.what} <span className="text-tx3">{`(coming in ${later.milestone}, ${later.tasks})`}</span>
            </p>
          </Card>
        ) : (
          <SecuritySettings doc={doc.data} />
        )}
        <ConfigSaveBar editing={editing} />
      </div>
    </div>
  );
}

/** The key table of one config group beside the explain panel. */
function ConfigGroup({
  rows,
  editing,
  keyName,
  title,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  keyName: string;
  title?: string;
}) {
  const s = GLOBAL_CONFIG_SECTIONS.find((x) => x.key === keyName)!;
  return (
    <ConfigSectionPanel
      title={title ?? s.label}
      hint="Global overrides apply to every project"
      rows={sectionRows(rows, s, GLOBAL_CONFIG_SECTIONS, DEDICATED_PREFIXES)}
      allRows={rows}
      layer="global"
      editing={editing}
    />
  );
}

/** Every config key, grouped (the former General, Models & policy, Limits, Network & security, Git, Other tables). */
function AllKeys({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  return (
    <>
      <Note>
        Every key of the global layer with its provenance. The other sections edit the common ones; trusted networks and
        proxies are set on the master (VIBEM_TRUSTED_CIDRS / VIBEM_TRUSTED_PROXIES).
      </Note>
      {GLOBAL_CONFIG_SECTIONS.map((s) => (
        <ConfigGroup key={s.key} rows={rows} editing={editing} keyName={s.key} />
      ))}
    </>
  );
}

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

/** Secret names follow environment variable names (they become run env). */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Keys with their own settings section (MCP, Prompt builder): not repeated under Other (task 355). */
const DEDICATED_PREFIXES = ['mcp', 'prompt_builder'] as const;

/** System secrets managed elsewhere (project deploy keys, `vibem git key`); read-only here (task 345). */
const DEPLOY_KEY_PREFIX = 'VIBEM_DEPLOY_KEY_';

/**
 * Vault secrets: every secret (global Settings), or with `project` only the secrets scoped to that project — new and
 * replaced secrets are then scoped to it, keeping their other projects (Project Settings › Secrets, task 373).
 */
export function Secrets({ project }: { project?: Pick<Project, 'id' | 'slug'> } = {}) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: async () => (await api.ops.listSecrets({ query: { limit: 200 } as never })).items as Secret[],
  });
  const projects = useProjects();
  const bySlug = new Map((projects.data ?? []).map((p) => [p.id, p.slug]));
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [scope, setScope] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const put = useMutation({
    mutationFn: () => {
      const existing = (q.data ?? []).find((s) => s.name === name);
      const project_ids = project
        ? [...new Set([...(existing?.project_ids ?? []), project.id])]
        : scope
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
      return api.ops.putSecret({ body: { name, value, ...(project_ids.length ? { project_ids } : {}) } });
    },
    onSuccess: () => {
      setName('');
      setValue('');
      setScope('');
      void qc.invalidateQueries({ queryKey: ['secrets'] });
    },
  });
  const del = useMutation({
    mutationFn: (n: string) => api.ops.deleteSecret({ params: { name: n } }),
    onSuccess: () => {
      setRemoving(null);
      void qc.invalidateQueries({ queryKey: ['secrets'] });
    },
  });
  const reserved = name.toUpperCase().startsWith(DEPLOY_KEY_PREFIX);
  const validName = SECRET_NAME.test(name) && !reserved;
  const exists = (q.data ?? []).some((s) => s.name === name);
  const list = project ? (q.data ?? []).filter((s) => s.project_ids.includes(project.id)) : q.data;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (validName && value) put.mutate();
  };
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader
          title={project ? 'Secrets of this project' : 'Secrets'}
          right={<span className="font-mono">{list?.length ?? ''}</span>}
        />
        {q.error ? (
          <p className="px-4 py-3 text-[13px] text-red">{errorMessage(q.error)}</p>
        ) : !list ? (
          <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
        ) : list.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">
            {project
              ? 'No secrets scoped to this project. Secrets set here become environment variables of its runs.'
              : 'No secrets yet. Secrets you add here are encrypted; repos, accounts and MCP servers refer to them by name.'}
          </p>
        ) : (
          <ul className="divide-y divide-bd">
            {list.map((s) => (
              <li key={s.name} className="flex min-w-0 flex-wrap items-center gap-2 px-4 py-2">
                <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{s.name}</span>
                {s.name.startsWith(DEPLOY_KEY_PREFIX) ? (
                  <span title="SSH deploy key of a project; show or rotate it on the project's Repos tab">
                    <Pill tone="tx3">
                      {`system · deploy key of ${bySlug.get(s.name.slice(DEPLOY_KEY_PREFIX.length)) ?? 'a deleted project'}`}
                    </Pill>
                  </span>
                ) : s.project_ids.length ? (
                  s.project_ids.map((id) => (
                    <Pill key={id} tone="blue" mono>
                      {bySlug.get(id) ?? id.slice(-6).toLowerCase()}
                    </Pill>
                  ))
                ) : (
                  <span title="Not injected into runs; used only where a repo, account or MCP server names it">
                    <Pill tone="tx3">by name only</Pill>
                  </span>
                )}
                <span
                  className="text-[12px] text-tx3"
                  title={fullTime(s.updated_at)}
                >{`set ${ago(s.updated_at)}`}</span>
                {s.name.startsWith(DEPLOY_KEY_PREFIX) ? null : (
                  <Button kind="danger" label={`Delete ${s.name}`} onClick={() => setRemoving(s.name)}>
                    <Trash2 size={14} aria-hidden="true" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="Set a secret" />
        <form className="grid grid-cols-2 gap-3 px-4 py-3 max-md:grid-cols-1" onSubmit={submit}>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Name (env variable in runs)</span>
            <input
              aria-label="Secret name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. GH_TOKEN"
              className={`${field} font-mono`}
              autoComplete="off"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Value (write-only)</span>
            <input
              aria-label="Secret value"
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className={field}
              autoComplete="new-password"
            />
          </label>
          <label className={`col-span-2 flex flex-col gap-1 max-md:col-span-1 ${project ? 'hidden' : ''}`}>
            <span className="text-[12px] text-tx3">
              Projects (slugs, comma-separated) — scoped secrets become run env of those projects; empty = usable as a
              credential by name only
            </span>
            <input
              aria-label="Secret projects"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              placeholder="e.g. shop, sync-music"
              className={field}
            />
          </label>
          <div className="col-span-2 flex items-center gap-2 max-md:col-span-1">
            <span className="flex-1 text-[12px]">
              {put.error ? (
                <span className="text-red">{errorMessage(put.error)}</span>
              ) : reserved ? (
                <span className="text-red">{DEPLOY_KEY_PREFIX}* names are reserved for project deploy keys.</span>
              ) : name && !validName ? (
                <span className="text-red">Letters, digits and _ ; not starting with a digit.</span>
              ) : exists ? (
                <span className="text-yellow">Replaces the stored value of {name}.</span>
              ) : null}
            </span>
            <Button type="submit" kind="primary" disabled={!validName || !value || put.isPending}>
              {exists ? 'Replace' : 'Save secret'}
            </Button>
          </div>
        </form>
      </Card>
      {removing ? (
        <Dialog
          title={`Delete ${removing}?`}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <Button onClick={() => setRemoving(null)}>Cancel</Button>
              <Button kind="danger" disabled={del.isPending} onClick={() => del.mutate(removing)}>
                Delete
              </Button>
            </>
          }
        >
          <p>Runs, accounts and repos that use this secret stop working until it is set again.</p>
          {del.error ? <p className="mt-2 text-red">{errorMessage(del.error)}</p> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

const EXPIRY = [
  { key: 'never', label: 'Never', days: null },
  { key: '30', label: '30 days', days: 30 },
  { key: '90', label: '90 days', days: 90 },
] as const;

function Tokens() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: TOKENS_KEY,
    queryFn: async () => (await api.ops.listTokens({ query: { limit: 200 } as never })).items as ApiToken[],
  });
  const projects = useProjects();
  const [name, setName] = useState('');
  const [scope, setScope] = useState('owner');
  const [expiry, setExpiry] = useState<(typeof EXPIRY)[number]['key']>('never');
  const [created, setCreated] = useState<ApiTokenCreated | null>(null);
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const [copied, copy, resetCopied] = useCopied();
  const create = useMutation({
    mutationFn: () => {
      const days = EXPIRY.find((e) => e.key === expiry)?.days ?? null;
      return api.ops.createToken({
        body: {
          name: name.trim(),
          scope,
          ...(days ? { expires_at: new Date(Date.now() + days * 86_400_000).toISOString() } : {}),
        },
      }) as Promise<ApiTokenCreated>;
    },
    onSuccess: (t) => {
      setCreated(t);
      resetCopied();
      setName('');
      void qc.invalidateQueries({ queryKey: ['tokens'] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.ops.deleteToken({ params: { id } }),
    onSuccess: () => {
      setRevoking(null);
      void qc.invalidateQueries({ queryKey: ['tokens'] });
    },
  });
  // Run, node and join tokens are minted by the system; the owner manages owner and controller tokens here.
  const shown = (q.data ?? []).filter((t) => t.scope === 'owner' || t.scope.startsWith('controller:'));
  const scopeLabel = (s: string) => {
    if (!s.startsWith('controller:')) return s;
    const subject = s.slice('controller:'.length);
    if (subject === 'global') return 'global controller';
    return `controller · ${(projects.data ?? []).find((p) => p.id === subject)?.slug ?? subject.slice(-6)}`;
  };
  return (
    <div className="flex flex-col gap-3">
      {created ? (
        <Card className="border-ac">
          <CardHeader title={`Token “${created.token.name}” created`} />
          <div className="flex flex-col gap-2 px-4 py-3">
            <p className="text-[13px] text-tx2">Copy it now — it is shown only once.</p>
            <div className="flex min-w-0 items-center gap-2">
              <input
                id="new-token-secret"
                aria-label="New token"
                readOnly
                value={created.secret}
                onFocus={(e) => e.currentTarget.select()}
                className="h-9 min-w-0 flex-1 rounded-md border border-bd bg-bg px-2.5 font-mono text-[12px] max-md:h-11"
              />
              <Button label="Copy token" onClick={() => copy(created.secret, 'new-token-secret')}>
                <Copy size={14} aria-hidden="true" />
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <div>
              <Button onClick={() => setCreated(null)}>Done</Button>
            </div>
          </div>
        </Card>
      ) : null}
      <Card>
        <CardHeader title="API tokens" right={<span className="font-mono">{shown.length || ''}</span>} />
        {q.error ? (
          <p className="px-4 py-3 text-[13px] text-red">{errorMessage(q.error)}</p>
        ) : !q.data ? (
          <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
        ) : shown.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">
            No owner or controller tokens. Run and node tokens are issued automatically and not listed.
          </p>
        ) : (
          <ul className="divide-y divide-bd">
            {shown.map((t) => (
              <li key={t.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold max-md:basis-full" title={t.name}>
                  {t.name}
                </span>
                <Pill tone={t.scope === 'owner' ? 'ac' : 'blue'} mono>
                  {scopeLabel(t.scope)}
                </Pill>
                <span className="text-[12px] text-tx3">
                  {t.last_used_at ? `used ${ago(t.last_used_at)}` : 'never used'}
                  {t.expires_at ? ` · expires ${new Date(t.expires_at).toLocaleDateString()}` : ''}
                </span>
                <Button kind="danger" onClick={() => setRevoking(t)}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="Create a token" />
        <form
          className="grid grid-cols-[minmax(0,1fr)_200px_140px_auto] items-end gap-3 px-4 py-3 max-md:grid-cols-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Name</span>
            <input
              aria-label="Token name"
              value={name}
              maxLength={100}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. laptop CLI"
              className={field}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Scope</span>
            <select aria-label="Token scope" value={scope} onChange={(e) => setScope(e.target.value)} className={field}>
              <option value="owner">owner</option>
              <option value="controller:global">global controller</option>
              {(projects.data ?? []).map((p) => (
                <option key={p.id} value={`controller:${p.id}`}>{`controller · ${p.slug}`}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Expires</span>
            <select
              aria-label="Token expiry"
              value={expiry}
              onChange={(e) => setExpiry(e.target.value as typeof expiry)}
              className={field}
            >
              {EXPIRY.map((x) => (
                <option key={x.key} value={x.key}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
          <Button type="submit" kind="primary" disabled={!name.trim() || create.isPending}>
            Create
          </Button>
          {create.error ? (
            <p className="col-span-4 text-[12px] text-red max-md:col-span-1">{errorMessage(create.error)}</p>
          ) : null}
        </form>
      </Card>
      {revoking ? (
        <Dialog
          title={`Revoke “${revoking.name}”?`}
          onClose={() => setRevoking(null)}
          actions={
            <>
              <Button onClick={() => setRevoking(null)}>Cancel</Button>
              <Button kind="danger" disabled={revoke.isPending} onClick={() => revoke.mutate(revoking.id)}>
                Revoke
              </Button>
            </>
          }
        >
          <p>Clients using this token get 401 at once.</p>
          {revoke.error ? <p className="mt-2 text-red">{errorMessage(revoke.error)}</p> : null}
        </Dialog>
      ) : null}
    </div>
  );
}
