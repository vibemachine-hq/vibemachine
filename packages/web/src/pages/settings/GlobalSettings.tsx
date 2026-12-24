/**
 * Settings (tasks 326, 376; DESIGN §5 `GlobalSettings`, mockup GlobalSettings.dc.html): `SettingsSubNav` in the mockups'
 * order — General (typed cards), Security (password, sessions, Danger zone; task 370), Permissions (roles × capabilities, VM-901), Tools (one tools section: catalog, projects, Advanced (Nix); VM-875 — the former Packages section redirects there), MCP, Skills (task 148), Prompt builder, Templates (VM-776), Notifications, Preview
 * DNS, Secrets (names only; values write-only), API tokens (secret shown once), Updates & backups (VibeMachine updates from GHCR with Update now, VM-1334; What's new after master updates, VM-1024; backups, Back up now, restore; task VM-579), About — plus
 * "All keys": every config key with provenance, Override/Reset and explain. Config changes from any section share
 * one sticky Save bar (one versioned patch).
 *
 * Git (providers, remote test, SSH host keys), Registry and MCP moved to Integrations (task VM-1038, SPEC §17.44.7):
 * their old URLs (`/settings/git`, `?section=registry`, …) redirect to the tab; Notifications keeps routing, quiet hours
 * and digest moved to General's Schedule block (VM-1736), its channels to Integrations › Notifications.
 */
