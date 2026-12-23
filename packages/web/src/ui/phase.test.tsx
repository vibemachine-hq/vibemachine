// The work cycle phase line of `workflow.mode` direct (VM-1787): its words from `GET /projects/:id/next-mode`.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NextModeView } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  nextModeKey,
  phaseText,
  ProjectPhaseLine,
  ReviewQueueLine,
  reviewQueueText,
  ReviewSkippedLine,
  reviewSkippedText,
} from './phase.js';
import { projectStatusItems } from './status.js';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const view = (current: 'dev' | 'merge' | 'test' | 'idle', reason: string, devSince: string | null = null) => ({
  reason,
  phase: { current, dev_since: devSince, max_hours: 4 },
});

describe('work cycle phase (VM-1787)', () => {
  it('names the phase, how long a dev phase runs of its limit, and why the next start waits', () => {
    expect(
      phaseText(view('dev', 'dev phase: waiting for 1 dev run, then merge and test', '2026-12-13T10:48:00Z'), NOW),
    ).toEqual({
      phase: 'dev',
      head: 'Dev phase · 1 h 12 min of 4 h',
      reason: 'waiting for 1 dev run, then merge and test',
      short: '1 h 12 min of 4 h dev phase',
    });
    expect(phaseText(view('merge', 'merge phase: 1 merge run active, then the test phase'), NOW)).toEqual({
      phase: 'merge',
      head: 'Merge phase',
      reason: '1 merge run active, then the test phase',
      short: 'merge phase',
    });
    expect(phaseText(view('test', 'test phase: after the merge phase'), NOW)?.head).toBe('Test phase');
    expect(phaseText(view('dev', 'dev phase: more dev work', '2026-12-13T11:25:00Z'), NOW)?.head).toBe(
      'Dev phase · 35 min of 4 h',
    );
    expect(phaseText(view('idle', 'no work in any mode'), NOW)).toEqual({
      phase: 'idle',
      head: 'Idle',
      reason: 'no work in any mode',
      short: null,
    });
  });

  it('shows nothing in parallel mode (no phase) or before the answer', () => {
    expect(phaseText({ reason: 'dev work is ready' }, NOW)).toBeNull();
    expect(phaseText(undefined, NOW)).toBeNull();
    const client = new QueryClient();
    expect(
      renderToString(
        <QueryClientProvider client={client}>
          <ProjectPhaseLine projectId="p1" />
        </QueryClientProvider>,
      ),
    ).toBe('');
  });

  it('renders the line from the cached answer', () => {
    const client = new QueryClient();
    client.setQueryData(nextModeKey('p1'), view('merge', 'merge phase: a merge task is waiting'));
    const html = renderToString(
      <QueryClientProvider client={client}>
        <ProjectPhaseLine projectId="p1" />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-phase="merge"');
    expect(html.replaceAll('<!-- -->', '')).toContain('Merge phase:</span> a merge task is waiting');
  });
});

describe('review-queue limit (VM-2126)', () => {
  const render = (data: object) => {
    const client = new QueryClient();
    client.setQueryData(nextModeKey('p1'), data);
    return renderToString(
      <QueryClientProvider client={client}>
        <ReviewQueueLine projectId="p1" />
      </QueryClientProvider>,
    ).replaceAll('<!-- -->', '');
  };

  it('says dev is paused with count and limit only while the queue is full, in either mode', () => {
    expect(reviewQueueText({ review_queue: { review: 15, limit: 15, full: true } })).toBe(
      'Dev paused: 15 in review, limit 15',
    );
    expect(reviewQueueText({ review_queue: { review: 3, limit: 15, full: false } })).toBeNull();
    expect(reviewQueueText({})).toBeNull();
    expect(reviewQueueText(undefined)).toBeNull();
    // Parallel mode (no phase) shows it too.
    const html = render({
      mode: 'test',
      reason: 'tasks to verify',
      review_queue: { review: 16, limit: 15, full: true },
    });
    expect(html).toContain('data-testid="project-review-queue-line"');
    expect(html).toContain('Dev paused: 16 in review, limit 15</span> — test runs verify first');
    expect(render({ mode: 'dev', reason: 'dev task ready', review_queue: { review: 2, limit: 15, full: false } })).toBe(
      '',
    );
  });

  it('is an item of the phone status strip', () => {
    const items = projectStatusItems({
      slug: 'shop',
      entry: undefined,
      schedulerOff: false,
      schedulerReason: null,
      down: [],
      liveRuns: 0,
      draining: false,
      blocker: null,
      held: null,
      pausePoints: 0,
      phase: null,
      reviewQueue: 'Dev paused: 15 in review, limit 15',
    });
    expect(items.find((i) => i.key === 'review-queue')).toMatchObject({
      tone: 'yellow',
      short: 'Dev paused',
      text: 'Dev paused: 15 in review, limit 15: test runs verify first',
    });
  });
});

describe('review tasks no test run takes (VM-2175)', () => {
  const skipped = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ key: `VM-${i + 1}`, reason: `VM-${i + 1} waits for VM-99 (blocked)` }));
  const inputs = (list: { key: string; reason: string }[]) =>
    ({ inputs: { review_skipped: list } }) as unknown as Pick<NextModeView, 'inputs'>;

  it('names each skipped task with its reason, at most three and how many more', () => {
    expect(reviewSkippedText(inputs(skipped(1)))?.text).toBe('VM-1 waits for VM-99 (blocked)');
    const many = reviewSkippedText(inputs(skipped(5)))!;
    expect(many.text).toBe(
      'VM-1 waits for VM-99 (blocked); VM-2 waits for VM-99 (blocked); VM-3 waits for VM-99 (blocked); 2 more',
    );
    expect(many.all.split('\n')).toHaveLength(5);
    expect(reviewSkippedText(inputs([]))).toBeNull();
    expect(reviewSkippedText(undefined)).toBeNull();
  });

  it('renders a line in the project header only while some are skipped', () => {
    const render = (data: object) => {
      const client = new QueryClient();
      client.setQueryData(nextModeKey('p1'), data);
      return renderToString(
        <QueryClientProvider client={client}>
          <ReviewSkippedLine projectId="p1" />
        </QueryClientProvider>,
      ).replaceAll('<!-- -->', '');
    };
    const html = render({ mode: null, reason: 'no work in any mode', ...inputs(skipped(1)) });
    expect(html).toContain('data-testid="project-review-skipped-line"');
    expect(html).toContain('Not tested now:</span> VM-1 waits for VM-99 (blocked)');
    expect(render({ mode: 'test', reason: 'tasks to verify' })).toBe('');
  });

  it('is an item of the phone status strip', () => {
    const items = projectStatusItems({
      slug: 'shop',
      entry: undefined,
      schedulerOff: false,
      schedulerReason: null,
      down: [],
      liveRuns: 0,
      draining: false,
      blocker: null,
      held: null,
      pausePoints: 0,
      phase: null,
      reviewSkipped: reviewSkippedText(inputs(skipped(1)))!.text,
    });
    expect(items.find((i) => i.key === 'review-skipped')).toMatchObject({
      tone: 'yellow',
      short: 'Not tested',
      text: 'Not tested now: VM-1 waits for VM-99 (blocked)',
    });
  });
});
