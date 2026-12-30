// A failed background refresh keeps what a page shows and says so (VM-2575; Nodes and accounts: VM-2568).
import { boardData, boardKey } from './board/boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import { ActivityFeed, activityKey, ActivityPage } from './ActivityPage.js';
import { BoardPage } from './board/BoardPage.js';
import { taskKey } from './board/model.js';
import { TaskPage } from './board/TaskPage.js';
import { ContainersPanel } from './containers/ContainersPanel.js';
import { DASH_KEYS, DashboardPage } from './DashboardPage.js';
import { HistoryPage, versionsKey } from './HistoryPage.js';
import { jobLogsKey, jobsListKey, JobsPage } from './JobsPage.js';
import { MemoryPage } from './memory/MemoryPage.js';
import { memoryListKey, parseMemoryFilter, projectStateKey } from './memory/model.js';
import { PipelineRunsList, PipelineRunView, runKey as pipelineRunKey, runsKey } from './pipelines/PipelineRuns.js';
import { pipelineKey, PipelinesPage, pipelinesKey } from './pipelines/PipelinesPage.js';
import { CycleMetricsCard, cycleStatsKey } from './runs/CycleMetrics.js';
import { FlakyTestsCard, flakyKey } from './runs/FlakyTests.js';
import { runLogKey, RunLogView } from './runs/RunLog.js';
import { runKey, RunPage } from './runs/RunPage.js';
import { RunsPage } from './runs/RunsPage.js';
import { runsListKey } from './runs/model.js';
import { accountUsageKey } from './usage/AccountsSection.js';
import { nodeUsageKey } from './usage/NodesSection.js';
import { UsagePage } from './UsagePage.js';
import { containersKey } from './containers/NodeDockerLine.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const project = {
  id: P,
  slug: 'shop',
  name: 'Shop',
  key_prefix: 'SH',
  status: 'active',
  version: 1,
} as never as Project;
const task = {
  id: 'T1',
  version: 1,
  key: 'SH-1',
  project_id: P,
  title: 'Checkout VAT',
  description: '',
  acceptance: [],
  type: 'feature',
  status: 'ready',
  source: 'owner',
  priority: 2,
  size: 'M',
  milestone_id: null,
  parent_id: null,
  depends_on: [],
  labels: [],
  mode: 'any',
  requirements: {},
  model_override: {},
  run_profile: null,
  attempts: 0,
  max_attempts: 3,
  handoff: null,
  assumptions: [],
  created_by: 'owner',
  created_at: now,
  updated_at: now,
};
const run = {
  id: '01JRUN00000000000000ABCDEF',
  project_id: P,
  mode: 'dev',
  status: 'succeeded',
  provider: 'claude',
  model: 'claude-opus-5-5',
  effort: 'medium',
  created_at: now,
  started_at: now,
  ended_at: now,
  usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0 },
  task_ids: [],
  branches: {},
  commits: [],
};
const job = {
  id: '01JJOB000000000000000PRUNE',
  kind: 'prune',
  created_by: 'system',
  status: 'failed',
  scope: 'global',
  params: {},
  attempts: 1,
  max_attempts: 3,
  created_at: now,
  started_at: now,
  ended_at: now,
  progress: { percent: 20, message: 'removing' },
};
const pipeline = {
  id: '01JPIPE0000000000000000001',
  name: 'deploy',
  description: 'Ships the shop',
  project_id: P,
  version: 2,
  enabled: true,
  approval: false,
  triggers: [],
  rules: {},
  vars: {},
  secrets: [],
  builds: [],
  steps: [{ name: 'build', target: { node: { node: 'pi5' } }, run: 'make' }],
  rollback_steps: [],
  runs_may_run: false,
};
const pipelineRun = {
  id: '01JRUN00000000000000000002',
  pipeline_id: pipeline.id,
  pipeline_name: 'deploy',
  pipeline_version: 2,
  project_id: P,
  trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} },
  vars: {},
  status: 'succeeded',
  steps: [],
  created_by: 'owner',
  created_at: now,
  logs: {},
};
const memory = { id: 'M1', version: 1, project_id: P, kind: 'decision', title: 'Use SQLite', body: 'x', tags: [] };
const memoryKey = memoryListKey(P, parseMemoryFilter(new URLSearchParams()));
const event = {
  id: 'E1',
  ts: now,
  type: 'config.updated',
  actor: 'owner',
  project_id: null,
  run_id: null,
  task_id: null,
  node_id: null,
  summary: 'Shop settings changed',
  data: {},
};
const pages = '/projects/shop/automation/pipelines';

const away = new ApiError(503, 'unavailable', 'Master away.');

interface Case {
  name: string;
  key: readonly unknown[];
  data: unknown;
  el: ReactElement;
  path?: string;
  /** Other cached queries the page needs. */
  also?: [readonly unknown[], unknown][];
  what: string;
  keeps: string;
}

