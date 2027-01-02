// Simple mode project header and sidebar marks (VM-2198, research VM-2180 page B): the header parts, the limit rows
// and the sidebar marks per mode. Expert mode keeps every element and word it had.
import { boardData, boardKey } from './board/boardData.js';
import type { QueryClient } from '@tanstack/react-query';
import type { AccountUsage, Project, SchedulerStatus, Task } from '@vibem/shared';
import type { ReactNode } from 'react';
import { Route, Routes } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { sidebarMetaLabel } from '../shell/SidebarProjects.js';
import { PaceSummary } from '../ui/limitPace.js';
import { nextModeKey } from '../ui/phase.js';
import { renderBothModes } from '../ui/renderModes.js';
import { ProjectSchedulerLine, SCHEDULER_KEY, workingTaskId } from '../ui/scheduler.js';
import { RUNS_OVERVIEW_KEY } from '../ui/slots.js';
import { pauseChoices, pausePointsKey } from './pause-points/PausePoints.js';
import { projectKey, ProjectPage } from './ProjectPage.js';
import { preloadPages } from '../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const shop = {
  id: '01M9QZVXZYKTH1W0RW0KRGNAP1',
  slug: 'shop',
  name: 'Shop',
  status: 'active',
  kind: 'product',
  priority: 0,
  version: 1,
} as Project;

const scheduler = (state: 'running' | 'waiting', reason: string): SchedulerStatus =>
  ({
    enabled: true,
    setting: 'on',
    locked_by: null,
    reason: null,
    projects: [
      {
        project_id: shop.id,
        slug: 'shop',
        state,
        reason,
        streams: [{ stream: 'A', lane_id: 'L1', state: 'waiting', reason: 'no ready task in lane A' }],
      },
    ],
  }) as unknown as SchedulerStatus;

const run = { id: 'R1', project_id: shop.id, mode: 'dev', status: 'running', task_ids: ['T1'] };
const task = { id: 'T1', key: 'SH-1', title: 'Checkout page', project_id: shop.id, version: 1 } as Task;

