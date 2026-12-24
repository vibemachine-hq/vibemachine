// MCP pages polish (task 347): code textareas without spellcheck, labelled phone meta, fixed switch slot, full package.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Job, McpServer } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { McpDrawer, McpInstallNote } from './McpDrawer.js';
import { McpImport } from './McpImport.js';
import { McpSettings } from './McpSettings.js';
import { jobKey } from '../JobsPage.js';
import { MCP_KEY, mcpChecksKey } from './model.js';

const context7 = {
  name: 'context7',
  version: 1,
  transport: 'stdio',
  builtin: false,
  scope: 'global',
  project_id: null,
  enabled: true,
  install: { kind: 'npx', package: '@upstash/context7-mcp', version: '4.8.0' },
  command: 'npx',
  args: ['-y', '@upstash/context7-mcp'],
  env: {},
  default_modes: ['dev'],
  description: 'Library docs',
  providers: ['claude', 'codex'],
  headers: {},
  url: null,
  tool_allowlist: [],
} as unknown as McpServer;

const generated = {
  ...context7,
  name: 'integration-linear-team',
  transport: 'http',
  install: null,
  command: null,
  args: [],
  url: '${VIBEM_API}/api/v1/integrations/01JINT00000000000000000009/mcp',
  source: 'integration:Linear Team',
} as unknown as McpServer;

function render(node: ReactNode, servers: McpServer[] = [context7], nodes?: { connected_at: string | null }[]) {
  const c = new QueryClient();
  if (nodes) c.setQueryData(['nodes', 'list'], nodes);
  c.setQueryData(MCP_KEY, servers);
  c.setQueryData(
    ['integrations', 'list'],
    [{ id: '01JINT00000000000000000009', name: 'Linear Team', kinds: ['tracker'], migrated_from: null }],
  );
  c.setQueryData(mcpChecksKey('context7'), { name: 'context7', checks: [] });
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/settings?section=mcp">{node}</StaticRouter>
    </QueryClientProvider>,
  );
}

const noSpell = (html: string, label: string) =>
  expect(html).toMatch(
    new RegExp(`<textarea aria-label="${label}"[^>]*spellCheck="false" autoCorrect="off" autoCapitalize="off"`),
  );

describe('MCP pages polish (task 347)', () => {
  it('import textarea has no spellcheck', () => {
    noSpell(render(<McpImport onClose={() => undefined} />), 'MCP config to import');
  });

  it('drawer: code textareas without spellcheck; the package has a full-width row', () => {
    const html = render(<McpDrawer server={context7} onClose={() => undefined} />);
    noSpell(html, 'Arguments');
    noSpell(html, 'Environment');
    expect(html).toMatch(
      /<div class="col-span-full"><label[^>]*><span[^>]*>Package<\/span><input aria-label="Install package"/,
    );
    expect(html).toContain('title="@upstash/context7-mcp"');
  });

  it('row: unknown tools/tokens hidden on phones, the switch sits in a fixed slot', () => {
    const html = render(<McpSettings />);
    expect(html).toMatch(/class="[^"]*max-md:hidden[^"]*" title="Tools exposed">–</);
    expect(html).toMatch(/class="[^"]*max-md:hidden[^"]*" title="Estimated tokens/);
    expect(html).toMatch(
      /<span class="ml-auto flex w-\[34px\] shrink-0 justify-end"><button[^>]*aria-label="Disable context7"/,
    );
  });
});

describe('Check now without a connected node (VM-2098)', () => {
  it('is disabled with the reason up front instead of a 409; one connected node enables it', () => {
    const none = render(
      <McpDrawer server={context7} onClose={() => undefined} />,
      [context7],
      [{ connected_at: null }],
    );
    expect(none).toContain('No node is connected: installs and checks run on a connected node.');
    expect(none).toMatch(/<button[^>]*disabled=""[^>]*>Check now<\/button>/);
    expect(none).toMatch(/<button[^>]*disabled=""[^>]*>Install on nodes<\/button>/);
    const one = render(
      <McpDrawer server={context7} onClose={() => undefined} />,
      [context7],
      [{ connected_at: '2026-12-15T10:00:00Z' }],
    );
    expect(one).not.toContain('No node is connected');
    expect(one).toMatch(/<button(?![^>]*disabled="")[^>]*>Install on nodes<\/button>/);
  });
});

describe('Install on nodes says what became of it (VM-2726)', () => {
  const note = (job: Partial<Job>) => {
    const c = new QueryClient();
    c.setQueryData(jobKey('J1'), { id: 'J1', error: null, result: null, ...job });
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/integrations/mcp">
          <McpInstallNote jobId="J1" />
        </StaticRouter>
      </QueryClientProvider>,
    );
  };

  it('running, failed with the reason, and done with the nodes that failed; always with the job', () => {
    expect(note({ status: 'running' })).toContain('Install running…');
    const failed = note({ status: 'failed', error: 'no node is connected' });
    expect(failed).toContain('Install failed: no node is connected');
    expect(failed).toContain('href="/activity/jobs?job=J1"');
    const partly = note({
      status: 'succeeded',
      result: { nodes: { pi5: { ok: true }, deck: { ok: false, error: 'uv: no space left' } } },
    });
    expect(partly).toContain('Install done.');
    expect(partly).toContain('deck: uv: no space left');
    expect(partly).not.toContain('pi5');
  });
});

describe('generated integration entries (VM-1057)', () => {
  it('are read-only: generated pill, locked switch, the row opens the integration card', () => {
    const html = render(<McpSettings />, [generated]);
    expect(html).toContain('>generated<');
    expect(html).toContain('From integration Linear Team');
    expect(html).toContain('href="/integrations/trackers#integration-01JINT00000000000000000009"');
    expect(html).not.toContain('aria-label="Edit integration-linear-team"');
    expect(html).toMatch(/aria-label="integration-linear-team: switched on integration Linear Team" disabled=""/);
  });
});
