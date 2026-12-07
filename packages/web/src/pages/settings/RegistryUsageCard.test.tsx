// Settings › Registry › Usage and cleanup (task VM-318): the summary, per-project rows with the beyond-policy pill,
// the last cleanup (succeeded / failed), Show all for long lists, not configured and a failed measurement.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RegistryUsage } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { REGISTRY_USAGE_KEY, RegistryUsageCard, USAGE_ROWS, usageSummary } from './RegistryUsageCard.js';

const row = (slug: string, name: string, over: Partial<RegistryUsage['projects'][number]> = {}) => ({
  project_id: `01P${slug.toUpperCase()}`,
  slug,
  name,
  registry: 'registry.example.com',
  images: 2,
  versions: 4,
  size_bytes: 1_600_000_000,
  beyond_policy: 0,
  beyond_policy_bytes: 0,
  ...over,
});

const usage = (over: Partial<RegistryUsage> = {}): RegistryUsage => ({
  configured: true,
  reason: null,
  message: null,
  keep: 2,
  projects: [
    row('shop', 'Shop', {
      images: 3,
      versions: 6,
      size_bytes: 2_100_000_000,
      beyond_policy: 2,
      beyond_policy_bytes: 4e8,
    }),
    row('kvartyrna', 'Квартирна бухгалтерія'),
  ],
  total_bytes: 3_700_000_000,
  checked_at: new Date(Date.now() - 8 * 60_000).toISOString(),
  error: null,
  last_cleanup: {
    id: '01JOBCLEAN',
    status: 'succeeded',
    created_at: new Date().toISOString(),
    ended_at: new Date().toISOString(),
    error: null,
    deleted: 9,
    freed_bytes: 2_400_000_000,
  },
  ...over,
});

function render(data: RegistryUsage) {
  const client = new QueryClient();
  client.setQueryData(REGISTRY_USAGE_KEY, data);
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RegistryUsageCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('RegistryUsageCard (task VM-318)', () => {
  it('summary, rows with links and the beyond-policy pill, the last cleanup with its log, Run now and Prune…', () => {
    const t = text(render(usage()));
    expect(usageSummary(usage())).toBe('2 projects · 5 images · 10 versions · 3.7 GB');
    expect(t).toContain('2 projects · 5 images · 10 versions · 3.7 GB');
    expect(t).toContain('measured 8 min');
    expect(t).toContain('Cleanup daily at 03:30');
    expect(t).toContain('succeeded');
    expect(t).toContain('deleted 9 versions · freed 2.4 GB');
    expect(t).toContain('2 beyond policy');
    expect(t).toMatch(/2 versions beyond the policy — the next cleanup deletes them ?\./);
    expect(t).toContain('Квартирна бухгалтерія');
    expect(t).toContain('Run now');
    expect(t).toContain('Prune…');
    const html = render(usage());
    expect(html).toContain('href="/projects/shop"');
    expect(html).toContain('href="/activity/jobs?job=01JOBCLEAN"');
  });

  it('the built-in store: only when the server sends it; leftover data of an unused store says so (VM-388)', () => {
    expect(text(render(usage()))).not.toContain('built-in registry');
    expect(text(render(usage({ builtin: { bytes: 2_000_000_000, blobs: 40, in_use: true } })))).toContain(
      'built-in registry on disk: 2.0 GB',
    );
    expect(text(render(usage({ builtin: { bytes: 310_000_000, blobs: 9, in_use: false } })))).toContain(
      'built-in registry (not in use) still on disk: 310 MB',
    );
  });

  it('a failed cleanup says why; a failed measurement keeps the measured rows; long lists show 12 first', () => {
    const many = Array.from({ length: USAGE_ROWS + 3 }, (_, i) => row(`p${i}`, `Project ${i}`));
    const t = text(
      render(
        usage({
          projects: many,
          error: 'registry.example.com: the registry refused the credentials (token 401)',
          last_cleanup: { ...usage().last_cleanup!, status: 'failed', error: 'the registry could not be listed' },
        }),
      ),
    );
    expect(t).toContain('the registry could not be listed · nothing deleted');
    expect(t).toContain('Measuring failed: registry.example.com: the registry refused the credentials (token 401)');
    expect(t).toContain('The values below are the ones measured.');
    expect(t).toContain(`Show all ${USAGE_ROWS + 3}`);
    expect(t).toContain(`Project ${USAGE_ROWS - 1}`);
    expect(t).not.toContain(`Project ${USAGE_ROWS + 1}`);
  });

  it('not configured: explains it, no Prune; nothing measured yet', () => {
    const t = text(
      render(
        usage({
          configured: false,
          reason: 'not_configured',
          message: 'no container registry is configured (kind none): every node keeps its own images',
          projects: [],
          total_bytes: 0,
          last_cleanup: null,
        }),
      ),
    );
    expect(t).toContain('Needs a usable registry (see Container registry above).');
    expect(t).not.toContain('Prune…');
    expect(text(render(usage({ projects: [], total_bytes: 0, last_cleanup: null })))).toContain(
      'No project images in the registry yet.',
    );
  });
});