import { useKitMode } from '../../ui/simple.js';
import { DanglingProvider } from '../../ui/dangling.js';
import { useQuery } from '@tanstack/react-query';
import { SCHEDULE_TIME_KEYS, type ConfigDocument } from '@vibem/shared';
import { Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { api } from '../../lib/api.js';
import { GLOBAL_CONFIG_SECTIONS, rowsOf, sectionRows, type ConfigRow } from '../../ui/config.js';
import {
  ConfigSaveBar,
  ConfigSectionPanel,
  SettingsSubNav,
  useConfigEditing,
  type ConfigEditing,
} from '../../ui/ConfigEditor.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { Secrets, SettingsHeader, Tokens } from './VaultSettings.js';
import { NOTIFICATION_CARD_KEYS, NotificationsSettings } from './NotificationsSettings.js';
import { AboutSettings } from './AboutSettings.js';
import { MasterUpdateCard } from './MasterUpdateCard.js';
import { WhatsNewCard } from './WhatsNewCard.js';
import { BackupsSettings } from './BackupsSettings.js';
import { DiagnosticsSettings } from './DiagnosticsSettings.js';
import { configValue, GeneralSettings } from './GeneralSettings.js';
import { SettingsSearch } from '../../ui/SettingsSearch.js';
import { PreviewDnsSettings } from './PreviewDnsSettings.js';
import { SecuritySettings } from './SecuritySettings.js';
import { PermissionsSettings } from './PermissionsSettings.js';
import { ToolsSection } from '../tools/ToolsSection.js';
import { LEGACY_PACKAGES_VIEW, TOOLS_VIEW_LABEL, toolsView } from '../tools/model.js';
import { UnknownSectionNote, useFixUnknownSection } from './UnknownSection.js';
import { AutomationsPanel } from '../automations/AutomationsPanel.js';
import { SchedulesSection } from '../automations/SchedulesSection.js';
import { PromptBuilder } from '../prompts/PromptBuilder.js';
import { ConfigLoadError } from './ConfigLoadError.js';
import { RulesPanel } from '../prompts/RulesPanel.js';
import { SkillsPanel } from '../skills/SkillsPanel.js';
import { TemplatesSettings } from '../templates/Templates.js';
import { ConfigChangesProvider, RecentChangesPanel, useConfigChanges } from '../../ui/ConfigChanges.js';

export const GLOBAL_CONFIG_KEY = ['config', 'global', 'explain'] as const;
export { Secrets, SECRETS_KEY, TOKENS_KEY } from './VaultSettings.js';

type SectionKey =
  | 'general'
  | 'security'
  | 'permissions'
  | 'tools'
  | 'automations'
  | 'skills'
  | 'prompts'
  | 'rules'
  | 'templates'
  | 'notifications'
  | 'preview'
  | 'secrets'
  | 'tokens'
  | 'updates'
  | 'diagnostics'
  | 'about';

/** The mockups' 14 sections (task 376), then "All keys" for every config key (DESIGN.md § Settings deviations). */
export const SETTINGS_NAV: { key: SectionKey; label: string }[] = [
  { key: 'general', label: 'General' },
  { key: 'security', label: 'Security' },
  { key: 'permissions', label: 'Permissions' },
  { key: 'tools', label: 'Tools' },
  { key: 'automations', label: 'Automations' },
  { key: 'skills', label: 'Skills' },
  { key: 'prompts', label: 'Prompt builder' },
  { key: 'rules', label: 'Rules' },
  { key: 'templates', label: 'Templates' },
  { key: 'notifications', label: 'Notifications' },
  { key: 'preview', label: 'Preview DNS' },
  { key: 'secrets', label: 'Secrets' },
  { key: 'tokens', label: 'API tokens' },
  { key: 'updates', label: 'Updates & backups' },
  { key: 'diagnostics', label: 'Diagnostics' },
  { key: 'about', label: 'About' },
];
/** Old links: the Danger zone lives in Security; the former config-only sections are groups of All keys. */
const ALIASES: Record<string, SectionKey> = {
  // `account` was the Security section's key until task 392.
  account: 'security',
  danger: 'security',
  // "All keys" became General › Advanced (task 548).
  advanced: 'general',
  // Settings › Packages became Tools › Advanced (Nix) (VM-875).
  packages: 'tools',
  models: 'general',
  limits: 'general',
  other: 'general',
};

/** Sections that moved to an Integrations tab (task VM-1038): their URLs redirect there, keeping the query. */
export const MOVED_TO_INTEGRATIONS: Readonly<Record<string, string>> = {
  git: '/integrations/git',
  registry: '/integrations/registry',
  mcp: '/integrations/mcp',
};

/** Sections that are not built yet: a 'Coming soon' placeholder (no roadmap jargon in the UI, task 430). */
const LATER: Partial<Record<SectionKey, { what: string }>> = {};

export function useGlobalConfigExplain() {
  return useQuery({
    queryKey: GLOBAL_CONFIG_KEY,
    queryFn: () => api.ops.getConfig({ query: { effective: true, explain: true } as never }) as Promise<ConfigDocument>,
  });
}

/**
 * The global config document, its rows and the shared edit state (one versioned patch, saved with `ConfigSaveBar`):
 * Settings and the Integrations tabs that host config cards (git, registry, notification channels) use it.
 */
export function useGlobalSettingsEditing() {
  const doc = useGlobalConfigExplain();
  const editing = useConfigEditing(
    doc.data,
    (body, version, force) =>
      api.ops.patchConfig(
        { body: body as never, ...(force ? { query: { force: true } as never } : {}) },
        { ifVersion: version },
      ),
    'global',
  );
  return { doc, rows: rowsOf(doc.data), editing };
}

/** History & undo of the global config. */
const GLOBAL_HISTORY_HREF = '/activity/history?entity=config';

/**
 * The sections simple mode lists (VM-1779): the expert ones (permissions, tools, automations, skills, prompts, rules,
 * templates, preview DNS, API tokens, diagnostics) still open by link and in expert mode.
 */
export const SIMPLE_SECTIONS: readonly SectionKey[] = [
  'general',
  'security',
  'notifications',
  'secrets',
  'updates',
  'about',
];

/** Sections whose content is built from the config document (they wait for it). */
// Sections that describe or edit the config document: a failed read is an error with Retry there, never the platform
// defaults shown as current values (VM-2088).
const NEEDS_CONFIG: readonly SectionKey[] = [
  'general',
  'security',
  'permissions',
  'tools',
  'skills',
  'prompts',
  'notifications',
  'preview',
  'updates',
];

export function GlobalSettings() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  // `/settings/<section>` (task 430); `?section=` links work too (task 416).
  const splat = useParams()['*']?.split('/')[0] || null;
  const raw = params.get('section') ?? splat;
  const moved = raw ? (MOVED_TO_INTEGRATIONS[raw] ?? null) : null;
  useEffect(() => {
    if (!moved) return;
    const next = new URLSearchParams(params);
    next.delete('section');
    const search = next.toString();
    void navigate({ pathname: moved, search: search ? `?${search}` : '' }, { replace: true });
  }, [moved, navigate, params]);
  const known = !!raw && (!!ALIASES[raw] || SETTINGS_NAV.some((n) => n.key === raw));
  const section: SectionKey = raw && ALIASES[raw] ? ALIASES[raw] : known ? (raw as SectionKey) : 'general';
  // An unknown section (a stale link) becomes `/settings` with a note, so the URL shows what is rendered (VM-413).
  const fixed = new URLSearchParams(params);
  fixed.delete('section');
  useFixUnknownSection(raw && !known && !moved ? raw : null, {
    pathname: '/settings',
    search: fixed.size ? `?${fixed.toString()}` : '',
  });
  // `?section=packages` (the former Packages section) → `/settings/tools?view=nix` (VM-875).
  const legacyPackages = raw === 'packages';
  const view = legacyPackages ? LEGACY_PACKAGES_VIEW : toolsView(params.get('view'));
  useEffect(() => {
    if (!legacyPackages) return;
    const next = new URLSearchParams(params);
    next.delete('section');
    next.set('view', LEGACY_PACKAGES_VIEW);
    void navigate({ pathname: '/settings/tools', search: `?${next.toString()}` }, { replace: true });
  }, [legacyPackages, navigate, params]);
  const { doc, rows, editing } = useGlobalSettingsEditing();
  // The override count is a layering concept: expert only (VM-2206).
  const plainNav = useKitMode() === 'simple';
  // Recent changes with who/when and Revert per key (VM-1751): the panel under General, a line under each field.
  const changes = useConfigChanges(
    { kind: 'global' },
    doc.data,
    (body, version) => api.ops.patchConfig({ body: body as never }, { ifVersion: version }),
    GLOBAL_HISTORY_HREF,
  );
  const overrides = rows.filter((r) => r.source === 'global').length;
  const go = (k: SectionKey) => {
    // The section lives in the path (`/settings/git`) and is pushed, so Back returns to the previous section
    // (task 430); `?section=` links keep working but are dropped here so path and section never disagree.
    const next = new URLSearchParams(params);
    next.delete('section');
    next.delete('setting');
    next.delete('advanced');
    next.delete('view');
    next.delete('tool');
    const search = next.toString();
    void navigate({ pathname: k === 'general' ? '/settings' : `/settings/${k}`, search: search ? `?${search}` : '' });
  };
  const later = LATER[section];
  // The page header carries the section's primary action (task 386).
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);
  // Phones fold the search into an icon; a query handed over by a project page (`?q=`) opens it (VM-2779).
  const [searching, setSearching] = useState(() => !!params.get('q'));
  const action =
    section === 'secrets' ? (
      <Button kind="primary" onClick={() => setAdding(true)}>
        <Plus size={14} aria-hidden="true" /> Add secret
      </Button>
    ) : section === 'tokens' ? (
      <Button kind="primary" onClick={() => setCreating(true)}>
        <Plus size={14} aria-hidden="true" /> Create token
      </Button>
    ) : section === 'security' || section === 'updates' ? (
      <Pill tone="tx3">owner-only</Pill>
    ) : null;
  return (
    <DanglingProvider projectId={null}>
      <ConfigChangesProvider value={changes}>
        <div className="mx-auto flex w-full max-w-[1240px] min-w-0 gap-5 max-md:flex-col max-md:gap-3">
          <SettingsSubNav<SectionKey>
            value={section}
            onChange={go}
            history={GLOBAL_HISTORY_HREF}
            phoneSelect
            phoneAction={section === 'secrets' || section === 'tokens' ? action : null}
            phoneSearch={{ open: searching, onToggle: () => setSearching((o) => !o) }}
            simpleKeys={SIMPLE_SECTIONS}
            items={SETTINGS_NAV.map((n) => ({
              ...n,
              ...(n.key === 'general' && overrides && !plainNav ? { badgeText: overrideCount(overrides) } : {}),
              badge:
                n.key === 'general' && overrides && !plainNav ? (
                  // Labelled, not a bare number (VM-732).
                  <span className="text-[11px] text-tx2" title="Settings changed from their defaults">
                    {overrideCount(overrides)}
                  </span>
                ) : LATER[n.key] ? (
                  <span className="text-[11px] text-tx3">soon</span>
                ) : undefined,
            }))}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <SettingsSearch
              valueOf={(p) => configValue(rows, editing, p)}
              phone={{ open: searching, onClose: () => setSearching(false) }}
            />
            <SettingsHeader
              section={
                section === 'tools' && view !== 'tools'
                  ? `Tools / ${TOOLS_VIEW_LABEL[view]}`
                  : SETTINGS_NAV.find((n) => n.key === section)!.label
              }
              action={action}
            />
            <UnknownSectionNote shown={SETTINGS_NAV.find((n) => n.key === section)!.label} />
            {NEEDS_CONFIG.includes(section) && doc.error && !doc.data ? (
              <ConfigLoadError error={doc.error} retrying={doc.isFetching} onRetry={() => void doc.refetch()} />
            ) : NEEDS_CONFIG.includes(section) && !doc.data ? (
              <Note>Loading…</Note>
            ) : section === 'general' ? (
              <>
                <GeneralSettings
                  rows={rows}
                  editing={editing}
                  advancedByDefault={!!raw && raw !== 'general' && ALIASES[raw] === 'general'}
                />
                <RecentChangesPanel />
              </>
            ) : section === 'permissions' ? (
              <PermissionsSettings project={null} doc={doc.data} configKey={GLOBAL_CONFIG_KEY} />
            ) : section === 'tools' ? (
              <ToolsSection rows={rows} editing={editing} view={view} />
            ) : section === 'preview' ? (
              <PreviewDnsSettings rows={rows} editing={editing} />
            ) : section === 'notifications' ? (
              <>
                <NotificationsSettings rows={rows} editing={editing} />
                <ConfigGroup
                  rows={rows}
                  editing={editing}
                  keyName="notifications"
                  title="Other notification keys"
                  exclude={[...NOTIFICATION_CARD_KEYS, ...SCHEDULE_TIME_KEYS]}
                />
              </>
            ) : section === 'automations' ? (
              <div className="flex min-w-0 flex-col gap-6">
                <AutomationsPanel project={null} />
                <SchedulesSection project={null} />
              </div>
            ) : section === 'skills' ? (
              <SkillsPanel project={null} doc={doc.data} configKey={GLOBAL_CONFIG_KEY} />
            ) : section === 'prompts' ? (
              <PromptBuilder project={null} doc={doc.data} configKey={GLOBAL_CONFIG_KEY} />
            ) : section === 'rules' ? (
              <RulesPanel project={null} />
            ) : section === 'templates' ? (
              <TemplatesSettings />
            ) : section === 'secrets' ? (
              <Secrets adding={adding} onAdding={setAdding} />
            ) : section === 'tokens' ? (
              <Tokens creating={creating} onCreating={setCreating} />
            ) : section === 'updates' ? (
              <>
                <MasterUpdateCard />
                <WhatsNewCard />
                <BackupsSettings rows={rows} editing={editing} />
              </>
            ) : section === 'diagnostics' ? (
              <DiagnosticsSettings />
            ) : section === 'about' ? (
              <AboutSettings />
            ) : later ? (
              <Card>
                <CardHeader title={SETTINGS_NAV.find((n) => n.key === section)!.label} />
                <p className="px-4 py-3 text-[13px] text-tx2">
                  {later.what} <span className="text-tx3">(coming soon)</span>
                </p>
              </Card>
            ) : (
              <SecuritySettings doc={doc.data} />
            )}
            <ConfigSaveBar editing={editing} />
          </div>
        </div>
      </ConfigChangesProvider>
    </DanglingProvider>
  );
}

