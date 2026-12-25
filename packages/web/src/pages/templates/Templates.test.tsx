// Project templates in the web UI (task VM-776).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BUILTIN_TEMPLATES, type Project, type ProjectTemplate } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { ApiError } from '../../lib/api.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { UiModeProvider } from '../../ui/simple.js';
import { EditTemplateDialog, NewTemplateDialog, freeName } from './TemplateEditor.js';
import { saveTemplate } from './shared.js';
import {
  SaveAsTemplateDialog,
  SaveAsTemplateRow,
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
  version: builtin ? null : 1,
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

function render(node: ReactNode, templates?: ProjectTemplate[], fill: (c: QueryClient) => void = () => undefined) {
  const c = new QueryClient();
  fill(c);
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

  it('names the button in both modes, the command only in expert mode (VM-2848)', () => {
    const { simple, expert } = renderBothModes(<TemplatesSettings />, {
      seed: (c) => c.setQueryData(TEMPLATES_KEY, LIST),
    });
    for (const html of [simple, expert]) expect(html).toContain('General › Save as template)');
    expect(expert).toContain('vibem template save');
    expect(simple).not.toContain('vibem template save');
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

describe('creating and changing templates (VM-2843)', () => {
  it('every template can be copied, only custom ones changed and downloaded', () => {
    const html = render(<TemplatesSettings />, LIST);
    expect(html).toContain('>New template<');
    expect(html.match(/>Copy…</g)).toHaveLength(4);
    expect(html.match(/>Edit…</g)).toHaveLength(2);
    expect(html.match(/>Download</g)).toHaveLength(2);
    expect(html).toContain('aria-label="Edit alpha"');
    expect(html).not.toContain('aria-label="Edit generic"');
  });

  it('simple mode has none of it', () => {
    const html = render(
      <UiModeProvider mode="simple">
        <TemplatesSettings />
      </UiModeProvider>,
      LIST,
    );
    for (const t of ['New template', 'Copy…', 'Edit…', 'Download']) expect(html).not.toContain(`>${t}<`);
  });

  it('who may not change templates sees why; reading and downloading stay', () => {
    const html = render(<TemplatesSettings />, LIST, (c) => c.setQueryData(ME_KEY, { scope: 'controller:P1' }));
    expect(html).toContain('Only the owner can create and change templates.');
    for (const t of ['New template', 'Copy…', 'Edit…', 'Delete…'])
      expect(html).toMatch(new RegExp(`<button[^>]* disabled=""[^>]*>${t}<`));
    expect(html).not.toMatch(/<button[^>]* disabled=""[^>]*>(Show|Download)</);
  });

  it('a list that did not load names the failure and offers no New template', () => {
    const html = render(<TemplatesSettings />, undefined, (c) => {
      c.setQueryDefaults(TEMPLATES_KEY, { retryOnMount: false });
      c.getQueryCache()
        .build(c, { queryKey: TEMPLATES_KEY })
        .setState({ status: 'error', error: new Error('database is locked'), fetchStatus: 'idle' });
    });
    expect(html).toContain('Could not load the templates');
    expect(html).not.toContain('>New template<');
  });

  it('the editor shows every part; repos and config stay and are named', () => {
    const t = tpl('full', false, {
      files: [{ path: 'docs/A.md', content: 'text A' }],
      repos: [{ name: 'app', role: 'code' }],
      config: { models: {} },
      milestones: [{ title: 'Skeleton', acceptance: ['tests pass'] }],
      prompts: [{ name: 'rules.dev', body: 'Be brief' }],
      skills: [{ content: '---\nname: lint\n---\nRun lint' }],
    });
    const html = render(<EditTemplateDialog template={t} onClose={() => undefined} />);
    for (const text of ['value="Full"', 'text A', 'tests pass', 'Be brief', '>lint<', 'Add files…'])
      expect(html).toContain(text);
    expect(html).toContain('Not edited here and kept: extra repos, config.');
    expect(html).not.toContain('role="alert"');
  });

  it('the editor of an empty template says what each part is without', () => {
    const html = render(<EditTemplateDialog template={tpl('bare', false)} onClose={() => undefined} />);
    for (const text of [
      'No files of its own',
      'No starter milestones',
      'No skills of its own',
      'No prompts of its own',
    ])
      expect(html).toContain(text);
    expect(html).not.toContain('Not edited here');
  });

  it('a change names the version it was made on', async () => {
    const sent = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(LIST[0]));
    vi.stubGlobal('fetch', sent);
    try {
      await saveTemplate('zeta', { title: 'Z' }, 4);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(new Headers(sent.mock.calls[0]![1]!.headers).get('if-match')).toBe('"4"');
  });

  it('New template: a file, or a copy under a free name', () => {
    expect(render(<NewTemplateDialog templates={LIST} onClose={() => undefined} />)).toContain('Choose file…');
    const copy = render(<NewTemplateDialog templates={LIST} copyOf={LIST[2]!} onClose={() => undefined} />);
    expect(copy).toContain('value="node-ts-copy"');
    expect(copy).toContain('value="Node.js + TypeScript (copy)"');
    expect(freeName('alpha', LIST)).toBe('alpha-2');
    expect(freeName('a'.repeat(40), [{ name: 'a'.repeat(40) }])).toBe(`${'a'.repeat(38)}-2`);
  });
});

describe('Save as template (VM-776)', () => {
  const project = { id: 'P1', slug: 'shop', name: 'Shop', description: 'A shop', status: 'active' } as Project;
  it('line and dialog: the name from the slug, title and description from the project', () => {
    expect(render(<SaveAsTemplateRow project={project} />)).toContain('Save as template…');
    const html = render(<SaveAsTemplateDialog project={project} onClose={() => undefined} onSaved={() => undefined} />);
    expect(html).toContain('value="shop"');
    expect(html).toContain('value="Shop"');
    expect(html).toContain('A shop</textarea>');
    expect(html).toContain('Replace a custom template of this name');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('Add files…');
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
