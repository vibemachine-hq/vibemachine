// Scheduler banner and project line (task 530), rendered from a preloaded `GET /scheduler`.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SchedulerStatus } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ProjectSchedulerLine, SCHEDULER_KEY, SchedulerBanner, schedulerOff } from './scheduler.js';

const status = (over: Partial<SchedulerStatus> = {}): SchedulerStatus => ({
  enabled: true,
  setting: 'on',
  locked_by: null,
  reason: null,
  projects: [{ project_id: 'P1', slug: 'demo', state: 'ready', reason: 'dev run starts on the next pass' }],
  ...over,
});

function render(node: React.ReactNode, s: SchedulerStatus) {
  const client = new QueryClient();
  client.setQueryData(SCHEDULER_KEY, s);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location="/">{node}</StaticRouter>
    </QueryClientProvider>,
  );
}

describe('scheduler UI (task 530)', () => {
  it('banner only when the switch is off or locked; locked has no Turn on', () => {
    expect(render(<SchedulerBanner />, status())).toBe('');
    // A test master without a scheduler (setting on) shows no banner.
    expect(render(<SchedulerBanner />, status({ enabled: false, reason: 'no scheduler' }))).toBe('');
    const off = render(<SchedulerBanner />, status({ enabled: false, setting: 'off', reason: 'off' }));
    expect(off).toContain('Scheduler is off');
    expect(off).toContain('Turn on');
    const locked = render(<SchedulerBanner />, status({ enabled: false, locked_by: 'VIBEM_SCHEDULER_LOCK' }));
    expect(locked).toContain('locked by the environment (VIBEM_SCHEDULER_LOCK)');
    expect(locked).not.toContain('Turn on');
    expect(schedulerOff(undefined)).toBe(false);
  });

  it('project line shows the state and reason of that project', () => {
    expect(render(<ProjectSchedulerLine projectId="P1" />, status())).toMatch(
      /Next(<!-- -->)?:<\/span>[\s\S]*dev run starts on the next pass/,
    );
    const waiting = status({
      projects: [{ project_id: 'P1', slug: 'demo', state: 'waiting', reason: 'the project is paused' }],
    });
    expect(render(<ProjectSchedulerLine projectId="P1" />, waiting)).toContain('the project is paused');
    expect(render(<ProjectSchedulerLine projectId="P2" />, waiting)).toBe('');
  });

  it('runs that cannot start for an owner-fixable reason show a banner with a Settings link (VM-117)', () => {
    const stuck = status({
      projects: [
        {
          project_id: 'P1',
          slug: 'demo',
          state: 'waiting',
          reason: 'dev run cannot start: no node can take the run',
          cannot_start: {
            reason: "pi: run limits above the node's per-run max (cpus 4 CPUs > 3 CPUs)",
            since: '2026-11-30T10:00:00.000Z',
          },
        },
      ],
    });
    const html = render(<ProjectSchedulerLine projectId="P1" />, stuck);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Runs cannot start:');
    expect(html).toContain('cpus 4 CPUs &gt; 3 CPUs');
    expect(html).toContain('href="/projects/demo/settings"');
  });
});

describe('side slot line (VM-224)', () => {
  it('one line per side mode under the work line, also under a cannot-start banner; none without side modes', () => {
    const side = [
      { mode: 'research' as const, state: 'running' as const, reason: '1 research run (at most 1)', runs: 1 },
    ];
    const html = render(
      <ProjectSchedulerLine projectId="P1" />,
      status({ projects: [{ project_id: 'P1', slug: 'demo', state: 'idle', reason: 'nothing to do', side }] }),
    );
    expect(html).toContain('data-testid="project-scheduler-line"');
    expect(html).toContain('data-testid="project-side-line"');
    expect(html).toContain('Research · running:');
    expect(html).toContain('1 research run (at most 1)');
    const blocked = render(
      <ProjectSchedulerLine projectId="P1" />,
      status({
        projects: [
          {
            project_id: 'P1',
            slug: 'demo',
            state: 'waiting',
            reason: 'x',
            cannot_start: { reason: 'no node fits', since: '2026-12-02T10:00:00Z' },
            side: [{ mode: 'research', state: 'waiting', reason: 'the project is paused', runs: 0 }],
          },
        ],
      }),
    );
    expect(blocked).toContain('Runs cannot start:');
    expect(blocked).toContain('Research · waiting:');
    expect(render(<ProjectSchedulerLine projectId="P1" />, status())).not.toContain('project-side-line');
    // Idle side slots are left out (VM-521).
    const idle = render(
      <ProjectSchedulerLine projectId="P1" />,
      status({
        projects: [
          {
            project_id: 'P1',
            slug: 'demo',
            state: 'idle',
            reason: 'nothing to do',
            side: [
              { mode: 'research', state: 'ready', reason: 'research run starts on the next pass', runs: 0 },
              { mode: 'design', state: 'idle', reason: 'no ready design task', runs: 0 },
            ],
          },
        ],
      }),
    );
    expect(idle).toContain('Research · next:');
    expect(idle).not.toContain('Design ·');
  });
});

describe('scheduler line under the off banner (VM-423)', () => {
  it('leaves out "Waiting: the scheduler is off" (the banner says it) but keeps other reasons', () => {
    const off = 'the scheduler is off — runs start only manually';
    const html = render(
      <ProjectSchedulerLine projectId="P1" />,
      status({
        enabled: false,
        setting: 'off',
        reason: off,
        projects: [{ project_id: 'P1', slug: 'demo', state: 'waiting', reason: off }],
      }),
    );
    expect(html).not.toContain('project-scheduler-line');
    const running = render(
      <ProjectSchedulerLine projectId="P1" />,
      status({
        enabled: false,
        setting: 'off',
        reason: off,
        projects: [{ project_id: 'P1', slug: 'demo', state: 'running', reason: 'dev run' }],
      }),
    );
    expect(running).toContain('project-scheduler-line');
    expect(running).toMatch(/Running(<!-- -->)?:<\/span> (<!-- -->)?dev run<\/span>/);
  });
});
