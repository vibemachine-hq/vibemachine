// Prompt overrides card in Project › Settings › Prompts (task VM-563).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Prompt } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GLOBAL_PROMPTS_KEY, overridesOf, PromptOverrides, promptsKey } from './PromptOverrides.js';

const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
const prompt = (name: string, scope: 'global' | 'project', version = 1, agent_editable = false) =>
  ({
    id: `${scope}-${name}`,
    scope,
    project_id: scope === 'project' ? 'P1' : null,
    name,
    body: '…',
    version,
    agent_editable,
    updated_at: new Date().toISOString(),
  }) as Prompt;

const effective = [
  prompt('dev', 'global'),
  prompt('controller', 'project', 3),
  prompt('merge-rules', 'project', 2, true),
  prompt('test', 'project', 4),
];
const globals = [prompt('dev', 'global'), prompt('test', 'global'), prompt('controller', 'global')];

function render(own: Prompt[] | undefined, global: Prompt[] | undefined) {
  const c = new QueryClient();
  if (own) c.setQueryData(promptsKey('P1'), own);
  if (global) c.setQueryData(GLOBAL_PROMPTS_KEY, global);
  return renderToString(
    <QueryClientProvider client={c}>
      <PromptOverrides project={project} />
    </QueryClientProvider>,
  );
}

describe('PromptOverrides (task VM-563)', () => {
  it('lists only the project’s own prompts, by name, with whether a global one exists', () => {
    const rows = overridesOf(effective, globals);
    expect(rows.map((r) => [r.name, r.version, r.hasGlobal, r.builderMode, r.agent_editable])).toEqual([
      ['controller', 3, true, false, false],
      ['merge-rules', 2, false, false, true],
      ['test', 4, true, true, false],
    ]);
    expect(overridesOf([prompt('dev', 'global')], globals)).toEqual([]);
  });

  it('shows controller and merge-rules with versions; Reset to global vs Delete', () => {
    const html = render(effective, globals);
    expect(html).toContain('Prompt overrides');
    expect(html).toContain('>controller<');
    expect(html).toContain('>merge-rules<');
    expect(html).toContain('>v3<');
    expect(html).toContain('>v2<');
    expect(html).toContain('builder mode');
    expect(html).toContain('agent-editable');
    expect(html).toContain('project only');
    expect(html.match(/Reset to global/g)).toHaveLength(2);
    expect(html.match(/>Delete</g)).toHaveLength(1);
    // Distinct accessible names per row (the builder above has its own "Reset to global").
    expect(html).toContain('aria-label="Reset controller to global"');
    expect(html).toContain('aria-label="Delete merge-rules"');
    expect(html).not.toContain('>dev<');
  });

  it('empty and loading states', () => {
    expect(render([prompt('dev', 'global')], globals)).toContain('this project runs with the global prompts');
    expect(render(undefined, undefined)).toContain('Loading…');
  });
});
