// Scheduler banner and project line (task 530), rendered from a preloaded `GET /scheduler`.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SchedulerStatus } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectSchedulerLine,
  SCHEDULER_KEY,
  SCHEDULER_LINES_KEY,
  SchedulerBanner,
  schedulerOff,
  schedulerSummary,
} from './scheduler.js';
import { renderBothModes } from './renderModes.js';

/** The detail lines expanded (VM-737): the stored choice of this browser. */
function expanded(open = true) {
  const store = new Map([[SCHEDULER_LINES_KEY, open ? '1' : '0']]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
}
afterEach(() => vi.unstubAllGlobals());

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

  it('a refusal it knows reads in plain words with the page that fixes it, the raw reason below (VM-1850)', () => {
    const reason = 'no node can take the run: pi: no usable claude account (no claude account for dev runs)';
    const html = render(
      <ProjectSchedulerLine projectId="P1" />,
      status({
        projects: [
          {
            project_id: 'P1',
            slug: 'demo',
            state: 'waiting',
            reason: `dev run cannot start: ${reason}`,
            cannot_start: { reason, since: '2026-12-13T10:00:00.000Z' },
          },
        ],
      }),
    );
    expect(html).toMatch(
      /data-testid="project-cannot-start-text">No AI account can take dev runs yet\. Add a Claude or Codex account/,
    );
    expect(html).toContain('href="/integrations/ai"');
    expect(html).toContain('Open Accounts');
    expect(html).not.toContain('href="/projects/demo/settings"');
    expect(html).toContain('no usable claude account (no claude account for dev runs)');
  });

  it('simple mode words the cannot-start banner and its raw reason; expert mode is unchanged (VM-3031)', () => {
    const both = (reason: string) =>
      renderBothModes(<ProjectSchedulerLine projectId="P1" />, {
        seed: (c) =>
          c.setQueryData(
            SCHEDULER_KEY,
            status({
              projects: [
                {
                  project_id: 'P1',
                  slug: 'demo',
                  state: 'waiting',
                  reason,
                  cannot_start: { reason, since: '2026-12-13T10:00:00.000Z' },
                },
              ],
            }),
          ),
      });
    const known = both('no node can take the run: pi: no usable claude account (no claude account for dev runs)');
    expect(known.simple).toContain('No AI account can take Build runs yet.');
    expect(known.simple).toContain('No machine can take the run: pi: no usable claude account');
    expect(known.simple).not.toMatch(/dev runs|\bnode\b/);
    expect(known.expert).toContain('No AI account can take dev runs yet.');
    expect(known.expert).toContain('no node can take the run: pi: no usable claude account');
    const raw = both('pi: run limits above the node per-run max (cpus 4 CPUs > 3 CPUs)');
    expect(raw.simple).toContain('pi: run limits above the machine per-run max');
    expect(raw.expert).toContain('pi: run limits above the node per-run max');
  });
});

describe('side slot line (VM-224)', () => {
  it('one line per side mode under the work line, also under a cannot-start banner; none without side modes', () => {
    expanded();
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

describe('lane and side-slot lines fold into one summary (VM-737)', () => {
  const streams = [
    { stream: 'A', lane_id: null, state: 'running' as const, reason: 'dev run 4KQ9ZX running' },
    { stream: 'B', lane_id: null, state: 'idle' as const, reason: 'no ready dev task in this lane (open: 1 waiting)' },
    { stream: 'H', lane_id: null, state: 'idle' as const, reason: 'no actionable dev task in this lane' },
    { stream: 'I', lane_id: null, state: 'waiting' as const, reason: 'a test is due (15 tasks in review)' },
    { stream: 'J', lane_id: null, state: 'idle' as const, reason: 'no ready dev task in this lane (open: 5 review)' },
  ];
  const design =
    'design run: no node can take the run: master: design runs not allowed (node setting runtime.allowed_modes); ' +
    'steamdeck: design runs not allowed (node setting runtime.allowed_modes)';
  const side = [{ mode: 'design' as const, state: 'waiting' as const, reason: design, runs: 0 }];
  const project = (over: object = {}) =>
    status({
      projects: [
        { project_id: 'P1', slug: 'demo', state: 'running', reason: 'dev run running', streams, side, ...over },
      ],
    });

  it('summary: streams counted by state (waiting first), side slots by name; null with nothing to fold', () => {
    expect(schedulerSummary(streams.slice(1), side)).toBe('1 lane waiting, 3 idle · design waiting');
    expect(schedulerSummary([{ ...streams[1]!, stream: 'main' }], [])).toBe('1 stream idle');
    expect(schedulerSummary([], [{ mode: 'research', state: 'ready', reason: 'x', runs: 0 }])).toBe('research next');
    expect(schedulerSummary([], [])).toBeNull();
  });

  it('collapsed by default: the main line and one summary button, no per-lane lines; waiting is emphasised', () => {
    const html = render(<ProjectSchedulerLine projectId="P1" />, project());
    expect(html).toContain('data-testid="project-scheduler-line"');
    expect(html).toMatch(/aria-expanded="false"[^>]*data-testid="project-scheduler-toggle"/);
    expect(html).toContain('1 lane waiting, 3 idle · design waiting');
    expect(html).toMatch(/font-semibold text-tx2[^"]*"><svg[^>]*lucide-chevron-right/);
    expect(html).not.toContain('project-stream-line');
    expect(html).not.toContain('project-side-line');
    // Nothing waiting: a quiet summary.
    const quiet = render(
      <ProjectSchedulerLine projectId="P1" />,
      project({ streams: streams.filter((st) => st.state !== 'waiting'), side: [] }),
    );
    expect(quiet).toContain('3 lanes idle');
    expect(quiet).not.toContain('font-semibold text-tx2 ');
    // Nothing to fold: no button.
    expect(render(<ProjectSchedulerLine projectId="P1" />, project({ streams: [], side: [] }))).not.toContain(
      'project-scheduler-toggle',
    );
  });

  it('expanded (stored per browser): the lines as before, one line each with the full text in the title', () => {
    expanded();
    const html = render(<ProjectSchedulerLine projectId="P1" />, project());
    expect(html).toMatch(/aria-expanded="true"[^>]*data-testid="project-scheduler-toggle"/);
    expect(html.match(/data-testid="project-stream-line"/g)).toHaveLength(4);
    expect(html).toContain('data-testid="project-side-line"');
    expect(html).toContain(`title="Design · waiting: ${design}"`);
    expect(html).toMatch(/class="min-w-0 truncate"/);
    expanded(false);
    expect(render(<ProjectSchedulerLine projectId="P1" />, project())).not.toContain('project-stream-line');
  });

  it('the cannot-start banner is never folded; the summary follows it', () => {
    const html = render(
      <ProjectSchedulerLine projectId="P1" />,
      project({ state: 'waiting', cannot_start: { reason: 'no node fits', since: '2026-12-02T10:00:00Z' } }),
    );
    expect(html).toContain('Runs cannot start:');
    expect(html).toContain('project-scheduler-toggle');
    expect(html).not.toContain('project-stream-line');
  });
});
