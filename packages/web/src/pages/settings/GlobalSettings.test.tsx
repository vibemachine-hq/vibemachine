// Global settings (task 326): config sections with provenance, secrets (names only), API tokens, danger zone.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiToken, ConfigDocument, Project, Secret } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { MCP_KEY, mcpChecksKey } from '../mcp/model.js';
import { GIT_PROVIDER_KEY, GIT_PROVIDERS_KEY, KNOWN_HOSTS_KEY, mirrorOf } from './GitSettings.js';
import { GlobalSettings, MOVED_TO_INTEGRATIONS, SECRETS_KEY, SETTINGS_NAV, TOKENS_KEY } from './GlobalSettings.js';
import { INTEGRATIONS_KEY, IntegrationsPage } from '../integrations/IntegrationsPage.js';
import { guideText, PREVIEW_SETTINGS_KEY, previewMode } from './PreviewDnsSettings.js';
import { nodeToolsKey, sizeLabel, TOOL_CATALOG_KEY } from '../tools/model.js';
import { AUTH_SESSIONS_KEY, deviceOf, passwordStrength } from './SecuritySettings.js';
import { buildTime, updateState, uptime, VERSION_KEY } from './AboutSettings.js';
import { GLOBAL_CONFIG_KEY } from './globalConfig.js';
import { ACCOUNTS_KEYS } from '../accountModel.js';
import { NODES_KEYS } from '../nodeModel.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const doc = {
  layer: 'global',
  project_id: null,
  data: { schedule: { timezone: 'Europe/Lisbon' } },
  version: 4,
  updated_at: now,
  effective: { permissions_presets: { allow_approvals: '2099-01-01T00:00:00Z' } },
  explain: [
    {
      path: 'schedule.timezone',
      value: 'Europe/Lisbon',
      source: 'global',
      overridden: [{ source: 'default', value: null }],
    },
    { path: 'schedule.quiet_hours', value: '23:00-08:00', source: 'default', overridden: [] },
    { path: 'notifications.digest', value: '08:30', source: 'default', overridden: [] },
    { path: 'models.dev.claude.model', value: 'claude-opus-5-5', source: 'default', overridden: [] },
    // Research and design are task types of dev runs (VM-1840/VM-1841): their rules under task_types.
    {
      path: 'task_types.research.write_paths',
      value: ['docs/proposals/**', 'docs/research/**'],
      source: 'default',
      overridden: [],
    },
    { path: 'task_types.design.approval', value: 'controller', source: 'global', overridden: [] },
    { path: 'cycle.size', value: 10, source: 'default', overridden: [] },
    { path: 'cycle.max_hours', value: 4, source: 'default', overridden: [] },
    { path: 'require_test_verification', value: true, source: 'default', overridden: [] },
    { path: 'stall.cooldown_minutes', value: 60, source: 'default', overridden: [] },
    { path: 'prompt_builder.dev.max_tasks', value: 3, source: 'default', overridden: [] },
    // A stored name no account answers to (task VM-120).
    // Records are explained per entry (VM-1866).
    { path: 'tools.policy.claude', value: 'auto', source: 'default', overridden: [] },
    { path: 'tools.pins.claude', value: '2.1.325', source: 'global', overridden: [] },
    // Settings below one parent key (VM-2518).
    ...['task', 'project', 'milestone', 'config'].map((entity) => ({
      path: `history.retention_days.${entity}`,
      value: entity === 'task' ? 90 : null,
      source: 'default' as const,
      overridden: [],
    })),
    // A per-mode group, shown folded as `network.default.*` (VM-1682/VM-1923).
    ...['dev', 'test', 'merge'].flatMap((m) => [
      { path: `network.${m}.policy`, value: 'allowlist', source: 'default', overridden: [] },
      { path: `network.${m}.allow`, value: ['registry.npmjs.org'], source: 'default', overridden: [] },
    ]),
  ],
} as unknown as ConfigDocument;
const secrets = [
  { name: 'CLAUDE_SETUP_TOKEN', version: 1, project_ids: [], created_at: now, updated_at: now },
  { name: 'SHOP_STRIPE_KEY', version: 1, project_ids: [P], created_at: now, updated_at: now },
  { name: `VIBEM_DEPLOY_KEY_${P}`, version: 1, project_ids: [], created_at: now, updated_at: now },
  { name: 'VIBEM_DEPLOY_KEY_GONE', version: 1, project_ids: [], created_at: now, updated_at: now },
  { name: `VIBEM_WEBHOOK_${P}`, version: 1, project_ids: [], created_at: now, updated_at: now },
  { name: 'VIBEM_WEBHOOK_GONE', version: 1, project_ids: [], created_at: now, updated_at: now },
  { name: 'VIBEM_VAPID_KEYS', version: 1, project_ids: [], created_at: now, updated_at: now },
] as unknown as Secret[];
const tokens = [
  { id: 'T1', version: 1, name: 'laptop CLI', scope: 'owner', expires_at: null, created_at: now, last_used_at: now },
  {
    id: 'T2',
    version: 1,
    name: 'shop ctl',
    scope: `controller:${P}`,
    expires_at: null,
    created_at: now,
    last_used_at: null,
  },
  {
    id: 'T3',
    version: 1,
    name: 'run-token',
    scope: 'run:01JRUN',
    expires_at: null,
    created_at: now,
    last_used_at: null,
  },
] as unknown as ApiToken[];

