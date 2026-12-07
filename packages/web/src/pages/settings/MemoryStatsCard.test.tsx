// Memory from data card (task VM-442): per-mode peaks, the current request/limit, the suggestion and Apply.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument, Project, ProjectMemoryStats } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { currentMemory, MemoryStatsCard, memorySetBy, overrideText } from './MemoryStatsCard.js';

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

  it("each mode's measured default and which config layer overrides it (VM-980)", () => {
    const explain = (request: string, limit: string) =>
      ({
        ...doc(2048, null),
        explain: [
          { path: 'resources.requests.memory_mb', value: 2048, source: request, overridden: [] },
          { path: 'resources.limits.memory_mb', value: null, source: limit, overridden: [] },
        ],
      }) as unknown as ConfigDocument;
    const stats: ProjectMemoryStats = {
      ...STATS,
      modes: [
        { ...STATS.modes[0]!, suggestion: { request_mb: 1408, limit_mb: 3712 } },
        { mode: 'controller', runs: 2, p50_mb: 300, p95_mb: 400, max_mb: 400, oom: 0, suggestion: null },
      ],
    };
    // Nothing set: the defaults apply, no override line; Now follows the mode's default.
    const free = render(stats, explain('default', 'default'));
    expect(free).toContain('Default req / limit');
    expect(free).toMatch(/1\.4 GB<\/span><span[^>]*> \/ <\/span><span[^>]*>3\.6 GB/);
    expect(free).toContain('Fewer than 5 measured runs of this mode');
    expect(free).not.toContain('memory-override');
    expect(free).not.toContain('line-through');
    expect(free).toContain('the mode&#x27;s default');
    // The project sets the request: struck through, and the line says so.
    expect(memorySetBy(explain('project', 'default'))).toEqual({ request: 'project', limit: null });
    const over = render(stats, explain('project', 'default'));
    expect(over).toContain('memory-override');
    expect(over).toContain('Overridden by the project config');
    expect(over).toContain(
      'The project config sets the request: runs of every mode get it instead of the measured request; the measured limit still applies.',
    );
    expect(overrideText({ request: 'global', limit: 'global' })).toBe(
      'The global config sets the request and limit: runs of every mode get it instead of the measured request and limit.',
    );
    expect(overrideText({ request: 'project', limit: 'global' })).toContain(
      'The project config sets the request, the global config the limit: ',
    );
    expect(overrideText({ request: null, limit: null })).toBeNull();
  });
});
