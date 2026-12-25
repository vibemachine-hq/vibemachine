// Settings › Skills (task 148): model helpers and the server-rendered list + editor.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument, Project } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  contentProblem,
  frontmatterOf,
  renameOf,
  skillKind,
  skillsListKey,
  tokensOf,
  toggledName,
  type SkillRow,
} from './model.js';
import { SkillsPanel, winners } from './SkillsPanel.js';

const md = (name: string, description = `What ${name} does. Use when testing.`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n- step one\n`;

const row = (over: Partial<SkillRow> & { name: string }): SkillRow =>
  ({
    id: over.scope === 'builtin' || !over.scope ? `builtin:${over.name}` : `01ID${over.name}`,
    version: 1,
    scope: 'builtin',
    project_id: null,
    description: `What ${over.name} does.`,
    content: md(over.name),
    files: {},
    overrides_builtin: false,
    hash: '0123456789abcdef',
    created_at: '2026-11-27T00:00:00Z',
    updated_at: '2026-11-27T00:00:00Z',
    ...over,
  }) as SkillRow;

describe('skills model', () => {
  it('kinds: built-in, custom, override (of a built-in or shadowing a global skill)', () => {
    expect(skillKind(row({ name: 'ui-testing' }))).toBe('built-in');
    expect(skillKind(row({ name: 'notes', scope: 'global' }))).toBe('custom');
    expect(skillKind(row({ name: 'ui-testing', scope: 'global', overrides_builtin: true }))).toBe('override');
    expect(skillKind(row({ name: 'notes', scope: 'project', shadows: ['global'] }))).toBe('override');
  });

  it('frontmatter, validation and token estimates like the master', () => {
    expect(frontmatterOf(md('notes'))).toMatchObject({ name: 'notes', body: '\n# notes\n\n- step one\n' });
    expect(frontmatterOf('no block')).toBeNull();
    expect(contentProblem('x')).toMatch(/frontmatter/);
    expect(contentProblem(md('Bad_Name'))).toMatch(/lower-case/);
    expect(contentProblem(md('other'))).toBeNull();
    expect(renameOf(md('other'), 'notes')).toEqual({ from: 'notes', to: 'other' });
    expect(renameOf(md('notes'), 'notes')).toBeNull();
    expect(renameOf(md('notes'), undefined)).toBeNull();
    expect(contentProblem('---\nname: a\n---\n')).toMatch(/description/);
    expect(contentProblem(md('notes'))).toBeNull();
    const t = tokensOf(md('notes', 'abcd'));
    expect(t.always).toBe(Math.ceil((5 + 4 + 12) / 4));
    expect(t.onUse).toBe(Math.ceil(md('notes', 'abcd').length / 4));
    expect(toggledName(['a', 'b'], 'a', false)).toEqual(['b']);
    expect(toggledName(['b'], 'a', true)).toEqual(['b', 'a']);
  });
});

const doc = {
  version: 3,
  data: {},
  effective: {},
  explain: [
    { path: 'skills.dev', value: ['vibem-protocol', 'ui-testing'], source: 'default', overridden: [] },
    { path: 'skills.test', value: ['ui-testing'], source: 'global', overridden: [] },
    { path: 'skills.merge', value: [], source: 'default', overridden: [] },
    { path: 'skills.controller', value: [], source: 'default', overridden: [] },
    { path: 'skills.chat', value: [], source: 'default', overridden: [] },
  ],
} as unknown as ConfigDocument;

function render(node: ReactNode, projectId: string | null, rows: SkillRow[]) {
  const c = new QueryClient();
  c.setQueryData(skillsListKey(projectId), rows);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/settings?section=skills">{node}</StaticRouter>
    </QueryClientProvider>,
  );
}

describe('SkillsPanel', () => {
  it('global: kind chips with counts, rows with modes and cost, a read-only built-in with Override globally', () => {
    const html = render(<SkillsPanel project={null} doc={doc} configKey={['config']} />, null, [
      row({ name: 'ui-testing' }),
      row({ name: 'vibem-protocol' }),
      row({ name: 'notes', scope: 'global', version: 2 }),
    ]);
    expect(html).toMatch(/All<span[^>]*>3<\/span>/);
    expect(html).toMatch(/Built-in<span[^>]*>2<\/span>/);
    expect(html).toMatch(/Custom<span[^>]*>1<\/span>/);
    expect(html).toContain('dev, test · ~');
    expect(html).toContain('v2 · not enabled · ~');
    expect(html).toContain('Override globally');
    expect(html).not.toContain('Save v');
    // The preview alone, not beside the raw file (VM-2792); a read-only skill has no Edit.
    expect(html).toContain('<article aria-label="Preview"');
    expect(html).not.toContain('<span class="text-ac">name</span>');
    expect(html).toMatch(/aria-checked="true"[^>]*>Preview</);
    expect(html).toMatch(/aria-checked="false"[^>]*>File</);
    expect(html).not.toContain('>Edit<');
    // Nothing is opened yet: narrow screens show the list, not the first skill below it.
    expect(html).toMatch(/<section class="[^"]*max-lg:hidden[^"]*" aria-label="Skill ui-testing"/);
    expect(html).not.toMatch(/<section class="[^"]*max-lg:hidden[^"]*" aria-label="Skills"/);
    expect(html).not.toContain('All skills');
    expect(html).toContain('Enabled for · global');
    expect(html).toMatch(/<input type="checkbox"[^>]*checked=""[^>]*\/>dev/);
  });

  it('project: its own override is editable with Diff vs built-in, Reset to built-in and Save vN+1', () => {
    const project = { id: '01PROJ', slug: 'shop', name: 'Shop' } as Project;
    const html = render(<SkillsPanel project={project} doc={doc} configKey={['config']} />, project.id, [
      row({
        name: 'ui-testing',
        scope: 'project',
        project_id: '01PROJ',
        version: 3,
        overrides_builtin: true,
        shadows: ['builtin'],
        modes: ['test'],
        tokens_always: 40,
        tokens_on_use: 300,
        files: { 'viewports.md': '- 1280\n- 390\n' },
      }),
    ]);
    expect(html).toContain('Diff vs built-in');
    expect(html).toContain('Reset to built-in');
    expect(html).toContain('>Edit<');
    expect(html).toContain('overrides built-in ui-testing');
    expect(html).not.toContain('<textarea');
    expect(html).toContain('viewports.md');
    expect(html).toContain('Enabled for · Shop'); // the name, not the slug (VM-731)
    expect(html).toContain('/activity/history?entity=skill&amp;id=01IDui-testing');
  });
});

describe('skills polish (task 451)', () => {
  it("the global view lists neither shadowed built-ins nor projects' own skills", () => {
    const rows = [
      row({ name: 'inbox-triage', scope: 'builtin' }),
      row({ name: 'inbox-triage', scope: 'global' }),
      row({ name: 'inbox-triage', scope: 'project' }),
      row({ name: 'ui-testing', scope: 'builtin' }),
    ];
    expect(winners(rows).map((r) => `${r.scope}:${r.name}`)).toEqual(['global:inbox-triage', 'builtin:ui-testing']);
  });
});
