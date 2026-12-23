// Rules panel (VM-1735): the rules of a layer come by name, not from a prompt listing's first page (VM-1986).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Prompt } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_DRAFT_PREFIX } from '../../ui/drafts.js';
import { layerRules, nextDraft, ruleDraftScope, RULES_FILTER, RulesPanel } from './RulesPanel.js';

const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
const prompt = (name: string, scope: 'global' | 'project', body: string, version = 1) =>
  ({
    id: `${scope}-${name}`,
    scope,
    project_id: scope === 'project' ? 'P1' : null,
    name,
    body,
    version,
    agent_editable: false,
    updated_at: '2026-12-14T18:00:00.000Z',
  }) as Prompt;

describe('layerRules (VM-1986)', () => {
  it('keeps the rules prompts by exact name; a project keeps only its own, the inherited ones apart', async () => {
    const global = [prompt('rules', 'global', 'Global rule.'), prompt('merge-rules', 'global', 'Merge how.')];
    // A project listing is the effective one: its own prompts and the global ones it does not override.
    const effective = [
      prompt('rules', 'global', 'Global rule.'),
      prompt('merge-rules', 'project', 'Ours.'),
      prompt('rules.dev', 'project', 'Check pagination.', 2),
    ];
    const got = await layerRules({ global: async () => global, project: async () => effective });
    expect(got.global.map((p) => p.name)).toEqual(['rules']);
    expect(got.own.map((p) => [p.name, p.scope])).toEqual([['rules.dev', 'project']]);
    // The global layer: its own list is the global one.
    const g = await layerRules({ global: async () => global });
    expect(g.own).toBe(g.global);
    // The listing asks the master for rules names only, so pages of other prompts never hide them.
    expect(RULES_FILTER).toEqual({ filter: { name: { contains: 'rules' } }, limit: 500 });
  });

  it('a project shows its own rules and the inherited global ones in their sections', () => {
    const c = new QueryClient();
    c.setQueryData(['rules', 'layer', 'P1'], {
      global: [prompt('rules', 'global', 'Global rule.')],
      own: [prompt('rules.dev', 'project', 'Check pagination.', 2)],
    });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <MemoryRouter>
          <RulesPanel project={project} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Check pagination.');
    expect(html).toContain('Global rule.');
    expect(html).not.toContain('Loading…');
  });
});

describe('nextDraft (VM-1987)', () => {
  it('keeps text typed while a save was in flight when the new version arrives', () => {
    // v1 'Check receipts.' → Save sends 'Check totals.'; the owner types on before v2 arrives.
    const typed = 'Check totals. Also verify receipts.';
    expect(nextDraft(typed, 'Check receipts.', 'Check totals.')).toBe(typed);
    // Nothing typed after Save: the draft is the new version (not dirty).
    expect(nextDraft('Check totals.', 'Check receipts.', 'Check totals.')).toBe('Check totals.');
  });

  it('a clean draft follows a new version (revert, another tab), a dirty one is never overwritten', () => {
    expect(nextDraft('Check receipts.', 'Check receipts.', 'Reverted text.')).toBe('Reverted text.');
    expect(nextDraft(' Check receipts.\n', 'Check receipts.', 'Reverted text.')).toBe('Reverted text.');
    expect(nextDraft('', '', 'First version.')).toBe('First version.');
    expect(nextDraft('My edit.', 'Check receipts.', 'Other tab.')).toBe('My edit.');
  });
});

describe('unsaved rules outlive the section (VM-2588)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a rule opens with its kept text, an emptied one too; the others show what is saved', () => {
    const kept: Record<string, string> = {
      [CONFIG_DRAFT_PREFIX + ruleDraftScope(null, null)]: 'Typed, not saved.',
      [CONFIG_DRAFT_PREFIX + ruleDraftScope(null, 'dev')]: '',
      [CONFIG_DRAFT_PREFIX + ruleDraftScope('P1', 'test')]: 'Of a project.',
    };
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => kept[k] ?? null });
    const c = new QueryClient();
    const own = [prompt('rules', 'global', 'Saved.'), prompt('rules.dev', 'global', 'Saved dev.')];
    own.push(prompt('rules.test', 'global', 'Saved test.'));
    c.setQueryData(['rules', 'layer', 'global'], { global: own, own });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <MemoryRouter>
          <RulesPanel project={null} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Typed, not saved.');
    expect(html).toContain('Saved test.');
    expect(html).not.toMatch(/Saved\.|Saved dev\.|Of a project\./);
    expect(html.match(/>Unsaved</g)).toHaveLength(2);
  });
});
