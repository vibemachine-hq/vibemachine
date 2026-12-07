// Jobs screen (task 375): summary, chips, table rows, drawer with log and actions, model helpers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Job } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import { sortRows } from '../ui/sort.js';
import {
  JOBS_KEY,
  JobsPage,
  jobDuration,
  jobLogsKey,
  jobSortColumns,
  jobsSummary,
  matchesStatus,
  sortJobs,
} from './JobsPage.js';
import { NODES_KEYS } from './NodesPage.js';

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

function render(path: string, data: Job[] = jobs) {
  const c = new QueryClient();
  c.setQueryData(JOBS_KEY, data);
  c.setQueryData(PROJECTS_KEY, []);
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
  it('summary, status and kind chips, rows with scope, progress and attempts', () => {
    const html = render('/activity/jobs');
    expect(html).toContain('1 running · 0 queued · 1 failed today');
    expect(html).toMatch(/Failed<span class="font-mono text-tx3">1<\/span>/);
    expect(html).toContain('image_build');
    expect(html).toContain('pi5-master');
    expect(html).toContain('step 7/11');
    expect(html).toContain('docker: permission denied');
    expect(html).toContain('1/3');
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

  it('helpers', () => {
    expect(matchesStatus({ status: 'cancelled' }, 'done')).toBe(true);
    expect(matchesStatus({ status: 'queued' }, 'running')).toBe(false);
    const t = Date.parse('2026-11-27T10:00:00Z');
    expect(jobDuration({ started_at: '2026-11-27T09:56:19Z', ended_at: null }, t)).toBe('3m 41s');
    expect(jobDuration({ started_at: null, ended_at: null }, t)).toBeNull();
    expect(jobsSummary([{ status: 'queued', ended_at: null }])).toBe('0 running · 1 queued · 0 failed today');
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
