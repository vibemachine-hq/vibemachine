// Memory from data card (task VM-442): per-mode peaks, the current request/limit, the suggestion and Apply.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument, Project, ProjectMemoryStats } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { currentMemory, MemoryStatsCard } from './MemoryStatsCard.js';

const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
const doc = (request: number | null, limit: number | null) =>
  ({
    data: {},
    version: 2,
    effective: { resources: { requests: { memory_mb: request }, limits: { memory_mb: limit } } },
  }) as unknown as ConfigDocument;
const STATS: ProjectMemoryStats = {
  last: 50,
  modes: [{ mode: 'dev', runs: 6, p50_mb: 1100, p95_mb: 2900, max_mb: 3100, oom: 1 }],
  overall: { runs: 6, p50_mb: 1100, p95_mb: 2900, max_mb: 3100, oom: 1 },
  suggestion: { request_mb: 1408, limit_mb: 3712 },
  reason: null,
};

function render(stats: ProjectMemoryStats, d: ConfigDocument) {
  const c = new QueryClient();
  c.setQueryData(['memory-stats', 'P1'], stats);
  return renderToString(
    <QueryClientProvider client={c}>
      <MemoryStatsCard project={project} doc={d} />
    </QueryClientProvider>,
  );
}

describe('MemoryStatsCard (task VM-442)', () => {
  it('shows peaks per mode, now vs suggested, and Apply', () => {
    expect(currentMemory(doc(2048, null))).toEqual({ request: 2048, limit: null });
    const html = render(STATS, doc(2048, null));
    expect(html).toContain('aria-label="Peak memory per mode"');
    expect(html).toContain('killed for their memory limit');
    expect(html).toContain('3.0 GB'); // max 3100 MB
    expect(html).toMatch(/Now: request <b[^>]*>2\.0 GB<\/b>, limit.*automatic/);
    expect(html).toContain('memory-suggestion');
    expect(html).toContain('>Apply<');
    // Already applied: the button says so.
    expect(render(STATS, doc(1408, 3712))).toContain('>Applied<');
  });

  it('without measurements or with too few runs it says why', () => {
    // One sentence for the empty case, no 'last 50 runs' header and no '0 of the last 0' reason (VM-427).
    const none = render({ ...STATS, modes: [], overall: null, suggestion: null, reason: 'x' }, doc(2048, null));
    expect(none).toContain('No run of this project has measured its peak memory yet; a suggestion needs 5 such runs.');
    expect(none).not.toContain('last 50 runs');
    expect(none).not.toContain('>x<');
    const few = render(
      { ...STATS, suggestion: null, reason: '2 of the last 2 ended runs measured …' },
      doc(2048, null),
    );
    expect(few).toContain('2 of the last 2 ended runs measured');
    expect(few).not.toContain('>Apply<');
  });
});
