// Global settings (task 326): config sections with provenance, secrets (names only), API tokens, danger zone.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiToken, ConfigDocument, Project, Secret } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { GLOBAL_CONFIG_KEY, GlobalSettings, SECRETS_KEY, TOKENS_KEY } from './GlobalSettings.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const doc = {
  layer: 'global',
  project_id: null,
  data: { schedule: { timezone: 'Europe/Lisbon' } },
  version: 4,
  updated_at: now,
  effective: { controllers: { allow_approvals: true, allow_approvals_until: null } },
  explain: [
    {
      path: 'schedule.timezone',
      value: 'Europe/Lisbon',
      source: 'global',
      overridden: [{ source: 'default', value: null }],
    },
    { path: 'schedule.quiet_hours', value: '23:00-08:00', source: 'default', overridden: [] },
    { path: 'notifications.digest', value: '08:30', source: 'default', overridden: [] },
  ],
} as unknown as ConfigDocument;
const secrets = [
  { name: 'CLAUDE_SETUP_TOKEN', version: 1, project_ids: [], created_at: now, updated_at: now },
  { name: 'SHOP_STRIPE_KEY', version: 1, project_ids: [P], created_at: now, updated_at: now },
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

function render(path: string) {
  const c = new QueryClient();
  c.setQueryData(GLOBAL_CONFIG_KEY, doc);
  c.setQueryData(SECRETS_KEY, secrets);
  c.setQueryData(TOKENS_KEY, tokens);
  c.setQueryData(PROJECTS_KEY, [{ id: P, slug: 'shop', name: 'Shop' } as Project]);
  c.setQueryData(['config', 'danger'], { active: [], warning: 'Dangerous: careful.' });
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <GlobalSettings />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('global settings (task 326)', () => {
  it('General: config rows with provenance and the sub-nav', () => {
    const html = render('/settings');
    expect(html).toContain('aria-label="Settings sections"');
    expect(html).toContain('schedule.timezone');
    expect(html).toContain('Europe/Lisbon');
    expect(html).toContain('>global</span>');
    expect(html).toContain('>Reset</button>');
    expect(html).not.toContain('notifications.digest');
    expect(html).toContain('API tokens');
  });

  it('secrets: names and scopes only, a write-only value field', () => {
    const html = render('/settings?section=secrets');
    expect(html).toContain('CLAUDE_SETUP_TOKEN');
    expect(html).toContain('by name only'); // an unscoped secret is not run env (task 341)
    expect(html).not.toContain('all projects');
    expect(html).toContain('>shop</span>');
    expect(html).toContain('type="password"');
  });

  it('API tokens: owner and controller tokens, system tokens hidden', () => {
    const html = render('/settings?section=tokens');
    expect(html).toContain('laptop CLI');
    expect(html).toContain('controller · shop');
    expect(html).not.toContain('run-token');
    expect(html).toContain('global controller');
  });

  it('danger zone: global switches with their state', () => {
    const html = render('/settings?section=danger');
    expect(html).toContain('Danger switches (all projects)');
    expect(html).toContain('On until turned off');
    expect(html).toContain('Turn off');
  });
});
