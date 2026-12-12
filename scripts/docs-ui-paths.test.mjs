// Docs ↔ UI path check (task VM-1667): stale `A › B` paths are found with their line, valid ones pass.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { docFiles, labelsOf, stalePaths, uiOf } from './docs-ui-paths.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

const ui = {
  pages: new Set(['Dashboard', 'Projects', 'Nodes', 'Integrations', 'Settings', 'More']),
  sections: {
    Settings: ['General', 'Secrets', 'Updates & backups', 'Diagnostics'],
    Integrations: ['Git', 'AI', 'MCP'],
  },
};

const FIXTURE = `# Fixture
On the master: **Nodes › Add node › Manual**, or the node page › System › Node agent.
Accounts are in Integrations › AI; secrets in Settings › Secrets › Export.
Change that in Settings › Updates & backups (\`backups.keep\`) or Settings ›
  Diagnostics.
Stale: Settings › Integrations, and Settings › History and cleanup.
Stale too: Accounts › Add account. Integrations › Models is gone.
Not a path: the arrow in a sentence › here, Settings › Updates shows the tag.
`;

describe('docs-ui-paths (VM-1667)', () => {
  it('reports each stale path with its line and keeps valid ones', () => {
    expect(stalePaths(FIXTURE, ui).map((p) => [p.line, p.path])).toEqual([
      [6, 'Settings › Integrations'],
      [6, 'Settings › History and cleanup'],
      [7, 'Accounts › Add account'],
      [7, 'Integrations › Models is gone'],
      [8, 'Settings › Updates shows the tag'],
    ]);
  });

  it('says why a path is stale', () => {
    const [nav, section] = stalePaths('Accounts › X\nSettings › Nope', ui);
    expect(nav.why).toBe('"Accounts" is not in the navigation');
    expect(section.why).toMatch(/^Settings has no section like that \(General, Secrets/);
  });

  it('a section label matches only as whole words', () => {
    expect(stalePaths('Settings › Generally', ui)).toHaveLength(1);
    expect(stalePaths('Settings › General.', ui)).toEqual([]);
    expect(stalePaths('Integrations › AI', ui)).toEqual([]);
  });

  it('reads the labels of one array literal', () => {
    const src = "const A = [\n  { label: 'One' },\n];\nexport const B: X[] = [\n  { label: 'Two\\'s' },\n];\n";
    expect(labelsOf(src)).toEqual(['One', "Two's"]);
    expect(labelsOf(src, 'B:')).toEqual(["Two's"]);
    expect(() => labelsOf(src, 'C:')).toThrow(/not found/);
  });

  it('the tree: real navigation and sections, every checked doc matches', () => {
    const real = uiOf(root);
    expect([...real.pages]).toEqual(expect.arrayContaining(['Projects', 'Nodes', 'Integrations', 'Settings']));
    expect(real.sections.Settings).toEqual(expect.arrayContaining(['General', 'Updates & backups', 'Diagnostics']));
    expect(real.sections.Integrations).toEqual(expect.arrayContaining(['Git', 'AI', 'MCP']));
    const files = docFiles(root);
    expect(files).toEqual(expect.arrayContaining(['README.md', 'docs/INSTALL.md', 'docs/OPERATIONS.md']));
  });
});
