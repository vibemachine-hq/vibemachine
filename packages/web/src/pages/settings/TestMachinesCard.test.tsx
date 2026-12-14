// Test machines card in a project's Danger zone (task VM-664).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument, Node, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { NODE_TEST_MACHINES_TEXT, TestMachinesCard, testMachineNodes, testMachinesOf } from './TestMachinesCard.js';

const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
const doc = (data: object, on: boolean) =>
  ({
    layer: 'project',
    project_id: 'P1',
    data,
    version: 3,
    effective: { test_machines: { enabled: on } },
  }) as unknown as ConfigDocument;
const node = (name: string, allow: boolean) =>
  ({ name, effective_settings: { 'runtime.allow_test_machines': allow } }) as unknown as Node;

function render(d: ConfigDocument, nodes: Node[] | undefined) {
  const c = new QueryClient();
  if (nodes) c.setQueryData(['nodes', 'list', 'test-machines'], nodes);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={c}>
        <TestMachinesCard project={project} doc={d} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('TestMachinesCard (task VM-664)', () => {
  it('state: on/off and whether the project sets it itself; nodes that allow test machines', () => {
    expect(testMachinesOf(doc({}, false))).toEqual({ on: false, own: false });
    expect(testMachinesOf(doc({ test_machines: { enabled: true } }, true))).toEqual({ on: true, own: true });
    expect(testMachinesOf(doc({}, true))).toEqual({ on: true, own: false });
    expect(testMachinesOf(undefined)).toEqual({ on: false, own: false });
    expect(testMachineNodes([node('pi', false), node('steamdeck', true)])).toEqual(['steamdeck']);
    // The confirmation quotes the node setting's own text.
    expect(NODE_TEST_MACHINES_TEXT).toContain('throwaway privileged test machines');
  });

  it('off: one line with Turn on, no warning or switch until it is turned on (VM-1740)', () => {
    const html = render(doc({}, false), [node('pi', false)]);
    expect(html).toContain('data-testid="test-machines-off"');
    expect(html).toContain('Test machines');
    expect(html).toContain('aria-label="Turn on test machines"');
    expect(html).not.toContain('systemd as PID 1');
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain('>test machines<');
  });

  it('on, set here: the warning, both switches, an owner-only switch', () => {
    const html = render(doc({ test_machines: { enabled: true } }, true), []);
    expect(html).toContain('systemd as PID 1');
    expect(html).toContain('outside any egress policy');
    expect(html).toContain('test_machines.enabled');
    expect(html).toContain('Both switches must be on');
    expect(html).toContain('No node allows test machines yet');
    expect(html).toContain('Only you can change this');
    expect(html).toMatch(/role="switch"[^>]*aria-checked="true"|aria-checked="true"[^>]*role="switch"/);
  });

  it('on: the badge and the nodes that allow it; loading nodes says so', () => {
    const html = render(doc({ test_machines: { enabled: true } }, true), [node('pi', false), node('steamdeck', true)]);
    expect(html).toContain('>test machines<');
    expect(html).toContain('steamdeck');
    expect(html).toContain('Runs can get one only there.');
    expect(render(doc({}, true), undefined)).toContain('Checking which nodes allow test machines');
    // On globally: the switch is not the project's to turn off.
    expect(render(doc({}, true), [])).toContain('On for all projects in the global settings.');
  });
});
