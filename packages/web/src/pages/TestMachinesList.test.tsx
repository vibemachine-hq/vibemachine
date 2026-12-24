// The test machines of a run and of a node (VM-2829): empty, filled, refused (no right) and error.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TestMachine, TestMachineList } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../auth/AuthGate.js';
import { ONLY_OWNER_SEES, TestMachinesCard, TestMachinesView } from './TestMachinesList.js';

const tm = {
  id: 'abcd1234-1',
  run_id: '01JRUN00000000000000ABCDEF',
  node_id: '01JNODE0000000000000000001',
  node: 'deck',
  status: 'running',
  memory_mb: 3072,
  expires_at: new Date(Date.now() + 90 * 60_000).toISOString(),
} as unknown as TestMachine;

const view = (list: Partial<TestMachineList>, of: 'run' | 'node' = 'run', href: string | null = null) =>
  renderToString(
    <MemoryRouter>
      <TestMachinesView
        list={{ items: [], errors: [], ...list }}
        of={of}
        runLink={() => href}
        onRemove={() => undefined}
      />
    </MemoryRouter>,
  );

describe('Test machines (VM-2829)', () => {
  it('lists name, node, memory and expiry with Remove; a node names the run instead', () => {
    const html = view({ items: [tm] });
    for (const text of ['abcd1234-1', 'href="/nodes/01JNODE0000000000000000001"', '3072 MB memory', 'expires in 2 h'])
      expect(html).toContain(text);
    expect(html).toContain('aria-label="Remove abcd1234-1"');
    const onNode = view({ items: [tm] }, 'node', '/projects/shop/runs/x');
    expect(onNode).toContain('href="/projects/shop/runs/x"');
    expect(onNode).toContain('>run 00abcdef<');
  });

  it('says when there is none, and which node did not answer instead of "none"', () => {
    expect(view({})).toContain('This run has no test machine.');
    expect(view({}, 'node')).toContain('No test machine on this node.');
    const failed = view({ errors: [{ node: 'deck', message: 'timeout' }] });
    expect(failed).toMatch(/role="alert"[^>]*>deck did not answer: timeout/);
    expect(failed).not.toContain('has no test machine');
  });

  it('tells everyone but the owner why the list is not shown', () => {
    const qc = new QueryClient();
    qc.setQueryData(ME_KEY, { scope: 'controller' });
    const html = renderToString(
      <QueryClientProvider client={qc}>
        <TestMachinesCard scope={{ run: tm.run_id }} />
      </QueryClientProvider>,
    );
    expect(html).toContain(ONLY_OWNER_SEES);
  });
});
