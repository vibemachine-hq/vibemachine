// Own tools of the catalog (VM-2844): empty, filled, refused (no right) and error states, and the removal question.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import {
  customBody,
  customProblems,
  CustomToolForm,
  draftOfTool,
  nameForAttr,
  RemoveCustomTool,
  withPackage,
} from './CustomTool.js';
import type { CatalogTool, NodeCell } from './model.js';
import { packageSearchKey } from './packages-model.js';

const none = () => undefined;
const tool = (o: Partial<CatalogTool>) =>
  ({
    name: 'gm',
    category: 'media',
    description: 'Image processing',
    source: 'nix',
    package: 'graphicsmagick',
    size_mb: 0,
    licence: 'unknown',
    recommended: false,
    smoke: 'gm version',
    login: false,
    unavailable: [],
    custom: true,
    preinstall: false,
    cache_env: [],
    ...o,
  }) as CatalogTool;
const tools = [tool({}), tool({ name: 'jq', package: 'jq', custom: false, category: 'data', smoke: null })];
const black = { attr: 'python313Packages.black', version: '25.1.0', description: 'Python code formatter' };
const refused = Object.assign(Object.create(ApiError.prototype) as ApiError, {
  status: 403,
  code: 'permission_denied',
  message: 'this needs the right tools.catalog',
});
const html = (node: ReactElement, found?: (typeof black)[]) => {
  const client = new QueryClient();
  if (found) client.setQueryData(packageSearchKey('q'), { revision: 'r', items: found });
  return renderToString(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};
const form = { tools, onClose: none, onSave: none };

describe('Add own tool', () => {
  it('empty: says what the search does and complains about nothing yet', () => {
    const out = html(<CustomToolForm {...form} />);
    expect(out).toContain('Add own tool');
    expect(out).toContain('fills in the fields below');
    expect(out).toContain('tool --version');
    expect(out).not.toContain('role="alert"');
  });

  it('lists the packages found, or says that none matches', () => {
    const out = html(<CustomToolForm {...form} initialQuery="q" />, [black, { ...black, attr: 'jq' }]);
    expect(out).toContain('python313Packages.black');
    expect(out).toContain('25.1.0');
    expect(out.match(/in catalog/g)).toHaveLength(1);
    expect(html(<CustomToolForm {...form} initialQuery="q" />, [])).toContain('No Nix package matches');
  });

  it('a chosen package fills name, attribute and description; an entry that is edited keeps its name', () => {
    const empty = draftOfTool(undefined);
    const picked = withPackage(empty, black, false);
    expect(picked).toEqual({ ...empty, name: 'black', attr: black.attr, description: black.description });
    expect(withPackage(draftOfTool(tools[0]), black, true).name).toBe('gm');
    expect(withPackage(empty, { ...black, description: '' }, false).description).toBe(black.attr);
    expect(nameForAttr('gtk+3')).toBe('gtk-3');
    const out = html(<CustomToolForm {...form} initial={picked} />);
    expect(out).toContain('value="black"');
    expect(out).toContain('black --version');
  });

  it('refuses missing fields and a name the catalog has, own tools too', () => {
    const fields = (d: Partial<ReturnType<typeof draftOfTool>>, fixed = false) =>
      customProblems({ ...draftOfTool(tools[0]), name: 'new', ...d }, tools, fixed).map((p) => p.field);
    expect(fields({})).toEqual([]);
    expect(fields({ name: 'Bad Name', attr: '', description: ' ' })).toEqual(['attr', 'name', 'description']);
    expect(fields({ name: 'jq' })).toEqual(['name']);
    expect(fields({ name: 'gm' })).toEqual(['name']);
    expect(fields({ name: 'gm' }, true)).toEqual([]);
  });

  it("refused and failed: the master's answer shows and the typed text stays", () => {
    const initial = withPackage(draftOfTool(undefined), black, false);
    const no = html(<CustomToolForm {...form} initial={initial} error={refused} />);
    expect(no).toContain('This needs the right tools.catalog');
    expect(no).toContain('value="black"');
    expect(html(<CustomToolForm {...form} initial={initial} error={new Error('no answer')} />)).toContain('No answer');
  });

  it('edit: no name field; sends the whole entry, size and licence only with the same package', () => {
    const t = tool({ size_mb: 12, licence: 'MIT' });
    const out = html(<CustomToolForm {...form} tool={t} />);
    expect(out).toContain('Edit gm');
    expect(out).not.toContain('data-field="name"');
    expect(customBody(draftOfTool(t), t)).toEqual({
      name: 'gm',
      attr: 'graphicsmagick',
      description: 'Image processing',
      category: 'media',
      smoke: 'gm version',
      size_mb: 12,
      licence: 'MIT',
    });
    const moved = customBody({ ...withPackage(draftOfTool(t), black, true), smoke: ' ' }, t);
    expect(Object.keys(moved).sort()).toEqual(['attr', 'category', 'description', 'name']);
    expect(customBody(draftOfTool(tools[0]), tools[0])).not.toHaveProperty('licence');
  });
});

describe('Remove an own tool', () => {
  const cell = (node: string, o: Partial<NodeCell>): NodeCell => ({
    node_id: node,
    node,
    state: 'missing',
    version: null,
    versions: [],
    error: null,
    ...o,
  });
  const list = (name: string, entries: string[], loaded = true) => ({
    project: { id: name, name },
    entries: entries.map((entry) => ({ entry })),
    loaded,
  });
  const ask = { tool: tools[0]!, projectsRead: true, onClose: none, onRemove: none };

  it('names the nodes that have it (a failed check too) and the projects that list it', () => {
    const cells = [
      cell('pi5', { state: 'installed', version: '1.3' }),
      cell('pi4', { state: 'failed', version: '1.3' }),
      cell('nuc', {}),
      cell('deck', { state: 'unknown' }),
    ];
    const lists = [list('Shop', ['gm']), list('Blog', ['nix:graphicsmagick']), list('Wiki', ['jq'])];
    const out = html(<RemoveCustomTool {...ask} cells={cells} lists={lists} />);
    expect(out).toContain('Installed for every project on pi5, pi4.');
    expect(out).toContain('Not known: deck.');
    expect(out).toContain('In the tool list of Shop, Blog.');
    expect(out).not.toContain('Wiki');
  });

  it('used nowhere; a list that was not read is named, never counted as unused', () => {
    const free = html(<RemoveCustomTool {...ask} cells={[cell('nuc', {})]} lists={[list('Wiki', [])]} />);
    expect(free).toContain('On no node for every project.');
    expect(free).toContain('In no project list.');
    const unread = html(<RemoveCustomTool {...ask} cells={[]} lists={[list('Wiki', [], false)]} />);
    expect(unread).toContain('Not read, may use it: Wiki.');
    expect(unread).not.toContain('In no project list.');
    const unknown = html(<RemoveCustomTool {...ask} projectsRead={false} cells={[]} lists={[]} error={refused} />);
    expect(unknown).toContain('could not be read');
    expect(unknown).toContain('This needs the right tools.catalog');
  });
});
