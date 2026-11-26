// MCP pages polish (task 347): code textareas without spellcheck, labelled phone meta, fixed switch slot, full package.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { McpServer } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { McpDrawer } from './McpDrawer.js';
import { McpImport } from './McpImport.js';
import { McpSettings } from './McpSettings.js';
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

function render(node: ReactNode) {
  const c = new QueryClient();
  c.setQueryData(MCP_KEY, [context7]);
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
