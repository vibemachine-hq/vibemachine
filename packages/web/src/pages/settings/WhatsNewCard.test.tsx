// Settings › Updates & backups › What's new (task VM-1024): updates newest first with their tasks by milestone, the
// baseline line, the empty state and an error.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MasterUpdate, MasterUpdateTask } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { buildText, byMilestone, MASTER_UPDATES_KEY, smokeLabel, updateSummary, WhatsNewCard } from './WhatsNewCard.js';

const ID = (n: number) => `01M97Z${String(n).padStart(20, '0')}`;
const at = new Date(Date.now() - 3_600_000).toISOString();
const task = (n: number, over: Partial<MasterUpdateTask> = {}): MasterUpdateTask => ({
  id: ID(n),
  key: `VM-${n}`,
  title: `Task ${n}`,
  type: 'feature',
  priority: 2,
  status: 'review',
  milestone: null,
  ...over,
});
const M5 = { id: ID(500), key: 'M5', title: 'Web UI' };
const baseline: MasterUpdate = {
  id: ID(1),
  at,
  from: null,
  to: { version: '0.4.0', commit: 'a1'.repeat(20), built_at: null },
  source: 'none',
  project: null,
  repo: null,
  merges: 0,
  tasks: [],
  inbox_id: null,
  smoke: null,
};
const update: MasterUpdate = {
  id: ID(2),
  at,
  from: baseline.to,
  to: { version: '0.4.1', commit: 'b2'.repeat(20), built_at: null },
  source: 'merges',
  project: { id: ID(900), slug: 'vibe-machine', name: 'VibeMachine' },
  repo: 'workspace',
  merges: 3,
  tasks: [
    task(1126, { type: 'bug', priority: 1, title: 'Flaky e2e — 日本語のタイトルも折り返す' }),
    task(1006, { milestone: M5, title: 'Activity, Jobs and History as tabs' }),
    task(1024),
  ],
  inbox_id: ID(3),
  smoke: null,
};

function render(data?: MasterUpdate[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (data) qc.setQueryData(MASTER_UPDATES_KEY, { items: data });
  return renderToString(
    <QueryClientProvider client={qc}>
      <StaticRouter location="/settings?section=updates">
        <WhatsNewCard />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe("What's new card (VM-1024)", () => {
  it('lists the newest update open with its tasks by milestone (no milestone last) and links, then the baseline', () => {
    const html = render([update, baseline]);
    expect(html).toContain('0.4.0 (a1a1a1a1) → 0.4.1 (b2b2b2b2)');
    expect(html).toContain('3 tasks · 1 fix · 3 merges');
    expect(html).toContain('3 merges into VibeMachine · workspace');
    expect(html).toContain('href="/projects/vibe-machine/board?task=VM-1126"');
    expect(html).toContain('日本語のタイトルも折り返す');
    expect(html.indexOf('M5 · Web UI')).toBeLessThan(html.indexOf('No milestone'));
    expect(html).toContain('first recorded start');
    expect(html).toMatch(/<details open=""/);
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it('shows the baseline only as no update yet, and loading before the data', () => {
    expect(render([baseline])).toContain('No update since this master first started on 0.4.0 (a1a1a1a1)');
    expect(render([])).toContain('After the next master update');
    expect(render()).toContain('Loading…');
  });

  it('formats builds, summaries and groups', () => {
    expect(buildText({ version: '0.4.0', commit: null, built_at: null })).toBe('0.4.0');
    expect(updateSummary({ ...update, source: 'none', tasks: [] })).toBe(
      'no task list: its commit is no merge VibeMachine made',
    );
    expect(updateSummary({ ...update, tasks: [task(1)], merges: 1 })).toBe('1 task · 1 merge');
    expect(byMilestone(update.tasks).map((g) => [g.label, g.tasks.map((t) => t.key)])).toEqual([
      ['M5 · Web UI', ['VM-1006']],
      ['No milestone', ['VM-1126', 'VM-1024']],
    ]);
  });
});

describe("What's new smoke check (VM-1132)", () => {
  const check = (name: string, ok = true, error: string | null = null) => ({
    name,
    path: name.split(' ')[1] ?? '/',
    ok,
    status: ok ? 200 : 500,
    ms: 3,
    error,
  });
  const passed = {
    ok: true,
    checks: [check('page /'), check('page /inbox'), check('api health')],
    web_build: 'web-abc123',
    at,
  };
  const failed = {
    ok: false,
    checks: [check('page /'), check('page /inbox', false, 'HTTP 500'), check('api health')],
    web_build: null,
    at,
  };

  it('shows a passed pill and the checks with the web build', () => {
    const html = render([{ ...update, smoke: passed }, baseline]);
    expect(html).toContain('smoke passed');
    expect(html).toContain('Smoke check passed');
    expect(html).toContain('3 of 3 checks passed');
    expect(html).toContain('web build web-abc123');
    expect(html).not.toContain('smoke failed');
  });

  it('shows a failed pill and each failed check with why', () => {
    const html = render([{ ...update, smoke: failed }, baseline]);
    expect(html).toContain('smoke failed');
    expect(html).toContain('Smoke check failed');
    expect(html).toContain('1 of 3 checks failed');
    expect(html).toContain('page /inbox');
    expect(html).toContain('HTTP 500');
    expect(html).not.toContain('HTTP 500 · HTTP 500');
    expect(smokeLabel(failed)).toBe('1 of 3 checks failed');
  });

  it('shows nothing about a smoke check that did not run', () => {
    const html = render([update, baseline]);
    expect(html).not.toContain('smoke');
  });
});
