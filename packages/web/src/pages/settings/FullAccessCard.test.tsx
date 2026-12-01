// Full machine access card in a project's Danger zone (task VM-36).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument, Node, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { allowingNodes, FullAccessCard, fullAccessOf } from './FullAccessCard.js';

const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
const doc = (data: object, full: boolean) =>
  ({
    layer: 'project',
    project_id: 'P1',
    data,
    version: 3,
    effective: { full_access: full },
  }) as unknown as ConfigDocument;
const node = (name: string, allow: boolean) =>
  ({ name, effective_settings: { 'runtime.allow_full_access': allow } }) as unknown as Node;

function render(d: ConfigDocument, nodes: Node[]) {
  const c = new QueryClient();
  c.setQueryData(['nodes', 'list', 'full-access'], nodes);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={c}>
        <FullAccessCard project={project} doc={d} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('FullAccessCard (task VM-36)', () => {
  it('state: on/off and whether the project sets it itself; nodes that allow it', () => {
    expect(fullAccessOf(doc({}, false))).toEqual({ on: false, own: false });
    expect(fullAccessOf(doc({ full_access: true }, true))).toEqual({ on: true, own: true });
    expect(fullAccessOf(doc({}, true))).toEqual({ on: true, own: false });
    expect(allowingNodes([node('pi', false), node('box', true)])).toEqual(['box']);
  });

  it('off with no allowing node: the warning, both runtimes explained, and the hint to allow a node', () => {
    const html = render(doc({}, false), [node('pi', false)]);
    expect(html).toContain('Full machine access');
    expect(html).toContain('prompt-injected');
    expect(html).toContain('changes vanish with each container unless you move them into .vibemachine/Dockerfile');
    expect(html).toContain('passwordless sudo');
    expect(html).toContain('No node allows it yet');
    expect(html).not.toContain('>full access<');
  });

  it('on: the badge and the nodes runs go to', () => {
    const html = render(doc({ full_access: true }, true), [node('pi', false), node('box', true)]);
    expect(html).toContain('>full access<');
    expect(html).toContain('box');
    expect(html).toContain('Runs go only there.');
  });
});