const cases: Case[] = [
  {
    name: 'pipeline editor',
    key: pipelineKey(P, 'deploy'),
    data: pipeline,
    el: <PipelinesPage project={project} sub="deploy" />,
    what: 'this pipeline',
    keeps: 'data-pipeline-editor',
  },
  {
    name: 'pipeline list',
    key: pipelinesKey(P),
    data: [pipeline],
    el: <PipelinesPage project={project} sub="" />,
    what: 'the pipelines',
    keeps: 'Ships the shop',
  },
  {
    name: 'runs of a pipeline',
    key: runsKey(pipeline.id),
    data: { pages: [{ items: [pipelineRun], next_cursor: null }], pageParams: [undefined] },
    el: <PipelineRunsList pipeline={pipeline as never} base={pages} />,
    what: 'the runs',
    keeps: 'aria-label="Runs"',
  },
  {
    name: 'pipeline run',
    key: pipelineRunKey(pipelineRun.id),
    data: pipelineRun,
    el: <PipelineRunView base={pages} name="deploy" runId={pipelineRun.id} />,
    what: 'this run',
    keeps: `aria-label="Pipeline run ${pipelineRun.id}"`,
  },
  {
    name: 'board',
    key: boardKey(P),
    data: boardData([task as never]),
    el: <BoardPage project={project} />,
    what: 'the tasks',
    keeps: 'Checkout VAT',
  },
  {
    name: 'task page',
    key: taskKey('SH-1'),
    data: task,
    el: <TaskPage project={project} taskRef="SH-1" />,
    what: 'this task',
    keeps: 'Checkout VAT',
  },
  {
    name: 'run page',
    key: runKey(run.id),
    data: run,
    el: <RunPage project={project} runId={run.id} />,
    what: 'this run',
    keeps: 'aria-label="Run view"',
  },
  {
    name: 'run log',
    key: runLogKey(run.id),
    data: { run_id: run.id, items: [{ seq: 1, at: now, step: 'image', state: 'done', message: 'Image is here' }] },
    el: <RunLogView run={run as never} />,
    what: 'the log',
    keeps: 'aria-label="Run steps"',
  },
  {
    name: 'jobs',
    key: jobsListKey('all', null),
    data: { pages: [{ items: [job], next_cursor: null }], pageParams: [undefined] },
    el: <JobsPage />,
    what: 'the jobs',
    keeps: 'removing',
  },
  {
    name: 'job log',
    key: jobLogsKey(job.id),
    data: [{ seq: 1, attempt: 1, line: 'removing old images' }],
    el: <JobsPage />,
    path: `/activity/jobs?job=${job.id}`,
    also: [[jobsListKey('all', null), { pages: [{ items: [job], next_cursor: null }], pageParams: [undefined] }]],
    what: 'the log',
    keeps: 'removing old images',
  },
  {
    name: 'history',
    key: versionsKey('config', 'global'),
    data: {
      pages: [
        {
          items: [
            {
              seq: 1,
              entity: 'config',
              entity_id: 'global',
              version: 1,
              op: 'create',
              data: {},
              actor: 'owner',
              at: now,
            },
          ],
          next_cursor: null,
        },
      ],
      pageParams: [undefined],
    },
    el: <HistoryPage />,
    path: '/activity/history?entity=config',
    what: 'the history',
    keeps: 'aria-label="Versions"',
  },
  {
    name: 'activity',
    key: activityKey({ types: [], limit: 100 }),
    data: { pages: [{ items: [event], next_cursor: null }], pageParams: [undefined] },
    el: <ActivityPage />,
    what: 'the activity',
    keeps: 'Shop settings changed',
  },
  {
    name: 'activity without events',
    key: activityKey({ types: [], limit: 100 }),
    data: { pages: [{ items: [], next_cursor: null }], pageParams: [undefined] },
    el: <ActivityPage />,
    what: 'the activity',
    keeps: 'No activity yet',
  },
  {
    name: 'containers',
    key: containersKey({ nodeId: 'N1' }),
    data: { containers: [], images: [], volumes: [] },
    el: <ContainersPanel nodeId="N1" card="Docker" />,
    what: 'the containers',
    keeps: 'aria-label="Containers summary"',
  },
  {
    name: 'memory list',
    key: memoryKey,
    data: { pages: [{ items: [memory], next_cursor: null }], pageParams: [undefined] },
    el: <MemoryPage project={project} />,
    what: 'the entries',
    keeps: 'Use SQLite',
  },
  {
    name: 'project state',
    key: projectStateKey(P),
    data: { body: 'Checkout done', updated_at: now, version: 7 },
    el: <MemoryPage project={project} />,
    path: '/projects/shop/memory?entry=state',
    what: 'the project state',
    keeps: 'Checkout done',
  },
];

/** The page with its query as TanStack leaves it after a failed fetch: `data` (when it had any) kept, the error set. */
function render(c: Case, error: Error | null, data: unknown = c.data) {
  const qc = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  for (const [k, v] of c.also ?? []) qc.setQueryData(k, v);
  if (data !== null) qc.setQueryData(c.key, data);
  if (error) {
    const query = qc.getQueryCache().build(qc, { queryKey: c.key });
    query.setState({ status: 'error', error });
  }
  return renderToString(
    <QueryClientProvider client={qc}>
      <StaticRouter location={c.path ?? '/'}>{c.el}</StaticRouter>
    </QueryClientProvider>,
  );
}

