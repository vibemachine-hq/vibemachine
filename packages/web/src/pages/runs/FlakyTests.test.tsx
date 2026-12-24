// Flaky-test card (VM-1671): reports per day and per test in 30 days, the summary, the list with task, mark and toggle.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FlakyTest } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FlakyList, FlakyTestsCard, FlakyTrend, flakyKey, flakySummary, flakyWindow } from './FlakyTests.js';

const NOW = Date.parse('2026-12-12T15:00:00.000Z');
const test = (over: Partial<FlakyTest>): FlakyTest => ({
  id: 'F1',
  project_id: 'P1',
  file: 'e2e/screens-chat.spec.ts',
  name: 'chat: controller chat status bar',
  occurrences: 1,
  first_seen_at: '2026-12-01T10:00:00.000Z',
  last_seen_at: '2026-12-01T10:00:00.000Z',
  runs: [],
  seen: [],
  last_error: null,
  task_id: null,
  task_key: null,
  quarantined: false,
  quarantined_by: null,
  quarantined_at: null,
  quarantine_reason: null,
  ...over,
});

const chat = test({
  occurrences: 5,
  // Two reports before the window (31 days ago and more), three in it: two today, one 10 days ago.
  seen: [
    '2026-10-01T10:00:00.000Z',
    '2026-11-11T23:59:00.000Z',
    '2026-12-02T08:00:00.000Z',
    '2026-12-12T01:00:00.000Z',
    '2026-12-12T14:00:00.000Z',
  ],
  last_seen_at: '2026-12-12T14:00:00.000Z',
  task_id: 'T1',
  task_key: 'VM-1668',
});
const unit = test({
  id: 'F2',
  file: 'packages/master/test/runs.test.ts',
  name: 'runs › retries',
  occurrences: 1,
  seen: ['2026-12-11T09:00:00.000Z'],
  last_seen_at: '2026-12-11T09:00:00.000Z',
  quarantined: true,
  quarantine_reason: 'timer race, VM-1700',
});
const old = test({
  id: 'F3',
  name: 'gone',
  seen: ['2026-09-01T00:00:00.000Z'],
  last_seen_at: '2026-09-01T00:00:00.000Z',
});

const withClient = (node: ReactNode, owner = false) => {
  const c = new QueryClient();
  c.setQueryData(['auth', 'me'], { scope: owner ? 'owner' : 'run' });
  return renderToString(<QueryClientProvider client={c}>{node}</QueryClientProvider>);
};

describe('flaky-test card (VM-1671)', () => {
  it('counts reports per UTC day and per test in the last 30 days, most reports first', () => {
    const w = flakyWindow([unit, chat, old], NOW);
    expect(w.days).toHaveLength(30);
    expect(w.days[0]!.day).toBe('2026-11-13');
    expect(w.days.at(-1)).toEqual({ day: '2026-12-12', reports: 2 });
    expect(w.days.find((d) => d.day === '2026-12-02')!.reports).toBe(1);
    expect(w.days.find((d) => d.day === '2026-12-11')!.reports).toBe(1);
    expect(w.days.reduce((n, d) => n + d.reports, 0)).toBe(4);
    expect(w.tests.map((t) => [t.test.id, t.reports])).toEqual([
      ['F1', 3],
      ['F2', 1],
    ]);
    expect(w.reports).toBe(4);
    expect(w.quarantined.map((t) => t.test.id)).toEqual(['F2']);
    expect(flakySummary(w)).toBe('4 reports of 2 tests · 1 quarantined');
    expect(flakySummary(flakyWindow([], NOW))).toBe('no flaky tests');
    expect(flakySummary(flakyWindow([old], NOW))).toBe('no flaky tests');
  });

  it('draws one bar per day with a report, the counts in its label and on hover', () => {
    const html = renderToString(<FlakyTrend days={flakyWindow([chat, unit], NOW).days} />);
    expect(html.match(/data-testid="flaky-bar"/g)).toHaveLength(3);
    expect(html).toContain('Reports per day, last 30 days');
    expect(html).toContain('aria-label="Reports per day: 2026-12-02 1, 2026-12-11 1, 2026-12-12 2"');
    expect(html).toContain('title="2026-12-12: 2"');
    expect(html).toContain('height:100%');
  });

  it('lists the tests with their task and quarantine mark; only the owner gets the toggle', () => {
    const w = flakyWindow([chat, unit], NOW);
    const read = withClient(<FlakyList projectId="P1" w={w} owner={false} />);
    expect(read).toContain('chat: controller chat status bar');
    expect(read).toContain('e2e/screens-chat.spec.ts');
    expect(read).toContain('3 in 30 days · 5 in all');
    expect(read).toContain('VM-1668');
    expect(read).toContain('quarantined');
    expect(read).toContain('title="timer race, VM-1700"');
    expect(read).not.toContain('Quarantine</button>');
    const own = withClient(<FlakyList projectId="P1" w={w} owner />, true);
    expect(own).toContain('aria-label="Quarantine chat: controller chat status bar"');
    expect(own).toContain('aria-label="Lift quarantine of runs › retries"');
    expect(withClient(<FlakyList projectId="P1" w={flakyWindow([], NOW)} owner />)).toContain(
      'No test failed and passed on the rerun.',
    );
  });

  it('lists every quarantined test: one calm for weeks and one below the ten most flaky (VM-2674)', () => {
    const seen = (n: number) => Array.from({ length: n }, () => '2026-12-10T10:00:00.000Z');
    const many = Array.from({ length: 12 }, (_, i) =>
      test({ id: `M${i}`, name: `number ${i}.`, seen: seen(12 - i), quarantined: i === 11 }),
    );
    const calm = { ...old, name: 'calm for weeks', quarantined: true };
    const html = withClient(<FlakyList projectId="P1" w={flakyWindow([...many, calm], NOW)} owner />, true);
    expect(html).toContain('Show all 12 tests');
    expect(html).toContain('Also quarantined · 2');
    expect(html).toContain('aria-label="Lift quarantine of number 11."');
    expect(html).toContain('aria-label="Lift quarantine of calm for weeks"');
    expect(html).toContain('0 in 30 days · 1 in all · last ');
    expect(html).not.toContain('number 10.');
    const quiet = withClient(<FlakyList projectId="P1" w={flakyWindow([calm], NOW)} owner />, true);
    expect(quiet).toContain('No test failed and passed on the rerun in the last 30 days.');
    expect(quiet).toContain('Quarantined · 1');
    expect(quiet).toContain('aria-label="Lift quarantine of calm for weeks"');
  });

  it('renders collapsed with the summary from the cached registry', () => {
    const c = new QueryClient();
    c.setQueryData(flakyKey('P1'), { items: [chat, unit], next_cursor: null });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <FlakyTestsCard projectId="P1" now={() => NOW} />
      </QueryClientProvider>,
    );
    expect(html).toContain('Flaky tests · last 30 days');
    expect(html).toContain('4 reports of 2 tests · 1 quarantined');
    expect(html).toContain('aria-expanded="false"');
  });
});
