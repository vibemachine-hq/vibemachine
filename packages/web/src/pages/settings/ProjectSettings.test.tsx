// Project · Settings (task 70): sub-nav, config table with provenance, explain hint, danger zone.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { SECRETS_KEY } from './GlobalSettings.js';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { MCP_KEY, projectMcpKey } from '../mcp/model.js';
import { packagesKey } from '../tools/packages-model.js';
import { TOOL_CATALOG_KEY } from '../tools/model.js';
import { NAV } from './ProjectSettings.js';
import { projectConfigKey } from './projectConfig.js';
import { INTEGRATIONS_KEY } from '../integrations/IntegrationsPage.js';
import { projectRolesKey } from '../integrations/model.js';
import { preloadPages } from '../../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const P = '01JPROJ0000000000000000001';
const project = {
  id: P,
  slug: 'shop',
  name: 'Shop',
  key_prefix: 'SH',
  description: '',
  status: 'active',
  version: 1,
  created_at: new Date().toISOString(),
} as unknown as Project;
const doc = {
  layer: 'project',
  project_id: P,
  data: { models: { dev: { claude: { model: 'claude-sonnet-5-5' } } } },
  version: 3,
  updated_at: new Date().toISOString(),
  effective: { permissions_presets: { allow_approvals: null } },
  explain: [
    {
      path: 'models.dev.claude.model',
      value: 'claude-sonnet-5-5',
      source: 'project',
      overridden: [{ source: 'default', value: 'claude-opus-5-5' }],
    },
    { path: 'models.dev.claude.effort', value: 'medium', source: 'default', overridden: [] },
    { path: 'budget.daily_usd', value: 5, source: 'global', overridden: [{ source: 'default', value: null }] },
    { path: 'controllers.allow_approvals', value: false, source: 'default', overridden: [] },
    { path: 'mcp.dev', value: ['context7', 'linear'], source: 'project', overridden: [] },
    { path: 'mcp.test', value: ['playwright'], source: 'default', overridden: [] },
    { path: 'mcp.merge', value: [], source: 'default', overridden: [] },
    { path: 'tools.project', value: ['nix:ffmpeg'], source: 'project', overridden: [{ source: 'default', value: [] }] },
    { path: 'tools.preinstall', value: ['claude'], source: 'global', overridden: [] },
    { path: 'tools.agent_policy', value: 'catalog', source: 'default', overridden: [] },
    { path: 'integrations.roles.repo_host', value: 'gitea-lab', source: 'project', overridden: [] },
    { path: 'integrations.roles.notify', value: ['webpush'], source: 'global', overridden: [] },
    { path: 'context.repo_map_tokens', value: 2000, source: 'default', overridden: [] },
  ],
} as unknown as ConfigDocument;

