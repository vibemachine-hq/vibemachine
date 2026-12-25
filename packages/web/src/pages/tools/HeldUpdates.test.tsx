import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Node } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HeldUpdate } from './model.js';
import { HeldUpdates } from './HeldUpdates.js';

const update: HeldUpdate = {
  tool: 'lighthouse',
  latest: '1.2.0',
  nodes: [{ node_id: 'node-1', node_name: 'pi5-master', current: '1.1.0' }],
  checked_at: '2026-12-13T00:00:00.000Z',
};

function render(status: 'ready' | 'cordoned' | 'draining' | 'unreachable') {
  const client = new QueryClient();
  client.setQueryData(['nodes', 'list'], [{ id: 'node-1', name: 'pi5-master', status }] as Node[]);
  return renderToString(
    <QueryClientProvider client={client}>
      <HeldUpdates items={[update, { ...update, tool: 'playwright' }]} />
    </QueryClientProvider>,
  );
}

function installButton(html: string) {
  return html.match(/<button\b[^>]*aria-label="Install on pi5-master: lighthouse 1\.2\.0"[^>]*>/)?.[0] ?? '';
}

describe('HeldUpdates', () => {
  it('disables install with a reason when its node is unreachable', () => {
    const html = render('unreachable');

    expect(html).toContain('on pi5-master (unreachable)');
    expect(installButton(html)).toContain('title="pi5-master is unreachable"');
    // What holds for every update is said once (VM-2797).
    expect(html.match(/smoke-tested/g)).toHaveLength(1);
    expect(installButton(html)).toContain('disabled=""');
    expect(html).toContain('Skip 1.2.0');
  });

  it('keeps install available when the target is connected, even if it is cordoned or draining', () => {
    for (const status of ['ready', 'cordoned', 'draining'] as const) {
      const html = render(status);
      expect(html).not.toContain('unreachable');
      expect(html).not.toContain('Checking node connection');
      expect(installButton(html)).not.toContain('disabled=""');
    }
  });
});
