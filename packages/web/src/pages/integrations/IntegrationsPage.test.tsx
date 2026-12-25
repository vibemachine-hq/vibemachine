// Integrations page (task VM-1037): tabs, cards, model helpers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Integration, ProjectIntegrations } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { PROJECTS_KEY } from '../../ui/projects.js';
import {
  EXPERT_TABS,
  INTEGRATIONS_KEY,
  IntegrationDialog,
  IntegrationsPage,
  ProviderTokenHelp,
  RemoveDialog,
} from './IntegrationsPage.js';
import { renderBothModes } from '../../ui/renderModes.js';
import {
  cardHealthError,
  currentTest,
  INTEGRATION_TABS,
  presetLabel,
  removalBlockers,
  roleLabel,
  sentence,
  allowedText,
  budgetText,
  budgetTone,
  cardsFor,
  needsIntegrationCard,
  credentialText,
  dialogSaysRouteIt,
  notifyEventsOf,
  webhookText,
  externalRefAllowed,
  generatedFrom,
  branchListsText,
  eventsText,
  extraSecretFieldsOf,
  extraSecretsPatch,
  intervalText,
  pollSecondsProblem,
  pollSettings,
  globalRoles,
  headerProblem,
  integrationMcpName,
  mcpUrlProblem,
  mcpView,
  parseEnvLines,
  parseToolList,
  stdioCommandLine,
  stdioProblem,
  ttlProblem,
  tabFor,
  toolListProblem,
  healthText,
  managedElsewhere,
  nameProblem,
  showsUrlField,
  projectRolesKey,
  providerChoices,
  gitRemoteCredentials,
  tokenGuideFor,
  runTokensProblem,
  sameSettings,
  secretSources,
  fieldsForMethod,
  secretKindChanges,
  settingFieldsOf,
  settingErrorsOf,
  settingProblem,
  settingValues,
  suggestName,
  foldedField,
  gitProviderNameProblem,
  tabOf,
  urlProblem,
  usedBy,
  withSettingFields,
} from './model.js';

const now = new Date().toISOString();
const base: Integration = {
  id: '01JINT00000000000000000001',
  name: 'gitea-lab',
  version: 1,
  provider: 'gitea',
  kinds: ['git', 'tracker'],
  url: 'https://lab.example.com',
  auth: { method: 'token', secret: 'LAB_TOKEN', username: null, extra: {} },
  settings: {},
  capabilities: {
    items: [
      { name: 'repos.read', ok: true, missing_scopes: [], detail: null },
      { name: 'webhooks', ok: false, missing_scopes: ['write:repository'], detail: 'missing scopes' },
    ],
    detected_at: now,
  },
  last_test: null,
  allowed_projects: [],
  enabled: true,
  mcp: { enabled: true },
  run_modes: null,
  allowed_modes: null,
  health: { state: 'ok', error: null, checked_at: now, since: now, failures: 0 },
  source: 'migrated',
  migrated_from: { table: 'git_providers', key: 'gitea-lab' },
  adapter: true,
  created_at: now,
  updated_at: now,
};
const list: Integration[] = [
  base,
  {
    ...base,
    id: '01JINT00000000000000000002',
    name: 'builtin',
    provider: 'vibemachine',
    kinds: ['git'],
    url: null,
    capabilities: { items: [], detected_at: null },
    mcp: { enabled: false },
    health: { state: 'unknown', error: null, checked_at: null, since: null, failures: 0 },
    source: 'builtin',
    migrated_from: { table: 'builtin', key: 'builtin' },
    adapter: false,
  },
  {
    ...base,
    id: '01JINT00000000000000000003',
    name: 'ntfy',
    provider: 'ntfy',
    kinds: ['notify'],
    url: 'https://ntfy.example.com',
    source: 'migrated',
    migrated_from: { table: 'config', key: 'notifications.ntfy' },
  },
  {
    ...base,
    id: '01JINT00000000000000000004',
    name: 'prod-ssh',
    provider: 'ssh',
    kinds: ['deploy'],
    url: null,
    capabilities: { items: [], detected_at: null },
    mcp: { enabled: false },
    source: 'env',
    migrated_from: null,
  },
  {
    ...base,
    id: '01JINT00000000000000000005',
    name: 'team-discord',
    provider: 'discord',
    kinds: ['notify'],
    url: null,
    capabilities: { items: [], detected_at: null },
    mcp: { enabled: false },
    source: 'owner',
    migrated_from: null,
  },
];
const projects = [
  { id: '01JPRJ00000000000000000001', slug: 'shop', name: 'Shop' },
  { id: '01JPRJ00000000000000000002', slug: 'docs', name: 'Docs' },
];

