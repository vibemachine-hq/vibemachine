// Jobs screen (task 375): summary, chips, table rows, drawer with log and actions, model helpers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Job, JobStats } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import { sortRows } from '../ui/sort.js';
import {
  ACTIVE_JOBS_KEY,
  JOB_STATS_KEY,
  JobsPage,
  filteredTotal,
  jobDuration,
  jobLogsKey,
  canRetry,
  jobRunHref,
  jobTitle,
  jobsListKey,
  jobSortColumns,
  jobsSummary,
  matchesStatus,
  sortJobs,
} from './JobsPage.js';
import { jobKey } from './jobKey.js';
import { NODES_KEYS } from './nodeModel.js';

const now = new Date().toISOString();
const base = {
  version: 1,
  scope: 'node',
  project_id: null,
  node_id: 'N1',
  runs_on: 'node',
  params: {},
  result: null,
  error: null,
  attempts: 1,
  max_attempts: 3,
  next_attempt_at: null,
  key: null,
  cancel_requested: false,
  created_by: 'system',
  created_at: now,
  updated_at: now,
  started_at: now,
  ended_at: null,
} as const;
const jobs = [
  {
    ...base,
    id: '01JJOB000000000000000BUILD',
    kind: 'image_build',
    status: 'running',
    progress: { percent: 64, message: 'step 7/11' },
  },
  {
    ...base,
    id: '01JJOB000000000000000PRUNE',
    kind: 'prune',
    status: 'failed',
    ended_at: now,
    error: 'docker: permission denied',
    progress: { percent: 20, message: 'removing' },
  },
  {
    ...base,
    id: '01JJOB0000000000000000GCGC',
    kind: 'gc',
    status: 'succeeded',
    ended_at: now,
    progress: { percent: 100, message: 'freed 1.2 GB' },
  },
] as unknown as Job[];

const statsOf = (all: Job[]): JobStats => {
  const n = (s: Job['status']) => all.filter((j) => j.status === s).length;
  return {
    total: all.length,
    by_status: {
      queued: n('queued'),
      running: n('running'),
      succeeded: n('succeeded'),
      failed: n('failed'),
      cancelled: n('cancelled'),
    },
    kinds: [...new Set(all.map((j) => j.kind))].sort().map((kind) => ({
      kind,
      total: all.filter((j) => j.kind === kind).length,
    })),
    failed_since: n('failed'),
  };
};

