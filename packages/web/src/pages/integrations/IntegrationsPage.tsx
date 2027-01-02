/**
 * Integrations (task VM-1037, SPEC §17.44.7): a top-level page at `/integrations/<tab>` with one tab per kind (Git,
 * Registry, Notifications, AI, Trackers, Deploy, Secrets, MCP). Each tab lists the integrations serving that kind as
 * cards — provider, URL, health with its reason, an enabled switch, capabilities with missing scopes, the facts that
 * are set (limited projects, who uses it), the global roles, MCP for agents once it is on, and Test — and adds, edits
 * and removes them. Built-in, env-configured and settings-mirrored rows say where they are changed instead of offering
 * Edit/Remove.
 *
 * Git, Registry, Notifications, AI and MCP also host the page that edits their legacy records (task VM-1038,
 * `LegacyPanels.tsx`): git providers, the registry setting, notification channels, accounts and the MCP catalog moved
 * here from Settings and `/accounts`; their cards then list only the integrations not mirrored from those records.
 */
import { useMutation, useQueries, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type {
  ConfigDocument,
  Integration,
  IntegrationCreate,
  IntegrationPatch,
  IntegrationProviderInfo,
  IntegrationRole,
  IntegrationTestResult,
  Project,
  ProjectIntegrations,
  SecretInput,
} from '@vibem/shared';
import { INTEGRATION_EVENT_MODES, POLLED_PROVIDERS, type IntegrationEventMode } from '@vibem/shared';
import { Pencil, PlugZap, Plus, Send, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useActiveInView } from '../../ui/scroll.js';
import { Link, Navigate, useLocation, useParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, EmptyState, ErrorLine, Note, Pill, SCROLL_FADE, QueryLoadError } from '../../ui/kit.js';
import { allowedIds, choiceOf, noneChosen, ProjectsField } from '../../ui/ProjectsField.js';
import { useProjects } from '../../ui/projects.js';
import { anywayLabel, fromError, fromIntegrationTest, type ConnectionResult } from '../../ui/connectionTest.js';
import { ConnectionResultView, TestConnection, useConnectionTest } from '../../ui/TestConnection.js';
import { SecretField } from '../../ui/SecretField.js';
import { Button, Dialog, Toggle } from '../controls.js';
import { RowMenu } from '../automations/AutomationRow.js';
import { SECRETS_KEY } from '../settings/GlobalSettings.js';
import { AddAccountDialog } from '../AccountAdd.js';
import { GIT_PROVIDER_KEY, GIT_PROVIDERS_KEY, useGitProviders } from '../../ui/git.js';
import { AddHeader } from './AddHeader.js';
import { EventsRows } from './EventsRows.js';
import { LegacyPanel } from './LegacyPanels.js';
import { LIVE_SMOKE_TABS, LiveSmokeCard } from './LiveSmoke.js';
import { useMcpForAgents } from './McpForAgents.js';
import { PermissionsList } from './PermissionsList.js';
import { EFFECTIVE_CONFIG_KEY, RouteAfterAdd } from './RouteAfterAdd.js';
import { ROLE_USE, UsedFor } from './UsedFor.js';
import { INTEGRATIONS_KEY, useIntegrations, useIntegrationTest } from './query.js';
import { PipelineUsers, pipelineLabels } from './PipelineUsers.js';
import {
  allowedText,
  alsoOn,
  dialogSaysRouteIt,
  notifyEventsOf,
  EVENT_MODE_HINT,
  EVENT_MODE_LABEL,
  pollSecondsProblem,
  pollSettings,
  cardsFor,
  credentialText,
  externalRefAllowed,
  extraSecretFieldsOf,
  extraSecretsPatch,
  globalRoles,
  HEALTH_TONE,
  FILE_SECRET,
  healthText,
  INTEGRATION_TABS,
  lackingReasons,
  managedElsewhere,
  nameProblem,
  needsIntegrationCard,
  notUsed,
  PANEL_TABS,
  projectRolesKey,
  providerChoices,
  providerLabel,
  tokenGuideFor,
  sameSettings,
  secretSources,
  fieldsForMethod,
  foldedField,
  gitProviderNameProblem,
  isGitRecord,
  secretKindChanges,
  settingFieldsOf,
  settingErrorsOf,
  settingProblem,
  settingValues,
  suggestName,
  tabOf,
  withSettingFields,
  showsUrlField,
  urlProblem,
  removalBlockers,
  usedBy,
  type AuthChoice,
  type ExtraSecretField,
  type SettingField,
  type IntegrationTab,
  type ProviderChoice,
  cardHealthError,
  sentence,
} from './model.js';
import { MCP_KEY } from '../mcp/model.js';
import { BUILTIN_CHANNELS, channelIntegration, PUSH_KEY } from '../settings/NotificationsSettings.js';
import { PageReads } from '../../ui/PageReads.js';
import { rovingTabIndex } from '../../ui/ariaKeys.js';
import { ExpertOnly, useKitMode } from '../../ui/simple.js';
import { INPUT } from '../../ui/fields.js';
import { GLOBAL_CONFIG_KEY } from '../settings/globalConfig.js';
import { ACCOUNTS_KEYS } from '../accountModel.js';

export { INTEGRATIONS_KEY, useIntegrations };
export const PROVIDERS_KEY = ['integrations', 'providers'] as const;

export function ProviderTokenHelp({ choice, url }: { choice: ProviderChoice; url: string }) {
  const guide = tokenGuideFor(choice.provider, url);
  if (!guide) return null;
  return (
    <p className="-mt-1 text-[12px] text-tx3">
      Recommended access: {guide.scopes}.{' '}
      <a href={guide.href} target="_blank" rel="noreferrer" className="text-blue underline hover:text-tx">
        Create a token
      </a>
      {guide.note ? `. ${guide.note}` : null}
    </p>
  );
}

const field = INPUT;

/** An integration can be a git host (VM-3178): the list of hosts and the default are read again with it. */
function refreshGit(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: GIT_PROVIDERS_KEY });
  void qc.invalidateQueries({ queryKey: GIT_PROVIDER_KEY });
}

/** The roles of every project (who uses an integration): one left out would show as not using it (VM-2688). */
function useProjectRoles(projects: readonly Project[]) {
  return useQueries({
    queries: projects.map((p) => ({
      queryKey: projectRolesKey(p.id),
      queryFn: () => api.ops.getProjectIntegrations({ params: { id: p.id } }) as Promise<ProjectIntegrations>,
      staleTime: 30_000,
    })),
  });
}

export function IntegrationsPage() {
  const { tab: segment } = useParams();
  const tab = tabOf(segment);
  if (!tab) return <Navigate to="/integrations/git" replace />;
  return <IntegrationsTab tab={tab} />;
}

/** The reads a tab shows: the list of integrations and what its panel is built from. */
const readsOf = (path: string) => [
  INTEGRATIONS_KEY,
  ...(path === 'ai'
    ? [ACCOUNTS_KEYS.list]
    : path === 'mcp'
      ? [MCP_KEY]
      : path === 'notifications'
        ? [PUSH_KEY]
        : [GLOBAL_CONFIG_KEY]),
];

type NotifyRouting = { channels: string[]; routes: Record<string, string[]> };

