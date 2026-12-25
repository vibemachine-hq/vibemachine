// Usage page › where the money goes (task VM-1009): work vs sessions, the one spending table with links (VM-2777) and
// the most expensive runs with their task, lane and account links.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, UsageBreakdown, UsageGroup } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { ComparableContext } from './period.js';
import { groupHref, shareLabel, SpendSection, spendKey, splitParts } from './SpendSection.js';

const SINCE = '2026-12-01T00:00:00.000Z';
const PREV = { since: '2026-11-01T00:00:00.000Z', until: SINCE };
const P = { id: '01PROJ00000000000000000001', slug: 'shop', name: 'Shop', internal: false } as Project;
const G = { id: '01PROJ00000000000000000002', slug: 'vibem-global', name: 'Global', internal: true } as Project;
const counters = (cost: number) => ({
  input: 1000,
  output: 100,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
  requests: 3,
  cost_usd: cost,
  unpriced: 0,
});
type Row = UsageBreakdown['groups'][number];
const row = (key: string | null, label: string, cost: number, share: number, over: Partial<Row> = {}): Row => ({
  key,
  label,
  runs: 2,
  share,
  ...counters(cost),
  ...over,
});
const report = (group_by: UsageGroup, groups: Row[], rest: UsageBreakdown['rest'] = null): UsageBreakdown => ({
  since: SINCE,
  until: '2026-12-08T00:00:00.000Z',
  group_by,
  kind: 'all',
  groups,
  rest,
  totals: counters(10),
  work: counters(7.5),
  sessions: counters(2.5),
});

function render(path: string, data: Array<[UsageGroup, UsageBreakdown, number]>, kind = 'all', comparable = true) {
  const c = new QueryClient();
  c.setQueryData(PROJECTS_KEY, [P]);
  c.setQueryData(['accounts', 'list'], [{ id: '01ACC', name: 'claude-main', color: 3 }]);
  c.setQueryData([...PROJECTS_KEY, 'with-internal'], [P, G]);
  for (const [g, b, limit] of data)
    c.setQueryData(spendKey(g, g === 'run' ? 'all' : (kind as never), { since: SINCE, until: null }, null, limit), b);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <ComparableContext value={comparable}>
          <SpendSection
            win={{ since: SINCE, until: null }}
            prev={PREV}
            vs="the previous 7 days"
            slug=""
            project={null}
          />
        </ComparableContext>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

const ctx = { project_id: P.id };
const TASKS = report('task', [
  row('01TASK1', 'SH-7', 4, 0.4, { context: { ...ctx, title: 'Checkout page' } }),
  row(null, '(none)', 1, 0.1),
]);
const RUNS = report('run', [
  row('01RUN00000000000000000ABCDEF', '01RUN00000000000000000ABCDEF', 3, 0.3, {
    context: {
      ...ctx,
      mode: 'dev',
      status: 'failed',
      task: { id: '01TASK1', key: 'SH-7' },
      tasks: 2,
      lane: { id: '01LANE', key: 'ui' },
      account: { id: '01ACC', name: 'claude-main' },
    },
  }),
  row('01RUN00000000000000000CTRL01', '01RUN00000000000000000CTRL01', 2, 0.2, {
    context: { project_id: G.id, mode: 'controller', status: 'idle', task: null, tasks: 0, lane: null, account: null },
  }),
]);

describe('SpendSection (VM-1009)', () => {
  it('splits work and sessions, groups by project with links and the rest, lists the most expensive runs', () => {
    const html = render('/usage', [
      [
        'project',
        report('project', [row(P.id, 'shop', 6, 0.6), row(null, '(none)', 1, 0.1)], { ...counters(3), groups: 4 }),
        12,
      ],
      ['run', RUNS, 11],
    ]);
    expect(html).toContain('Where the money goes');
    expect(html).toMatch(/Worker runs \$7\.50 \(75%\), controllers and chats \$2\.50 \(25%\)/);
    expect(html.match(/data-spend-group=""/g)).toHaveLength(2);
    expect(html).toContain('href="/projects/shop"');
    expect(html).toContain('No project');
    expect(html).toMatch(/4<!-- --> more <!-- -->groups/);
    // One list of runs, no second list of tasks: Tasks is a chip of the table (VM-2777).
    expect(html.match(/>Most expensive [a-z]+</g)).toEqual(['>Most expensive runs<']);
    for (const t of ['Projects', 'Models', 'Accounts', 'Tasks', 'Modes', 'Lanes', 'Milestones'])
      expect(html, t).toContain(`>${t}</button>`);
    // Top runs: the run, its task (+1 more), lane and account; the controller opens its page.
    expect(html).toContain('href="/projects/shop/runs/01RUN00000000000000000ABCDEF"');
    expect(html).toMatch(/>SH-7(<!-- -->)*\s*\+1</);
    expect(html).toContain('href="/projects/shop/board?view=lanes&amp;lane=ui"');
    expect(html).toContain('claude-main');
    expect(html).toContain('href="/controller"');
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it('groups by lane or milestone from the URL with kind', () => {
    const lanes = report('lane', [row('01LANE', 'ui', 5, 0.5, { context: ctx })]);
    const html = render('/usage?spend=lane&kind=work', [['lane', lanes, 12]], 'work');
    expect(html).toContain('href="/projects/shop/board?view=lanes&amp;lane=ui"');
    expect(html).toContain('aria-label="Cost by lane, worker runs"');
  });

  it('groups by task, account and model from `by`: titles, colour dots and links (VM-2777)', () => {
    const tasks = render('/usage?by=task', [['task', TASKS, 12]]);
    expect(tasks).toContain('href="/projects/shop/board?task=SH-7"');
    expect(tasks).toContain('Checkout page');
    expect(tasks).toContain('No task');
    const accounts = report('account', [row('01ACC', 'claude-main', 5, 0.5), row(null, '(none)', 1, 0.1)]);
    const byAccount = render('/usage?by=account', [['account', accounts, 12]]);
    expect(byAccount).toContain('href="/integrations/ai?account=01ACC"');
    expect(byAccount).toContain('No account');
    const models = render('/usage?by=model', [['model', report('model', [row('opus', 'opus', 5, 1)]), 12]]);
    expect(models).toContain('aria-label="Cost by model, all"');
    expect(models).toMatch(/font-mono[^>]*>opus</);
  });

  it('leaves the Change column out when the previous period has no data (VM-2777)', () => {
    const data = [['project', report('project', [row(P.id, 'shop', 6, 1)]), 12]] as never;
    expect(render('/usage', data)).toContain('>Change<');
    expect(render('/usage', data, 'all', false)).not.toContain('>Change<');
  });

  it('helpers', () => {
    expect(shareLabel(0)).toBe('0%');
    expect(shareLabel(0.004)).toBe('<1%');
    expect(shareLabel(0.456)).toBe('46%');
    expect(splitParts({ work: counters(0), sessions: counters(0) })).toEqual({ work: 0, sessions: 0, total: 0 });
    const map = new Map([[P.id, P]]);
    expect(groupHref('milestone', { key: '01MS', label: 'M1', context: ctx }, map)).toBe(
      '/projects/shop/board?milestone=01MS',
    );
    expect(groupHref('lane', { key: '01L', label: 'ui', context: { project_id: 'gone' } }, map)).toBeNull();
    expect(groupHref('mode', { key: 'dev', label: 'dev' }, map)).toBeNull();
    expect(groupHref('project', { key: null, label: '(none)' }, map)).toBeNull();
  });
});