function render(
  path: string,
  data: Job[] = jobs,
  projects: unknown[] = [],
  more: { stats?: JobStats; active?: Job[]; next?: string; one?: Job } = {},
) {
  const c = new QueryClient();
  const q = new URL(path, 'http://x').searchParams;
  c.setQueryData(jobsListKey((q.get('status') ?? 'all') as 'all', q.get('kind')), {
    pages: [{ items: data, next_cursor: more.next ?? null }],
    pageParams: [undefined],
  });
  c.setQueryData(ACTIVE_JOBS_KEY, more.active ?? []);
  if (more.one) c.setQueryData(jobKey(more.one.id), more.one);
  c.setQueryData(JOB_STATS_KEY, more.stats ?? statsOf(data));
  c.setQueryData(PROJECTS_KEY, projects);
  c.setQueryData(NODES_KEYS.list, [{ id: 'N1', name: 'pi5-master' }]);
  c.setQueryData(jobLogsKey('01JJOB000000000000000PRUNE'), [
    { seq: 1, at: now, attempt: 1, line: 'planning prune of 12 objects' },
  ]);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <JobsPage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('jobs page (task 375)', () => {
  it('summary, status and kind chips, rows with scope and progress', () => {
    const html = render('/activity/jobs');
    expect(html).toContain('1 running · 0 queued · 1 failed today');
    expect(html).toMatch(/Failed<span class="font-mono text-tx3">1<\/span>/);
    expect(html).toContain('image_build');
    expect(html).toContain('pi5-master');
    expect(html).toContain('step 7/11');
    expect(html).toContain('docker: permission denied');
  });

  it('attempts show only on a job tried more than once, in the table and on its card (VM-2774)', () => {
    const html = render('/activity/jobs');
    expect(html).not.toContain('1/3');
    expect(html).not.toContain('Attempts');
    const retried = render('/activity/jobs', [{ ...jobs[1]!, attempts: 2 }]);
    expect(retried.split('>2/3<').length - 1).toBe(2);
    expect(retried).toContain('title="Attempt 2 of 3"');
  });

  it('the width of the list, not of the window, picks the table or the cards (VM-2774)', () => {
    const html = render('/activity/jobs');
    expect(html).toMatch(/<div class="@container"><table class="[^"]*@max-\[900px\]:hidden/);
    expect(html).toMatch(/<ul class="[^"]*@min-\[900px\]:hidden/);
  });

  it('more jobs than the loaded rows: counts of all, an older running job and Load older (VM-2537)', () => {
    const old = { ...jobs[0]!, id: '01JJOB0000000000000000OLD1', progress: { percent: 5, message: 'still at it' } };
    const rows = jobs.slice(1);
    const stats = {
      total: 236,
      by_status: { queued: 0, running: 1, succeeded: 230, failed: 4, cancelled: 1 },
      kinds: [
        { kind: 'gc', total: 200 },
        { kind: 'image_build', total: 36 },
      ],
      failed_since: 2,
    };
    const html = render('/activity/jobs', rows, [], { stats, active: [old], next: 'c1' });
    expect(html).toContain('1 running · 0 queued · 2 failed today');
    expect(html).toMatch(/All<span class="font-mono text-tx3">236<\/span>/);
    expect(html).toMatch(/Done<span class="font-mono text-tx3">231<\/span>/);
    expect(html).toContain('still at it');
    expect(html).toContain('Showing 3 of 236 jobs');
    expect(html).toContain('Load older');
    expect(render('/activity/jobs')).not.toContain('Load older');
    expect(filteredTotal(stats, 'all', 'gc')).toBe(200);
    expect(filteredTotal(stats, 'failed', 'gc')).toBeUndefined();
  });

  it('filters by status and kind', () => {
    const failed = render('/activity/jobs?status=failed');
    expect(failed).toContain('prune');
    expect(failed).not.toContain('step 7/11');
    expect(render('/activity/jobs?kind=gc')).not.toContain('step 7/11');
    expect(render('/activity/jobs?status=queued')).toContain('No jobs with these filters');
    expect(render('/activity/jobs', [])).toContain('No jobs yet');
  });

  it('the drawer shows error, attempts, the log and Retry for a failed job', () => {
    const html = render('/activity/jobs?job=01JJOB000000000000000PRUNE');
    expect(html).toContain('aria-label="Job details"');
    expect(html).toContain('planning prune of 12 objects');
    expect(html).toContain('1 of 3');
    expect(html).toContain('Retry');
    expect(html).not.toContain('Cancel job');
    expect(render('/activity/jobs?job=01JJOB000000000000000BUILD')).toContain('Cancel job');
  });

  it('a succeeded job with failed items says so in its row, card and drawer (VM-3076)', () => {
    const partial = {
      ...jobs[2]!,
      kind: 'docker.prune',
      result: { removed: [], failed: [{ kind: 'image', name: 'shop-run:1', error: 'image is in use' }] },
    } as unknown as Job;
    const row = render('/activity/jobs', [partial]);
    expect(row.split('>1 item failed: image shop-run:1: image is in use<').length - 1).toBe(2);
    const drawer = render(`/activity/jobs?job=${partial.id}`, [partial]);
    expect(drawer).toContain('aria-label="Failed items"');
    expect(render(`/activity/jobs?job=${jobs[2]!.id}`)).not.toContain('Failed items');
  });

  it('a linked job that is not among the loaded rows opens its drawer (VM-2548)', () => {
    const one = jobs[1]!;
    const html = render(`/activity/jobs?job=${one.id}`, [jobs[2]!], [], { one, next: 'c1' });
    expect(html).toContain('aria-label="Job details"');
    expect(html).toContain('planning prune of 12 objects');
    expect(html).not.toContain('not found');
    // Hidden by a filter, too.
    expect(render(`/activity/jobs?status=queued&job=${one.id}`, [], [], { one })).toContain('aria-label="Job details"');
  });

  it('shows a queued job next attempt as relative time with a formatted local timestamp on hover', () => {
    const next = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();
    const queued = {
      ...base,
      id: '01JJOB000000000000000QUEUED',
      kind: 'mcp_install',
      status: 'queued',
      started_at: null,
      next_attempt_at: next,
      progress: { percent: 0, message: '' },
    } as unknown as Job;
    const html = render('/activity/jobs?job=01JJOB000000000000000QUEUED', [queued]);
    expect(html).toContain('Next attempt');
    expect(html).toContain('in 23 h');
    expect(html).not.toContain('PM');
    expect(html).not.toContain('AM');
  });

  it('helpers', () => {
    expect(matchesStatus({ status: 'cancelled' }, 'done')).toBe(true);
    expect(matchesStatus({ status: 'queued' }, 'running')).toBe(false);
    const t = Date.parse('2026-11-27T10:00:00Z');
    expect(jobDuration({ started_at: '2026-11-27T09:56:19Z', ended_at: null }, t)).toBe('3m 41s');
    expect(jobDuration({ started_at: null, ended_at: null }, t)).toBeNull();
    const queued = [{ ...jobs[0]!, status: 'queued' }] as Job[];
    expect(jobsSummary(statsOf(queued))).toBe('0 running · 1 queued · 0 failed today');
  });
});