/** The rows of one config group. */
export const configGroupRows = (rows: readonly ConfigRow[], keyName: string): ConfigRow[] =>
  sectionRows(
    rows,
    GLOBAL_CONFIG_SECTIONS.find((x) => x.key === keyName)!,
    GLOBAL_CONFIG_SECTIONS,
    DEDICATED_PREFIXES,
  );

/** The key table of one config group beside the explain panel. */
export function ConfigGroup({
  rows,
  editing,
  keyName,
  title,
  exclude = [],
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  keyName: string;
  title?: string;
  /** Prefixes a card above edits (e.g. the notification routing table). */
  exclude?: readonly string[];
}) {
  const s = GLOBAL_CONFIG_SECTIONS.find((x) => x.key === keyName)!;
  return (
    <ConfigSectionPanel
      title={title ?? s.label}
      hint="Global overrides apply to every project"
      rows={configGroupRows(rows, keyName).filter(
        (r) => !exclude.some((p) => r.path === p || r.path.startsWith(`${p}.`)),
      )}
      allRows={rows}
      layer="global"
      editing={editing}
    />
  );
}

/** Keys with their own settings section (MCP, Prompt builder, Skills): not repeated under Other (task 355). */
const DEDICATED_PREFIXES = ['mcp', 'prompt_builder', 'skills'] as const;

/** `1 override` / `3 overrides` (VM-732). */
export const overrideCount = (n: number) => `${n} override${n === 1 ? '' : 's'}`;