function render(path: string, extra: (c: QueryClient) => void = () => undefined) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  c.setQueryData(projectConfigKey(P), doc);
  c.setQueryData(['config', 'danger'], { active: [], warning: 'Dangerous: be careful.' });
  const mcp = (name: string, o: object = {}) => ({
    name,
    version: 1,
    transport: 'stdio',
    builtin: true,
    scope: 'global',
    project_id: null,
    enabled: true,
    install: null,
    ...o,
  });
  c.setQueryData(MCP_KEY, [
    mcp('context7'),
    mcp('playwright'),
    mcp('linear', { builtin: false, transport: 'http' }),
    mcp('other-project', { builtin: false, scope: 'project', project_id: 'P2' }),
  ] as never);
  const on = (...names: string[]) => names.map((name) => ({ name }));
  c.setQueryData(projectMcpKey(P, 'dev'), {
    servers: on('context7', 'linear'),
    schema_tokens: 9100,
    unchecked: ['linear'],
    failing: [],
  } as never);
  c.setQueryData(projectMcpKey(P, 'test'), {
    servers: on('context7'),
    schema_tokens: 2400,
    unchecked: [],
    failing: ['playwright'],
  } as never);
  c.setQueryData(projectMcpKey(P, 'merge'), { servers: [], schema_tokens: 0, unchecked: [], failing: [] } as never);
  // Every server on unchecked: the total is unknown (VM-731), not a green ~0.
  c.setQueryData(projectMcpKey(P, 'controller'), {
    servers: on('linear'),
    schema_tokens: 0,
    unchecked: ['linear'],
    failing: [],
  } as never);
  extra(c);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="/projects/:slug/*" element={<ProjectPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('project settings (task 70)', () => {
  it('a link to a setting without a row lands on the note about it (VM-2519)', () => {
    for (const [key, text] of [
      ['integrations.roles.repo_host', 'Integrations section'],
      ['permissions.dev', 'Permissions section'],
      ['no_such.key', 'There is no setting'],
    ] as const) {
      const html = render(`/projects/shop/settings?setting=${key}`);
      // `?setting=` scrolls to the first element with the key.
      const at = html.indexOf(`data-setting="${key}"`);
      expect(at, key).toBeGreaterThan(-1);
      expect(html.slice(at, at + 700)).toContain(text);
    }
  });

  it('Tools: the project list with per-node versions, the platform list, the catalog and the agent policy (VM-875)', () => {
    const html = render('/projects/shop/settings?section=packages', (c) => {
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
            name: 'hadolint',
            category: 'quality',
            description: 'Lint Dockerfiles',
            source: 'nix',
            package: 'hadolint',
            size_mb: 10,
            licence: 'GPL',
            recommended: false,
            smoke: null,
            login: false,
            unavailable: [],
            custom: false,
            preinstall: false,
            cache_env: [],
          },
        ],
        preinstall: ['claude'],
        exclude: {},
      });
      c.setQueryData(['nodes', 'list'], [{ id: 'N1', name: 'pi5', status: 'ready' }]);
      c.setQueryData(packagesKey(P), {
        scope: 'project',
        project_id: P,
        nixpkgs: 'b'.repeat(40),
        channel: 'nixos-25.11',
        pins: {},
        agent_policy: 'catalog',
        wanted: ['ffmpeg'],
        nodes: [
          {
            node_id: 'N1',
            node_name: 'pi5',
            state: 'ok',
            bootstrapped: true,
            installed: [{ attr: 'ffmpeg', version: '7.1', revision: null }],
            missing: [],
            error: null,
          },
        ],
      });
    });
    // The former Packages section renders Tools.
    expect(html).toContain('aria-label="Project tools"');
    expect(html).toContain('nix:ffmpeg');
    expect(html).toContain('not in catalog');
    expect(html).toContain('title="pi5: installed 7.1"');
    expect(html).toContain('From the platform (every node)');
    expect(html).toContain('aria-label="Add hadolint"');
    expect(html).toContain('aria-label="Search nixpkgs"');
    expect(html).toContain('nixpkgs <b class="text-tx">nixos-25.11</b>');
    expect(html).toContain('tools.agent_policy');
    expect(html).toContain('>Allowlist</button>');
    expect(html).not.toContain('Collect garbage'); // cluster-wide actions live under Advanced (Nix)
  });

  it('Secrets: only the secrets scoped to this project, set form without a project field (task 373)', () => {
    const at = '2026-11-27T10:00:00.000Z';
    const html = render('/projects/shop/settings?section=secrets', (c) => {
      c.setQueryData(SECRETS_KEY, [
        { name: 'SHOP_STRIPE_KEY', project_ids: [P], created_at: at, updated_at: at },
        { name: 'OTHER_TOKEN', project_ids: ['01JPROJ0000000000000000OTHER'], created_at: at, updated_at: at },
      ]);
    });
    expect(html).toContain('Secrets of this project');
    expect(html).toContain('SHOP_STRIPE_KEY');
    expect(html).not.toContain('OTHER_TOKEN');
    expect(html).not.toContain('coming soon');
  });

  it('MCP: server × mode switch matrix with provenance and context cost per mode (task 138)', () => {
    const html = render('/projects/shop/settings?section=mcp');
    expect(html).toContain('aria-label="MCP servers per mode"');
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="context7 in dev"/);
    expect(html).toMatch(/aria-checked="false"[^>]*aria-label="context7 in test"/);
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="playwright in test"/);
    expect(html).not.toContain('other-project');
    expect(html).toContain('~9.1k');
    expect(html).toContain('1 unchecked');
    expect(html).toContain('1 failing');
    expect(html).toContain('title="No server of this mode has been checked yet">?</span>'); // controller (VM-731)
    expect(html).toContain('>Reset</button>'); // dev is a project override
    expect(html).not.toContain('coming soon');
  });

  it('General: project facts, overrides that jump to their key, the sub-nav with the override count (task 550)', () => {
    const html = render('/projects/shop/settings');
    expect(html).not.toContain('coming soon');
    expect(html).toContain('aria-label="Settings sections"');
    expect(html).not.toContain('Modes &amp; models'); // the old config sections are General's groups now
    expect(html).toContain('Danger zone');
    expect(html).toContain('SH');
    expect(html).toContain('href="/projects/shop/settings?setting=models.dev.claude.model"');
    expect(html).toContain('title="Project overrides">1 override</span>');
    // Phones: the platform page's picker with every section, the search and History as icons (VM-2795).
    const picker = html.slice(
      html.indexOf('aria-label="Settings section"'),
      html.indexOf('aria-label="Settings sections"'),
    );
    expect(picker).toContain('General · 3 overrides</option>');
    expect(picker.match(/<option/g)).toHaveLength(NAV.length);
    expect(picker).toContain('aria-label="Find a setting"');
    expect(picker).toContain('aria-label="History &amp; undo"');
  });

  it('General: the settings follow the project facts, template and export close the page, memory numbers stand at the memory setting (VM-2778)', () => {
    const html = render('/projects/shop/settings');
    const at = (text: string) => html.indexOf(text);
    expect(at('Set in this project')).toBeLessThan(at('aria-label="Settings shown"'));
    expect(at('most installations never change')).toBeLessThan(at('Save as template…'));
    expect(at('most installations never change')).toBeGreaterThan(0);
    expect(at('Save as template…')).toBeLessThan(at('Export…'));
    expect(html).not.toContain('Memory from data');
    const stats = { runs: 6, p50_mb: 1100, p95_mb: 2900, max_mb: 3100, oom: 0 };
    const measured = render('/projects/shop/settings?setting=resources.requests.memory_mb', (c) => {
      const memory = { path: 'resources.requests.memory_mb', value: 2048, source: 'default', overridden: [] };
      c.setQueryData(projectConfigKey(P), { ...doc, explain: [...doc.explain!, memory] });
      c.setQueryData(['memory-stats', P], {
        last: 50,
        modes: [{ mode: 'dev', ...stats }],
        overall: stats,
        suggestion: null,
        reason: 'few',
      });
    });
    const row = measured.slice(measured.indexOf('data-setting="resources.requests.memory_mb"'));
    expect(row).toContain('Memory from data');
  });

  it('a dormant workshop is "dormant" in General too, as in the header (VM-1260)', () => {
    const active = render('/projects/shop/settings');
    expect(active).toMatch(/Status<\/dt><dd[^>]*>.*?>active</);
    const dormant = render('/projects/shop/settings', (c) =>
      c.setQueryData(projectKey('shop'), { ...project, dormant_since: new Date().toISOString() }),
    );
    expect(dormant).toContain('dormant');
    expect(dormant).not.toMatch(/Status<\/dt><dd[^>]*>.*?>active</);
  });

  it('settings in intent groups: this project with Reset, platform with a link to its value (task 550, VM-2794)', () => {
    const html = render('/projects/shop/settings');
    expect(html).toContain('How agents work');
    expect(html).toContain('Model (dev, Claude)');
    expect(html).toMatch(/role="combobox"[^>]*value="claude-sonnet-5-5"|value="claude-sonnet-5-5"[^>]*role="combobox"/);
    // The model table (VM-1676) marks the cell this project sets.
    const cell = html.slice(html.indexOf('data-cell="dev.claude"'), html.indexOf('data-cell="dev.codex"'));
    expect(cell).toContain('>this project<');
    expect(cell).toContain('title="Reset to the platform value"');
    expect(html).toContain('>this project<');
    expect(html).toContain('title="Reset to the platform value"');
    expect(html).toContain('data-control="effort"');
    // Advanced (also what the old ?section=limits links open) shows the global budget as the platform's, with a link.
    const adv = render('/projects/shop/settings?section=limits');
    expect(adv).toContain('budget.daily_usd');
    expect(adv).toContain('href="/settings?setting=budget.daily_usd"');
    expect(adv).toContain('>platform<');
    expect(adv).toContain('Platform setting →');
    expect(adv).not.toContain('mcp.dev'); // the MCP matrix has its own section
  });

  it('internal tuning sits only in the collapsed Internal tuning section; a link to one of its keys opens it (VM-1731)', () => {
    for (const path of ['/projects/shop/settings', '/projects/shop/settings?advanced=1']) {
      const html = render(path);
      expect(html).toMatch(/aria-expanded="false"[^>]*aria-controls="settings-advanced-body"/);
      expect(html).toMatch(/>Internal tuning<.*most installations never change/s);
      expect(html).not.toContain('data-setting="context.repo_map_tokens"');
    }
    expect(render('/projects/shop/settings?advanced=1')).toContain('data-setting="tools.agent_policy"');
    const open = render('/projects/shop/settings?setting=context.repo_map_tokens');
    expect(open).toMatch(/aria-expanded="true"[^>]*aria-controls="settings-advanced-body"/);
    expect(open).toContain('data-setting="context.repo_map_tokens"');
    // The deep link opens the section, not the Advanced view: other non-basic keys stay hidden.
    expect(open).toContain('data-setting="budget.daily_usd"');
    expect(open).not.toContain('data-setting="tools.agent_policy"');
  });

  it('the danger zone: switches with the warning and archive', () => {
    const html = render('/projects/shop/settings?section=danger');
    expect(html).toContain('Controllers may approve gated actions');
    expect(html).toContain('Dangerous: be careful.');
    // Red switches with an inline "Turn off after" (task 386).
    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="Controllers may approve gated actions"/);
    expect(html).toContain('Turn off after');
    expect(html).toContain('Archive…');
  });

  it('an archived project can be unarchived from the danger zone and the archived line (VM-2099, VM-2716)', () => {
    const html = render('/projects/shop/settings?section=danger', (c) =>
      c.setQueryData(projectKey('shop'), { ...project, status: 'archived' }),
    );
    expect(html).toMatch(/<button[^>]*>Unarchive<\/button>/);
    expect(html).not.toContain('Archive…');
    expect(html).toContain('Unarchive makes it active again.');
    // The line under the header has the button too and says that nothing starts (VM-2716).
    expect(html).toMatch(
      /aria-label="Project archived"(?:(?!<\/section>).)*Nothing starts here until you(?:(?!<\/section>).)*<button[^>]*>Unarchive<\/button>/,
    );
  });

  it('Prompts: option groups with provenance, live preview blocks, versions (task 143)', () => {
    const block = (id: string, text: string, source = 'default') => ({
      id,
      tokens: 10,
      text,
      sources: [{ path: `prompt_builder.${id}`, source }],
    });
    const html = render('/projects/shop/settings?section=prompts', (c) => {
      c.setQueryData(['harness', 'saved', P, 'dev'], {
        blocks: [block('dev.intro', '# Development run'), block('dev.steps', 'Run the gate.')],
      });
      c.setQueryData(['harness', 'preview', P, 'dev', '{}'], {
        mode: 'dev',
        project_id: P,
        text: '# Development run\n\nRun the gate always.\n',
        tokens: 812,
        base: null,
        blocks: [block('dev.intro', '# Development run'), block('dev.steps', 'Run the gate always.', 'global')],
        context: [
          { name: 'repo_map', budget_tokens: 1500, where: 'node', path: 'context.repo_map_tokens', source: 'default' },
        ],
        permissions: { role: 'dev', text: '## Your permissions (Dev runs)\n- May: tasks (all).', tokens: 40 },
      });
      c.setQueryData(
        ['history', 'project', P],
        [
          {
            seq: 5,
            entity: 'project',
            entity_id: P,
            project_id: P,
            version: 2,
            op: 'update',
            data: { config_overrides: { prompt_builder: { dev: { max_tasks: 2 } } } },
            actor: 'owner',
            event_seq: null,
            at: new Date().toISOString(),
          },
        ],
      );
    });
    expect(html).toContain('aria-label="Mode"');
    expect(html).toContain('What the run verifies before review');
    expect(html).toContain('Not allowed');
    expect(html).toContain('812 tokens');
    expect(html).toContain('aria-label="Block dev.steps (changed)"');
    expect(html).toContain('aria-label="Block dev.intro"');
    expect(html).toContain('repo map ≤ 1500 tokens');
    // The generated permissions section after the harness (VM-922), linked to this project's Permissions.
    expect(html).toContain('aria-label="Block permissions (generated)"');
    expect(html).toContain('## permissions · dev · 40 tokens');
    expect(html).toContain('- May: tasks (all).');
    expect(html).toContain('href="/projects/shop/settings?section=permissions"');
    expect(html).toContain('aria-label="Prompt builder versions"');
    expect(html).toContain('>v2</span>');
    expect(html).not.toContain('Save new version'); // the save bar shows only with pending changes
    expect(html).not.toContain('coming soon');
  });

  it('Integrations: each role with its effective integrations, source, warnings and a picker (VM-1039)', () => {
    const integ = (name: string, kinds: string[], o: object = {}) => ({
      id: `01JINT${name.toUpperCase().padEnd(20, '0').slice(0, 20)}`,
      name,
      provider: name.split('-')[0],
      kinds,
      enabled: true,
      allowed_projects: [],
      ...o,
    });
    const html = render('/projects/shop/settings?section=integrations', (c) => {
      c.setQueryData(INTEGRATIONS_KEY, [
        integ('gitea-lab', ['git', 'registry', 'tracker']),
        integ('builtin', ['git', 'registry']),
        integ('webpush', ['notify']),
        integ('ntfy', ['notify'], { enabled: false }),
        integ('other-only', ['git'], { allowed_projects: ['01JOTHER00000000000000000X'] }),
      ]);
      c.setQueryData([...projectRolesKey(P), 3], {
        project_id: P,
        roles: [
          {
            role: 'repo_host',
            kind: 'git',
            multiple: false,
            value: 'gitea-lab',
            source: 'project',
            effective: [{ id: '01JINTGITEALAB0000000000000', name: 'gitea-lab', provider: 'gitea' }],
            warnings: [],
          },
          {
            role: 'notify',
            kind: 'notify',
            multiple: true,
            value: ['webpush', 'ntfy'],
            source: 'global',
            effective: [{ id: '01JINTWEBPUSH00000000000000', name: 'webpush', provider: 'webpush' }],
            warnings: ['ntfy is disabled'],
          },
        ],
      });
    });
    expect(html).toContain('aria-label="Integration roles"');
    // Roles read as their Integrations tab since VM-1250: repo_host → Git, notify → Notifications.
    expect(html).toContain('<div class="text-[13px] font-[650]">Git</div>');
    expect(html).toContain('<div class="text-[13px] font-[650]">Notifications</div>');
    expect(html).not.toContain('repo host');
    expect(html).toContain('>this project<');
    expect(html).toContain('>platform<');
    expect(html).toContain('ntfy is disabled');
    expect(html).toContain('href="/integrations/git"');
    expect(html).toContain('href="/integrations/notifications"');
    // The single-role picker offers the project's git integrations (not other projects' or disabled ones).
    expect(html).toMatch(/<option value="gitea-lab" selected="">gitea-lab<\/option>/);
    expect(html).toContain('<option value="builtin">builtin</option>');
    expect(html).not.toContain('other-only');
    expect(html).toContain('Use the default');
  });
});

describe('a failed read of the project config (VM-2088)', () => {
  const failed = (c: QueryClient) => {
    c.setDefaultOptions({ queries: { retryOnMount: false } });
    c.getQueryCache()
      .find({ queryKey: projectConfigKey(P) })!
      .setState({ status: 'error', data: undefined, error: new Error('Permission denied.'), fetchStatus: 'idle' });
  };

  it('the Project card says the overrides are unknown, not "nothing", and the error has Retry', () => {
    const html = render('/projects/shop/settings', failed);
    expect(html).toContain('unknown — the project’s settings could not be loaded');
    expect(html).not.toContain('nothing — this project uses the platform settings');
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain('Could not load the project&#x27;s settings: Permission denied.');
    expect(html).toContain('Retry');
  });

  it.each(['mcp', 'skills', 'prompts', 'permissions', 'danger', 'integrations', 'tools', 'registry', 'repos'])(
    'the %s section shows the error with Retry instead of describing the config',
    (section) => {
      const html = render(`/projects/shop/settings?section=${section}`, failed);
      expect(html).toContain('data-testid="load-error"');
      expect(html).not.toContain('>DEFAULT<');
    },
  );
});