describe('jobs order (task 392)', () => {
  it('running, then queued, then the rest; newest first within a group', () => {
    const j = (id: string, status: string, created: string, started: string | null = null) =>
      ({ id, status, created_at: created, started_at: started }) as unknown as Job;
    const jobs = [
      j('old-done', 'succeeded', '2026-11-27T01:00:00Z', '2026-11-27T01:00:05Z'),
      j('q-old', 'queued', '2026-11-27T05:00:00Z'),
      j('new-failed', 'failed', '2026-11-27T04:00:00Z', '2026-11-27T04:00:01Z'),
      j('run', 'running', '2026-11-27T03:00:00Z', '2026-11-27T03:00:01Z'),
      j('q-new', 'queued', '2026-11-27T05:05:00Z'),
    ];
    expect(sortJobs(jobs).map((x) => x.id)).toEqual(['run', 'q-new', 'q-old', 'new-failed', 'old-done']);
  });
});

describe('jobs sort (VM-1129)', () => {
  const j = (id: string, status: string, created: string, started: string | null = null, kind = 'gc') =>
    ({ id, kind, status, created_at: created, started_at: started, progress: { percent: 0 } }) as unknown as Job;
  const jobs = [
    j('old-done', 'succeeded', '2026-11-27T01:00:00Z', '2026-11-27T01:00:05Z', 'prune'),
    j('q', 'queued', '2026-11-27T05:00:00Z', null, 'export'),
    j('failed', 'failed', '2026-11-27T04:00:00Z', '2026-11-27T04:00:01Z', 'image_build'),
    j('run', 'running', '2026-11-27T03:00:00Z', '2026-11-27T03:00:01Z', 'mcp_install'),
  ];
  const cols = jobSortColumns([], []);
  it('default newest first (start, else queueing); status live work first; by job kind', () => {
    expect(sortRows(jobs, { key: 'time', dir: 'desc' }, cols).map((x) => x.id)).toEqual([
      'q',
      'failed',
      'run',
      'old-done',
    ]);
    expect(sortRows(jobs, { key: 'status', dir: 'asc' }, cols).map((x) => x.id)).toEqual([
      'run',
      'q',
      'failed',
      'old-done',
    ]);
    expect(sortRows(jobs, { key: 'job', dir: 'asc' }, cols).map((x) => x.kind)).toEqual([
      'export',
      'image_build',
      'mcp_install',
      'prune',
    ]);
  });

  it('the table headers sort with aria-sort and the phone cards get a sort row; the URL picks the sort', () => {
    expect(render('/activity/jobs')).toMatch(/aria-sort="descending"><button[^>]*>Started/);
    const html = render('/activity/jobs?sort=status');
    expect(html).toMatch(/aria-sort="ascending"><button[^>]*>Status/);
    expect(html).toContain('aria-label="Sort by"');
  });
});

