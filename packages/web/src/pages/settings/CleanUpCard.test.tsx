// Clean up now (VM-2836): never run, running, done, failed, no right; what the result says per kind.
import type { QueryClient } from '@tanstack/react-query';
import type { Job } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { renderInMode } from '../../ui/renderModes.js';
import { CleanUpCard, cleanUpKept, cleanUpLines, GC_JOBS_KEY } from './CleanUpCard.js';

const job = (status: Job['status'], over: Partial<Job> = {}) =>
  ({
    id: `J-${status}`,
    kind: 'gc',
    status,
    progress: { percent: 60, message: 'activity log' },
    result: null,
    error: null,
    created_at: '2026-12-24T01:00:00Z',
    ended_at: status === 'running' || status === 'queued' ? null : '2026-12-24T01:01:00Z',
    ...over,
  }) as Job;
const result = {
  idempotency_keys_purged: 0,
  history_purged: { task: 1200, project: 3 },
  events_purged: 12480,
  artifacts: { removed: 4, bytes: 5 * 1024 ** 2, kept_for_open_tasks: 2 },
  transcripts: { removed: 7, kept_for_open_tasks: 1, compressed: 0, sessions_pruned: 6, sessions_pending: 1 },
  node_history_purged: { '1m': 10, '15m': 1 },
  master_history_purged: { '1m': 5 },
  memory: { retired: 3, deleted: 0 },
};
const show = (jobs: Job[] | null, scope = 'owner', more?: (c: QueryClient) => void) =>
  renderInMode(<CleanUpCard />, 'expert', {
    seed: (c) => {
      c.setQueryData(ME_KEY, { scope });
      if (jobs) c.setQueryData(GC_JOBS_KEY, jobs);
      more?.(c);
    },
  });
const button = (html: string) => /<button[^>]*>[^<]*<\/button>/.exec(html)![0];

describe('what a clean-up removed', () => {
  it('one line per kind, sums over entities and buckets, the size where it is known', () => {
    expect(cleanUpLines(result).map((l) => [l.label, l.count, l.bytes])).toEqual([
      ['Activity log entries', 12480, undefined],
      ['Old versions in the history', 1203, undefined],
      ['Transcripts of runs', 7, undefined],
      ['Provider sessions on nodes', 6, undefined],
      ['Expired artifacts', 4, 5 * 1024 ** 2],
      ['Retired memory entries', 0, undefined],
      ['Old measurements (nodes, master, database)', 16, undefined],
      ['Expired request keys', 0, undefined],
    ]);
    // The activity log is kept for good: the job says nothing about it.
    expect(cleanUpLines({ history_purged: {} }).map((l) => l.label)).not.toContain('Activity log entries');
    expect(cleanUpKept(result)).toBe('3 kept for open tasks; 1 provider sessions wait for their node.');
    expect(cleanUpKept({})).toBeNull();
  });
});

describe('Clean up now', () => {
  it('empty: loading, then no clean-up yet', () => {
    expect(show(null)).toContain('Loading…');
    const html = show([]);
    expect(html).toContain('No clean-up has run on this master yet.');
    expect(button(html)).not.toContain('disabled=""');
  });

  it('a running one blocks a second start and shows its step beside the last result', () => {
    const html = show([job('running'), job('succeeded', { result })]);
    expect(button(html)).toMatch(/disabled=""[^>]*>Cleaning up…/);
    expect(html).toContain('Cleaning up: 60%, activity log');
    expect(html).toContain('/activity/jobs?job=J-running');
    expect(html).toContain('12,480');
    expect(show([job('queued')])).toContain('Waiting for other jobs to finish.');
  });

  it('filled: only the kinds something was removed of, with a link to the job', () => {
    const html = show([job('succeeded', { result })]);
    for (const s of ['Activity log entries', '12,480', '4 · 5 MB', '/activity/jobs?job=J-succeeded'])
      expect(html.replace(/<!-- -->/g, '')).toContain(s);
    expect(html).not.toContain('Retired memory entries');
    expect(show([job('succeeded', { result: { events_purged: 0 } })])).toContain('nothing was past its limit');
  });

  it('error: a failed clean-up and a list that cannot be read say why', () => {
    const html = show([job('failed', { error: 'disk I/O error' })]);
    expect(html).toContain('The last clean-up failed');
    expect(html).toContain('disk I/O error');
    const broken = show(null, 'owner', (c) => {
      c.setDefaultOptions({ queries: { retryOnMount: false } });
      c.getQueryCache()
        .build(c, { queryKey: GC_JOBS_KEY })
        .setState({ status: 'error', error: new Error('no connection'), fetchStatus: 'idle' });
    });
    expect(broken).toMatch(/no connection/i);
  });

  it('refused: disabled with the reason for others than the owner', () => {
    const html = show([], 'controller:shop');
    expect(button(html)).toContain('disabled=""');
    expect(html).toContain('Only the owner starts a clean-up.');
  });
});
