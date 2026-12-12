// Dangling references in settings (task VM-235): every config row shows the names GET /config/check reports for its
// layer as "missing <kind>" with Remove and a link to create it; names already removed (pending) are not shown.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigCheck } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigRow } from './config.js';
import { CONFIG_CHECK_KEY, danglingOf, DanglingProvider, fixHref, withoutName } from './dangling.js';
import { SettingField } from './SettingField.js';

const PROJECT = '01M8A000000000000000000PRJ';
const check: ConfigCheck = {
  dangling: [
    { layer: 'global', project_id: null, path: 'mcp.dev', kind: 'mcp', names: ['ghost-mcp'] },
    { layer: 'global', project_id: null, path: 'skills.dev', kind: 'skill', names: ['old-skill'] },
    {
      layer: 'global',
      project_id: null,
      path: 'controllers.danger_companion_credential',
      kind: 'secret',
      names: ['REG_TOKEN'],
    },
    { layer: 'global', project_id: null, path: 'limits.account_order', kind: 'account', names: ['claude-old'] },
    { layer: 'shop', project_id: PROJECT, path: 'mcp.dev', kind: 'mcp', names: ['shop-only'] },
  ],
};

const row = (path: string, value: unknown, source: ConfigRow['source'] = 'global'): ConfigRow =>
  ({ path, value, source, overridden: [] }) as unknown as ConfigRow;

function render(node: ReactNode, projectId: string | null = null) {
  const client = new QueryClient();
  client.setQueryData(CONFIG_CHECK_KEY, check);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location="/settings">
        <DanglingProvider projectId={projectId}>{node}</DanglingProvider>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

/** The "Missing references" list of a rendered row ('' when there is none). */
const missing = (html: string) => {
  const at = html.indexOf('aria-label="Missing references"');
  return at < 0 ? '' : html.slice(at, html.indexOf('</ul>', at));
};

const field = (r: ConfigRow, layer: 'global' | 'project' = 'global', edit?: unknown) => (
  <SettingField
    row={r}
    layer={layer}
    edit={edit === undefined ? undefined : { kind: 'set', value: edit }}
    onEdit={() => undefined}
    onUndo={() => undefined}
  />
);

describe('dangling references in settings (VM-235)', () => {
  it('a row lists its missing names with Remove and a link to create them, for every kind', () => {
    const mcp = render(field(row('mcp.dev', ['context7', 'ghost-mcp'])));
    expect(missing(mcp)).toContain('missing MCP server');
    expect(missing(mcp)).toContain('aria-label="Remove ghost-mcp"');
    expect(missing(mcp)).toContain('href="/integrations/mcp"');
    expect(missing(mcp)).not.toContain('context7');
    const skill = render(field(row('skills.dev', ['old-skill'])));
    expect(skill).toContain('missing skill');
    expect(skill).toContain('href="/settings/skills"');
    const secret = render(field(row('controllers.danger_companion_credential', 'REG_TOKEN')));
    expect(secret).toContain('missing secret');
    expect(secret).toContain('href="/settings/secrets"');
    const account = render(field(row('limits.account_order', ['claude-old', 'claude-main'])));
    expect(account).toContain('missing account');
    expect(account).toContain('href="/integrations/ai"');
  });

  it('shows only the layer of the page and only names the (pending) value still holds', () => {
    // A project page shows the project's own dangling names, not the platform's.
    const project = render(field(row('mcp.dev', ['ghost-mcp', 'shop-only'], 'project'), 'project'), PROJECT);
    expect(missing(project)).toContain('shop-only');
    expect(missing(project)).not.toContain('ghost-mcp');
    // Removed by a pending edit: nothing to show.
    expect(render(field(row('mcp.dev', ['context7', 'ghost-mcp']), 'global', ['context7']))).not.toContain(
      'Missing references',
    );
    // Rows without dangling names render no list.
    expect(render(field(row('mcp.test', ['context7'])))).not.toContain('Missing references');
  });

  it('helpers: layer filter, removal per value shape, fix links', () => {
    expect([...danglingOf(check, null).keys()]).toEqual([
      'mcp.dev',
      'skills.dev',
      'controllers.danger_companion_credential',
      'limits.account_order',
    ]);
    expect([...danglingOf(check, PROJECT).keys()]).toEqual(['mcp.dev']);
    expect(danglingOf(undefined, null).size).toBe(0);
    expect(withoutName(['a', 'gone', 'b'], 'gone')).toEqual(['a', 'b']);
    expect(withoutName('gone', 'gone')).toBeNull();
    expect(withoutName('kept', 'gone')).toBe('kept');
    expect(withoutName({ gone: 1, kept: 2 }, 'gone')).toEqual({ kept: 2 });
    expect(fixHref('unknown')).toBeNull();
  });
});
