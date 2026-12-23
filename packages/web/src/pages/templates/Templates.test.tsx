// Project templates in the web UI (task VM-776).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BUILTIN_TEMPLATES, type Project, type ProjectTemplate } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import {
  SaveAsTemplateCard,
  SaveAsTemplateDialog,
  TEMPLATES_KEY,
  TemplateDialog,
  TemplatePicker,
  TemplatesSettings,
  bundleSummary,
  saveErrorMessage,
  orderTemplates,
  skillName,
  templateNameFrom,
  tileText,
} from './Templates.js';

const empty = {
  files: [],
  repos: [],
  config: {},
  automations: [],
  environments: [],
  milestones: [],
  skills: [],
  prompts: [],
};
const tpl = (name: string, builtin: boolean, bundle: Partial<ProjectTemplate['bundle']> = {}): ProjectTemplate => ({
  name,
  title: name === 'node-ts' ? 'Node.js + TypeScript' : name[0]!.toUpperCase() + name.slice(1),
  description: `${name} description`,
  builtin,
  bundle: { ...empty, ...bundle } as ProjectTemplate['bundle'],
  created_by: builtin ? null : 'owner',
  created_at: builtin ? null : '2026-12-05T10:00:00.000Z',
  updated_at: builtin ? null : '2026-12-05T10:00:00.000Z',
});
const LIST = [
  tpl('zeta', false),
  tpl('generic', true, { files: [{ path: '.vibemachine/rules.md', content: '# Rules' }] }),
  tpl('node-ts', true, { milestones: [{ title: 'Skeleton', acceptance: ['pnpm test passes'] }] }),
  tpl('alpha', false, { config: { models: {} }, automations: [{} as never], skills: [{ content: 'x' }] }),
];