/** Pages of many queries (VM-2910): every one with data fails to refresh, the page keeps all of it and says so once. */
const manyCases: { name: string; el: ReactElement; data: [readonly unknown[], unknown][]; keeps: string[] }[] = [
  {
    name: 'dashboard',
    el: <DashboardPage />,
    data: [
      [DASH_KEYS.runs, [{ ...run, status: 'running', ended_at: null }]],
      [DASH_KEYS.inbox, [{ id: 'I1', type: 'approval', title: 'Deploy v1.2', status: 'open', created_at: now }]],
      [DASH_KEYS.nodes, [{ id: 'N1', name: 'pi5', status: 'ready', capacity: { max_runs: 3 } }]],
      [
        DASH_KEYS.accounts,
        [
          {
            id: 'A1',
            name: 'claude-main',
            provider: 'claude',
            state: 'ok',
            priority: 1,
            usage_windows: { five_hour: { window_start: null } },
          },
        ],
      ],
      [DASH_KEYS.doneToday, 4],
    ],
    keeps: ['aria-label="Today at a glance"', 'Deploy v1.2', 'pi5', 'claude-main'],
  },
  {
    name: 'usage',
    el: <UsagePage />,
    data: [
      [accountUsageKey({ range: '7d' }), { accounts: [], step_s: 3600 }],
      [nodeUsageKey({ range: '7d' }), { nodes: [], step_s: 3600 }],
    ],
    keeps: ['No accounts yet.', 'No nodes yet.'],
  },
  {
    name: 'runs',
    el: <RunsPage project={project} />,
    data: [
      [runsListKey(P, { group: 'all', mode: null }), { pages: [{ items: [run] }], pageParams: [undefined] }],
      [flakyKey(P), { items: [] }],
    ],
    keeps: ['no flaky tests'],
  },
];

describe('a failed background refresh of a page with many queries (VM-2910)', () => {
  const renderMany = (c: (typeof manyCases)[number], error: Error | null) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
    for (const [key, data] of c.data) {
      qc.setQueryData(key, data);
      if (error) qc.getQueryCache().build(qc, { queryKey: key }).setState({ status: 'error', error });
    }
    return renderToString(
      <QueryClientProvider client={qc}>
        <StaticRouter location="/">{c.el}</StaticRouter>
      </QueryClientProvider>,
    );
  };

  it.each(manyCases)('$name: every card stays, one line says so', (c) => {
    const fresh = renderMany(c, null);
    expect(fresh).not.toContain('Master away.');
    const html = renderMany(c, away);
    expect(html).toContain('Could not refresh this page: Master away.');
    expect(html.split('Master away.')).toHaveLength(2);
    for (const text of c.keeps) {
      expect(fresh).toContain(text);
      expect(html).toContain(text);
    }
  });

  it('a summary card without data shows the error, with data its summary', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
    qc.setQueryData(flakyKey(P), { items: [] });
    for (const queryKey of [flakyKey(P), cycleStatsKey(P)])
      qc.getQueryCache().build(qc, { queryKey }).setState({ status: 'error', error: away });
    const html = (el: ReactElement) =>
      renderToString(
        <QueryClientProvider client={qc}>
          <StaticRouter location="/">{el}</StaticRouter>
        </QueryClientProvider>,
      );
    expect(html(<FlakyTestsCard projectId={P} />)).not.toContain('Master away.');
    expect(html(<CycleMetricsCard projectId={P} />)).toContain('Master away.');
  });
});

describe('a failed background refresh (VM-2575)', () => {
  it.each(cases)('$name: the content stays, with one line that says so', (c) => {
    expect(render(c, null)).not.toContain('Could not refresh');
    const html = render(c, away);
    expect(html).toContain(`Could not refresh ${c.what}: Master away.`);
    expect(html.split('data-testid="refresh-error"')).toHaveLength(2);
    expect(html).toContain(c.keeps);
  });

  it.each(cases)('$name: without data the error is all there is', (c) => {
    const html = render(c, away, null);
    expect(html).toContain('Master away.');
    expect(html).not.toContain('Could not refresh');
  });

  it('the Dashboard feed keeps its rows without a line of its own (VM-2914)', () => {
    const feed = cases.find((x) => x.name === 'activity')!;
    const html = render({ ...feed, key: activityKey({ limit: 8 }), el: <ActivityFeed compact /> }, away);
    expect(html).toContain(feed.keeps);
    expect(html).not.toContain('Master away.');
  });

  it('a pipeline, pipeline run or run that is gone (404) is not kept', () => {
    for (const name of ['pipeline editor', 'pipeline run', 'run page']) {
      const c = cases.find((x) => x.name === name)!;
      const html = render(c, new ApiError(404, 'not_found', 'gone'));
      expect(html).toMatch(/(Pipeline|Run) not found/);
      expect(html).not.toContain(c.keeps);
    }
  });
});