describe('pipeline run jobs show the pipeline and link to the run (VM-1240)', () => {
  const shop = { id: 'P1', slug: 'shop', name: 'Shop' };
  const pr = (id: string, pipeline: string, status: string, project_id: string | null = 'P1') =>
    ({
      ...base,
      scope: project_id ? 'project' : 'global',
      project_id,
      node_id: null,
      runs_on: 'master',
      id,
      kind: 'pipeline_run',
      status,
      params: { run_id: `01RUN${id.replace(/^01JJOB0*/, '')}`, pipeline },
      progress: { percent: 100, message: '' },
    }) as unknown as Job;
  const list = [
    pr('01JJOB0000000000000SMOKE1', 'smoke-health', 'succeeded'),
    pr('01JJOB000000000000DEPLOY1', 'deploy-web-production-eu-west-with-a-long-name', 'failed'),
    pr('01JJOB000000000000GLOBAL1', 'nightly-health', 'succeeded', null),
  ];

  it('helpers: title from params, run link under the project or the global pipelines', () => {
    expect(jobTitle(list[0]!)).toBe('smoke-health');
    expect(jobTitle({ kind: 'mcp_install', params: { name: 'github' } })).toBe('github');
    expect(jobTitle({ kind: 'gc', params: {} })).toBeNull();
    expect(jobRunHref(list[0]!, [shop] as never)).toBe(
      '/projects/shop/automation/pipelines/smoke-health/runs/01RUNSMOKE1',
    );
    expect(jobRunHref(list[2]!, [])).toBe('/pipelines/nightly-health/runs/01RUNGLOBAL1');
    // The project is not loaded yet: no link rather than a wrong one.
    expect(jobRunHref(list[0]!, [])).toBeNull();
    expect(jobRunHref(jobs[0]!, [shop] as never)).toBeNull();
  });

  it('table rows and phone cards carry the pipeline name, the short id on hover and the run link', () => {
    const html = render('/activity/jobs', list, [shop]);
    for (const name of ['smoke-health', 'deploy-web-production-eu-west-with-a-long-name', 'nightly-health']) {
      // Once in the table, once on the phone card.
      expect(html.split(`>${name}<`).length - 1).toBe(2);
    }
    // The short id only in the hover title (table + card), never printed beside the name (VM-2774).
    expect(html.split('title="smoke-health · smoke1"').length - 1).toBe(2);
    expect(html).not.toContain('>smoke1<');
    expect(html).toContain('href="/projects/shop/automation/pipelines/smoke-health/runs/01RUNSMOKE1"');
    expect(html).toContain('href="/pipelines/nightly-health/runs/01RUNGLOBAL1"');
    expect(html).toContain('aria-label="Open pipeline run of smoke-health"');
    expect(html).toContain('>Pipeline run<');
  });

  it('a failed pipeline run has no Retry: its run page reruns it (VM-2240)', () => {
    expect(canRetry(list[1]!)).toBe(false);
    expect(canRetry({ kind: 'gc', status: 'failed' })).toBe(true);
    expect(canRetry({ kind: 'gc', status: 'succeeded' })).toBe(false);
  });

  it('the drawer header names the pipeline and links to the run', () => {
    const html = render('/activity/jobs?job=01JJOB000000000000DEPLOY1', list, [shop]);
    const drawer = html.slice(html.indexOf('aria-label="Job details"'));
    expect(drawer.slice(0, drawer.indexOf('</header>'))).toContain('deploy-web-production-eu-west-with-a-long-name');
    expect(drawer).toContain(
      'href="/projects/shop/automation/pipelines/deploy-web-production-eu-west-with-a-long-name/runs/01RUNDEPLOY1"',
    );
  });

  it('the scope links its project and node; a gone node is text; the drawer links a run creator (VM-2161)', () => {
    const P = '01JPROJECT0000000000000000';
    const mixed = [
      { ...jobs[0]!, project_id: P, created_by: 'run:01JRUN00000000000000000000' },
      { ...jobs[1]!, node_id: '01JGONE0000000000000000000' },
    ] as Job[];
    const html = render('/activity/jobs?job=01JJOB000000000000000BUILD', mixed, [
      { id: P, slug: 'shop', name: 'Shop' },
    ]);
    expect(html).toMatch(/<a (?=[^>]*href="\/projects\/shop")(?=[^>]*data-entity="project")[^>]*>shop<\/a>/);
    expect(html).toMatch(/<a [^>]*href="\/nodes\/N1"[^>]*>pi5-master<\/a>/);
    expect(html).toContain('data-entity-missing="node"');
    expect(html).not.toContain('href="/nodes/01JGONE0000000000000000000"');
    expect(html).toContain('href="/projects/shop/runs/01JRUN00000000000000000000"');
    // Phone cards are rows (task 534): no link inside a button.
    expect(html).not.toMatch(/<button[^>]*>(?:(?!<\/button>).)*<a /s);
  });
});