function render(
  path: string,
  gitProvider?: Record<string, unknown>,
  integrations: unknown[] = [],
  configError?: Error,
) {
  const c = new QueryClient();
  c.setQueryData(GLOBAL_CONFIG_KEY, doc);
  if (configError) failQuery(c, GLOBAL_CONFIG_KEY, configError);
  c.setQueryData(SECRETS_KEY, secrets);
  c.setQueryData(TOKENS_KEY, tokens);
  c.setQueryData(PROJECTS_KEY, [{ id: P, slug: 'shop', name: 'Shop' } as Project]);
  c.setQueryData(['config', 'danger'], { active: [], warning: 'Dangerous: careful.' });
  c.setQueryData(VERSION_KEY, {
    version: '0.4.0',
    protocol: 16,
    api: 'v1',
    commit: '0123456789abcdef0123456789abcdef01234567',
    dirty: true,
    built_at: '2026-11-27T09:12:00.000Z',
    image: 'vibemachine:deploy-0123456789ab',
    uptime_s: 3 * 86_400 + 4 * 3600,
  });
  c.setQueryData(NODES_KEYS.list, [
    {
      id: 'N1',
      name: 'pi5-master',
      arch: 'arm64',
      status: 'ready',
      vibem_version: '0.4.0',
      last_heartbeat: { at: now },
    },
    { id: 'N2', name: 'x86-box', arch: 'amd64', status: 'ready', vibem_version: '0.3.9', last_heartbeat: null },
  ]);
  c.setQueryData(AUTH_SESSIONS_KEY, [
    {
      id: 'S1',
      created_at: now,
      last_seen_at: now,
      expires_at: now,
      ip: '10.0.0.5',
      current: true,
      user_agent: 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/140.0',
    },
    {
      id: 'S2',
      created_at: now,
      last_seen_at: now,
      expires_at: now,
      ip: '10.0.0.9',
      current: false,
      user_agent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/146.0 Mobile Safari/537.36',
    },
  ]);
  c.setQueryData(MCP_KEY, [
    {
      name: 'context7',
      version: 1,
      transport: 'stdio',
      builtin: true,
      scope: 'global',
      project_id: null,
      enabled: true,
      install: { kind: 'npx', package: '@upstash/context7-mcp', version: '4.8.0' },
      default_modes: ['dev'],
      description: 'Library docs',
      tool_allowlist: [],
    },
    {
      name: 'linear',
      version: 2,
      transport: 'http',
      builtin: false,
      scope: 'global',
      project_id: null,
      enabled: false,
      install: null,
      default_modes: [],
      description: '',
      tool_allowlist: [],
    },
  ] as never);
  c.setQueryData(mcpChecksKey('context7'), {
    name: 'context7',
    checks: [
      {
        name: 'context7',
        node_id: 'N1',
        node_name: 'pi',
        ok: true,
        tools: ['resolve', 'docs'],
        schema_tokens: 4200,
        ms: 30,
        error: null,
        skipped_env: [],
        checked_at: new Date().toISOString(),
      },
    ],
  });
  c.setQueryData(mcpChecksKey('linear'), { name: 'linear', checks: [] });
  c.setQueryData(ACCOUNTS_KEYS.list, [
    { id: 'A2', name: 'codex-main', provider: 'codex', kind: 'subscription', priority: 0, state: 'available' },
    { id: 'A1', name: 'claude-main', provider: 'claude', kind: 'subscription', priority: 0, state: 'limited' },
  ]);
  c.setQueryData(TOOL_CATALOG_KEY, {
    tools: [
      {
        name: 'claude',
        category: 'agent',
        description: 'Claude Code CLI',
        source: 'tool',
        package: '@anthropic-ai/claude-code',
        size_mb: 220,
        licence: 'proprietary',
        recommended: true,
        smoke: null,
        login: true,
        unavailable: [],
        custom: false,
        preinstall: true,
        cache_env: [],
      },
      {
        name: 'hyperfine',
        category: 'performance',
        description: 'Benchmarking tool',
        source: 'nix',
        package: 'hyperfine',
        size_mb: 12,
        licence: 'MIT',
        recommended: false,
        smoke: null,
        login: false,
        unavailable: [],
        custom: true,
        preinstall: false,
        cache_env: [],
      },
      {
        name: 'gradle',
        category: 'toolchain',
        description: 'Gradle build tool',
        source: 'nix',
        package: 'gradle',
        size_mb: 150,
        licence: 'Apache-2.0',
        recommended: false,
        smoke: 'gradle --version',
        login: false,
        unavailable: [],
        custom: false,
        preinstall: false,
        cache_env: ['GRADLE_USER_HOME'],
      },
      {
        name: 'pnpm',
        category: 'toolchain',
        description: 'pnpm via corepack — in the run image',
        source: 'image',
        package: 'pnpm',
        size_mb: 0,
        licence: 'MIT',
        recommended: false,
        smoke: 'pnpm --version',
        login: false,
        unavailable: [],
        custom: false,
        preinstall: false,
        cache_env: ['npm_config_store_dir', 'COREPACK_HOME'],
      },
    ],
    preinstall: ['claude'],
    exclude: {},
  });
  c.setQueryData(nodeToolsKey('N1'), {
    node_id: 'N1',
    node_name: 'pi5-master',
    tools: [{ name: 'claude', package: '@anthropic-ai/claude-code', current: '2.1.332', versions: ['2.1.332'] }],
  });
  c.setQueryData(nodeToolsKey('N2'), { node_id: 'N2', node_name: 'x86-box', tools: [] });
  c.setQueryData(PREVIEW_SETTINGS_KEY, {
    suffix: '10-0-1-185.sslip.io',
    source: 'default',
    master_ip: '10.0.1.185',
  });
  c.setQueryData(GIT_PROVIDER_KEY, {
    kind: 'builtin',
    ok: true,
    url: 'http://10.0.1.140:3100/git',
    owner: null,
    version: null,
    error: null,
    capabilities: {
      repos: true,
      scoped_tokens: true,
      pull_requests: false,
      branch_protection: true,
      merge: true,
      push_events: true,
    },
    poll_minutes: 5,
  });
  const caps = {
    repos: true,
    scoped_tokens: true,
    pull_requests: false,
    branch_protection: true,
    merge: true,
    push_events: true,
  };
  const at = new Date().toISOString();
  c.setQueryData(GIT_PROVIDERS_KEY, [
    {
      name: 'none',
      version: 1,
      kind: 'none',
      url: null,
      owner: null,
      token_secret: null,
      is_default: false,
      env: true,
      projects: 0,
      capabilities: { ...caps, repos: false, scoped_tokens: false },
      created_at: at,
      updated_at: at,
    },
    {
      name: 'builtin',
      version: 2,
      kind: 'builtin',
      url: null,
      owner: null,
      token_secret: null,
      is_default: true,
      env: true,
      projects: 3,
      capabilities: caps,
      created_at: at,
      updated_at: at,
    },
    {
      name: 'gitea-home',
      version: 1,
      kind: 'gitea',
      url: 'http://gitea.lan:3000',
      owner: 'team',
      token_secret: 'GITEA_HOME',
      is_default: false,
      env: false,
      projects: 0,
      capabilities: caps,
      created_at: at,
      updated_at: at,
    },
  ]);
  c.setQueryData(KNOWN_HOSTS_KEY, [
    {
      host: 'gitea.example.com:2222',
      keys: ['ssh-ed25519 AAA'],
      fingerprints: ['SHA256:old'],
      pending_keys: ['ssh-ed25519 BBB'],
      pending_fingerprints: ['SHA256:new'],
      pinned_at: new Date().toISOString(),
      changed_at: new Date().toISOString(),
    },
  ]);
  c.setQueryData(INTEGRATIONS_KEY, integrations);
  if (gitProvider) c.setQueryData(GIT_PROVIDER_KEY, { ...c.getQueryData<object>(GIT_PROVIDER_KEY), ...gitProvider });
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="/settings/*" element={<GlobalSettings />} />
          <Route path="/integrations/:tab" element={<IntegrationsPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

/** A query whose read failed and is not retried on mount (the state after the client's retries). */
function failQuery(c: QueryClient, key: readonly unknown[], error: Error) {
  c.setDefaultOptions({ queries: { retryOnMount: false } });
  c.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', data: undefined, error, fetchStatus: 'idle' });
}

describe('a failed read of the global config (VM-2088)', () => {
  it.each(['general', 'security', 'permissions', 'skills', 'prompts', 'tools'])(
    '%s says the settings could not be loaded, with Retry, instead of showing defaults',
    (section) => {
      const html = render(`/settings?section=${section}`, undefined, [], new Error('Permission denied.'));
      expect(html).toContain('data-testid="load-error"');
      expect(html).toContain('Could not load the settings: Permission denied.');
      expect(html).toContain('Retry');
      // The Prompt builder's defaults (Minimal · DEFAULT) are not shown as the saved values.
      expect(html).not.toContain('>DEFAULT<');
    },
  );
});

describe('global settings (task 326)', () => {
  it("sub-nav: the mockups' 14 sections in order (+ Diagnostics, VM-123, Registry, VM-206, Templates, VM-776, Permissions, VM-901); All keys became General › Advanced (tasks 376, 548)", () => {
    expect(SETTINGS_NAV.map((n) => n.label)).toEqual([
      'General',
      'Security',
      'Permissions',
      'Tools',
      'Automations',
      'Skills',
      'Prompt builder',
      'Rules',
      'Templates',
      'Notifications',
      'Preview DNS',
      'Secrets',
      'API tokens',
      'Updates & backups',
      'Diagnostics',
      'About',
    ]);
    // Git, Registry and MCP moved to Integrations (VM-1038): their old URLs redirect to the tab.
    expect(MOVED_TO_INTEGRATIONS).toEqual({
      git: '/integrations/git',
      registry: '/integrations/registry',
      mcp: '/integrations/mcp',
    });
  });

  it('General: Basic settings in intent groups, Advanced behind the toggle, account priority, scheduler (task 548)', () => {
    const html = render('/settings');
    expect(html).toContain('aria-label="Settings sections"');
    expect(html).toContain('aria-label="Settings shown"');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Basic</);
    expect(html).toContain('How agents work');
    expect(html).toContain('Your timezone');
    expect(html).toContain('schedule.timezone');
    expect(html).toContain('schedule.quiet_hours');
    // VM-1758: the digest time, work windows and the work cycle's numbers are in the full sections only.
    for (const key of ['notifications.digest', 'schedule.work_windows', 'workflow.max_dev_runs', 'ui.send_with'])
      expect(html).not.toContain(`data-setting="${key}"`);
    // Each group shown links to its full section; groups without a Basic control are left out, one line leads there.
    expect(html).toContain('href="/settings?advanced=1&amp;group=limits"');
    expect(html).toContain('aria-label="All Limits, accounts and budget settings"');
    expect(html).toContain('data-testid="settings-more-groups"');
    expect(html).not.toContain('aria-label="Interface"');
    // The notifications are one line with a link; the table is in their own section only (VM-2804).
    expect(html).not.toContain('What notifies, where');
    expect(html).toContain('data-testid="notifications-line"');
    expect(html).toContain('href="/settings/notifications"');
    expect(html).not.toContain('data-setting="notifications.routes.run_failed"');
    // The Schedule block (VM-1736): the timezone row says the zone of every time once (VM-2814).
    expect(html).toContain('Times of day');
    expect(html).not.toContain('Times in Europe/Lisbon');
    expect(html).toContain('Every time in this block is in Europe/Lisbon.');
    if (Intl.DateTimeFormat().resolvedOptions().timeZone !== 'Europe/Lisbon') expect(html).toContain('(this browser)');
    // Basic hides the advanced keys, with a count and a way in.
    expect(html).not.toContain('stall.cooldown_minutes');
    expect(html).toMatch(/each with a link to its full section; all \d+ under Advanced/);
    // The cadence preset bar: Advanced only (VM-1758).
    expect(html).not.toContain('aria-label="Preset"');
    // Dedicated sections are linked, not repeated.
    expect(html).not.toContain('prompt_builder.dev.max_tasks');
    expect(html).toContain('VIBEM_TRUSTED_CIDRS');
    // The account priority (VM-1728): Advanced only (VM-1758), read-only, changed on the accounts page.
    expect(html).not.toContain('aria-label="Account priority"');
    expect(html).toContain('API tokens');
    const adv = render('/settings?advanced=1');
    expect(adv).toContain('Work cycle');
    expect(adv).toContain('aria-label="Preset"');
    expect(adv).toMatch(/aria-checked="true"[^>]*>Balanced</);
    expect(adv).toContain('aria-label="Account priority"');
    expect(adv).toContain('change on Accounts →');
    expect(adv).not.toContain('aria-label="Move claude-main up"');
    expect(adv).not.toContain('limits.account_order');
    expect(adv).not.toContain('What notifies, where');
    expect(adv).toContain('data-testid="notifications-line"');
    expect(adv).not.toContain('data-setting="notifications.routes.run_failed"');
    expect(adv).not.toContain('All settings ›');
    expect(adv).toContain('stall.cooldown_minutes');
    expect(adv).toMatch(/role="radio" aria-checked="true"[^>]*>Advanced</);
    // A key edited elsewhere: its name in words and where (VM-3019).
    expect(
      render('/settings?section=general&setting=notifications.routes.run_failed').replace(/<[^>]+>/g, ''),
    ).toContain('Edit “Channels for Run failed” in Settings › Notifications.');
  });

  it('How agents work: models, then a Task types block for research and design, no research/design modes (VM-1841)', () => {
    const html = render('/settings?advanced=1');
    // The models are the model table (VM-1676), first in the group's card (VM-2780).
    expect(html).toContain('data-testid="model-table"');
    const at = html.indexOf('data-subgroup="task_types"');
    expect(at).toBeGreaterThan(0);
    expect(html.split('data-testid="model-table"')).toHaveLength(2);
    expect(html.indexOf('data-testid="model-table"')).toBeLessThan(at);
    const block = html.slice(at, html.indexOf('data-subgroup=', at + 1));
    expect(block).toContain('>Task types<');
    expect(block).toContain('data-testid="subgroup-note-task_types"');
    expect(block).toContain('Research and design tasks are dev work');
    expect(block).toContain('data-setting="task_types.research.write_paths"');
    expect(block).toContain('docs/proposals/**');
    expect(block).toContain('data-setting="task_types.design.approval"');
    expect(block).not.toContain('data-setting="models.dev.claude.model"');
    // No run mode of their own: no research/design rows in the settings but the model table's task type rows (VM-1957).
    expect(html).not.toMatch(/data-setting="(?!task_types\.|models\.)[a-z_]+\.(research|design)\./);
    const table = html.slice(html.indexOf('data-testid="model-table"'));
    expect(table).toContain('data-setting="models.research.claude.model"');
    expect(table).toContain('data-setting="models.design.codex.effort"');
    // Basic leaves the block out (none of its keys is basic).
    expect(render('/settings')).not.toContain('data-subgroup="task_types"');
  });

  it('a deep link to a folded per-mode default opens its row; an unknown key gets the note (VM-1923)', () => {
    for (const key of ['network.default.allow', 'network.default.policy', 'network.dev.allow']) {
      const html = render(`/settings?setting=${key}`);
      expect(html).not.toContain('There is no setting');
      expect(html).toContain(`data-setting="${key}"`);
    }
    expect(render('/settings?setting=network.default.nope')).toContain('There is no setting');
    expect(render('/settings?setting=no_such.key')).toContain('There is no setting');
    // Half a key is not a parent key.
    expect(render('/settings?setting=history.retention')).toContain('There is no setting');
  });

  it('a parent key opens the settings below it (VM-2518: the link of the About page)', () => {
    const html = render('/settings?setting=history.retention_days');
    expect(html).not.toContain('There is no setting');
    for (const entity of ['task', 'project', 'milestone', 'config'])
      expect(html).toContain(`data-setting="history.retention_days.${entity}"`);
  });

  it('a path deep link opens its section (/settings/secrets, task 416)', () => {
    const html = render('/settings/secrets');
    expect(html).toContain('CLAUDE_SETUP_TOKEN');
    expect(html).not.toContain('Your timezone');
    expect(render('/settings')).toContain('Your timezone');
  });

  it('old All keys links land on General › Advanced with every key and its provenance (task 548)', () => {
    for (const path of ['/settings?section=advanced', '/settings?section=models', '/settings?section=other']) {
      const html = render(path);
      expect(html).toContain('schedule.timezone');
      expect(html).toContain('Europe/Lisbon');
      expect(html).toContain('>platform</span>');
      expect(html).toContain('>Reset</button>');
      expect(html).toContain('notifications.digest');
    }
  });

  it('Tools: catalog by category with preinstall switches, NodeVersions per node, sub-tabs (VM-875)', () => {
    const html = render('/settings?section=tools');
    expect(html).toContain('aria-label="Tools views"');
    expect(html).toContain('>Advanced (Nix)<');
    expect(html).toContain('1 on every node');
    expect(html).toContain('aria-label="Tool catalog"');
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="Preinstall claude"/);
    expect(html).toMatch(/aria-checked="false"[^>]*aria-label="Preinstall hyperfine"/);
    expect(html).toContain('>custom</span>');
    // Task VM-90: cache env of package managers; run-image entries have no preinstall switch.
    expect(html).toContain('cache: GRADLE_USER_HOME');
    expect(html).toContain('in the run image');
    expect(html).not.toContain('aria-label="Preinstall pnpm"');
    expect(html).toContain('★ Recommended');
    expect(html).toContain('Check for updates');
    // NodeVersions: claude 2.1.332 on pi5-master, installing on x86-box (it is on the every-node list).
    expect(html).toContain('2.1.332 + installing');
    expect(html).toContain('title="pi5-master: installed 2.1.332"');
    expect(html).toContain('title="x86-box: installing"');
    expect(html).toContain('aria-label="Search nixpkgs"');
    expect(sizeLabel(1300)).toBe('1.3 GB');
    expect(sizeLabel(420)).toBe('420 MB');
    expect(sizeLabel(0)).toBe('–');
  });

  it('Tools: the drawer of a tool (?tool=) with install, versions, policy and pin (VM-875)', () => {
    const html = render('/settings?section=tools&tool=claude');
    expect(html).toContain('aria-label="Tool claude"');
    expect(html).toContain('tools.policy.claude');
    expect(html).toContain('tools.pins.claude');
    // VM-1866: the record entries' rows reach the drawer (pin and policy were read as empty records).
    expect(html).toMatch(/Pinned at <b[^>]*>2\.1\.325<\/b>/);
    expect(html).not.toContain('Not pinned');
    expect(html).toMatch(/aria-checked="true"[^>]*>Auto</);
    expect(html).toContain('aria-label="claude on nodes"');
    expect(html).toContain('Changes join the page');
  });

  it('Packages redirects to Tools › Advanced (Nix) (VM-875)', () => {
    const html = render('/settings?section=packages');
    expect(html).toContain('Tools / Advanced (Nix)');
    expect(html).toContain('nixpkgs revision');
    expect(html).toContain('Store and sync per node');
    expect(html).toContain('Agent allowlist');
  });

  it('Preview DNS: public wildcard by default, own domain, check, instructions (task 376)', () => {
    const html = render('/settings?section=preview');
    expect(html).toContain('aria-label="Preview DNS mode"');
    expect(html).toMatch(/aria-checked="true"[^>]*>Public wildcard IP DNS/);
    expect(html).toContain('example: 713-8080.10-0-1-185.sslip.io');
    expect(html).toContain('Check DNS');
    expect(html).toMatch(
      /now: (<!-- -->)?<span class="font-mono \[overflow-wrap:anywhere\] text-tx2">10-0-1-185.sslip.io<\/span>(<!-- -->)? \(default\)/,
    );
    expect(previewMode(null)).toBe('public');
    expect(previewMode('10-0-1-185.nip.io')).toBe('public');
    expect(previewMode('preview.home.lan')).toBe('own');
    expect(previewMode('off')).toBe('off');
    expect(guideText('Router / dnsmasq', 'preview.home.lan', '10.0.1.185')).toContain(
      'address=/preview.home.lan/10.0.1.185',
    );
    expect(guideText('AdGuard Home', 'preview.home.lan', '10.0.0.2')).toContain('*.preview.home.lan');
  });

  it('Skills is the skills panel (task 148); Updates & backups is built (VM-579)', () => {
    const skills = render('/settings?section=skills');
    expect(skills).not.toContain('coming in M5)');
    expect(skills).toContain('New skill');
    expect(render('/settings?section=updates')).not.toContain('(coming soon)');
  });

  it('secrets: names and scopes only, a write-only value field (table + dialog, task 386)', () => {
    const html = render('/settings?section=secrets');
    // The whole name, with break points after its underscores; no scope and no masked value beside it (VM-2782).
    expect(html.replaceAll('<wbr/>', '')).toContain('>CLAUDE_SETUP_TOKEN<');
    expect(html).not.toContain('by name only');
    expect(html).not.toContain('••••');
    expect(html).not.toContain('all projects');
    expect(html).toContain('>shop</span>');
    // The value is entered in the Add secret dialog of the page header (task 386); the table never shows it.
    expect(html).toContain('Add secret');
    expect(html).toContain('Values are encrypted and never shown again.');
    expect(html).not.toContain('type="password"');
    // a project deploy key is a read-only system secret (task 345)
    expect(html).toContain('system · deploy key of shop');
    expect(html).toContain('aria-label="Delete SHOP_STRIPE_KEY"');
    expect(html).not.toContain(`aria-label="Delete VIBEM_DEPLOY_KEY_${P}`);
    // …unless its project is gone: then it can be deleted (VM-2458).
    expect(html).toContain('system · deploy key of a deleted project');
    expect(html).toContain('aria-label="Delete VIBEM_DEPLOY_KEY_GONE"');
    // A project's webhook secret is one too: named after its project, only deletable (VM-2564).
    expect(html).toContain('system · webhook secret of shop');
    expect(html).toContain('webhooks of shop');
    expect(html).toContain('system · webhook secret of a deleted project');
    expect(html).toContain(`aria-label="Delete VIBEM_WEBHOOK_${P}"`);
    for (const a of ['Rename', 'Replace']) expect(html).not.toContain(`aria-label="${a} VIBEM_WEBHOOK_${P}"`);
    // The master's generated keys (VM-1248): a system pill, what uses them, and Rotate as the only action.
    expect(html).toContain('system · Web Push keys');
    expect(html).toContain('Web Push notifications');
    expect(html).toContain('aria-label="Rotate VIBEM_VAPID_KEYS"');
    for (const a of ['Rename', 'Replace', 'Delete']) expect(html).not.toContain(`aria-label="${a} VIBEM_VAPID_KEYS"`);
  });

  it('git: one list of providers, folded settings, pinned hosts with a pending key (task 324, VM-1038, VM-2789)', () => {
    const html = render('/integrations/git');
    // Providers (task 413): the default and env badges, actions only where they apply.
    expect(html).toContain('Git providers');
    expect(html).toContain('gitea-home');
    expect(html).toContain('http://gitea.lan:3000');
    expect(html).toMatch(/builtin<\/span><\/button><span[^>]*>default</);
    // A row opens its details; the default is changed in the ⋮ menu of the others.
    expect(html).toMatch(/aria-expanded="false" aria-label="Details of gitea-home"/);
    expect(html).not.toContain('data-testid="provider-details"');
    expect(html).toContain('aria-label="More actions for gitea-home"');
    expect(html).not.toContain('aria-label="More actions for builtin"');
    expect(html).not.toContain('Default provider');
    expect(html).toContain('aria-label="Edit gitea-home"');
    expect(html).not.toContain('aria-label="Edit builtin"');
    expect(html).toContain('Test a remote');
    expect(html).toContain('gitea.example.com:2222');
    expect(html).toContain('key changed');
    expect(html).toContain('Accept new key');
    expect(html).toContain('new: SHA256:new');
    expect(html).not.toContain('>Explain<');
  });

  it('git providers: a provider limited to projects says which; all projects says nothing (VM-1358)', () => {
    const mirror = (allowed: string[]) => ({
      id: '01INTEGRATIONGITEAHOME00000',
      name: 'gitea-home',
      migrated_from: { table: 'git_providers', key: 'gitea-home' },
      allowed_projects: allowed,
      provider: 'gitea',
      kinds: ['git'],
      enabled: true,
      capabilities: { items: [], detected_at: null },
      url: 'http://gitea.lan:3000',
      auth: { method: 'token', secret: 'GITEA_TOKEN', username: null, extra: {} },
      settings: {},
      run_modes: [],
      source: 'migrated',
      health: null,
      last_test: null,
      events: null,
      version: 1,
    });
    expect(render('/integrations/git', undefined, [mirror([P])])).toContain('Only for Shop');
    expect(render('/integrations/git', undefined, [mirror([])])).not.toContain('Only for');
    expect(mirrorOf([mirror([P])], 'gitea-home')?.allowed_projects).toEqual([P]);
    expect(mirrorOf([mirror([P])], 'other')).toBeNull();
    expect(mirrorOf(undefined, 'gitea-home')).toBeNull();
  });

  it('MCP: server rows with kind, checks, tools, cost and the enable switch (task 138; Integrations › MCP, VM-1038)', () => {
    const html = render('/integrations/mcp');
    expect(html).toContain('aria-label="MCP servers"');
    expect(html).not.toContain('>built-in</span>'); // only the others are marked (VM-2801)
    expect(html).toContain('>custom</span>');
    expect(html).toContain('2 tools');
    expect(html).toContain('~4.2k');
    expect(html).toContain('unchecked');
    expect(html).toMatch(/aria-checked="false"[^>]*aria-label="Enable linear"/);
    expect(html).toContain('Add MCP server');
    expect(html).not.toContain('coming soon');
  });

  it('API tokens: owner and controller tokens, system tokens hidden', () => {
    const html = render('/settings?section=tokens');
    expect(html).toContain('laptop CLI');
    expect(html).toContain('Controller of Shop');
    expect(html).not.toContain('controller · shop');
    expect(html).not.toContain('run-token');
    // Table columns and the header action (task 386); the scope picker lives in the Create token dialog.
    expect(html).toContain('Last used');
    expect(html).toContain('Create token');
  });

  it('security: password change, sessions and the danger zone (old ?section=danger links land here; task 370)', () => {
    const html = render('/settings?section=security');
    expect(html).toContain('Change password');
    expect(html).toContain('Confirm new password');
    expect(html).toContain('Firefox · Linux');
    expect(html).toContain('this device');
    expect(html).toContain('aria-label="Sign out Chrome · Android (10.0.0.9)"');
    expect(html).toContain('Sign out all others');
    expect(render('/settings?section=danger')).toContain('Change password');
  });

  it('about: version, commit with dirty flag, build time, image, uptime, node versions (task 371)', () => {
    const html = render('/settings?section=about');
    expect(html).toContain('0.4.0');
    expect(html).toContain('commit 0123456789ab · uncommitted changes');
    // One line with one Copy; memory and database are in Diagnostics (VM-2790).
    expect(html).toContain('aria-label="Copy version"');
    expect(html).not.toMatch(/Copy (build|commit)"|Master memory|Database/);
    expect(html).toContain('2026-11-27 09:12 UTC');
    expect(html).toContain('vibemachine:deploy-0123456789ab');
    expect(html).toContain('3 d 4 h');
    expect(html).toContain('x86-box');
    expect(html).toContain('differs from master');
    expect(html).toContain('Copy diagnostics');
    expect(uptime(45)).toBe('45 s');
    expect(buildTime(null)).toMatch(/not stamped/);
  });

  it('about: the update state in a few words (VM-2790)', () => {
    const latest = { kind: 'stable', tag: 'v0.6.0', version: '0.6.0' } as never;
    const s = { available: false, latest, skipped: false, error: null, checked_at: now };
    expect(updateState(s).text).toBe('up to date');
    expect(updateState({ ...s, available: true }).text).toBe('v0.6.0 available');
    expect(updateState({ ...s, available: true, skipped: true }).text).toBe('v0.6.0 available (skipped)');
    expect(updateState({ ...s, error: 'no network' }).text).toBe('update check failed');
    expect(updateState({ ...s, latest: null }).text).toBe('no release found');
    expect(updateState({ ...s, checked_at: null }).text).toBe('updates not checked yet');
  });

  it('password strength hint and device names', () => {
    expect(passwordStrength('')).toBeNull();
    expect(passwordStrength('short')?.tone).toBe('red');
    expect(passwordStrength('abcdefgh')?.tone).toBe('yellow');
    expect(passwordStrength('Correct-Horse-42-battery')?.tone).toBe('green');
    expect(deviceOf(null)).toBe('Unknown device');
    expect(deviceOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605 Version/18 Safari/605')).toBe(
      'Safari · macOS',
    );
  });

  it('danger zone: global switches with their state', () => {
    const html = render('/settings?section=security');
    expect(html).toContain('Danger zone (all projects)');
    expect(html).toContain('Its permissions expire');
    expect(html).toMatch(/role="switch" aria-checked="true"/);
    expect(html).toContain('Turn off after');
  });
});

describe('providerUrlProblem (task 416)', () => {
  it('explains why the Add provider button stays disabled', async () => {
    const { providerUrlProblem } = await import('./GitSettings.js');
    expect(providerUrlProblem('not a url')).toMatch(/http:\/\/ or https:\/\//);
    expect(providerUrlProblem('ftp://host')).toMatch(/http:\/\/ or https:\/\//);
    expect(providerUrlProblem('gitea.lan:3000')).toMatch(/http:\/\/ or https:\/\//);
    expect(providerUrlProblem('http://u:p@gitea.lan')).toMatch(/vault/);
    expect(providerUrlProblem('http://gitea.lan:3000')).toBeNull();
  });
});

describe('phone layout (VM-2779)', () => {
  const box = (html: string) =>
    /<div class="([^"]*)"><label[^>]*>(?:(?!<\/label>).)*aria-label="Search settings"/.exec(html);

  it('a card that is the whole section has no header there; the page heading stays for screen readers', () => {
    for (const section of ['permissions', 'secrets', 'tokens']) {
      const html = render(`/settings?section=${section}`);
      expect(html).toMatch(/<header class="[^"]*max-md:hidden/);
      expect(html).toMatch(/<div class="[^"]*max-md:sr-only[^"]*"><h2/);
    }
  });

  it('the search is folded unless a project page handed over a query', () => {
    expect(box(render('/settings'))?.[1]).toContain('max-md:hidden');
    expect(box(render('/settings?q=telegram'))?.[1]).not.toContain('max-md:hidden');
  });
});