function render(
  path: string,
  data: Integration[] | null = list,
  scope: string | null = 'owner',
  notifications?: { routes: Record<string, string[]> },
) {
  const c = new QueryClient();
  c.setQueryData(ME_KEY, { scope });
  if (data) c.setQueryData(INTEGRATIONS_KEY, data);
  c.setQueryData(PROJECTS_KEY, projects);
  c.setQueryData(['config', 'effective'], {
    effective: { integrations: { roles: { repo_host: 'gitea-lab' } }, ...(notifications ? { notifications } : {}) },
  });
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="/integrations/:tab" element={<IntegrationsPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('integrations page (VM-1037)', () => {
  it('every tab has one add button, primary and named after what it adds (VM-1087, VM-2784)', () => {
    const html = render('/integrations/mcp');
    expect(html).not.toContain('MCP servers that agents can use.');
    expect(html.match(/MCP servers that runs and controllers can use\./g)).toHaveLength(1);
    // Import JSON and Check all are in the ⋮ menu beside the button.
    expect(html).toContain('aria-label="More actions"');
    expect(html).not.toContain('Import JSON');
    const adds = (path: string) =>
      [...render(path).matchAll(/<button[^>]*class="([^"]*)"[^>]*><svg[^>]*lucide-plus.*?<\/svg>(.*?)<\/button>/g)]
        .filter((m) => m[1]!.includes('bg-ac'))
        .map((m) => m[2]!.replaceAll('<!-- -->', '').trim());
    expect(INTEGRATION_TABS.map((t) => adds(`/integrations/${t.path}`))).toEqual([
      ['Add git provider'],
      ['Add registry'],
      ['Add channel'],
      ['Add AI account'],
      ['Add tracker'],
      ['Add deploy target'],
      ['Add secret store'],
      ['Add MCP server'],
    ]);
  });

  it('lists the tab kind as cards with health, capabilities, missing scopes, roles and Test', () => {
    const html = render('/integrations/trackers');
    expect(html).toContain('aria-label="Integration kinds"');
    for (const t of ['Git', 'Registry', 'Notifications', 'AI', 'Trackers', 'Deploy', 'Secrets', 'MCP']) {
      expect(html).toContain(`>${t}<`);
    }
    expect(html).toContain('gitea-lab');
    expect(html).not.toContain('ntfy.example.com');
    expect(html).toContain('Missing scopes: write:repository');
    expect(html).toContain('MCP for agents');
    expect(html).toContain('default Git');
    expect(html).not.toContain('all projects');
    expect(html).toContain('aria-label="Test gitea-lab"');
    expect(html).toContain('aria-label="Edit gitea-lab"');
    // Env rows: no Edit/Remove, but a note.
    const deploy = render('/integrations/deploy');
    expect(deploy).toContain('prod-ssh');
    expect(deploy).not.toContain('aria-label="Edit prod-ssh"');
    expect(deploy).toContain('Configured by the master&#x27;s environment');
  });

  it('a card has its state and reason in the head, one kind of switch and only facts that are set (VM-2806)', () => {
    const reg: Integration = {
      ...list[4]!,
      name: 'ghcr',
      provider: 'ghcr',
      kinds: ['registry'],
      health: { state: 'failing', error: 'the token was rejected', checked_at: now, since: now, failures: 2 },
    };
    const page = render('/integrations/registry', [reg]).replace(/<!-- -->/g, '');
    expect(page).toContain('>Registries</h2>');
    const at = page.indexOf('aria-label="Registry integrations"');
    expect(page.slice(page.lastIndexOf('<ul', at), at)).not.toContain('lg:grid-cols-2'); // one card: the whole row
    const card = page.slice(at);
    const order = [
      '>failing<',
      'aria-label="ghcr enabled"',
      'The token was rejected',
      'Use for project images',
      'aria-label="Test ghcr"',
    ];
    const places = order.map((t) => card.indexOf(t));
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(places).not.toContain(-1);
    expect(card).not.toContain('type="checkbox"');
    for (const t of ['>registry<', 'Used by', '>Projects<', 'MCP for agents']) expect(card).not.toContain(t);

    // Set facts are there: the other tabs it is on, the projects it is limited to.
    const two = [
      { ...reg, kinds: ['git', 'registry'], allowed_projects: [projects[0]!.id] },
      { ...reg, id: base.id },
    ];
    const both = render('/integrations/registry', two as Integration[]).replace(/<!-- -->/g, '');
    expect(both).toMatch(/>Also on<\/dt><dd[^>]*>Git<\/dd>/);
    expect(both).toMatch(/>Projects<\/dt><dd[^>]*>shop<\/dd>/);
    expect(both).toContain('lg:grid-cols-2');
  });

  it('a tracker without a project key says so in text; what it does not use is grey, not yellow (VM-2700)', () => {
    const jira: Integration = {
      ...base,
      id: '01JINT00000000000000000009',
      name: 'jira-x',
      provider: 'jira',
      kinds: ['tracker'],
      source: 'owner',
      migrated_from: null,
      capabilities: {
        items: [
          { name: 'issues.read', ok: false, missing_scopes: [], detail: 'no project key set (setting project)' },
          { name: 'webhooks', ok: false, missing_scopes: [], detail: 'not used: the issues are polled' },
        ],
        detected_at: now,
      },
    };
    const html = render('/integrations/trackers', [jira]).replace(/<!-- -->/g, '');
    expect(html).toMatch(/>issues\.read<\/span>: no project key set \(setting project\)<\/p>/);
    expect(html).toContain('title="not used: the issues are polled"');
    expect(html).not.toContain('</span>: not used');
    const pill = (name: string) => new RegExp(`<span ([^>]*)>${name}</span></span>`).exec(html)?.[1];
    expect(pill('issues.read')).toContain('yellow');
    expect(pill('webhooks')).toBeDefined();
    expect(pill('webhooks')).not.toContain('yellow');
  });

  it('panel tabs (VM-1038) host the legacy page and list only integrations not mirrored from it', () => {
    const git = render('/integrations/git');
    // gitea-lab (git_providers) and builtin are shown by the Git providers panel, not as cards.
    expect(git).not.toContain('aria-label="Test gitea-lab"');
    expect(git).not.toContain('aria-label="Test builtin"');
    expect(git).not.toContain('No git integrations yet');
    const notif = render('/integrations/notifications');
    expect(notif).toContain('>Channels</h2>');
    expect(notif).toContain('aria-label="Check team-discord"');
  });

  it('notifications: a card with Send test per channel that is set up, one line of buttons for more (VM-2800)', () => {
    const line = (html: string) => {
      const at = html.indexOf('aria-label="Add a channel"');
      return [...html.slice(at + 5).matchAll(/aria-label="Add (\w+) channel"/g)].map((m) => m[1]);
    };
    const all = ['Telegram', 'ntfy', 'Discord', 'Slack', 'Matrix', 'Email', 'Webhook'];
    const routes = { run_failed: ['ntfy'] };
    const notif = render('/integrations/notifications', list, 'owner', { routes });
    expect([...notif.matchAll(/aria-label="Send test through ([\w-]+)"/g)].map((m) => m[1])).toEqual([
      'ntfy',
      'team-discord',
    ]);
    expect(notif).toContain('notifications: 1 event<');
    expect(notif.indexOf('Send test through')).toBeLessThan(notif.indexOf('aria-label="Add a channel"'));
    expect(line(notif)).toEqual(all);
    // Nothing set up: only the line; while the list loads nothing says a channel is missing.
    const none = render('/integrations/notifications', []);
    expect(none).not.toContain('Send test');
    expect(none).not.toContain('not set up');
    expect(line(none)).toEqual(all);
    expect(render('/integrations/notifications', null)).not.toContain('aria-label="Add a channel"');
    // A channel that is off cannot send.
    const off = render('/integrations/notifications', [{ ...list[4]!, enabled: false }]);
    expect(off).toMatch(/<button(?=[^>]*aria-label="Send test through team-discord")(?=[^>]*disabled="")/);
  });

  it('an added notify integration says how to route it, and once routed what reaches it (VM-1353)', () => {
    const notif = render('/integrations/notifications');
    const card = notif.slice(notif.indexOf('team-discord'));
    expect(card).toContain('Gets notifications once routed by its name');
    expect(card).toContain('href="/settings/notifications"');
    expect(notif.match(/data-testid="notify-route-hint"/g)).toHaveLength(2); // ntfy has no events either
    expect(notif).not.toContain('not used yet');
    // Routed: the card counts its events and drops the hint.
    const routes = {
      inbox_blocking: ['webpush', 'team-discord'],
      run_failed: ['team-discord'],
      digest: ['webpush', 'ntfy'],
    };
    const on = render('/integrations/notifications', list, 'owner', { routes });
    expect(on.slice(on.indexOf('team-discord'))).toContain('notifications: 2 events');
    expect(on).not.toContain('notify-route-hint');
    // The notification table alone decides (VM-1734: no channel list besides it).
    expect(notifyEventsOf('team-discord', { routes })).toEqual(['inbox_blocking', 'run_failed']);
    expect(notifyEventsOf('pager', { routes })).toEqual([]);
    // Rows of other kinds keep the bare dash.
    const deploy = render('/integrations/deploy');
    expect(deploy).not.toContain('notify-route-hint');
    expect(deploy).not.toContain('notify-route-hint');
    // The Add dialog of the Notifications tab says how to route it; editing a mirrored row does not.
    const mirrored = list.find((i) => i.name === 'ntfy')!;
    const added = list.find((i) => i.name === 'team-discord')!;
    expect(dialogSaysRouteIt('notify', null)).toBe(true);
    expect(dialogSaysRouteIt('notify', added)).toBe(true);
    expect(dialogSaysRouteIt('notify', mirrored)).toBe(false);
    expect(dialogSaysRouteIt('git', null)).toBe(false);
  });

  it('empty tabs and loading say so', () => {
    // An own title per tab, the tab's text and its one add button in the message (VM-2742).
    for (const [path, title, button] of [
      ['secrets', 'No external secret stores yet', 'Add secret store'],
      ['trackers', 'No issue trackers yet', 'Add tracker'],
      ['deploy', 'No deploy targets yet', 'Add deploy target'],
    ] as const) {
      const html = render(`/integrations/${path}`, []);
      expect(html).toContain(title);
      expect(html.split(button)).toHaveLength(2);
    }
    expect(render('/integrations/trackers', null)).toContain('Loading…');
  });
});

describe('integrations model (VM-1037)', () => {
  it('cards of a tab: its kind, without mirrored rows on panel tabs', () => {
    expect(cardsFor({ path: 'git', kind: 'git' }, list).map((i) => i.name)).toEqual([]);
    expect(cardsFor({ path: 'trackers', kind: 'tracker' }, list).map((i) => i.name)).toEqual(['gitea-lab']);
    expect(cardsFor({ path: 'notifications', kind: 'notify' }, list).map((i) => i.name)).toEqual([
      'ntfy',
      'team-discord',
    ]);
  });

  it('tabs by URL segment', () => {
    expect(tabOf('notifications')?.kind).toBe('notify');
    expect(tabOf('nope')).toBeNull();
    expect(tabOf(undefined)).toBeNull();
  });

  it('provider choices put GitHub.com first on Git, then presets and providers; no built-in or login-only providers', () => {
    const git = providerChoices('git');
    expect(git[0]).toMatchObject({ id: 'github.com', provider: 'github', url: 'https://github.com' });
    expect(git[1]).toMatchObject({ id: 'codeberg', provider: 'forgejo', url: 'https://codeberg.org' });
    expect(git.map((c) => c.provider)).toContain('gitea');
    expect(git.map((c) => c.provider)).not.toContain('vibemachine');
    expect(providerChoices('ai').map((c) => c.provider)).not.toContain('claude');
    expect(providerChoices('notify').map((c) => c.provider)).not.toContain('webpush');
    const fake = {
      provider: 'fake',
      kinds: ['git' as const],
      adapter: true,
      auth_methods: ['basic' as const, 'ssh_key' as const],
      needs_url: false,
      presets: [{ id: 'fake-cloud', label: 'Fake Cloud', url: 'https://fake.example.com', settings: {} }],
    };
    const withFake = providerChoices('git', [fake]);
    expect(withFake.map((c) => c.id)).toEqual(['fake-cloud', 'fake']);
    expect(withFake[1]).toMatchObject({ needsUrl: false, auth: ['basic'] });
    expect(providerChoices('notify').find((c) => c.id === 'ntfy.sh')?.auth[0]).toBe('none');
    // HashiCorp Vault (VM-852): token or AppRole sign-in.
    expect(providerChoices('secrets').find((c) => c.provider === 'vault')?.auth).toEqual(['token', 'approle']);
  });

  it('provider choices keep presets on the tabs of their kind and never repeat the provider (VM-1250)', () => {
    const labels = (kind: Parameters<typeof providerChoices>[0]) => providerChoices(kind).map((c) => c.label);
    expect(labels('git').slice(0, 4)).toEqual(['GitHub.com', 'Codeberg (Forgejo)', 'GitLab.com', 'Bitbucket']);
    expect(labels('git')).toContain('GitHub Enterprise Server');
    expect(labels('git')).not.toContain('GitHub (GitHub)');
    // Registry: no git-host preset leads, the plain providers do.
    const registry = providerChoices('registry');
    expect(registry.map((c) => c.id)).not.toContain('codeberg');
    expect(registry.map((c) => c.id)).not.toContain('github.com');
    expect(registry[0]!.label).not.toMatch(/\(/);
    expect(providerChoices('tracker')[0]!.id).toBe('github.com');
    expect(providerChoices('notify').map((c) => c.label)).toContain('ntfy.sh');
    expect(presetLabel('GitLab.com', 'gitlab')).toBe('GitLab.com');
    expect(presetLabel('Codeberg', 'forgejo')).toBe('Codeberg (Forgejo)');
  });

  it('starts on GitHub.com and shows provider-specific token links and scopes', () => {
    const c = new QueryClient();
    const html = renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/integrations/git">
          <IntegrationDialog
            tab={tabOf('git')!}
            entry={null}
            taken={[]}
            choices={providerChoices('git')}
            sources={[]}
            onClose={() => undefined}
          />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toMatch(/<option value="github\.com" selected="">GitHub\.com<\/option>/);
    // Test connection (VM-2186): the draft test sits in the dialog, off until the form is complete; Add is plain Add.
    expect(html).toContain('data-testid="test-connection"');
    expect(html).toContain('Fill in the required fields to test.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add<\/button>/);
    const choices = providerChoices('git');
    const hosted = renderToString(<ProviderTokenHelp choice={choices[0]!} url={choices[0]!.url} />);
    expect(hosted).toContain('repo (classic token)');
    expect(hosted).toContain('href="https://github.com/settings/tokens/new"');
    const enterprise = choices.find((c) => c.provider === 'github' && c.id === 'github')!;
    const selfHosted = renderToString(<ProviderTokenHelp choice={enterprise} url="https://git.example.com" />);
    expect(selfHosted).toContain('href="https://git.example.com/settings/tokens/new"');
    expect(tokenGuideFor('gitlab', 'https://gitlab.example.com')?.scopes).toBe('api');
    expect(tokenGuideFor('forgejo', 'https://codeberg.org')?.scopes).toContain('write:repository');
    expect(tokenGuideFor('bitbucket', 'https://bitbucket.org')).toMatchObject({
      href: 'https://bitbucket.org/account/settings/api-tokens',
      scopes: expect.stringContaining('write:repository:bitbucket'),
    });
    expect(tokenGuideFor('forgejo', '')).toBeNull();
  });

  it('the git form folds what the chosen sign-in does not need under More options (VM-2784)', () => {
    const dialog = (entry: Integration | null) =>
      renderToString(
        <QueryClientProvider client={new QueryClient()}>
          <StaticRouter location="/integrations/git">
            <IntegrationDialog
              tab={tabOf('git')!}
              entry={entry}
              taken={[]}
              choices={providerChoices('git')}
              sources={[]}
              onClose={() => undefined}
            />
          </StaticRouter>
        </QueryClientProvider>,
      );
    const html = dialog(null);
    const fold = html.indexOf('data-testid="more-options"');
    expect(html).toMatch(/<details(?![^>]*open)[^>]*data-testid="more-options"/);
    expect(html.indexOf('>Owner<')).toBeLessThan(fold);
    for (const t of ['GitHub App id', 'App installation id', 'GitHub App private key', 'Poll every'])
      expect(html.indexOf(t), t).toBeGreaterThan(fold);
    expect(html).toContain('Make it the default for new projects');
    // Stored values are never hidden behind a closed fold.
    const stored = dialog({ ...base, provider: 'github', settings: { app_id: '12345' } });
    expect(stored).toMatch(/<details[^>]*open=""[^>]*data-testid="more-options"/);
    // App sign-in needs the App's fields; a Registry tab shows its registry fields.
    expect(foldedField('git', 'app', 'app_id')).toBe(false);
    expect(foldedField('git', 'token', 'registry')).toBe(true);
    expect(foldedField('registry', 'token', 'registry_url')).toBe(false);
  });

  it('the HTTP remote credential picker omits platform-owned vault secrets', () => {
    const credentials = gitRemoteCredentials([
      { name: 'GITHUB_TOKEN', version: 1, project_ids: [], created_for: null, created_at: now, updated_at: now },
      { name: 'VIBEM_VAPID_KEYS', version: 1, project_ids: [], created_for: null, created_at: now, updated_at: now },
      {
        name: 'VIBEM_DEPLOY_KEY_SHOP',
        version: 1,
        project_ids: [],
        created_for: null,
        created_at: now,
        updated_at: now,
      },
      {
        name: 'VIBEM_ACCOUNT_CLAUDE',
        version: 1,
        project_ids: [],
        created_for: null,
        created_at: now,
        updated_at: now,
      },
    ]);
    expect(credentials.map((s) => s.name)).toEqual(['GITHUB_TOKEN']);
  });

  it('add titles and role labels read as the tabs do (VM-1250)', () => {
    expect(INTEGRATION_TABS.map((t) => t.addTitle)).toEqual([
      'Add a git provider',
      'Add a container registry',
      'Add a notification channel',
      'Add an AI provider',
      'Add an issue tracker',
      'Add a deploy target',
      'Add a secret store',
      'Add an MCP server',
    ]);
    expect(['repo_host', 'registry', 'issue_sources', 'notify', 'deploy'].map(roleLabel)).toEqual([
      'Git',
      'Registry',
      'Trackers',
      'Notifications',
      'Deploy',
    ]);
    expect(roleLabel('some_future_role')).toBe('some future role');
  });

  it('a pressed Test counts until the integration is changed or tested again (VM-2561)', () => {
    const tested = (tested_at: string, ok = false) => ({
      ok,
      reachable: true,
      version: null,
      identity: null,
      capabilities: [],
      missing_scopes: [],
      error: ok ? null : 'not a Jira site',
      tested_at,
    });
    const [t1, t2] = ['2026-12-24T10:00:00.000Z', '2026-12-24T10:05:00.000Z'];
    const failed = { result: tested(t1), version: 1, before: null };
    // The list is not refetched yet, then holds this very test.
    expect(currentTest(failed, { version: 1, last_test: null })).toBe(failed.result);
    expect(currentTest(failed, { version: 1, last_test: tested(t1) })).toBe(failed.result);
    // Edited, and tested again (from the dialog, another tab, the CLI).
    expect(currentTest(failed, { version: 2, last_test: tested(t1) })).toBeNull();
    expect(currentTest(failed, { version: 1, last_test: tested(t2, true) })).toBeNull();
    // A request that failed has no time of its own: the next stored test replaces it.
    const refused = { result: 'The master is not reachable.', version: 1, before: t1 };
    expect(currentTest(refused, { version: 1, last_test: tested(t1) })).toBe(refused.result);
    expect(currentTest(refused, { version: 1, last_test: tested(t2) })).toBeNull();
    expect(currentTest(null, base)).toBeNull();
  });

  it('a card prints a failure once: the health error hides while the fresh test says the same (VM-1250)', () => {
    const health = { error: 'the registry is unreachable (DNS lookup failed)' };
    expect(cardHealthError(health, true, null)).toBe(health.error);
    expect(cardHealthError(health, true, 'the registry is unreachable (DNS lookup failed)')).toBeNull();
    expect(cardHealthError(health, true, 'ok · version 2')).toBe(health.error);
    expect(cardHealthError(health, false, null)).toBeNull();
    expect(cardHealthError({ error: null }, true, 'x')).toBeNull();
    expect(sentence('the registry is unreachable')).toBe('The registry is unreachable');
    expect(sentence('ntfy is unreachable (connection refused)')).toBe('ntfy is unreachable (connection refused)');
    expect(sentence('')).toBe('');
  });

  it('names: suggested unique, checked like the server', () => {
    expect(suggestName({ id: 'gitea', provider: 'gitea' }, ['Gitea'])).toBe('gitea-home');
    expect(suggestName({ id: 'gitea', provider: 'gitea' }, ['gitea-home'])).toBe('gitea-home-2');
    // A git provider record's own rules (VM-2514): `gitea` is reserved for the environment's.
    expect(gitProviderNameProblem('gitea')).toMatch(/reserved/);
    expect(gitProviderNameProblem('My Gitea')).toMatch(/Lower-case/);
    expect(gitProviderNameProblem('a'.repeat(41))).toMatch(/At most 40/);
    expect(gitProviderNameProblem('gitea-home')).toBeNull();
    expect(suggestName({ id: 'github.com', provider: 'github' }, [])).toBe('github');
    expect(suggestName({ id: 'codeberg', provider: 'forgejo' }, [])).toBe('codeberg');
    expect(nameProblem('', [])).toMatch(/name/);
    expect(nameProblem('a/b', [])).toMatch(/"\/"/);
    expect(nameProblem('Lab', ['lab'])).toMatch(/taken/);
    expect(nameProblem('Lab', ['lab'], 'lab')).toBeNull();
    expect(nameProblem('01JABC00000000000000000001', [])).toMatch(/id/);
    expect(nameProblem('Мой гитея', [])).toBeNull();
  });

  it('deploy targets: what the dialog asks for, and which have no test (VM-2703)', () => {
    const info = (provider: string, adapter: boolean, needs_url: boolean | null) => ({
      provider,
      kinds: ['deploy' as const],
      adapter,
      auth_methods: adapter ? ['token' as const] : [],
      needs_url,
      presets: [],
    });
    const byId = Object.fromEntries(
      providerChoices('deploy', [
        info('docker', true, false),
        info('kubernetes', true, false),
        info('portainer', true, true),
        info('ssh', false, null),
      ]).map((c) => [c.id, c]),
    );
    expect(byId.docker).toMatchObject({ needsUrl: false });
    expect(byId.docker?.extraSecrets?.map((f) => f.key)).toEqual(['ca', 'cert']);
    expect(byId.kubernetes).toMatchObject({ needsUrl: false, optionalUrl: true });
    expect(byId.kubernetes?.extraSecrets?.map((f) => f.key)).toEqual(['ca']);
    expect(byId.portainer).toMatchObject({ needsUrl: true });
    expect(byId.portainer?.untestable).toBeUndefined();
    expect(byId.ssh?.untestable).toBe(true);
    // Its address is a setting: a URL is http(s) without a user (VM-2920).
    expect(byId.ssh).toMatchObject({ needsUrl: false, settings: [{ key: 'ssh_host', required: true }] });
  });

  it('a card says why a test could not tell, without calling it failed (VM-2703)', () => {
    const row: Integration = {
      ...base,
      name: 'port',
      provider: 'portainer',
      kinds: ['deploy'],
      health: { state: 'unknown', error: null, checked_at: now, since: now, failures: 0 },
      last_test: {
        ok: false,
        reachable: false,
        not_tested: true,
        version: null,
        identity: null,
        capabilities: [],
        missing_scopes: [],
        error: 'not tested: the master cannot reach it',
        tested_at: now,
      },
    };
    const out = render('/integrations/deploy', [row]);
    expect(out).toContain('Not tested: the master cannot reach it');
    expect(out).toMatch(/>not tested · /);
    expect(out).not.toMatch(/>failed · /);
  });

  it('urls', () => {
    expect(urlProblem('', true)).toMatch(/needs a URL/);
    expect(urlProblem('', false)).toBeNull();
    expect(urlProblem('ftp://x', true)).toMatch(/http/);
    expect(urlProblem('https://u:p@x.example.com', true)).toMatch(/credentials/);
    expect(urlProblem('https://x.example.com', true)).toBeNull();
  });

  it('the URL field stays once edited, also when emptied (VM-2605)', () => {
    const github = { needsUrl: false };
    expect(showsUrlField(github, 'https://github.example.com', false)).toBe(true);
    expect(showsUrlField(github, '', true)).toBe(true);
    expect(showsUrlField(github, '', false)).toBe(false);
    expect(showsUrlField({ needsUrl: true }, '', false)).toBe(true);
    expect(showsUrlField({ needsUrl: false, optionalUrl: true }, '', false)).toBe(true);
  });

  it('health text, managed elsewhere, used by, global roles, allowed projects', () => {
    expect(healthText({ ...base, enabled: false })).toBe('disabled');
    expect(healthText({ ...base, adapter: false, health: { ...base.health, state: 'unknown' } })).toBe('no test yet');
    expect(healthText({ ...base, health: { ...base.health, state: 'unknown' } })).toBe('not checked');
    expect(managedElsewhere(base)).toBeNull();
    expect(managedElsewhere({ source: 'env', migrated_from: null, provider: 'gitea' })).toMatch(/environment/);
    expect(
      managedElsewhere({ source: 'migrated', migrated_from: { table: 'config', key: 'registry' }, provider: 'oci' }),
    ).toMatch(/retired setting/);
    // The built-in registry's address and namespace change on its card (VM-1695).
    expect(managedElsewhere({ source: 'builtin', migrated_from: null, provider: 'vibemachine' })).toMatch(
      /Container registry card/,
    );
    const roles = (role: string, source: 'project' | 'global'): ProjectIntegrations => ({
      project_id: projects[0]!.id,
      roles: [
        {
          role: role as never,
          kind: 'git',
          multiple: false,
          value: 'gitea-lab',
          source,
          effective: [{ id: base.id, name: 'gitea-lab', provider: 'gitea' }],
          warnings: [],
        },
      ],
    });
    expect(
      usedBy(base.id, [
        { slug: 'shop', roles: roles('repo_host', 'project') },
        { slug: 'docs', roles: roles('issue_sources', 'global') },
        { slug: 'x' },
      ]),
    ).toEqual([
      { slug: 'shop', roles: ['Git'], inherited: false },
      { slug: 'docs', roles: ['Trackers'], inherited: true },
    ]);
    expect(globalRoles('ntfy', { notify: ['webpush', 'ntfy'], repo_host: 'builtin' })).toEqual(['Notifications']);
    expect(globalRoles('x', undefined)).toEqual([]);
    expect(allowedText([], projects)).toBe('all projects');
    expect(allowedText([projects[1]!.id], projects)).toBe('docs');
    expect(allowedText(['a', 'b', 'c', 'd'], projects)).toBe('4 projects');
  });
});

describe('removing an integration in use (VM-2560)', () => {
  const role = (source: 'project' | 'global', effective = true): ProjectIntegrations => ({
    project_id: '01JPROJ0000000000000000001',
    roles: [
      {
        role: 'issue_sources',
        kind: 'tracker',
        multiple: true,
        value: ['gitea-lab'],
        source,
        effective: effective ? [{ id: base.id, name: 'gitea-lab', provider: 'gitea' }] : [],
        warnings: [],
      },
    ],
  });
  const dialog = (blockers: ReturnType<typeof removalBlockers>, entry = base, rolesRead = true) =>
    renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/integrations/trackers">
          <RemoveDialog entry={entry} blockers={blockers} rolesRead={rolesRead} onClose={() => {}} />
        </StaticRouter>
      </QueryClientProvider>,
    );
  const removeOff = (html: string) => /<button[^>]*\sdisabled=""[^>]*>Remove<\/button>/.test(html);

  it('blockers are the global default and own choices, not the projects that inherit; disabled names count', () => {
    const shop = { slug: 'shop', name: 'Shop', roles: role('project', false) };
    const docs = { slug: 'docs', name: 'Docs', roles: role('global') };
    expect(removalBlockers(base, [shop, docs, { slug: 'x', name: 'X' }], { issue_sources: ['gitea-lab'] })).toEqual({
      global: ['issue_sources'],
      projects: [{ slug: 'shop', name: 'Shop', roles: ['issue_sources'] }],
    });
    // The config not read yet: a project that inherits the role tells it.
    expect(removalBlockers(base, [docs], undefined)).toEqual({ global: ['issue_sources'], projects: [] });
    expect(removalBlockers(base, [], { repo_host: 'builtin', issue_sources: ['other'] })).toEqual({
      global: [],
      projects: [],
    });
  });

  it('pipelines that name it are listed and Remove waits for the tick (VM-2562)', () => {
    const used_by = [{ kind: 'pipeline', id: '01JPIPE0000000000000000001', label: 'pipeline deploy (shop)' }];
    const html = dialog({ global: [], projects: [] }, { ...base, used_by });
    expect(html).toContain('pipeline deploy (shop)');
    expect(html).toContain('Remove it anyway');
    expect(html).not.toContain('No project uses it');
    expect(removeOff(html)).toBe(true);
    expect(removeOff(dialog({ global: [], projects: [] }, { ...base, used_by: [] }))).toBe(false);
  });

  it('the dialog says where to change it, with Remove off; a free one can be removed', () => {
    const used = dialog({
      global: ['issue_sources'],
      projects: [{ slug: 'shop', name: 'Shop', roles: ['issue_sources'] }],
    });
    expect(used).toContain('cannot be removed yet');
    expect(used).toContain('switch off “Use as issue source” on its card');
    expect(used).toContain('Project Shop: Issue source');
    expect(used).toContain('href="/projects/shop/settings?section=integrations"');
    expect(used).not.toContain('fall back');
    expect(used).not.toContain('Also delete its secret');
    expect(removeOff(used)).toBe(true);

    const free = dialog({ global: [], projects: [] });
    expect(free).toContain('No project uses it.');
    expect(free).toContain('Also delete its secret');
    expect(removeOff(free)).toBe(false);
    // The projects' roles not read (yet): no claim that nobody uses it (VM-2688).
    expect(dialog({ global: [], projects: [] }, base, false)).not.toContain('No project uses it');
  });

  it('with more than 50 projects the card names a later one too; roles that failed to load are not "unused" (VM-2688)', () => {
    const many = Array.from({ length: 54 }, (_, n) => ({ id: `p${n}`, slug: `many-${n}`, name: `Many ${n}` }));
    const page = (read: number) => {
      const c = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
      c.setQueryData(ME_KEY, { scope: 'owner' });
      const reg = { ...base, provider: 'harbor', kinds: ['registry'], source: 'owner', migrated_from: null };
      c.setQueryData(INTEGRATIONS_KEY, [reg]);
      c.setQueryData(PROJECTS_KEY, many);
      c.setQueryData(['config', 'effective'], { effective: {} });
      many.slice(0, read).forEach((p, n) => {
        c.setQueryData(projectRolesKey(p.id), n === 53 ? role('project') : { project_id: p.id, roles: [] });
      });
      many.slice(read).forEach((p) => {
        const q = c.getQueryCache().build(c, { queryKey: projectRolesKey(p.id) });
        q.setState({ status: 'error', error: new Error('locked') });
      });
      return renderToString(
        <QueryClientProvider client={c}>
          <StaticRouter location="/integrations/registry">
            <Routes>
              <Route path="/integrations/:tab" element={<IntegrationsPage />} />
            </Routes>
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    expect(page(54)).toContain('many-53: Trackers');
    expect(page(54)).not.toContain('could not be read');
    expect(page(53)).toContain('some projects could not be read');
  });
});

const mcpRow: Integration = {
  ...base,
  id: '01JINT00000000000000000009',
  name: 'Linear Team',
  provider: 'linear',
  kinds: ['tracker'],
  source: 'owner',
  migrated_from: null,
  mcp: {
    enabled: true,
    server: {
      transport: 'http',
      url: 'https://mcp.linear.example.com/mcp',
      auth_header: 'Authorization',
      auth_prefix: 'Bearer ',
    },
    modes: ['dev', 'research'],
    tool_allowlist: ['list_issues', 'get_issue'],
    write_tools: false,
  },
};

describe('MCP for agents on the card (VM-1057)', () => {
  it('shows the generated entry, server, modes, tools and that the credential stays on the master', () => {
    const html = render('/integrations/trackers', [mcpRow]);
    expect(html).toContain('aria-label="MCP for agents of Linear Team"');
    expect(html).toContain('integration-linear-team');
    expect(html).toContain('https://mcp.linear.example.com/mcp');
    // A stored research mode shows as dev: research tasks run as dev runs (VM-1903).
    expect(html).toContain('>dev<');
    expect(html).not.toContain('>research<');
    expect(html).toContain('list_issues, get_issue · read-only tools');
    expect(html).toContain('the credential stays on the master');
    expect(html).toMatch(
      /role="switch" aria-checked="true" aria-label="MCP for agents of Linear Team"(?![^>]*disabled="")/,
    );
    expect(html).toContain('aria-label="Configure MCP for agents of Linear Team"');
    expect(html).toContain('id="integration-01JINT00000000000000000009"');
  });

  it('owner-only: others see it read-only; off, the card has one line in its menu (VM-2806)', () => {
    const html = render('/integrations/trackers', [mcpRow], 'controller:shop');
    expect(html).toMatch(/role="switch" aria-checked="true" aria-label="MCP for agents of Linear Team" disabled=""/);
    expect(html).not.toContain('aria-label="Configure MCP for agents');
    expect(html).toContain('Only the owner changes it.');
    const off = render('/integrations/trackers', [{ ...mcpRow, mcp: { enabled: false } }]);
    expect(off).not.toContain('aria-label="MCP for agents of Linear Team"');
    expect(off).toContain('aria-label="More for Linear Team"');
    // Others may not switch it on: no menu for them.
    const other = render('/integrations/trackers', [{ ...mcpRow, mcp: { enabled: false } }], 'controller:shop');
    expect(other).not.toContain('aria-label="More for Linear Team"');
  });

  it('a stdio server shows its command and node (VM-1058)', () => {
    const stdioRow: Integration = {
      ...mcpRow,
      mcp: {
        enabled: true,
        modes: ['dev'],
        server: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@example/linear-mcp@1.0.0'],
          env: {},
          credential_env: 'LINEAR_TOKEN',
          memory_mb: 384,
          node: 'pi',
        },
      },
    };
    const html = render('/integrations/trackers', [stdioRow]);
    expect(html).toContain('npx -y @example/linear-mcp@1.0.0');
    expect(html).toContain('stdio sidecar on pi · 384 MB');
    expect(html).toContain('only in the sidecar&#x27;s LINEAR_TOKEN');
    expect(html).not.toContain('No MCP server set yet');
  });

  it('a server inside run containers says a token enters runs (VM-1205)', () => {
    const inRun: Integration = {
      ...mcpRow,
      mcp: {
        enabled: true,
        modes: ['dev'],
        server: {
          transport: 'container',
          command: 'linear-mcp',
          args: [],
          env: {},
          token_env: 'LINEAR_TOKEN',
          ttl_minutes: 60,
        },
        token_in_runs: { confirmed_by: 'owner', confirmed_at: '2026-12-07T22:00:00Z' },
      },
    };
    const html = render('/integrations/trackers', [inRun]);
    expect(html).toContain('inside run containers · per-run token in LINEAR_TOKEN, 60 min, revoked at run end');
    expect(html).toContain('A token enters runs');
    expect(mcpView(inRun)).toMatchObject({ transport: 'container', tokenConfirmed: true, node: null });
    expect(ttlProblem('5')).toMatch(/10–1440/);
    expect(ttlProblem('60')).toBeNull();
  });

  it('model: stdio view, command line, env lines and field checks (VM-1058)', () => {
    const v = mcpView({
      mcp: { enabled: true, server: { transport: 'stdio', command: 'srv', args: ['a b', 'c'], memory_mb: 128 } },
    });
    expect(v).toMatchObject({
      transport: 'stdio',
      url: null,
      command: 'srv',
      credentialEnv: 'MCP_TOKEN',
      memoryMb: 128,
    });
    expect(stdioCommandLine(v)).toBe('srv "a b" c');
    expect(
      mcpView({ mcp: { enabled: true, server: { transport: 'http', url: 'https://x.example.com' } } }).transport,
    ).toBe('http');
    expect(parseEnvLines('A=1\n\n B = two=2 \n')).toEqual({ env: { A: '1', B: ' two=2' }, problem: null });
    expect(parseEnvLines('nope').problem).toMatch(/NAME=value/);
    const ok = { command: 'npx', args: [], credentialEnv: 'MCP_TOKEN', memoryMb: '256' };
    expect(stdioProblem(ok)).toBeNull();
    expect(stdioProblem({ ...ok, command: ' ' })).toMatch(/required/);
    expect(stdioProblem({ ...ok, credentialEnv: '1X' })).toMatch(/env name/);
    expect(stdioProblem({ ...ok, memoryMb: '32' })).toMatch(/64/);
  });

  it('model: view with defaults, entry name, generated source, tool list and checks', () => {
    expect(mcpView({ mcp: { enabled: false } })).toEqual({
      enabled: false,
      transport: null,
      url: null,
      command: null,
      args: [],
      env: {},
      credentialEnv: 'MCP_TOKEN',
      memoryMb: 256,
      node: null,
      tokenEnv: 'MCP_TOKEN',
      ttlMinutes: 120,
      tokenConfirmed: false,
      authHeader: 'Authorization',
      authPrefix: 'Bearer ',
      modes: ['dev', 'test', 'controller', 'chat'],
      toolAllowlist: [],
      writeTools: false,
      trustedAnswers: false,
      catalog: null,
    });
    expect(mcpView({ mcp: { enabled: true, trusted_answers: true } }).trustedAnswers).toBe(true);
    expect(mcpView({ mcp: { enabled: true, catalog: 'gitea' } }).catalog).toBe('gitea');
    expect(mcpView(mcpRow).modes).toEqual(['dev']);
    expect(mcpView({ mcp: { enabled: true, modes: ['design', 'chat'] } }).modes).toEqual(['dev', 'chat']);
    expect(integrationMcpName('Linear Team')).toBe('integration-linear-team');
    expect(integrationMcpName('Мой')).toBe('integration--');
    expect(generatedFrom('integration:Linear Team')).toBe('Linear Team');
    expect(generatedFrom(undefined)).toBeNull();
    expect(generatedFrom('integration:')).toBeNull();
    expect(parseToolList('a, b\n b  c\n')).toEqual(['a', 'b', 'c']);
    expect(toolListProblem(Array.from({ length: 201 }, (_, n) => `t${n}`))).toMatch(/200/);
    expect(toolListProblem(['x'.repeat(101)])).toMatch(/long/);
    expect(toolListProblem(['ok'])).toBeNull();
    expect(mcpUrlProblem('')).toMatch(/required/);
    expect(mcpUrlProblem('ftp://x')).toMatch(/http/);
    expect(mcpUrlProblem('https://u:p@x.example.com/mcp')).toMatch(/credentials/);
    expect(mcpUrlProblem('https://mcp.example.com/mcp')).toBeNull();
    expect(headerProblem('X-Api-Key')).toBeNull();
    expect(headerProblem('X Api')).toMatch(/Letters/);
    expect(tabFor(mcpRow)?.path).toBe('trackers');
    // gitea-lab is mirrored: hidden on Git (a panel tab), shown on Trackers.
    expect(tabFor(base)?.path).toBe('trackers');
  });
});

describe('webhooks or polling and the API budget (VM-859)', () => {
  const events = {
    mode: 'auto' as const,
    active: 'poll' as const,
    interval_s: 300,
    last_poll_at: now,
    next_poll_at: now,
    last_webhook_at: null,
    last_error: null,
    failures: 0,
    rate_limit: {
      limit: 5000,
      remaining: 400,
      reset_at: '2026-12-07T14:05:00Z',
      observed_at: now,
      low: true,
    },
  };

  it('a card shows how changes arrive and the budget; a mirrored git row has no card', () => {
    const cloud: Integration = {
      ...base,
      id: '01JINT00000000000000000009',
      name: 'github-cloud',
      provider: 'github',
      kinds: ['git', 'tracker'],
      url: 'https://github.com',
      source: 'owner',
      migrated_from: null,
      events,
    };
    const mirrored: Integration = { ...base, events: { ...events, active: 'webhook', rate_limit: null } };
    const html = render('/integrations/git', [cloud, mirrored]);
    expect(html).toContain('aria-label="Test github-cloud"');
    expect(html).toContain('polling every 5 min');
    expect(html).toContain('400 of 5,000 requests left · resets ');
    expect(html).toContain('polling waits for the reset');
    // Its events are in the details of its Git providers row (VM-2789).
    expect(html).not.toContain('webhooks (they arrive, no polling)');
  });

  it('texts, the Poll every check and the settings sent', () => {
    expect(intervalText(45)).toBe('45 s');
    expect(intervalText(300)).toBe('5 min');
    expect(intervalText(5400)).toBe('1 h 30 min');
    expect(eventsText({ ...events, mode: 'poll', failures: 2 })).toBe(
      'polling every 5 min (always) · backing off after 2 failed',
    );
    expect(eventsText({ ...events, mode: 'webhook', active: 'webhook' })).toBe('webhooks only');
    expect(eventsText({ ...events, active: 'off' })).toBe('polling off (interval 0)');
    expect(branchListsText({})).toBeNull();
    expect(branchListsText({ branch_lists_cut: ['a/1', 'a/2', 'b/3', 'b/4'] })).toMatch(
      /^too many branches in a\/1, a\/2, b\/3 and 1 more: /,
    );
    const hhmm = (iso: string) => iso.slice(11, 16);
    expect(budgetText(events.rate_limit, hhmm)).toBe('400 of 5,000 requests left · resets 14:05');
    expect(budgetText({ ...events.rate_limit, remaining: null, limit: null, reset_at: null }, hhmm)).toBe(
      'near the limit',
    );
    expect(budgetText(null, hhmm)).toBeNull();
    expect(budgetTone(events.rate_limit)).toBe('yellow');
    expect(budgetTone({ ...events.rate_limit, remaining: 0 })).toBe('red');
    expect(budgetTone({ ...events.rate_limit, low: false })).toBe('tx2');
    expect(pollSecondsProblem('')).toBeNull();
    expect(pollSecondsProblem('60')).toBeNull();
    expect(pollSecondsProblem('10')).toMatch(/from 30/);
    expect(pollSecondsProblem('1.5')).toMatch(/whole number/);
    // Other settings stay; auto and a blank interval are the defaults (absent keys); unchanged = nothing sent.
    expect(pollSettings({ owner: 'acme' }, 'poll', 120)).toEqual({ owner: 'acme', events: 'poll', poll_seconds: 120 });
    expect(pollSettings({ owner: 'acme', events: 'poll', poll_seconds: 120 }, 'auto', null)).toEqual({ owner: 'acme' });
    expect(pollSettings({ owner: 'acme', events: 'webhook' }, 'webhook', 90)).toBeNull();
    expect(pollSettings({ owner: 'acme' }, 'auto', null)).toBeNull();
  });
});

describe('provider settings fields in the add/edit dialog (VM-1176)', () => {
  const harbor = {
    provider: 'harbor',
    kinds: ['registry' as const],
    adapter: true,
    auth_methods: ['basic' as const, 'token' as const],
    needs_url: true,
    presets: [],
    settings_fields: [
      { key: 'project', label: 'Project', help: 'Harbor project', placeholder: null, required: true },
      { key: 'namespace', label: 'Namespace', help: null, placeholder: null, required: false },
    ],
  };

  it("choices carry the master's fields, else the shared table (gitea owner, harbor project, oci namespace)", () => {
    expect(providerChoices('registry', [harbor])[0]!.settings.map((f) => f.key)).toEqual(['project', 'namespace']);
    const registry = providerChoices('registry');
    expect(registry.find((c) => c.provider === 'harbor')?.settings).toEqual([
      expect.objectContaining({ key: 'project', label: 'Project', required: true }),
      expect.objectContaining({ key: 'pull_robot', required: false }),
    ]);
    // The secret of that robot (VM-2883).
    expect(registry.find((c) => c.provider === 'harbor')?.extraSecrets).toEqual([
      expect.objectContaining({ key: 'pull_secret', label: 'Registry pull token' }),
    ]);
    expect(registry.find((c) => c.provider === 'oci')?.settings.map((f) => f.key)).toEqual(['namespace']);
    const git = providerChoices('git');
    expect(git.find((c) => c.id === 'codeberg')?.settings.map((f) => f.label)).toEqual(['Owner']);
    expect(git.find((c) => c.provider === 'bitbucket')?.settings[0]).toMatchObject({
      label: 'Workspace',
      required: true,
    });
    const notify = providerChoices('notify');
    expect(notify.find((c) => c.provider === 'ntfy')?.settings).toEqual([
      expect.objectContaining({ key: 'topic', label: 'Topic', required: true }), // VM-2630
    ]);
    expect(notify.find((c) => c.provider === 'webhook')?.settings).toEqual([]);
    // A preset's own settings prefill the fields.
    const withPreset = providerChoices('registry', [
      {
        ...harbor,
        presets: [{ id: 'h', label: 'Our Harbor', url: 'https://h.example.com', settings: { project: 'apps' } }],
      },
    ]);
    expect(withPreset[0]).toMatchObject({ id: 'h', presetSettings: { project: 'apps' } });
  });

  it('values, checks and the settings sent', () => {
    const fields = settingFieldsOf(harbor);
    expect(settingValues(fields, { project: 'apps', namespace: 7, events: 'poll' })).toEqual({
      project: 'apps',
      namespace: '',
    });
    expect(settingProblem(fields[0]!, '  ')).toBe('Project is required.');
    expect(settingProblem(fields[0]!, 'apps')).toBeNull();
    expect(settingProblem(fields[1]!, '')).toBeNull();
    expect(settingProblem(fields[1]!, 'x'.repeat(256))).toMatch(/at most 255/);
    // Filled fields trimmed, empty ones removed, other keys (events, poll_seconds) kept.
    expect(
      withSettingFields({ namespace: 'old', events: 'poll', poll_seconds: 60 }, fields, {
        project: ' apps ',
        namespace: '',
      }),
    ).toEqual({ project: 'apps', events: 'poll', poll_seconds: 60 });
    expect(sameSettings({ a: 1, b: 'x' }, { b: 'x', a: 1 })).toBe(true);
    expect(sameSettings({ a: 1 }, { a: 2 })).toBe(false);
  });
});

describe('notify channel settings in the dialog (VM-1692)', () => {
  it('Telegram, Discord, Slack and email offer what the Notifications cards edit', () => {
    const keys = (provider: string) => settingFieldsOf({ provider }).map((f) => f.key);
    expect(keys('telegram')).toEqual(['chat_id', 'controller_chat']);
    expect(keys('discord')).toEqual(['channel_id']);
    expect(keys('smtp')).toEqual(['from', 'to', 'security', 'allow_self_signed']);
    expect(extraSecretFieldsOf({ provider: 'slack' }).map((f) => f.key)).toEqual(['app_token']);
  });

  it('an on/off field reads and writes a boolean; a recipient list shows as text', () => {
    const fields = settingFieldsOf({ provider: 'smtp' });
    const values = settingValues(fields, { from: 'vm@example.com', to: ['a@example.com', 'b@example.com'] });
    expect(values).toEqual({
      from: 'vm@example.com',
      to: 'a@example.com, b@example.com',
      security: '',
      allow_self_signed: '',
    });
    expect(settingValues(fields, { allow_self_signed: true }).allow_self_signed).toBe('true');
    expect(withSettingFields({ allow_self_signed: true }, fields, { ...values, allow_self_signed: '' })).toEqual({
      from: 'vm@example.com',
      to: 'a@example.com, b@example.com',
    });
    expect(withSettingFields({}, fields, { ...values, allow_self_signed: 'true' })).toMatchObject({
      allow_self_signed: true,
    });
    expect(
      settingProblem(
        fields.find((f) => f.key === 'allow_self_signed')!,
        '',
      ),
    ).toBeNull();
  });
});

describe('enum settings and refused saves in the dialog (VM-1340)', () => {
  const security = {
    key: 'security',
    label: 'Security',
    help: null,
    placeholder: null,
    required: false,
    options: ['tls', 'starttls'],
  };

  it("keeps the master's options and checks a value against them", () => {
    const fields = settingFieldsOf({ provider: 'smtp', settings_fields: [security] });
    expect(fields[0]!.options).toEqual(['tls', 'starttls']);
    expect(settingProblem(security, '')).toBeNull();
    expect(settingProblem(security, 'starttls')).toBeNull();
    expect(settingProblem(security, 'bogus')).toBe('Security is one of tls, starttls.');
  });

  it("puts the API's settings problems under their fields, the rest in one message", () => {
    const refused = Object.assign(new Error('x'), {
      details: {
        problems: [
          'settings.security: Invalid option: expected one of "tls"|"starttls"',
          'settings.from: starttls needs a sender address: set from',
          'settings.to.0: expected an e-mail address',
        ],
      },
    });
    expect(settingErrorsOf(refused, ['security', 'from', 'port'])).toEqual({
      fields: {
        security: 'Invalid option: expected one of "tls"|"starttls".',
        from: 'starttls needs a sender address: set from.',
      },
      rest: 'settings.to.0: expected an e-mail address',
    });
    // From the message when there are no details; a secret-looking value has no colon after its key.
    expect(settingErrorsOf(new Error('settings.token looks like a secret: store it in the vault'), ['token'])).toEqual({
      fields: { token: 'looks like a secret: store it in the vault.' },
      rest: null,
    });
    // Nothing for the dialog's fields: the whole message stays.
    expect(settingErrorsOf(new Error('name taken'), ['security'])).toEqual({ fields: {}, rest: 'name taken' });
  });
});

describe('GitHub App for per-run MCP tokens in the dialogs (VM-1210)', () => {
  it('github choices ask for the App id, installation id and private key; others for no extra secret', () => {
    const gh = providerChoices('git').find((c) => c.id === 'github.com')!;
    expect(gh.settings.map((f) => f.key)).toEqual(['owner', 'app_id', 'app_installation_id']);
    expect(gh.extraSecrets).toEqual([expect.objectContaining({ key: 'app_private_key', multiline: true })]);
    // A Gitea's further secrets are its registry's (VM-1695); a Gitea that is a registry keeps a card for them.
    const giteaChoice = providerChoices('git').find((c) => c.provider === 'gitea');
    expect((giteaChoice?.extraSecrets ?? []).map((f) => f.key)).toEqual(['registry', 'pull_secret']);
    expect(needsIntegrationCard(base)).toBe(false);
    expect(needsIntegrationCard({ ...base, kinds: ['git', 'registry'] })).toBe(true);
    // The same for a GitLab and the pull token of its registry (VM-2965).
    const gitlabChoice = providerChoices('git').find((c) => c.provider === 'gitlab');
    expect((gitlabChoice?.extraSecrets ?? []).map((f) => f.key)).toEqual(['pull_secret']);
    expect(needsIntegrationCard({ ...base, provider: 'gitlab' })).toBe(false);
    expect(needsIntegrationCard({ ...base, provider: 'gitlab', kinds: ['git', 'registry'] })).toBe(true);
    // The master's list wins.
    expect(
      extraSecretFieldsOf({
        provider: 'github',
        extra_secret_fields: [{ key: 'k', label: 'K', help: null, multiline: false }],
      }).map((f) => f.key),
    ).toEqual(['k']);
  });

  it('auth.extra sent: nothing when untouched, kept entries by name, new values, removals', () => {
    expect(extraSecretsPatch({ pull_secret: 'PULL' }, { app_private_key: null }, new Set())).toBeUndefined();
    expect(extraSecretsPatch({}, {}, new Set(['app_private_key']))).toBeUndefined();
    expect(extraSecretsPatch({ pull_secret: 'PULL' }, { app_private_key: { value: 'pem' } }, new Set())).toEqual({
      pull_secret: 'PULL',
      app_private_key: { value: 'pem' },
    });
    expect(
      extraSecretsPatch({ pull_secret: 'PULL', app_private_key: 'GH_KEY' }, {}, new Set(['app_private_key'])),
    ).toEqual({ pull_secret: 'PULL' });
    expect(extraSecretsPatch({ app_private_key: 'OLD' }, { app_private_key: 'OTHER' }, new Set())).toEqual({
      app_private_key: 'OTHER',
    });
  });

  it('the container form says why it cannot be saved, as the API would', () => {
    expect(runTokensProblem({ provider: 'gitea', run_tokens: { problem: null } })).toBeNull();
    expect(runTokensProblem({ provider: 'gitea' } as Integration)).toBeNull(); // older master: the API checks
    expect(runTokensProblem({ provider: 'ntfy', run_tokens: null })).toMatch(/cannot mint per-run tokens/);
    expect(
      runTokensProblem({
        provider: 'github',
        run_tokens: {
          problem: 'per-run tokens on GitHub need a GitHub App on the integration: missing setting app_id',
        },
      }),
    ).toBe(
      'Per-run tokens on GitHub need a GitHub App on the integration: missing setting app_id. Add the GitHub App id and its private key with Edit on this integration.',
    );
  });
});

describe('mirrored GitHub git providers keep a card on the Git tab (VM-1210)', () => {
  const gh: Integration = {
    ...base,
    id: '01JINT00000000000000000009',
    name: 'github',
    provider: 'github',
    kinds: ['git', 'registry', 'tracker'],
    url: 'https://api.github.com',
    settings: { app_id: '123456' },
    auth: { method: 'token', secret: 'GITHUB_TOKEN', username: null, extra: { app_private_key: 'GH_APP_KEY' } },
    migrated_from: { table: 'git_providers', key: 'github' },
    run_tokens: { problem: 'per-run tokens on GitHub need a GitHub App on the integration: missing setting owner' },
  };

  it('the git provider record cannot hold the App or the MCP setup, so the row is a card too', () => {
    expect(needsIntegrationCard(gh)).toBe(true);
    expect(needsIntegrationCard(base)).toBe(false); // gitea: the provider form edits all of it
    expect(needsIntegrationCard({ ...gh, migrated_from: null })).toBe(false); // a card anyway
    expect(cardsFor({ path: 'git', kind: 'git' }, [...list, gh]).map((i) => i.name)).toEqual(['github']);
    expect(tabFor(gh)?.path).toBe('git');
  });

  it('the Git tab shows its card with Edit, MCP for agents and where else it is listed', () => {
    const git = render('/integrations/git', [...list, gh]);
    expect(git).toContain('aria-label="Edit github"');
    expect(git).toContain('aria-label="MCP for agents of github"');
    expect(git).toContain('Also listed under Git providers');
    expect(git).toContain('the GitHub App and MCP for agents');
    expect(git).toContain('>Git integrations</h2>');
    // gitea-lab stays with the panel only.
    expect(git).not.toContain('aria-label="Edit gitea-lab"');
  });
});

describe('GitHub App sign-in (VM-1159)', () => {
  it('GitHub offers token and GitHub App; the master list wins', () => {
    expect(providerChoices('git').find((c) => c.id === 'github')?.auth).toEqual(['token', 'app']);
    const infos = [
      {
        provider: 'github',
        kinds: ['git' as const],
        adapter: true,
        auth_methods: ['token' as const, 'app' as const],
        needs_url: false,
        presets: [],
      },
    ];
    expect(providerChoices('git', infos).find((c) => c.id === 'github')?.auth).toEqual(['token', 'app']);
  });
});

describe('secret kind on a sign-in switch (VM-1304)', () => {
  it('token ↔ App needs a new secret; other switches and new rows keep the rule they had', () => {
    expect(secretKindChanges('token', 'app')).toBe(true);
    expect(secretKindChanges('app', 'token')).toBe(true);
    expect(secretKindChanges('app', 'app')).toBe(false);
    expect(secretKindChanges('token', 'basic')).toBe(false);
    expect(secretKindChanges(undefined, 'app')).toBe(false);
  });
});

describe('GitHub App sign-in hints (VM-1232)', () => {
  it('App id and owner read as required with App wording; token mode keeps its hints', () => {
    const gh = settingFieldsOf({ provider: 'github' });
    const app = fieldsForMethod(gh, 'app');
    const byKey = (fs: typeof gh, k: string) => fs.find((f) => f.key === k)!;
    expect(byKey(app, 'app_id')).toMatchObject({ required: true });
    expect(byKey(app, 'app_id').help).toContain('private key is above');
    expect(byKey(app, 'app_id').help).not.toContain('Only for MCP');
    expect(byKey(app, 'owner')).toMatchObject({ required: true });
    expect(byKey(app, 'owner').help).not.toContain("the token's own user");
    expect(byKey(app, 'app_installation_id')).toEqual(byKey(gh, 'app_installation_id'));
    expect(fieldsForMethod(gh, 'token')).toEqual(gh);
    expect(byKey(gh, 'owner').required).toBe(false);
  });
});

describe('external secret refs in the dialog and on cards (VM-1194)', () => {
  it('offered for a credential that is neither a secrets backend nor legacy-backed', () => {
    expect(externalRefAllowed('harbor', null)).toBe(true);
    expect(externalRefAllowed('discord', list[4]!)).toBe(true);
    // A secrets integration's own credential stays a local vault secret (no chains).
    expect(externalRefAllowed('vault', null)).toBe(false);
    // Accounts and git providers keep their credential in a legacy record.
    for (const p of ['gitea', 'github', 'gitlab', 'claude', 'codex']) expect(externalRefAllowed(p, null)).toBe(false);
    expect(externalRefAllowed('gitea', base)).toBe(false);
    expect(externalRefAllowed('ntfy', list[2]!)).toBe(false);
    // A plugin provider the page does not know: the master decides.
    expect(externalRefAllowed('custom', null)).toBe(true);
  });

  it('the sources are the enabled secrets integrations except the edited one', () => {
    const vault = (id: string, name: string, enabled = true) =>
      ({ id, name, kinds: ['secrets'], enabled }) as Pick<Integration, 'id' | 'name' | 'kinds' | 'enabled'>;
    const rows = [vault('a', 'vault-prod'), vault('b', 'vault-dev'), vault('c', 'vault-old', false), ...list];
    expect(secretSources(rows)).toEqual(['vault-dev', 'vault-prod']);
    expect(secretSources(rows, 'b')).toEqual(['vault-prod']);
  });

  it('cards show an external ref readably and keep vault names as they are', () => {
    expect(credentialText('vault-main:kv/vibem/github#token')).toEqual({
      text: 'kv/vibem/github#token from vault-main',
      external: true,
    });
    expect(credentialText('INTEGRATION_HARBOR_TOKEN')).toEqual({ text: 'INTEGRATION_HARBOR_TOKEN', external: false });
    const withRef: Integration = {
      ...list[4]!,
      auth: { method: 'token', secret: 'vault-main:kv/vibem/discord#webhook', username: null, extra: {} },
    };
    const html = render('/integrations/notifications', [withRef]);
    expect(html).toContain('>Credential<');
    expect(html).toContain('kv/vibem/discord#webhook from vault-main');
    // A vault name is not repeated on the card.
    expect(render('/integrations/notifications', [list[4]!])).not.toContain('>Credential<');
  });
});

describe('webhook line on the card (VM-2195)', () => {
  const agoOf = (iso: string) => `ago(${iso.slice(11, 16)})`;
  const none = { last_webhook_at: null, webhook_installed_at: null, no_delivery_since_install: false };
  it('last delivery, waiting, nothing since install, refused signatures', () => {
    expect(webhookText(none, agoOf)).toBeNull();
    expect(webhookText({ ...none, last_webhook_at: '2026-12-21T10:05:00Z' }, agoOf)).toEqual({
      tone: 'tx2',
      text: 'last delivery ago(10:05)',
    });
    expect(webhookText({ ...none, webhook_installed_at: '2026-12-21T10:00:00Z' }, agoOf)).toEqual({
      tone: 'tx3',
      text: 'installed ago(10:00), waiting for the first delivery',
    });
    const silent = {
      ...none,
      webhook_installed_at: '2026-12-21T10:00:00Z',
      no_delivery_since_install: true,
      webhooks_rejected: 3,
      last_rejected_at: '2026-12-21T10:20:00Z',
    };
    expect(webhookText(silent, agoOf)).toEqual({
      tone: 'red',
      text: 'no delivery since install (ago(10:00)) · 3 refused for a bad signature (last ago(10:20)): install the webhooks again',
    });
    expect(webhookText({ ...none, last_webhook_at: '2026-12-21T10:05:00Z', webhooks_rejected: 1 }, agoOf)?.tone).toBe(
      'yellow',
    );
  });
});

describe('integration tabs in simple mode (VM-2205)', () => {
  const page = (path: string) =>
    renderBothModes(
      <Routes>
        <Route path="/integrations/:tab" element={<IntegrationsPage />} />
      </Routes>,
      {
        location: path,
        seed: (c) => {
          c.setQueryData(ME_KEY, { scope: 'owner' });
          c.setQueryData(INTEGRATIONS_KEY, list);
          c.setQueryData(PROJECTS_KEY, projects);
          c.setQueryData(['config', 'effective'], { effective: {} });
        },
      },
    );
  const tabs = (html: string) => {
    const nav = html.slice(html.indexOf('aria-label="Integration kinds"'), html.indexOf('</nav>'));
    return [...nav.matchAll(/href="\/integrations\/([a-z]+)"/g)].map((m) => m[1]);
  };

  it('Registry, Trackers, Deploy and MCP leave the strip; expert keeps every tab', () => {
    const { simple, expert } = page('/integrations/git');
    expect(tabs(simple)).toEqual(['git', 'notifications', 'ai', 'secrets']);
    expect(tabs(expert)).toEqual(INTEGRATION_TABS.map((t) => t.path));
    expect([...EXPERT_TABS].sort()).toEqual(['deploy', 'mcp', 'registry', 'trackers']);
  });

  it('a hidden tab still opens by its URL, and shows in the strip while open', () => {
    const { simple } = page('/integrations/registry');
    expect(simple).toContain('Container registries that builds push images to.');
    expect(tabs(simple)).toEqual(['git', 'registry', 'notifications', 'ai', 'secrets']);
  });
});