function render(node: ReactNode, templates?: ProjectTemplate[]) {
  const c = new QueryClient();
  if (templates) c.setQueryData(TEMPLATES_KEY, templates);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={c}>{node}</QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('template helpers (VM-776)', () => {
  it('orders built-ins first (generic leads, canonical order), then custom ones by name', () => {
    expect(orderTemplates([tpl('docs-only', true), ...LIST, tpl('android', true)]).map((t) => t.name)).toEqual([
      'generic',
      'node-ts',
      'android',
      'docs-only',
      'alpha',
      'zeta',
    ]);
  });

  it('summarises a bundle, leaving empty parts out', () => {
    expect(bundleSummary(LIST[1]!)).toBe('1 file');
    expect(bundleSummary(LIST[3]!)).toBe('1 config section · 1 automation · 1 skill');
    expect(bundleSummary(LIST[0]!)).toBe('empty bundle');
    expect(
      bundleSummary(
        tpl('x', false, {
          files: [
            { path: 'a', content: '' },
            { path: 'b', content: '' },
          ],
        }),
      ),
    ).toBe('2 files');
  });

  it('proposes a valid template name from a slug', () => {
    expect(templateNameFrom('shop')).toBe('shop');
    expect(templateNameFrom('My_Shop 2')).toBe('my-shop-2');
    expect(templateNameFrom('2-fast')).toBe('fast');
    expect(templateNameFrom('42')).toBe('my-template');
    expect(templateNameFrom('a'.repeat(60))).toHaveLength(40);
  });

  it('reads a skill name from the front matter', () => {
    expect(skillName('---\nname: "review"\ndescription: x\n---\nbody')).toBe('review');
    expect(skillName('no front matter')).toBeNull();
  });
});

describe('TemplatePicker (VM-776)', () => {
  it('offers built-in and custom templates; the selected one is checked and described once', () => {
    const html = render(<TemplatePicker value="node-ts" onChange={() => undefined} />, LIST);
    expect(html).toContain('Template (optional)');
    expect(html).toContain('role="radiogroup"');
    // Tiles: a built-in's own short text, a custom one's description of at most five words (VM-2747).
    for (const text of ['Any language', 'pnpm and Vitest', 'alpha description']) expect(html).toContain(`>${text}<`);
    expect(html).toContain('Node.js + TypeScript');
    expect(html).toMatch(/aria-checked="true"[^>]*title="node-ts description"/);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html.match(/>custom</g)).toHaveLength(2);
    // The selection's full description below the grid (VM-1819), once and without its raw name and bundle (VM-2747).
    expect(html).toMatch(/data-testid="template-picked">node-ts description<\/p>/);
    expect(html.match(/>node-ts description</g)).toHaveLength(1);
    expect(html).not.toContain('1 milestone');
    expect(html).not.toMatch(/truncate[^"]*">Node\.js \+ TypeScript/);
    expect(html.indexOf('Generic')).toBeLessThan(html.indexOf('Alpha'));
  });

  it('every built-in has a tile text of at most five words; a longer custom description stays off the tile', () => {
    for (const name of BUILTIN_TEMPLATES) {
      const text = tileText({ name, description: 'x', builtin: true });
      expect(text, name).toBeTruthy();
      expect(text!.split(' ').length, name).toBeLessThanOrEqual(5);
    }
    expect(tileText({ name: 'a', description: 'one two three four five six', builtin: false })).toBeNull();
    expect(tileText({ name: 'a', description: '', builtin: false })).toBeNull();
  });

  it('while loading says so', () => {
    expect(render(<TemplatePicker value="generic" onChange={() => undefined} />)).toContain('Loading templates');
  });
});

describe('Settings › Templates (VM-776)', () => {
  it('lists every template with its kind and bundle; only custom ones can be deleted', () => {
    const html = render(<TemplatesSettings />, LIST);
    expect(html).toContain('Project templates');
    expect(html).toContain('2 built-in · 2 custom');
    expect(html.match(/>built-in</g)).toHaveLength(2);
    expect(html).toContain('>default<');
    expect(html.match(/>Show</g)).toHaveLength(4);
    expect(html.match(/>Delete…</g)).toHaveLength(2);
    expect(html).toContain('vibem template save');
  });

  it('Show: the bundle sections that have content', () => {
    const t = tpl('full', false, {
      files: [{ path: '.vibemachine/setup.sh', content: 'echo hi' }],
      repos: [{ name: 'docs', role: 'reference' }],
      milestones: [{ title: 'Skeleton', acceptance: ['tests pass'] }],
      prompts: [{ name: 'dev', body: 'Be brief' } as never],
      skills: [{ content: '---\nname: lint\n---\nRun lint' }],
    });
    const html = render(<TemplateDialog template={t} onClose={() => undefined} />);
    expect(html).toContain('Template full');
    expect(html).toContain('.vibemachine/setup.sh');
    expect(html).toContain('echo hi');
    expect(html).toContain('docs</span> · <!-- -->reference');
    expect(html).toContain('tests pass');
    expect(html).toContain('>lint<');
    expect(html).toContain('Be brief');
    expect(html).not.toContain('Environments ·');
    expect(html).toContain('saved by owner');
  });
});

describe('Save as template (VM-776)', () => {
  const project = { id: 'P1', slug: 'shop', name: 'Shop', description: 'A shop', status: 'active' } as Project;
  it('card and dialog: the name from the slug, title and description from the project', () => {
    expect(render(<SaveAsTemplateCard project={project} />)).toContain('Save as template…');
    const html = render(<SaveAsTemplateDialog project={project} onClose={() => undefined} onSaved={() => undefined} />);
    expect(html).toContain('value="shop"');
    expect(html).toContain('value="Shop"');
    expect(html).toContain('A shop</textarea>');
    expect(html).toContain('Replace a custom template of this name');
    expect(html).not.toContain('role="alert"');
  });

  it('an existing custom name points at the Replace box; other errors as the master says them', () => {
    const exists = new ApiError(409, 'conflict', 'template shop already exists (replace it with replace: true)', {
      reason: 'exists',
    });
    expect(saveErrorMessage(exists, 'shop')).toContain('Tick "Replace" to overwrite it');
    expect(saveErrorMessage(exists, 'shop')).not.toContain('replace: true');
    const builtin = new ApiError(409, 'conflict', 'generic is a built-in template; choose another name', {
      reason: 'builtin',
    });
    expect(saveErrorMessage(builtin, 'generic')).toBe('Generic is a built-in template; choose another name.');
  });
});