/** Visible text of the HTML (tags dropped). */
const text = (html: string) =>
  html
    .replace(/<!-- -->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');

function page(project: Project, seed: (c: QueryClient) => void = () => undefined) {
  const node: ReactNode = (
    <Routes>
      <Route path="/projects/:slug/*" element={<ProjectPage />} />
    </Routes>
  );
  return renderBothModes(node, {
    location: `/projects/${project.slug}/board`,
    seed: (c) => {
      c.setQueryData(projectKey(project.slug), project);
      seed(c);
    },
  });
}

describe('project header (VM-2198)', () => {
  const phase = {
    phase: { current: 'dev', dev_since: new Date(Date.now() - 36 * 60_000).toISOString(), max_hours: 4 },
    reason: 'dev phase: more dev work',
  };
  const headline = (html: string) => /<button[^>]*data-testid="project-headline"[^>]*>/.exec(html)?.[0] ?? '';

  it('is one row in both modes: no name, slug, priority or active pill, one status line (VM-2756)', () => {
    const { simple, expert } = page(shop, (c) => {
      c.setQueryData(nextModeKey(shop.id), phase);
      c.setQueryData(SCHEDULER_KEY, scheduler('running', 'dev run'));
      c.setQueryData(RUNS_OVERVIEW_KEY, [run]);
      c.setQueryData(['tasks', 'by-id', 'T1'], task);
    });
    for (const html of [simple, expert]) {
      expect(html).not.toContain('>Shop</h2>');
      expect(text(html)).not.toContain('prio 0');
      expect(html).not.toContain('>active</span>');
      // The rest opens on a click.
      expect(html.match(/data-testid="project-headline"/g)).toHaveLength(1);
      expect(headline(html)).toContain('aria-expanded="false"');
      expect(html).not.toContain('data-testid="project-scheduler-line"');
      expect(html).not.toContain('data-testid="project-phase-line"');
      expect(text(html)).toContain('Run now');
    }
    expect(text(expert)).toContain('Dev run on SH-1 · 36 min of 4 h dev phase');
    expect(text(simple)).toContain('Working on SH-1 Checkout page');
    expect(text(simple)).not.toContain('dev phase');
  });

  it('a project without an open task shows the blocker with its action as the line', () => {
    const { expert } = page(shop, (c) => c.setQueryData(boardKey(shop.id), boardData([])));
    expect(expert).toContain('data-testid="project-blocker-line"');
    expect(expert).toContain('aria-label="Project status details"');
    expect(expert).not.toContain('data-testid="project-headline"');
  });

  it('a paused project shows its state pill in both modes', () => {
    const { simple, expert } = page({ ...shop, status: 'paused' } as Project);
    expect(simple).toContain('>paused</span>');
    expect(expert).toContain('>paused</span>');
  });

  it('Pause reads "Pause now" / "Pause when the current work is done" in simple mode', () => {
    expect(pauseChoices(true, false).now.label).toBe('Pause now');
    expect(pauseChoices(true, false).after.label).toBe('Pause when the current work is done');
    expect(pauseChoices(true, true).after.label).toBe('Cancel pause');
    // Expert keeps its words.
    expect(pauseChoices(false, false).after).toEqual({
      label: 'Pause after cycle',
      hint: 'no new tasks; let running work merge and get tested, then pause',
    });
    expect(pauseChoices(false, true).after.label).toBe('Cancel drain');
  });

  it('a draining project says so with Cancel drain in sight, the status details closed (VM-3195)', () => {
    const drain = [
      {
        id: 'PP1',
        project_id: shop.id,
        trigger: { kind: 'cycle', task_ids: ['T1'], fixups: 'leave' },
        label: 'after this cycle',
        focus: false,
        allow: [],
        recurring: false,
        fired_at: null,
        waiting: ['SH-1 in review, waits for a test run'],
      },
    ];
    const seed = (c: QueryClient) => c.setQueryData(pausePointsKey(shop.id), drain);
    const { simple, expert } = page(shop, seed);
    expect(headline(expert)).toContain('aria-expanded="false"');
    expect(expert).toContain('>Cancel drain</button>');
    expect(text(expert)).toContain('SH-1 in review, waits for a test run');
    expect(simple).toContain('>Cancel pause</button>');
    // Paused by hand meanwhile: paused is the state; Resume ends the drain.
    expect(page({ ...shop, status: 'paused' } as Project, seed).expert).not.toContain('data-testid="draining"');
  });
});

describe('Running line (VM-2198)', () => {
  const line = (seed: (c: QueryClient) => void) =>
    renderBothModes(<ProjectSchedulerLine projectId={shop.id} />, { seed });

  it('simple mode names the task the work run is on, without the run mode or the lane fold', () => {
    const { simple, expert } = line((c) => {
      c.setQueryData(SCHEDULER_KEY, scheduler('running', 'dev run'));
      c.setQueryData(RUNS_OVERVIEW_KEY, [run]);
      c.setQueryData(['tasks', 'by-id', 'T1'], task);
    });
    expect(text(expert)).toContain('Running: dev run');
    expect(expert).toContain('data-testid="project-scheduler-toggle"');
    expect(text(simple)).toContain('Working on SH-1 Checkout page');
    expect(simple).toContain('href="/projects/shop/board?task=SH-1"');
    expect(text(simple)).not.toContain('dev run');
    expect(simple).not.toContain('data-testid="project-scheduler-toggle"');
  });

  it('a run without a task reads "Working"; other states keep their words', () => {
    const working = line((c) => {
      c.setQueryData(SCHEDULER_KEY, scheduler('running', 'controller session'));
      c.setQueryData(RUNS_OVERVIEW_KEY, [{ ...run, task_ids: [] }]);
    });
    expect(text(working.simple)).toContain('Working');
    expect(text(working.simple)).not.toContain('controller session');
    const waiting = line((c) => c.setQueryData(SCHEDULER_KEY, scheduler('waiting', 'no ready task')));
    expect(text(waiting.simple)).toContain('Waiting: no ready task');
  });

  it('workingTaskId prefers a work run of the project that has a task', () => {
    const runs = [
      { project_id: 'other', status: 'running', mode: 'dev', task_ids: ['X'] },
      { project_id: shop.id, status: 'running', mode: 'chat', task_ids: ['C'] },
      { project_id: shop.id, status: 'starting', mode: 'test', task_ids: ['T2'] },
      { project_id: shop.id, status: 'succeeded', mode: 'dev', task_ids: ['OLD'] },
    ];
    expect(workingTaskId(runs, shop.id)).toBe('T2');
    expect(workingTaskId(runs.slice(0, 2), shop.id)).toBe('C');
    expect(workingTaskId([], shop.id)).toBeNull();
  });
});

describe('Limits line (VM-2198)', () => {
  const NOW = Date.parse('2026-12-21T12:00:00Z');
  const H = 3_600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const win = (forecast: { exhaust_at: string | null; resets_first: boolean } | null) => ({
    key: '5h',
    label: '5 h',
    resets_at: iso(NOW + 3 * H),
    utilization: 40,
    forecast,
  });
  const account = (id: string, name: string, over: Partial<AccountUsage>) =>
    ({ id, name, kind: 'subscription', limited_until: null, windows: [], ...over }) as unknown as AccountUsage;
  const healthy = account('A1', 'claude-max', {
    windows: [win({ exhaust_at: iso(NOW + 10 * H), resets_first: true })] as never,
  });
  const limited = account('A2', 'codex-pi', { limited_until: iso(NOW + H), windows: [win(null)] as never });

  it('simple mode lists only limited or near-limit accounts; none → no line; expert lists every account', () => {
    const all = text(renderBothModes(<PaceSummary accounts={[healthy, limited]} now={NOW} />).expert);
    expect(all).toContain('claude-max');
    expect(all).toContain('codex-pi');
    const warn = text(renderBothModes(<PaceSummary accounts={[healthy, limited]} now={NOW} warnOnly />).simple);
    expect(warn).toContain('codex-pi');
    expect(warn).not.toContain('claude-max');
    expect(renderBothModes(<PaceSummary accounts={[healthy]} now={NOW} warnOnly />).simple).toBe('');
  });
});

describe('sidebar marks (VM-2198)', () => {
  it('simple mode shows working / idle / paused, never a run mode; expert keeps the mode', () => {
    for (const mode of ['dev', 'test', 'merge', 'controller', 'chat', 'research']) {
      expect(sidebarMetaLabel(mode, true)).toBe('working');
    }
    expect(sidebarMetaLabel('idle', true)).toBe('idle');
    expect(sidebarMetaLabel('paused', true)).toBe('paused');
    expect(sidebarMetaLabel('done', true)).toBe('done');
    expect(sidebarMetaLabel('dev')).toBe('dev');
    expect(sidebarMetaLabel('controller')).toBe('ctrl');
  });
});
