// Settings › Diagnostics › Git proxy (task VM-857): active and queued operations, limits and counters render.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitProxyStats } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { byteSize, GIT_PROXY_KEY, GitProxyCard } from './GitProxyCard.js';

const now = new Date().toISOString();
const stats = (over: Partial<GitProxyStats> = {}): GitProxyStats => ({
  limits: { max_active: 4, max_queued: 50, queue_wait_s: 600, op_timeout_min: 30 },
  active: 0,
  queued: 0,
  peak_active: 0,
  peak_queued: 0,
  wait_ms: { last: 0, max: 0 },
  bytes_down: 0,
  bytes_up: 0,
  totals: {
    served: 0,
    errors: 0,
    queued: 0,
    rejected_full: 0,
    wait_timeouts: 0,
    op_timeouts: 0,
    aborted_waiting: 0,
  },
  since: now,
  operations: [],
  ...over,
});

function render(data?: GitProxyStats) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (data) qc.setQueryData(GIT_PROXY_KEY, data);
  return renderToString(
    <QueryClientProvider client={qc}>
      <StaticRouter location="/settings/diagnostics">
        <GitProxyCard />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('GitProxyCard (VM-857)', () => {
  it('shows loading before the first answer', () => {
    expect(render()).toContain('Loading…');
  });

  it('shows an idle proxy with free slots', () => {
    const html = render(stats({ totals: { ...stats().totals, served: 12 }, bytes_down: 3 * 1024 * 1024 }));
    expect(html).toContain('Git proxy');
    expect(html).toContain('free slots');
    expect(html).toContain('0 / 4');
    expect(html).toContain('0 / 50');
    expect(html).toContain('3.0 MiB');
    expect(html).not.toContain('running</');
  });

  it('lists running and waiting operations with their runs', () => {
    const op = (id: number, state: 'active' | 'queued', repo: string) => ({
      id,
      run_id: `01RUN000000000000000000${id}ABCD`,
      project: 'vibe-machine',
      repo,
      service: 'upload-pack' as const,
      state,
      since: now,
      seconds: 75,
      bytes_down: 5 << 20,
      bytes_up: 0,
    });
    const html = render(
      stats({
        active: 4,
        queued: 2,
        peak_active: 4,
        peak_queued: 3,
        wait_ms: { last: 1200, max: 64_000 },
        operations: [op(1, 'active', 'workspace'), op(2, 'queued', 'internal')],
      }),
    );
    expect(html).toContain('2 waiting');
    expect(html).toContain('4 / 4');
    expect(html).toMatch(/data-entity="project" href="\/projects\/vibe-machine"[^>]*>vibe-machine<\/a>\/workspace/);
    expect(html).toContain('running');
    expect(html).toContain('waiting');
    expect(html).toContain('clone/fetch');
    // The run opens its page in its project (VM-2163).
    expect(html).toContain('href="/projects/vibe-machine/runs/01RUN0000000000000000001ABCD"');
    expect(html).toContain('1 min 15 s · 5.0 MiB');
    expect(html).toContain('longest wait 1 min 4 s');
  });

  it('formats byte sizes', () => {
    expect(byteSize(12)).toBe('12 B');
    expect(byteSize(312 * 1024)).toBe('312 KiB');
    expect(byteSize(1.5 * 1024 ** 3)).toBe('1.50 GiB');
  });
});