function IntegrationsTab({ tab }: { tab: IntegrationTab }) {
  const q = useIntegrations();
  const projectList = useProjects();
  const projects = projectList.data ?? [];
  const roleQueries = useProjectRoles(projects);
  const config = useQuery({
    queryKey: EFFECTIVE_CONFIG_KEY,
    queryFn: () => api.ops.getConfig({ query: { effective: true } as never }) as Promise<ConfigDocument>,
    staleTime: 30_000,
  });
  const [editing, setEditing] = useState<{ entry: Integration | null; provider?: string } | null>(null);
  // AI: the button adds an account; its first step also offers the providers that are integrations (VM-2784).
  const [addingAccount, setAddingAccount] = useState(false);
  const add = () => (tab.path === 'ai' ? setAddingAccount(true) : setEditing({ entry: null }));
  const all = q.data ?? [];
  // Git: the hosts are rows of the list; until it is read nothing else shows, a host must not appear twice (VM-3178).
  const hosts = useGitProviders(tab.path === 'git');
  const hostIds = new Set(hosts.data?.flatMap((g) => g.integration ?? []));
  const shown = tab.path === 'git' && !hosts.data && !hosts.isError ? [] : cardsFor(tab, all, hostIds);
  const [removing, setRemoving] = useState<Integration | null>(null);
  const panel = PANEL_TABS.has(tab.path);
  const counts = Object.fromEntries(
    INTEGRATION_TABS.map((t) => [t.path, all.filter((i) => i.kinds.includes(t.kind)).length]),
  );
  const withRoles = projects.map((p, i) => ({ ...p, roles: roleQueries[i]?.data }));
  const rolesFailed = projectList.isError || roleQueries.some((r) => r.isError);
  const rolesRead = projectList.data !== undefined && withRoles.every((p) => p.roles);
  const effective = config.data?.effective as
    { integrations?: { roles?: Record<string, unknown> }; notifications?: NotifyRouting } | undefined;
  const roles = effective?.integrations?.roles;
  // `#integration-<id>` (the MCP tab's generated rows link here): scroll the card into view once the list is in.
  const { hash } = useLocation();
  const loaded = q.data !== undefined;
  useEffect(() => {
    if (!loaded || !hash.startsWith('#integration-')) return;
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [loaded, hash]);
  const providers = useQuery({
    queryKey: PROVIDERS_KEY,
    queryFn: async () => ((await api.ops.getIntegrationProviders({})) as { items: IntegrationProviderInfo[] }).items,
    staleTime: 5 * 60_000,
  });
  const choices = providerChoices(tab.kind, providers.data);
  // Nothing on the tab yet (VM-2742): its text and its button are in the message, not above it.
  const blank = !panel && q.data !== undefined && !q.error && shown.length === 0;
  return (
    <div className="mx-auto flex max-w-[1240px] min-w-0 flex-col gap-3">
      <IntegrationTabs tab={tab} counts={q.data ? counts : null} />
      {/* The MCP catalog brings the same header with its own menu and first step (VM-1087, VM-2784). */}
      {tab.path === 'mcp' || blank ? null : <AddHeader text={tab.blurb} label={tab.addLabel} onAdd={add} />}
      <PageReads what="the integrations" keys={readsOf(tab.path)}>
        {panel ? (
          <LegacyPanel
            tab={tab.path}
            onAdd={() => setEditing({ entry: null })}
            hosts={{ onEdit: (entry) => setEditing({ entry }), onRemove: setRemoving }}
          />
        ) : null}
        {q.error ? (
          <QueryLoadError what="the integrations" q={q} />
        ) : !q.data ? (
          <Note>Loading…</Note>
        ) : shown.length === 0 ? (
          panel ? null : (
            <EmptyState
              title={tab.emptyTitle ?? 'Nothing here yet'}
              action={
                <Button kind="primary" onClick={add}>
                  <Plus size={14} aria-hidden="true" /> {tab.addLabel}
                </Button>
              }
            >
              {tab.blurb}
            </EmptyState>
          )
        ) : (
          <>
            {tab.path === 'notifications' ? (
              <div className="mt-2 flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h2 className="text-[13px] font-[650] text-tx2">{tab.group}</h2>
                <Link
                  to="/settings/notifications"
                  className="text-[12px] text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
                >
                  Choose their events
                </Link>
              </div>
            ) : panel ? (
              <h2 className="mt-2 text-[13px] font-[650] text-tx2">{tab.group}</h2>
            ) : null}
            <ul
              className={`grid grid-cols-1 gap-3 ${shown.length > 1 ? 'lg:grid-cols-2' : ''}`}
              aria-label={`${tab.label} integrations`}
            >
              {shown.map((i) => (
                <li key={i.id} id={`integration-${i.id}`} className="min-w-0 scroll-mt-16">
                  <IntegrationCard
                    entry={i}
                    tab={tab}
                    wide={shown.length === 1}
                    projects={projects}
                    usedBy={usedBy(i.id, withRoles)}
                    rolesRead={rolesRead}
                    rolesFailed={rolesFailed}
                    globalRoles={globalRoles(i.name, roles)}
                    blockers={removalBlockers(i, withRoles, roles)}
                    config={config.data}
                    notifications={effective?.notifications}
                    channel={BUILTIN_CHANNELS.find((c) => channelIntegration(all, c.name)?.id === i.id)}
                    onEdit={() => setEditing({ entry: i })}
                  />
                </li>
              ))}
            </ul>
          </>
        )}
        {tab.path === 'notifications' && q.data ? (
          <AddChannelLine onAdd={(provider) => setEditing({ entry: null, provider })} />
        ) : null}
        {tab.kind === 'tracker' ? <LegacyPanel tab="trackers" /> : null}
      </PageReads>
      {LIVE_SMOKE_TABS.has(tab.path) ? (
        <ExpertOnly>
          <LiveSmokeCard />
        </ExpertOnly>
      ) : null}
      {addingAccount ? (
        <AddAccountDialog
          onClose={() => setAddingAccount(false)}
          onOther={
            choices.length
              ? () => {
                  setAddingAccount(false);
                  setEditing({ entry: null });
                }
              : undefined
          }
        />
      ) : null}
      {removing ? (
        <RemoveDialog
          entry={removing}
          blockers={removalBlockers(removing, withRoles, roles)}
          rolesRead={rolesRead}
          onClose={() => setRemoving(null)}
        />
      ) : null}
      {editing ? (
        <IntegrationDialog
          tab={tab}
          entry={editing.entry}
          provider={editing.provider}
          taken={all.map((i) => i.name)}
          choices={choices}
          sources={secretSources(all, editing.entry?.id)}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

/** Under the channels that are set up: one button per kind of channel, which opens the Add dialog on it (VM-2800). */
function AddChannelLine({ onAdd }: { onAdd: (provider: string) => void }) {
  return (
    <div role="group" aria-label="Add a channel" className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-[13px] text-tx2 max-md:basis-full">Add a channel:</span>
      {BUILTIN_CHANNELS.map((c) => (
        <Button key={c.name} label={`Add ${c.label} channel`} onClick={() => onAdd(c.name)}>
          {c.label}
        </Button>
      ))}
    </div>
  );
}

/**
 * Tabs simple mode leaves out of the strip (VM-2205, VM-1779's rule for navigation): image registries, issue trackers,
 * deploy targets and MCP servers are expert setups. Their URLs still open them (and the open one shows in the strip).
 */
export const EXPERT_TABS: ReadonlySet<string> = new Set(['registry', 'trackers', 'deploy', 'mcp']);

function IntegrationTabs({ tab, counts }: { tab: IntegrationTab; counts: Record<string, number> | null }) {
  // On a phone the strip scrolls: keep the open tab in view, also when the counts arrive and widen it (VM-2785).
  const row = useActiveInView<HTMLElement>(tab.path);
  const simple = useKitMode() === 'simple';
  return (
    <nav
      ref={row}
      aria-label="Integration kinds"
      className={`flex gap-1 overflow-x-auto border-b border-bd ${SCROLL_FADE}`}
    >
      {INTEGRATION_TABS.filter((t) => !simple || !EXPERT_TABS.has(t.path) || t.path === tab.path).map((t) => {
        const on = t.path === tab.path;
        const c = counts?.[t.path];
        return (
          <Link
            key={t.path}
            to={`/integrations/${t.path}`}
            aria-current={on ? 'page' : undefined}
            className={`relative shrink-0 px-3 py-2.5 text-[13px] whitespace-nowrap max-md:inline-flex max-md:min-h-11 max-md:items-center max-md:py-3 ${
              on ? 'font-semibold text-tx' : 'text-tx2 hover:text-tx'
            }`}
          >
            {t.label}
            {c ? <span className="ml-1.5 font-mono text-[11px] text-tx3">{c}</span> : null}
            {on && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded bg-ac" aria-hidden="true" />}
          </Link>
        );
      })}
    </nav>
  );
}

function testLine(r: IntegrationTestResult): string {
  if (!r.ok) return r.error ?? (r.reachable ? 'test failed' : 'not reachable');
  const parts = ['ok'];
  if (r.version) parts.push(`version ${r.version}`);
  if (r.identity) parts.push(`as ${r.identity}`);
  if (r.missing_scopes.length) parts.push(`missing scopes: ${r.missing_scopes.join(', ')}`);
  return parts.join(' · ');
}

function IntegrationCard({
  entry: i,
  tab,
  wide,
  projects,
  usedBy: users,
  rolesRead,
  rolesFailed,
  globalRoles: global,
  blockers,
  config,
  notifications,
  channel,
  onEdit,
}: {
  entry: Integration;
  tab: IntegrationTab;
  /** The only card of its tab: it has the whole row, its facts side by side. */
  wide: boolean;
  projects: readonly Project[];
  usedBy: ReturnType<typeof usedBy>;
  /** Every project's roles are read: only then can nothing found mean nobody uses it. */
  rolesRead: boolean;
  /** Some could not be read: the card says so instead of showing no users (VM-2688). */
  rolesFailed: boolean;
  globalRoles: string[];
  blockers: ReturnType<typeof removalBlockers>;
  /** The effective global config: the card's "Used for" roles (VM-1757). */
  config: ConfigDocument | undefined;
  /** The effective notification routing (VM-1353: what reaches an added notify integration). */
  notifications?: NotifyRouting | undefined;
  /** The built-in channel that sends through it (VM-1693). */
  channel?: (typeof BUILTIN_CHANNELS)[number] | undefined;
  onEdit: () => void;
}) {
  const qc = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const test = useIntegrationTest(i.id, i);
  const { result } = test;
  const resultText = result === null ? null : typeof result === 'string' ? result : testLine(result);
  // A test that could not tell (VM-2703) keeps its reason on the card, in grey: the pill only says "not checked".
  const untold = result === null && i.last_test?.not_tested ? i.last_test.error : null;
  // What fails although the test passed (VM-3176): stays on the card until a test no longer says it.
  const testWarnings = (result === null ? i.last_test : typeof result === 'string' ? null : result)?.warnings ?? [];
  const healthError = cardHealthError(i.health, i.enabled, resultText);
  // The switch shows the requested state at once (it would otherwise snap back until the refetch
  // lands) and falls back to the server's state once the list is fresh again, also after a refused PATCH.
  const [wanted, setWanted] = useState<boolean | null>(null);
  const enabled = wanted ?? i.enabled;
  const toggle = useMutation({
    mutationFn: (next: boolean) =>
      api.ops.patchIntegration({ params: { ref: i.id }, body: { enabled: next } }, { ifVersion: i.version }),
    onSettled: async () => {
      refreshGit(qc);
      await qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      setWanted(null);
    },
  });
  const fixed = managedElsewhere(i);
  // A channel gets what Settings › Notifications routes to its name (VM-1353), a built-in one to the channel's.
  const notify = i.kinds.includes('notify');
  const routedEvents = notify ? notifyEventsOf(channel?.name ?? i.name, notifications) : [];
  // One real message; Check only signs in and reads what it can do.
  const send = useMutation({
    mutationFn: () =>
      (channel ? channel.test() : api.ops.testIntegrationNotify({ params: { ref: i.id } })) as Promise<{
        ok: boolean;
        error: string | null;
      }>,
    onSettled: () => void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY }),
  });
  const pipelines = pipelineLabels(i);
  const caps = i.capabilities.items;
  const missing = [...new Set(caps.flatMap((c) => c.missing_scopes))];
  const lacking = lackingReasons(i.kinds, caps);
  const cred = i.auth.secret ? credentialText(i.auth.secret) : null;
  const mcp = useMcpForAgents(i);
  const others = alsoOn(i.kinds, tab);
  const uses = [
    ...(routedEvents.length
      ? [`notifications: ${routedEvents.length} event${routedEvents.length === 1 ? '' : 's'}`]
      : []),
    ...(global.length ? [`default ${global.join(', ')}`] : []),
    ...users.map((u) => `${u.name}: ${u.roles.join(', ')}`),
    ...pipelines,
    ...(rolesFailed ? ['some projects could not be read'] : []),
  ];
  // Only facts that are set: a new card has none of them (VM-2806).
  const facts =
    others !== null ||
    i.allowed_projects.length > 0 ||
    cred?.external ||
    uses.length > 0 ||
    i.events ||
    i.last_test ||
    i.health.delivery;
  return (
    <Card className="flex h-full min-w-0 flex-col">
      <div className="flex min-w-0 flex-col gap-2 px-4 py-3">
        <div className="flex min-w-0 items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate font-mono text-[14px] font-[650]" title={i.name}>
              {i.name}
            </h2>
            <p className="truncate text-[12px] text-tx2" title={i.url ?? undefined}>
              {providerLabel(i.provider)}
              {i.url ? <span className="font-mono">{` · ${i.url}`}</span> : null}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span
              title={
                i.health.error ??
                (i.health.checked_at ? `checked ${fullTime(i.health.checked_at)}` : 'no health check yet')
              }
            >
              <Pill tone={i.enabled ? HEALTH_TONE[i.health.state] : 'tx3'}>{healthText(i)}</Pill>
            </span>
            <Toggle
              on={enabled}
              label={`${i.name} enabled`}
              disabled={fixed !== null}
              saving={toggle.isPending}
              onChange={(next) => {
                setWanted(next);
                toggle.mutate(next);
              }}
            />
          </div>
        </div>
        {/* A failed Send test fails the health with the same words: they are said once. */}
        {healthError && healthError !== send.data?.error ? (
          <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{sentence(healthError)}</ErrorLine>
        ) : null}
        {untold ? <p className="text-[12px] [overflow-wrap:anywhere] text-tx3">{sentence(untold)}</p> : null}
        {resultText !== null ? (
          <p
            role="status"
            className={`text-[12px] [overflow-wrap:anywhere] ${
              typeof result !== 'string' && result?.not_tested
                ? 'text-tx2'
                : typeof result === 'string' || !result?.ok
                  ? 'text-red'
                  : 'text-green'
            }`}
          >
            {sentence(resultText)}
          </p>
        ) : null}
        {testWarnings.map((w) => (
          <p key={w} className="text-[12px] [overflow-wrap:anywhere] text-yellow" data-testid="test-warning">
            {sentence(w)}
          </p>
        ))}
        {toggle.error ? <ErrorLine className="text-[12px]">{errorMessage(toggle.error)}</ErrorLine> : null}
        {send.data ? (
          <p
            role="status"
            className={`text-[12px] [overflow-wrap:anywhere] ${send.data.ok ? 'text-green' : 'text-red'}`}
          >
            {send.data.ok ? 'Test notification sent.' : sentence(send.data.error ?? 'The test message failed')}
          </p>
        ) : send.error ? (
          <ErrorLine className="text-[12px]">{errorMessage(send.error)}</ErrorLine>
        ) : null}
        {caps.length > 0 ? (
          <div className="flex min-w-0 flex-wrap gap-1" aria-label="Capabilities">
            {caps.map((c) => (
              <span
                key={c.name}
                title={c.missing_scopes.length ? `missing: ${c.missing_scopes.join(', ')}` : (c.detail ?? undefined)}
              >
                <Pill tone={c.ok ? 'green' : notUsed(c) ? 'tx3' : 'yellow'} mono>
                  {c.name}
                </Pill>
              </span>
            ))}
          </div>
        ) : null}
        {missing.length ? (
          <p className="text-[12px] [overflow-wrap:anywhere] text-yellow">{`Missing scopes: ${missing.join(', ')}`}</p>
        ) : null}
        {lacking.map((c) => (
          <p key={c.name} className="text-[12px] [overflow-wrap:anywhere] text-yellow">
            <span className="font-mono">{c.name}</span>
            {`: ${c.detail}`}
          </p>
        ))}
        {facts ? (
          <dl
            className={`grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px] ${wide ? 'lg:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]' : ''}`}
          >
            {others ? (
              <>
                <dt className="text-tx3">Also on</dt>
                <dd className="min-w-0 text-tx2">{others}</dd>
              </>
            ) : null}
            {i.allowed_projects.length ? (
              <>
                <dt className="text-tx3">Projects</dt>
                <dd className="min-w-0 text-tx2 [overflow-wrap:anywhere]">
                  {allowedText(i.allowed_projects, projects)}
                </dd>
              </>
            ) : null}
            {cred?.external ? (
              <>
                <dt className="text-tx3">Credential</dt>
                <dd className="min-w-0 font-mono text-tx2 [overflow-wrap:anywhere]" title={i.auth.secret ?? undefined}>
                  {cred.text}
                </dd>
              </>
            ) : null}
            {uses.length ? (
              <>
                <dt className="text-tx3">Used by</dt>
                <dd className="min-w-0 text-tx2 [overflow-wrap:anywhere]">{uses.join(' · ')}</dd>
              </>
            ) : null}
            {i.events ? <EventsRows events={i.events} /> : null}
            {i.last_test ? (
              <>
                <dt className="text-tx3">Last test</dt>
                <dd className="min-w-0 truncate text-tx2" title={fullTime(i.last_test.tested_at)}>
                  {`${i.last_test.ok ? 'ok' : i.last_test.not_tested ? 'not tested' : 'failed'} · ${ago(i.last_test.tested_at)}`}
                </dd>
              </>
            ) : null}
            {i.health.delivery ? (
              <>
                {/* The last notification sent through it (VM-2188): a failed send fails its health too. */}
                <dt className="text-tx3">Last delivery</dt>
                <dd
                  className={`min-w-0 break-words ${i.health.delivery.ok ? 'text-tx2' : 'text-red'}`}
                  title={fullTime(i.health.delivery.at)}
                  data-delivery={i.health.delivery.ok ? 'ok' : 'failed'}
                >
                  {`${i.health.delivery.ok ? 'ok' : 'failed'} · ${ago(i.health.delivery.at)}${i.health.delivery.ok ? '' : `: ${i.health.delivery.error ?? 'not delivered'}`}`}
                </dd>
              </>
            ) : null}
          </dl>
        ) : null}
        <UsedFor entry={i} config={config} />
        {tab.kind === 'tracker' ? (
          <p className="text-[12px] text-tx3">
            {'Which of its issues become tasks: '}
            <a href="#issue-intake" className="text-blue hover:underline">
              Issue intake
            </a>
            {' below this list.'}
          </p>
        ) : null}
        {mcp.section}
        <PermissionsList check={result !== null && typeof result !== 'string' ? result : i.last_test} />
        {fixed ? <p className="text-[12px] text-tx3">{fixed}</p> : null}
        {notify && routedEvents.length === 0 ? <RouteHint /> : null}
      </div>
      <div className="mt-auto flex flex-wrap items-center justify-end gap-1 border-t border-bd px-4 py-2">
        {notify ? (
          <>
            <Button label={`Check ${i.name}`} disabled={test.pending} onClick={test.run}>
              {test.pending ? 'Checking…' : 'Check'}
            </Button>
            <Button
              label={`Send test through ${i.name}`}
              title={i.enabled ? 'Sends one real message' : 'Enable it first'}
              disabled={!i.enabled || send.isPending}
              onClick={() => send.mutate()}
            >
              <Send size={14} aria-hidden="true" />
              {send.isPending ? 'Sending…' : 'Send test'}
            </Button>
          </>
        ) : (
          <Button label={`Test ${i.name}`} disabled={test.pending} onClick={test.run}>
            <PlugZap size={14} aria-hidden="true" />
            {test.pending ? 'Testing…' : 'Test'}
          </Button>
        )}
        {fixed ? null : (
          <>
            <Button square label={`Edit ${i.name}`} onClick={onEdit}>
              <Pencil size={14} aria-hidden="true" />
            </Button>
            <Button square kind="danger" label={`Remove ${i.name}`} onClick={() => setRemoving(true)}>
              <Trash2 size={14} aria-hidden="true" />
            </Button>
          </>
        )}
        {mcp.item ? <RowMenu items={[mcp.item]} label={`More for ${i.name}`} /> : null}
      </div>
      {removing ? (
        <RemoveDialog entry={i} blockers={blockers} rolesRead={rolesRead} onClose={() => setRemoving(false)} />
      ) : null}
    </Card>
  );
}

/** How a channel gets notifications: its column in the routing table (VM-1353). */
function RouteHint() {
  return (
    <p className="text-[12px] [overflow-wrap:anywhere] text-tx3" data-testid="notify-route-hint">
      {'Gets notifications once routed by its name: tick the events in its column of the routing table. '}
      <Link to="/settings/notifications" className="text-blue hover:underline">
        Open routing
      </Link>
    </p>
  );
}

/** Remove an integration; one that a role still names says where to change that instead (VM-2560). */
export function RemoveDialog({
  entry: i,
  blockers,
  rolesRead,
  onClose,
}: {
  entry: Integration;
  blockers: ReturnType<typeof removalBlockers>;
  rolesRead: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [deleteSecret, setDeleteSecret] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const inUse = blockers.global.length > 0 || blockers.projects.length > 0;
  const pipelines = pipelineLabels(i);
  const labels = (roles: readonly IntegrationRole[]) => roles.map((r) => ROLE_USE[r].label).join(', ');
  const del = useMutation({
    mutationFn: () =>
      api.ops.deleteIntegration({ params: { ref: i.id }, ...(deleteSecret ? { query: { delete_secret: true } } : {}) }),
    onSuccess: () => {
      refreshGit(qc);
      void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      void qc.invalidateQueries({ queryKey: ['integrations', 'project-roles'] });
      void qc.invalidateQueries({ queryKey: SECRETS_KEY });
      onClose();
    },
  });
  return (
    <Dialog
      title={`Remove ${i.name}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="danger"
            disabled={inUse || del.isPending || (pipelines.length > 0 && !confirmed)}
            onClick={() => del.mutate()}
          >
            Remove
          </Button>
        </>
      }
    >
      {inUse ? (
        <div className="[overflow-wrap:anywhere]">
          <p>It is in use and cannot be removed yet. Change this first:</p>
          <ul className="mt-2 flex list-disc flex-col gap-1.5 ps-5">
            {blockers.global.length ? (
              <li>{`Default of every project: switch off ${blockers.global.map((r) => `“${ROLE_USE[r].use}”`).join(', ')} on its card.`}</li>
            ) : null}
            {blockers.projects.map((p) => (
              <li key={p.slug}>
                {`Project ${p.name}: ${labels(p.roles)}, in its `}
                <Link
                  to={`/projects/${encodeURIComponent(p.slug)}/settings?section=integrations`}
                  className="text-blue hover:underline"
                >
                  Settings › Integrations
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <PipelineUsers users={pipelines} confirmed={confirmed} onConfirm={setConfirmed} />
          <p>{`${pipelines.length || !rolesRead ? '' : 'No project uses it. '}Nothing on the ${providerLabel(i.provider)} side is touched.`}</p>
        </div>
      )}
      {!inUse && i.auth.secret && !credentialText(i.auth.secret).external ? (
        <label className="mt-3 flex items-start gap-2 text-[13px]">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={deleteSecret}
            onChange={(e) => setDeleteSecret(e.target.checked)}
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            Also delete its secret <span className="font-mono">{i.auth.secret}</span> from the vault when nothing else
            uses it
          </span>
        </label>
      ) : null}
      {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
    </Dialog>
  );
}

const AUTH_LABEL: Record<AuthChoice, string> = {
  token: 'Token',
  basic: 'Username and password',
  approle: 'AppRole',
  app: 'GitHub App',
  none: 'None',
};
/** Methods whose sign-in has a username field (AppRole: the role id, VM-852). */
const WITH_USERNAME = new Set<AuthChoice>(['basic', 'approle']);
/** Kinds whose integrations bring changes in by webhooks or polls (VM-859). */
const POLLED_KINDS: ReadonlySet<string> = new Set(['git', 'tracker']);
const keptMethod = (m: string): AuthChoice =>
  m === 'basic' || m === 'approle' || m === 'app' || m === 'none' ? m : 'token';

export function IntegrationDialog({
  tab,
  entry,
  provider,
  taken,
  choices,
  sources,
  onClose,
}: {
  tab: IntegrationTab;
  entry: Integration | null;
  /** What a new one starts on (VM-2800); else the first choice. */
  provider?: string | undefined;
  taken: readonly string[];
  choices: readonly ProviderChoice[];
  /** `secrets` integrations a credential may be read from (external refs, VM-1194). */
  sources: readonly string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const initial: ProviderChoice | undefined = entry
    ? (choices.find((c) => c.id === entry.provider) ?? {
        id: entry.provider,
        label: providerLabel(entry.provider),
        provider: entry.provider,
        url: entry.url ?? '',
        needsUrl: entry.url !== null,
        auth: [keptMethod(entry.auth.method)],
        settings: settingFieldsOf({ provider: entry.provider }),
        extraSecrets: extraSecretFieldsOf({ provider: entry.provider }),
      })
    : (choices.find((c) => c.id === provider) ?? choices[0]);
  const [choice, setChoice] = useState<ProviderChoice | undefined>(initial);
  const [name, setName] = useState(entry?.name ?? (initial ? suggestName(initial, taken) : ''));
  const [nameTouched, setNameTouched] = useState(entry !== null);
  const [url, setUrl] = useState(entry?.url ?? initial?.url ?? '');
  const [urlEdited, setUrlEdited] = useState(false);
  const [method, setMethod] = useState<AuthChoice>(
    entry ? keptMethod(entry.auth.method) : (initial?.auth[0] ?? 'token'),
  );
  const [username, setUsername] = useState(entry?.auth.username ?? '');
  const [secret, setSecret] = useState<SecretInput | null>(null);
  const [secretProblem, setSecretProblem] = useState(false);
  const [projectChoice, setProjectChoice] = useState(() => choiceOf(entry?.allowed_projects ?? []));
  const allowed = allowedIds(projectChoice);
  // Further secrets (VM-1210: a GitHub App's private key) as auth.extra; untouched ones keep their vault secret.
  const [extras, setExtras] = useState<Record<string, SecretInput | null>>({});
  const [removedExtras, setRemovedExtras] = useState<ReadonlySet<string>>(new Set());
  // Provider settings (VM-1176): Harbor project, OCI namespace, the git host's owner, … as text fields.
  const [values, setValues] = useState<Record<string, string>>(() =>
    settingValues(initial?.settings ?? [], entry?.settings ?? initial?.presetSettings),
  );
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  // Fields edited since the last refused save: their problem from the API is stale (VM-1340).
  const [editedSinceSave, setEditedSinceSave] = useState<ReadonlySet<string>>(new Set());
  const formRef = useRef<HTMLFormElement>(null);
  // Webhooks or polling (VM-859): the mode and an own interval (blank = the global integrations.poll_seconds).
  const [eventMode, setEventMode] = useState<IntegrationEventMode>(
    (INTEGRATION_EVENT_MODES as readonly unknown[]).includes(entry?.settings.events)
      ? (entry!.settings.events as IntegrationEventMode)
      : 'auto',
  );
  const [pollSeconds, setPollSeconds] = useState(
    typeof entry?.settings.poll_seconds === 'number' ? String(entry.settings.poll_seconds) : '',
  );
  // GitHub App sign-in reads the App id and owner as required, with its own hints (VM-1232).
  const fields = fieldsForMethod(choice?.settings ?? [], method);
  // With GitHub App sign-in the secret is the App's key: no separate key field (VM-1159).
  const extraFields =
    method === 'none'
      ? []
      : (choice?.extraSecrets ?? []).filter((f) => !(method === 'app' && f.key === 'app_private_key'));
  const shownFields = fields.filter((f) => !foldedField(tab.kind, method, f.key));
  const moreFields = fields.filter((f) => foldedField(tab.kind, method, f.key));
  const shownExtras = extraFields.filter((f) => !foldedField(tab.kind, method, f.key));
  const moreExtras = extraFields.filter((f) => foldedField(tab.kind, method, f.key));
  // "More options" (VM-2784) starts open when it holds something stored.
  const [moreOpen, setMoreOpen] = useState(
    () =>
      moreFields.some((f) => (values[f.key] ?? '') !== '') ||
      moreExtras.some((f) => entry?.auth.extra[f.key]) ||
      eventMode !== 'auto' ||
      pollSeconds !== '',
  );
  // Webhooks/polling matter where changes come from (git, trackers), not on a Forgejo's Registry card (VM-1250).
  const pollable =
    POLLED_KINDS.has(tab.kind) &&
    (POLLED_PROVIDERS as readonly string[]).includes(choice?.provider ?? entry?.provider ?? '');
  const pollErr = pollSecondsProblem(pollSeconds.trim());
  // External secret refs (VM-1194): not for a secrets integration's own credential or a legacy-backed provider.
  const extAllowed = externalRefAllowed(choice?.provider ?? entry?.provider ?? '', entry);
  const pick = (id: string) => {
    const next = choices.find((c) => c.id === id);
    if (!next) return;
    if (externalRefAllowed(next.provider, entry) !== extAllowed) {
      // The credential field is remounted in paste mode: drop what its old modes held.
      setSecret(null);
      setSecretProblem(false);
    }
    if (!url.trim() || url.trim() === choice?.url) setUrl(next.url);
    setUrlEdited(false);
    if (!nameTouched) setName(suggestName(next, taken));
    if (!next.auth.includes(method)) setMethod(next.auth[0] ?? 'token');
    // Keep what was typed into a field the next provider has too (owner from Gitea to Forgejo).
    setValues((prev) => {
      const fresh = settingValues(next.settings, next.presetSettings);
      for (const f of next.settings) if (prev[f.key]) fresh[f.key] = prev[f.key]!;
      return fresh;
    });
    setExtras({});
    setChoice(next);
  };
  /** What the form would store: the auth and settings of the create body and the patch (one builder, VM-2186). */
  const formParts = () => {
    const offered = new Set(extraFields.map((f) => f.key));
    const extra =
      method === 'none'
        ? undefined
        : extraSecretsPatch(
            entry?.auth.extra ?? {},
            Object.fromEntries(Object.entries(extras).filter(([k]) => offered.has(k))),
            removedExtras,
          );
    const auth =
      method === 'none'
        ? { method }
        : {
            method,
            ...(secret ? { secret } : {}),
            ...(WITH_USERNAME.has(method) ? { username: username.trim() || null } : {}),
            ...(extra ? { extra } : {}),
          };
    const base = withSettingFields(entry?.settings ?? choice?.presetSettings ?? {}, fields, values);
    const events = pollable ? pollSettings(base, eventMode, pollSeconds.trim() ? Number(pollSeconds) : null) : null;
    return { auth, extra, settings: events ?? base };
  };
  /**
   * The draft a Test sends (VM-2186, `POST /integrations/test`, nothing stored): the form as a create body; an edit
   * without a new credential tests with the stored one (the vault secrets by name).
   */
  const draftBody = (): IntegrationCreate => {
    const { auth, settings } = formParts();
    const stored = entry && !kindChanges && method !== 'none' && method === entry.auth.method;
    const withStored =
      stored && entry
        ? {
            ...auth,
            ...(!secret && entry.auth.secret ? { secret: { secret: entry.auth.secret } } : {}),
            ...(!('extra' in auth && auth.extra) && Object.keys(entry.auth.extra).length
              ? { extra: Object.fromEntries(Object.entries(entry.auth.extra).map(([k, v]) => [k, { secret: v }])) }
              : {}),
          }
        : auth;
    return {
      name: name.trim() || 'draft',
      provider: choice?.provider ?? entry!.provider,
      ...(url.trim() ? { url: url.trim() } : {}),
      auth: withStored as IntegrationCreate['auth'],
      ...(Object.keys(settings).length ? { settings } : {}),
    };
  };
  // The roles the test judges by (VM-2186): the integration's kinds, or this tab's for a new one.
  const kinds = entry?.kinds.length ? entry.kinds : [tab.kind];
  // A Gitea, GitHub or GitLab is kept as a git provider record, with that record's name rules.
  const gitRecord = entry ? entry.migrated_from?.table === 'git_providers' : isGitRecord(choice?.provider ?? '');
  const gitHost = kinds.includes('git');
  const offersDefault = !entry && tab.kind === 'git';
  const [makeDefault, setMakeDefault] = useState(false);
  const save = useMutation({
    mutationFn: async (): Promise<{ saved: Integration; test: ConnectionResult; defaultProblem: string | null }> => {
      const { auth, extra, settings } = formParts();
      let saved: Integration;
      if (entry) {
        const body: IntegrationPatch = {
          ...(name !== entry.name ? { name } : {}),
          ...(sameSettings(settings, entry.settings) ? {} : { settings }),
          url: url.trim() || null,
          allowed_projects: allowed,
          ...(secret ||
          extra ||
          method !== entry.auth.method ||
          (WITH_USERNAME.has(method) && username !== (entry.auth.username ?? ''))
            ? { auth: auth as IntegrationPatch['auth'] }
            : {}),
        };
        saved = (await api.ops.patchIntegration(
          { params: { ref: entry.id }, body },
          { ifVersion: entry.version },
        )) as Integration;
      } else {
        const body: IntegrationCreate = {
          name,
          provider: choice!.provider,
          ...(url.trim() ? { url: url.trim() } : {}),
          auth: auth as IntegrationCreate['auth'],
          ...(Object.keys(settings).length ? { settings } : {}),
          ...(allowed.length ? { allowed_projects: allowed } : {}),
        };
        saved = (await api.ops.createIntegration({ body })) as Integration;
      }
      // The stored integration is tested right away (VM-2186): its card shows whether it works, and a failure stays in
      // this dialog instead of being swallowed.
      const test = await api.ops
        .testIntegration({ params: { ref: saved.id } })
        .then((r) => fromIntegrationTest(r as IntegrationTestResult, saved.kinds.length ? saved.kinds : kinds))
        .catch((err: unknown) => fromError(errorMessage(err)));
      // Its row in the list of git hosts shows that list's own check (VM-461).
      if (gitHost) await api.ops.testGitProvider({ params: { name: saved.name } }).catch(() => undefined);
      const defaultProblem =
        offersDefault && makeDefault
          ? await api.ops.setDefaultGitProvider({ params: { name: saved.name } }).then(
              () => null,
              (err: unknown) => errorMessage(err),
            )
          : null;
      return { saved, test, defaultProblem };
    },
    onMutate: () => setEditedSinceSave(new Set()),
    onSuccess: ({ saved, test, defaultProblem }) => {
      void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      refreshGit(qc);
      void qc.invalidateQueries({ queryKey: SECRETS_KEY });
      // A notify channel just added gets nothing until routed (VM-2194): the dialog goes on with its routing.
      // Also when the test failed (VM-2676): which events it gets does not depend on whether the server answers now.
      if (!entry && dialogSaysRouteIt(tab.kind, null)) setRouteStep({ id: saved.id, name: saved.name, result: test });
      // Closed when it works, when the owner already saved it knowing the draft failed ("Add anyway"), or when the test
      // could not tell (VM-2703: no failure; the card says why). A warning the draft's test did not show yet keeps it
      // open (VM-3176).
      else if (
        defaultProblem === null &&
        (test.ok || test.not_tested || conn.failed) &&
        (!test.warnings?.length || conn.failed || !!conn.result?.warnings?.length)
      )
        onClose();
      else {
        // A git host has no card on the Git tab, only its row in the list (VM-2515, VM-3178).
        const place = tab.kind === 'git' ? 'row in Git providers' : 'card';
        setAfterSave({ name: saved.name, place, result: test, defaultProblem });
      }
    },
  });
  const [afterSave, setAfterSave] = useState<{
    name: string;
    place: string;
    result: ConnectionResult;
    defaultProblem: string | null;
  } | null>(null);
  const [routeStep, setRouteStep] = useState<{ id: string; name: string; result: ConnectionResult } | null>(null);
  // A refused save's settings problems go under their fields, the rest below the form (VM-1340).
  const saveErrs = save.error
    ? settingErrorsOf(
        save.error,
        fields.map((f) => f.key),
      )
    : null;
  const saveRest = !save.error
    ? null
    : !Object.keys(saveErrs!.fields).length
      ? errorMessage(save.error)
      : saveErrs!.rest
        ? errorMessage(new Error(saveErrs!.rest))
        : null;
  // The dialog may be scrolled away from the problem: bring the first one into view.
  useEffect(() => {
    if (!save.error) return;
    formRef.current?.querySelector('[aria-invalid="true"], [data-save-error]')?.scrollIntoView?.({ block: 'nearest' });
  }, [save.error]);
  const needsUrl = choice?.needsUrl ?? false;
  const fileSecret = method === 'token' && choice ? FILE_SECRET[choice.provider] : undefined;
  const nameErr =
    nameProblem(name, taken, entry?.name) ?? (gitRecord && name !== entry?.name ? gitProviderNameProblem(name) : null);
  const urlErr = urlProblem(url.trim(), needsUrl);
  // Switching to or from GitHub App sign-in changes what the secret is (a key vs a token): a new one is needed, and the
  // stored one is not offered as the new kind (VM-1304).
  const kindChanges = secretKindChanges(entry?.auth.method, method);
  const needsSecret = method !== 'none' && secret === null && (!entry || kindChanges);
  const fieldErrs = Object.fromEntries(
    fields.map((f) => [
      f.key,
      // GitHub App sign-in needs its App id and an owner (VM-1159).
      method === 'app' && (f.key === 'app_id' || f.key === 'owner') && !(values[f.key] ?? '').trim()
        ? `${f.label} is required with GitHub App sign-in.`
        : settingProblem(f, values[f.key] ?? ''),
    ]),
  );
  const keepMoreOpen =
    moreFields.some((f) => fieldErrs[f.key] || (!editedSinceSave.has(f.key) && saveErrs?.fields[f.key])) ||
    (pollable && pollErr !== null);
  const serverErr = (key: string): string | null => (editedSinceSave.has(key) ? null : (saveErrs?.fields[key] ?? null));
  const ok =
    choice !== undefined &&
    nameErr === null &&
    urlErr === null &&
    !needsSecret &&
    !secretProblem &&
    !noneChosen(projectChoice) &&
    !(pollable && pollErr) &&
    Object.values(fieldErrs).every((e) => e === null);
  // Test connection (VM-2186): the draft as it would be stored; a result belongs to the form it was run for.
  const draftKey = ok ? JSON.stringify(draftBody()) : '';
  const conn = useConnectionTest(
    async () =>
      fromIntegrationTest((await api.ops.testIntegrationDraft({ body: draftBody() })) as IntegrationTestResult, kinds),
    draftKey,
  );
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ok && !save.isPending) save.mutate();
  };
  const settingField = (f: SettingField) => {
    const local = fieldErrs[f.key];
    const err = (local && (touched.has(f.key) || (values[f.key] ?? '') !== '') ? local : null) ?? serverErr(f.key);
    const shown = err !== null;
    const edit = (value: string) => {
      setValues((v) => ({ ...v, [f.key]: value }));
      setEditedSinceSave((s) => new Set(s).add(f.key));
    };
    const current = values[f.key] ?? '';
    if (f.boolean) {
      // An on/off setting (VM-1692: Telegram's chat with the Controller, email's self-signed certificate).
      return (
        <div key={f.key} className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
          <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
            <input
              type="checkbox"
              className="size-4 accent-[var(--ac)]"
              checked={current === 'true'}
              onChange={(e) => edit(e.target.checked ? 'true' : '')}
            />
            {f.label}
          </label>
          {shown ? <span className="text-red [overflow-wrap:anywhere]">{err}</span> : null}
          {f.help ? <span className="text-tx3 [overflow-wrap:anywhere]">{f.help}</span> : null}
        </div>
      );
    }
    return (
      <label key={f.key} className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
        <span>
          {f.label}
          {f.required ? <span className="text-tx3"> (required)</span> : null}
        </span>
        {f.options ? (
          // An enum setting (VM-1340): a select, blank = the default.
          <select
            className={`${field} font-mono`}
            value={current}
            onChange={(e) => edit(e.target.value)}
            onBlur={() => setTouched((t) => new Set(t).add(f.key))}
            aria-invalid={shown ? true : undefined}
            aria-required={f.required || undefined}
          >
            <option value="">{f.required ? 'Choose…' : 'Default'}</option>
            {current && !f.options.includes(current) ? <option value={current}>{current}</option> : null}
            {f.options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        ) : (
          <input
            className={`${field} font-mono`}
            value={current}
            maxLength={255}
            placeholder={f.placeholder ?? ''}
            onChange={(e) => edit(e.target.value)}
            onBlur={() => setTouched((t) => new Set(t).add(f.key))}
            aria-invalid={shown ? true : undefined}
            aria-required={f.required || undefined}
          />
        )}
        {shown ? <span className="text-red [overflow-wrap:anywhere]">{err}</span> : null}
        {f.help ? <span className="text-tx3 [overflow-wrap:anywhere]">{f.help}</span> : null}
      </label>
    );
  };
  const extraSecretField = (f: ExtraSecretField) => {
    const current = removedExtras.has(f.key) ? null : (entry?.auth.extra[f.key] ?? null);
    return (
      <div key={f.key} className="flex min-w-0 flex-col gap-1">
        <SecretField
          label={`${f.label} (optional)`}
          current={current}
          value={extras[f.key] ?? null}
          onChange={(v) => setExtras((x) => ({ ...x, [f.key]: v }))}
          multiline={f.multiline}
          upload={f.multiline}
          {...(f.help ? { hint: f.help } : {})}
        />
        {current ? (
          <button
            type="button"
            className="self-start text-[12px] text-tx3 underline hover:text-tx max-md:min-h-11"
            onClick={() => {
              setRemovedExtras((r) => new Set(r).add(f.key));
              setExtras((x) => ({ ...x, [f.key]: null }));
            }}
          >
            {`Remove ${f.label.toLowerCase()} from this integration`}
          </button>
        ) : null}
      </div>
    );
  };
  const changesField = pollable ? (
    <fieldset className="flex flex-col gap-1 text-[12px] text-tx2">
      <legend className="mb-1">Changes (pushes, issues, pull requests)</legend>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Changes">
        {INTEGRATION_EVENT_MODES.map((m, i) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={eventMode === m}
            tabIndex={rovingTabIndex(INTEGRATION_EVENT_MODES, i, (x) => x === eventMode)}
            onClick={() => setEventMode(m)}
            className={`h-9 rounded-md border px-3 text-[13px] max-md:h-11 ${
              eventMode === m ? 'border-ac bg-s2 font-[650] text-tx' : 'border-bd bg-s1 text-tx2 hover:border-tx3'
            }`}
          >
            {EVENT_MODE_LABEL[m]}
          </button>
        ))}
      </div>
      <span className="text-tx3">{EVENT_MODE_HINT[eventMode]}</span>
      {eventMode !== 'webhook' ? (
        <label className="mt-1 flex flex-col gap-1">
          Poll every (seconds)
          <input
            className={field}
            inputMode="numeric"
            placeholder="every 5 min (default)"
            value={pollSeconds}
            onChange={(e) => setPollSeconds(e.target.value)}
            aria-invalid={pollErr ? true : undefined}
          />
          {pollErr ? <span className="text-red">{pollErr}</span> : null}
        </label>
      ) : null}
    </fieldset>
  ) : null;
  if (routeStep) return <RouteAfterAdd {...routeStep} onClose={onClose} />;
  if (afterSave) {
    return (
      <Dialog
        size="form"
        title={`${afterSave.name} ${entry ? 'saved' : 'added'}`}
        onClose={onClose}
        anchor="top"
        actions={
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-2 text-[13px] text-tx2">
          {afterSave.result.ok || afterSave.result.not_tested ? null : (
            <p>
              {`The test of the stored integration failed. It is saved; its ${afterSave.place} shows the problem until a test passes, and Edit there fixes it.`}
            </p>
          )}
          <ConnectionResultView result={afterSave.result} />
          {afterSave.defaultProblem ? (
            <ErrorLine>{`It is not the default for new projects: ${afterSave.defaultProblem}`}</ErrorLine>
          ) : null}
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      size="form"
      title={entry ? `Edit ${entry.name}` : tab.addTitle}
      onClose={onClose}
      anchor="top"
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || save.isPending} onClick={() => submit()}>
            {save.isPending ? 'Saving…' : anywayLabel(entry ? 'Save' : 'Add', conn.failed)}
          </Button>
        </>
      }
    >
      {choices.length === 0 && !entry ? (
        <p className="text-[13px] text-tx2">No provider of this kind can be added here yet.</p>
      ) : (
        <form ref={formRef} className="flex flex-col gap-3" onSubmit={submit}>
          {dialogSaysRouteIt(tab.kind, entry) ? (
            entry ? (
              <RouteHint />
            ) : (
              // VM-2194: the routing follows right after Add, in this dialog.
              <p className="text-[12px] text-tx3" data-testid="notify-route-next">
                After Add you pick the events it gets and can send a test message.
              </p>
            )
          ) : null}
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            Provider
            {entry ? (
              <span className="text-[13px] text-tx">{providerLabel(entry.provider)}</span>
            ) : (
              <select className={field} value={choice?.id ?? ''} onChange={(e) => pick(e.target.value)}>
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            )}
          </label>
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            Name
            <input
              className={`${field} font-mono`}
              value={name}
              maxLength={80}
              onChange={(e) => {
                setNameTouched(true);
                setName(e.target.value);
              }}
              aria-invalid={nameErr !== null}
            />
            {name && nameErr ? <span className="text-red">{nameErr}</span> : null}
            {entry && name !== entry.name && !nameErr ? (
              <span>{`Renames ${entry.name}: ${gitHost ? 'projects using it follow; ' : ''}the old name keeps working for a while.`}</span>
            ) : null}
          </label>
          {showsUrlField(choice, url, urlEdited) ? (
            <label className="flex flex-col gap-1 text-[12px] text-tx2">
              {choice?.optionalUrl ? 'URL (only with a token)' : 'URL'}
              <input
                className={`${field} font-mono`}
                value={url}
                placeholder="https://"
                onChange={(e) => {
                  setUrlEdited(true);
                  setUrl(e.target.value);
                }}
                aria-invalid={url.trim() !== '' && urlErr !== null}
              />
              {url.trim() && urlErr ? <span className="text-red">{urlErr}</span> : null}
              {!url.trim() && !needsUrl && choice?.provider === 'github' ? (
                <span className="text-tx3">Empty = https://github.com.</span>
              ) : null}
            </label>
          ) : null}
          {(choice?.auth.length ?? 0) > 1 ? (
            <fieldset className="flex flex-col gap-1 text-[12px] text-tx2">
              <legend className="mb-1">Sign-in</legend>
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Sign-in">
                {choice!.auth.map((m, i, all) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={method === m}
                    tabIndex={rovingTabIndex(all, i, (x) => x === method)}
                    onClick={() => setMethod(m)}
                    className={`h-9 rounded-md border px-3 text-[13px] max-md:h-11 ${
                      method === m ? 'border-ac bg-s2 font-[650] text-tx' : 'border-bd bg-s1 text-tx2 hover:border-tx3'
                    }`}
                  >
                    {AUTH_LABEL[m]}
                  </button>
                ))}
              </div>
            </fieldset>
          ) : null}
          {WITH_USERNAME.has(method) ? (
            <label className="flex flex-col gap-1 text-[12px] text-tx2">
              {method === 'approle' ? 'Role ID' : 'Username'}
              <input className={field} value={username} maxLength={200} onChange={(e) => setUsername(e.target.value)} />
            </label>
          ) : null}
          {method !== 'none' ? (
            <>
              <SecretField
                label={
                  method === 'basic'
                    ? 'Password'
                    : method === 'approle'
                      ? 'Secret ID'
                      : method === 'app'
                        ? 'App private key'
                        : (fileSecret?.label ?? 'Token')
                }
                // Remounted when the provider changes whether external refs are offered (its modes change) and when the
                // secret changes kind (VM-1304), so a value typed for the other kind does not carry over.
                key={`${extAllowed ? 'ext' : 'local'}:${kindChanges ? 'new' : 'kept'}`}
                current={kindChanges ? null : entry?.auth.secret}
                value={secret}
                onChange={setSecret}
                {...(method === 'app'
                  ? {
                      multiline: true,
                      upload: true,
                      hint:
                        "The GitHub App's private key (PEM). Every git call uses a short-lived installation token minted from it; set the App id and the owner it is installed on below." +
                        (kindChanges && entry?.auth.secret
                          ? ` Required: the stored token ${entry.auth.secret} is not an App key and is not used with App sign-in.`
                          : ''),
                    }
                  : fileSecret
                    ? { multiline: true, upload: true, hint: fileSecret.hint }
                    : kindChanges && entry?.auth.secret
                      ? { hint: `Required: the stored App key ${entry.auth.secret} is not a token.` }
                      : {})}
                {...(extAllowed ? { external: sources, onProblem: setSecretProblem } : {})}
              />
              {method === 'token' && choice ? <ProviderTokenHelp choice={choice} url={url} /> : null}
            </>
          ) : null}
          {shownFields.map(settingField)}
          {shownExtras.map(extraSecretField)}
          <ProjectsField choice={projectChoice} onChange={setProjectChoice} />
          {offersDefault ? (
            <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
              <input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} />
              Make it the default for new projects
            </label>
          ) : null}
          {moreFields.length || moreExtras.length || (tab.kind === 'git' && pollable) ? (
            <details
              className="group min-w-0 rounded-md border border-bd"
              open={moreOpen || keepMoreOpen}
              onToggle={(e) => setMoreOpen(e.currentTarget.open)}
              data-testid="more-options"
            >
              <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[13px] text-tx max-md:min-h-11">
                <span className="text-tx3 transition-transform group-open:rotate-90" aria-hidden="true">
                  ▸
                </span>
                More options
              </summary>
              <div className="flex min-w-0 flex-col gap-3 border-t border-bd px-3 py-3">
                {moreFields.map(settingField)}
                {moreExtras.map(extraSecretField)}
                {changesField}
              </div>
            </details>
          ) : (
            changesField
          )}
          <TestConnection
            state={conn}
            hint={`Checks the service with this ${method === 'none' ? 'address' : 'credential'} and what its role needs; nothing is stored.`}
            disabled={!ok || choice?.untestable === true}
            disabledReason={
              choice?.untestable
                ? `There is no connection test for ${providerLabel(choice.provider)} yet. You can save it without one; that does not count as a failure.`
                : 'Fill in the required fields to test.'
            }
          />
          {saveRest ? (
            <ErrorLine className="text-[13px] [overflow-wrap:anywhere]" data-save-error>
              {saveRest}
            </ErrorLine>
          ) : null}
          <button type="submit" hidden />
        </form>
      )}
    </Dialog>
  );
}
