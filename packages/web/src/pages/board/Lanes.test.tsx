// Parallel lanes on the Board (task 476, SPEC §17.35): limit chip, lane cards, swimlane view, runs by lane, badges.
import { boardData, boardKey } from './boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LaneView, Project, Run, Task } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter, StaticRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { BoardPage, TaskCard } from './BoardPage.js';
import {
  LANES_PANEL_KEY,
  LaneBadge,
  LaneDetails,
  LanesPanel,
  lanesChipText,
  MAIN_STREAM_COLOR,
  laneColor,
  lanesKey,
  lanesPanelOpen,
  pausedTaskKey,
  pausedText,
  PhoneLaneLine,
} from './Lanes.js';
import { milestonesKey } from '../milestones/milestonesQuery.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const project = {
  id: P,
  slug: 'shop',
  name: 'Shop',
  key_prefix: 'SH',
  status: 'active',
  version: 1,
} as unknown as Project;

const task = (n: number, over: Partial<Task> = {}) =>
  ({
    id: `01JTASK${String(n).padStart(19, '0')}`,
    key: `SH-${n}`,
    project_id: P,
    title: `Task ${n}`,
    status: 'ready',
    source: 'owner',
    priority: 2,
    milestone_id: null,
    depends_on: [],
    labels: [],
    mode: 'any',
    type: 'feature',
    attempts: 0,
    max_attempts: 3,
    owner_review: false,
    updated_at: now,
    created_at: now,
    ...over,
  }) as unknown as Task;

const tasks = [
  task(1, { title: 'Web: cart badge' }),
  task(2, { title: 'Web: checkout page', status: 'in_progress' }),
  task(3, { title: 'Node: retry pushes' }),
  task(4, { title: 'Docs for main stream' }),
];

const lane = (key: string, name: string, ts: Task[], over: Partial<LaneView> = {}) =>
  ({
    id: `01JLANE${key.padStart(19, '0')}`,
    key,
    name,
    status: 'open',
    owned_paths: [`packages/${name.toLowerCase()}/**`],
    justification: `${name} touches only its own package`,
    paused: null,
    tasks: ts.map((t) => ({ id: t.id, key: t.key, title: t.title, status: t.status, priority: t.priority })),
    progress: { total: ts.length, done: 0, open: ts.length },
    ...over,
  }) as unknown as LaneView;

const lanes = [
  lane('A', 'Web', [tasks[0]!, tasks[1]!]),
  lane('B', 'Node', [tasks[2]!], { paused: { reason: 'merge conflict: SH-9', task_id: null, at: now } }),
];

const run = (id: string, over: Partial<Run>) =>
  ({ id, mode: 'dev', status: 'running', lane_id: null, task_ids: [], started_at: now, ...over }) as unknown as Run;

function render(path: string, opts: { lanes?: LaneView[]; max?: number; runs?: Run[]; open?: boolean } = {}) {
  // The lanes chip opens its panel from the stored choice (VM-1441: collapsed by default).
  if (opts.open) vi.stubGlobal('localStorage', { getItem: () => 'open', setItem: () => {} });
  try {
    return renderBoard(path, opts);
  } finally {
    vi.unstubAllGlobals();
  }
}

function renderBoard(path: string, opts: { lanes?: LaneView[]; max?: number; runs?: Run[] }) {
  const c = new QueryClient();
  c.setQueryData(boardKey(P), boardData(tasks));
  c.setQueryData(milestonesKey(P), []);
  c.setQueryData(lanesKey(P), opts.lanes ?? []);
  c.setQueryData(['config', 'project', P, 'effective'], { workflow: { max_dev_runs: opts.max ?? 1 } });
  c.setQueryData(['runs', 'project', P, 'lanes'], opts.runs ?? []);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <BoardPage project={project} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('lane colours (VM-424)', () => {
  it('never gray like the main stream; lanes A–D all distinct, C and D outlined', () => {
    const keys = ['A', 'B', 'C', 'D'];
    const colors = keys.map((key) => laneColor({ key }));
    expect(new Set(colors).size).toBe(4);
    expect(colors).not.toContain(MAIN_STREAM_COLOR);
    expect(colors).not.toContain('var(--tx2)');
    const tone = (key: string) => /data-lane-tone="(\w+)"/.exec(renderToString(<LaneBadge lane={{ key }} />))![1];
    expect(keys.map(tone)).toEqual(['fill', 'fill', 'outline', 'outline']);
    expect(tone('E')).toBe('fill');
    expect(/data-lane-tone="(\w+)"/.exec(renderToString(<LaneBadge lane={null} />))![1]).toBe('main');
  });
});

describe('lane badge glossary hint (VM-1884)', () => {
  it('has no button of its own unless asked: it sits inside lane chips, links and clickable rows', () => {
    expect(renderToString(<LaneBadge lane={{ key: 'D' }} />)).not.toContain('<button');
    expect(renderToString(<LaneBadge lane={{ key: 'D' }} />)).toContain('lane D');
    expect(
      renderToString(
        <MemoryRouter>
          <LaneBadge lane={{ key: 'D' }} hint />
        </MemoryRouter>,
      ),
    ).toContain('<button');
  });
});

describe('lanes on the board (task 476)', () => {
  it('one stream by default: no lanes panel; the Lanes view is offered anyway (VM-1440: it opens a lane)', () => {
    const html = render('/projects/shop/board');
    expect(html).not.toContain('lanes in use');
    expect(html).toMatch(/role="radio"[^>]*>Lanes</);
  });

  it('no lane open: no lanes row, whatever the limit (VM-2751); the Lanes view opens the first one', () => {
    const html = render('/projects/shop/board', { max: 8, open: true });
    expect(html).not.toContain('aria-label="Lanes"');
    expect(html).not.toContain('+ Lane');
    expect(html).not.toContain('of 8');
  });

  it('the chip in words: lanes of the limit, stuck, paused and running ones (VM-2751)', () => {
    const paused = { paused: { reason: 'merge conflict', task_id: null, at: now } };
    const open = { paused: null };
    const text = (l: object[], max: number | null | undefined, running: number) =>
      lanesChipText(l as LaneView[], max, running);
    expect(text([open, open, open], 8, 0)).toBe('Lanes 3 of 8');
    expect(text([{ ...paused, stuck: 'its run was lost' }, open], 8, 1)).toBe('Lanes 2 of 8 · 1 stuck, 1 running');
    expect(text([paused, open], 2, 0)).toBe('Lanes 2 of 2 · 1 paused');
    // Off or not read: no limit is named.
    expect(text([open], 1, 0)).toBe('Lanes 1');
    expect(text([open], null, 0)).toBe('Lanes 1');
  });

  it('lanes off with a lane still open (dev_runs lowered to 1, VM-1259): the chip names no limit', () => {
    const html = render('/projects/shop/board', { lanes: [lanes[0]!], max: 1, open: true });
    expect(html).toContain('>Lanes 1<');
    expect(html).not.toContain('1 of 1');
    expect(html).not.toContain('+ Lane');
    expect(html).toContain('Change max dev runs…');
  });

  it('open lanes: one compact item each (badge, name, state, progress), no details until one is clicked (VM-481)', () => {
    const html = render('/projects/shop/board', {
      lanes,
      max: 2,
      runs: [run('01JRUN00000000000000000001', { lane_id: lanes[0]!.id, task_ids: [tasks[1]!.id] })],
      open: true,
    });
    expect(html).toContain('2 of 2');
    // + Lane lives in the Lanes view (VM-2751).
    expect(html).not.toContain('+ Lane');
    expect(html).toMatch(/href="\/projects\/shop\/board\?view=lanes"[^>]*>Open the Lanes view</);
    // The panel is open (the stored choice) with its chip; one item per lane.
    expect(html).toMatch(/<button[^>]*aria-expanded="true"[^>]*aria-controls="lanes-panel-body"/);
    expect(html).toContain('aria-label="Open lanes"');
    expect(html).toContain('aria-label="Lane A: Web"');
    expect(html).toContain(`border-left:3px solid ${laneColor(lanes[0]!)}`);
    expect(html).toContain('dev · running');
    // The paused reason names its task as a link to it.
    expect(html).toContain('href="/projects/shop/board?task=SH-9"');
    expect(html).toContain('>0/2<');
    // Owned paths, why and Close lane only in a lane's details.
    expect(html).not.toContain('packages/web/**');
    expect(html).not.toContain('Web touches only its own package');
    expect(html).not.toContain('Close lane');
    // Task cards carry their lane badge; the Lanes view is offered.
    expect(html).toContain('lane A');
    expect(html).toContain('>Lanes<');
  });

  it('collapsed by default (VM-1441): one "Lanes N of M" chip in the filter chip row, no lane list', () => {
    const html = render('/projects/shop/board?milestone=nope', { lanes, max: 2 });
    expect(html).toMatch(
      /<button[^>]*aria-expanded="false"[^>]*aria-controls="lanes-panel-body"[^>]*>Lanes 2 of 2 · 1 paused</,
    );
    expect(html).not.toContain('aria-label="Open lanes"');
    expect(html).not.toContain('+ Lane');
    // The board's active filters share the row.
    expect(html).toContain('aria-label="Remove filter Milestone: ?"');
  });

  it('lane details: owned paths, why, the paused reason linking its merge task, its tasks link, Close lane… (VM-481)', () => {
    const merge = task(9, { title: 'Merge lane B' });
    const paused = lane('B', 'Node', [tasks[2]!], {
      paused: { reason: 'merge conflict: SH-9', task_id: merge.id, at: now },
      idle_reason: 'ignored while paused',
    } as Partial<LaneView>);
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/projects/shop/board">
          <LaneDetails
            project={project}
            lane={paused}
            run={undefined}
            pausedKey={pausedTaskKey(paused, [merge])}
            onHide={() => {}}
            onClose={() => {}}
          />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('aria-label="Lane B details"');
    expect(html).toContain('packages/node/**');
    expect(html).toContain('Node touches only its own package');
    expect(html).toContain('href="/projects/shop/board?task=SH-9"');
    expect(html).toContain('href="/projects/shop/board?view=lanes&amp;lane=B"');
    expect(html).toContain('Its 1 task in the Lanes view');
    expect(html).toContain('Close lane…');
    expect(html).toContain('aria-label="Hide lane B details"');
  });

  it('a lane with a run profile shows its badge in the details (VM-1913)', () => {
    const withProfile = lane('B', 'Node', [tasks[2]!], {
      run_profile: { account: 'work-claude', model: 'claude-opus-5-6', allow_fallback: false },
    } as Partial<LaneView>);
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/projects/shop/board">
          <LaneDetails
            project={project}
            lane={withProfile}
            run={undefined}
            pausedKey={null}
            onHide={() => {}}
            onClose={() => {}}
          />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('work-claude · opus');
    expect(html).toContain('aria-label="Run profile: account work-claude, model claude-opus-5-6"');
  });

  it('a stuck paused lane says so in its details and strip (VM-632)', () => {
    const merge = task(9, { title: 'Merge lane B' });
    const stuck = lane('B', 'Node', [tasks[2]!], {
      paused: { reason: 'merge conflict: SH-9', task_id: merge.id, at: now },
      stuck: 'its run was lost (SH-9 in review)',
    } as Partial<LaneView>);
    const details = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/projects/shop/board">
          <LaneDetails
            project={project}
            lane={stuck}
            run={undefined}
            pausedKey={pausedTaskKey(stuck, [merge])}
            onHide={() => {}}
            onClose={() => {}}
          />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(details).toContain('data-testid="lane-stuck"');
    expect(details).toMatch(/stuck<\/span>: <!-- -->its run was lost \(SH-9 in review\)/);
    expect(pausedText(stuck)).toBe('paused: merge conflict: SH-9 · stuck: its run was lost (SH-9 in review)');
    const html = render('/projects/shop/board', { lanes: [lanes[0]!, stuck], max: 2, runs: [], open: true });
    expect(html).toContain('(stuck)');
    // Orange only while a lane is stuck (VM-2751).
    expect(html).toMatch(/border-ac text-ac[^>]*>Lanes 2 of 2 · 1 stuck</);
    expect(html).toContain('title="paused: merge conflict: SH-9 · stuck: its run was lost (SH-9 in review)"');
    // Not stuck: no stuck text.
    expect(render('/projects/shop/board', { lanes, max: 2, runs: [] })).not.toContain('stuck');
  });

  it('the paused task: by id, else the first key in the reason, else none', () => {
    const t9 = { id: 'T9', key: 'SH-90' };
    const p = (reason: string, task_id: string | null) => ({ paused: { reason, task_id, at: now } });
    expect(pausedTaskKey(p('merge conflict: SH-9', 'T9'), [t9])).toBe('SH-90');
    expect(pausedTaskKey(p('merge conflict: VM-476', null), [])).toBe('VM-476');
    expect(pausedTaskKey(p('merge conflict', null), [])).toBeNull();
    expect(pausedTaskKey({ paused: null }, [])).toBeNull();
  });

  it('panel open state: the stored choice wins, else collapsed to its chip (VM-1441)', () => {
    expect(lanesPanelOpen(null)).toBe(false);
    expect(lanesPanelOpen('closed')).toBe(false);
    expect(lanesPanelOpen('open')).toBe(true);
    expect(lanesPanelOpen('garbage')).toBe(false);
    expect(LANES_PANEL_KEY).toBe('vm-lanes-panel');
  });

  it('the panel shows the lane the board holds as open, so a switch of the layout keeps it (VM-3166)', () => {
    const panel = (selectedKey: string | null) => {
      vi.stubGlobal('localStorage', { getItem: () => 'open', setItem: () => {} });
      try {
        return renderToString(
          <QueryClientProvider client={new QueryClient()}>
            <StaticRouter location="/projects/shop/board">
              <LanesPanel
                project={project}
                lanes={lanes}
                maxLanes={2}
                runs={[]}
                tasks={tasks}
                selectedKey={selectedKey}
                setSelectedKey={() => {}}
              />
            </StaticRouter>
          </QueryClientProvider>,
        );
      } finally {
        vi.unstubAllGlobals();
      }
    };
    expect(panel(null)).not.toContain('aria-label="Lane A details"');
    const open = panel('A');
    expect(open).toContain('aria-label="Lane A details"');
    expect(open).not.toContain('aria-label="Lane B details"');
  });

  it('swimlane view: rows per lane plus the main stream, live task highlighted, runs grouped by lane', () => {
    const html = render('/projects/shop/board?view=lanes', {
      lanes,
      max: 2,
      runs: [
        run('01JRUN00000000000000000001', { lane_id: lanes[0]!.id, task_ids: [tasks[1]!.id] }),
        run('01JRUN00000000000000000002', { mode: 'test', status: 'succeeded' }),
      ],
    });
    expect(html).toContain('aria-label="Lanes board"');
    expect(html).toContain('main stream');
    expect(html).toContain('Docs for main stream');
    expect(html).toMatch(/<article[^>]*data-live=""[^>]*class="[^"]*border-ac /);
    expect(html).toContain('Runs by lane');
    expect(html).toContain('exclusive test session');
    expect(html).toContain('>all<');
    // Run links open the project's run page; `/runs/<id>` is no route (VM-2517).
    expect(html).toMatch(/href="\/projects\/shop\/runs\/01JRUN00000000000000000001"[^>]*>dev · running/);
    expect(html).toContain('href="/projects/shop/runs/01JRUN00000000000000000002"');
    expect(html).not.toContain('href="/runs/');
    const phone = renderToString(
      <MemoryRouter>
        <PhoneLaneLine
          project={project}
          lane={lanes[0]!}
          run={run('01JRUN00000000000000000001', {})}
          blocker={null}
          taskHref={(k) => `/t/${k}`}
        />
      </MemoryRouter>,
    );
    expect(phone).toContain('href="/projects/shop/runs/01JRUN00000000000000000001"');
  });

  it('swimlane rows: progress and a Settings link to the LaneDrawer (VM-1442)', () => {
    const html = render('/projects/shop/board?view=lanes', { lanes, max: 2 });
    expect(html).toMatch(
      /aria-label="Settings of lane A"[^>]*href="\/projects\/shop\/board\?view=lanes&amp;lane_settings=A"/,
    );
    expect(html).toContain('aria-label="Settings of lane B"');
    expect(html).toContain('0/2 done');
  });

  it('a swimlane per lane (VM-1458): header with state, progress bar and ⋮ menu; the blocker line links its task', () => {
    const idle = [
      lane('A', 'Web', [tasks[0]!, tasks[1]!], {
        idle_reason: 'no actionable dev task: SH-1 waits for SH-4 (backlog)',
      } as Partial<LaneView>),
      lanes[1]!,
    ];
    const html = render('/projects/shop/board?view=lanes', { lanes: idle, max: 2 });
    expect(html).toContain('aria-label="Lanes board"');
    expect(html).toContain('aria-label="Lane A: Web"');
    expect(html).toContain('aria-label="Main stream"');
    expect(html).toContain('aria-label="Lane A progress"');
    expect(html).toContain('aria-label="Lane A menu"');
    expect(html).toContain('data-testid="lane-idle-reason"');
    expect(html).toMatch(/<a[^>]*href="\/projects\/shop\/board\?view=lanes&amp;task=SH-4"[^>]*>Open SH-4<\/a>/);
    // Phones (VM-1641): the blocker sits in the lane card's second line, rendered on phones only (never a hidden
    // duplicate of the desktop state on desktop); the separate row is desktop-only.
    expect(html).not.toContain('data-testid="lane-phone-line"');
    const phone = renderToString(
      <MemoryRouter>
        <PhoneLaneLine project={project} lane={idle[0]!} run={undefined} blocker="SH-4" taskHref={(k) => `/t/${k}`} />
      </MemoryRouter>,
    );
    expect(phone).toMatch(/idle<\/span>.*0\/2 done.*waits: SH-1 needs SH-4 \(backlog\).*>Open SH-4<\/a>/);
    // Waiting is normal (VM-2750): the warning sign stands only on the paused lane's line.
    expect(html).toContain('SH-1 waits for SH-4 (backlog).');
    expect(html.match(/lucide-triangle-alert/g)).toHaveLength(1);
    expect(html).toMatch(/lucide-triangle-alert(?:(?!<section).)*data-testid="lane-paused"/s);
    // Lane B is paused: its blocker line is the paused line, its state pill says so.
    expect(html).toContain('data-testid="lane-paused"');
    expect(html).toMatch(/>paused<\/span>/);
  });

  it('an ordered lane shows its numbered list inline with the next task marked, no columns (VM-1458)', () => {
    const ordered = [
      lane('A', 'Web', [tasks[0]!, tasks[1]!], {
        ordered: true,
        order_policy: 'skip',
        wait_for_merge: false,
        task_ids: [tasks[0]!.id, tasks[1]!.id],
      } as Partial<LaneView>),
    ];
    const html = render('/projects/shop/board?view=lanes', { lanes: ordered, max: 2 });
    const a = html.slice(html.indexOf('aria-label="Lane A: Web"'), html.indexOf('aria-label="Main stream"'));
    expect(a).toContain('aria-label="Lane A task order"');
    expect(a).toContain('>skips held tasks<');
    expect(a).toContain('>1.<');
    expect(a).toContain('>next<');
    expect(a).not.toContain('data-swim-col');
    // The order settings stay in the drawer: no policy select inline.
    expect(a).not.toContain('When the first task is held');
    expect(a).toContain('Add a task…');
  });

  it('swimlane view filtered to one lane (?lane=A): only its row, Show all lanes (VM-481)', () => {
    const html = render('/projects/shop/board?view=lanes&lane=A', { lanes, max: 2 });
    expect(html).toContain('Web: cart badge');
    expect(html).not.toContain('Docs for main stream');
    expect(html).not.toContain('Node: retry pushes');
    expect(html).toContain('Show all lanes');
    expect(html).toContain('href="/projects/shop/board?view=lanes"');
    // An unknown lane key shows every row.
    expect(render('/projects/shop/board?view=lanes&lane=Z', { lanes, max: 2 })).toContain('Docs for main stream');
  });
});

async function swimHtml(ts: Task[], over: Partial<LaneView> = {}) {
  const { SwimlaneBoard } = await import('./Lanes.js');
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <StaticRouter location="/projects/shop/board?view=lanes">
        <SwimlaneBoard
          project={project}
          lanes={[lane('A', 'Web', ts, over)]}
          tasks={ts}
          runs={[]}
          renderCard={(t, flags) => (
            <TaskCard
              task={t}
              msKey={new Map()}
              projectName={() => undefined}
              density="compact"
              flags={flags}
              onOpen={() => undefined}
            />
          )}
        />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('swimlane header (VM-2744)', () => {
  it('keeps the order tag and run profile in a row of their own, apart from the state and progress', async () => {
    const html = await swimHtml([task(1)], {
      ordered: true,
      order_policy: 'skip',
      wait_for_merge: true,
      run_profile: { model: 'opus', effort: 'high', allow_fallback: false },
    });
    const [facts, notes] = html.slice(html.indexOf('<h3')).split('data-testid="lane-header-notes"');
    expect(facts).toContain('0/1 done');
    expect(facts).not.toContain('waits for merge');
    // The tag may be cut, so its whole text is the tooltip.
    expect(notes).toMatch(/title="(skips held tasks · waits for merge)">\1</);
    expect(notes).toContain('data-testid="run-profile-badge"');
    // A plain ordered lane has nothing to note (VM-2750).
    const plain = { ordered: true, order_policy: 'stop', wait_for_merge: false } as const;
    expect(await swimHtml([task(1)], plain)).not.toContain('lane-header-notes');
  });
});

describe('swimlane cells (VM-395)', () => {
  it('shows blocked, waiting, verified and backlog tasks of a lane with their badges', async () => {
    const ts = [
      task(11, { title: 'Blocked one', status: 'blocked' }),
      task(12, { title: 'Waiting one', status: 'waiting' }),
      task(13, { title: 'Verified one', status: 'verified' }),
      task(14, { title: 'Backlog one', status: 'backlog' }),
    ];
    const html = await swimHtml(ts);
    for (const t of ['Blocked one', 'Waiting one', 'Verified one', 'Backlog one']) expect(html).toContain(t);
    for (const b of ['>blocked<', '>waiting<', '>verified<', '>backlog<']) expect(html).toContain(b);
    // Columns: backlog in ready, blocked/waiting in progress, verified in review.
    const cells = html.split('data-swim-col=').slice(1);
    expect(cells[0]).toContain('Backlog one');
    expect(cells[1]).toContain('Blocked one');
    expect(cells[1]).toContain('Waiting one');
    expect(cells[2]).toContain('Verified one');
  });

  it('folds a column to its first cards and "+ N more"; done keeps 2 (VM-1458); empty columns hide on phones', async () => {
    const { SWIM_FOLD } = await import('./Lanes.js');
    const ready = Array.from({ length: 6 }, (_, i) => task(20 + i, { title: `Ready ${i}` }));
    const done = Array.from({ length: 5 }, (_, i) => task(30 + i, { title: `Done ${i}`, status: 'done' }));
    const html = await swimHtml([...ready, ...done]);
    const cells = html.split('data-swim-col=').slice(1);
    expect(cells[0]).toContain(`+ ${6 - SWIM_FOLD.open} more`);
    expect(html).toContain('aria-label="ready 6"');
    expect(cells[3]).toContain(`+ ${5 - SWIM_FOLD.done} more`);
    // Phones fold done to its header with Show (VM-1641): its cards and "+ N more" are desktop-only.
    expect(cells[3]).toContain('aria-label="Show 5 done"');
    expect(cells[3]!.match(/<div class="min-w-0 max-md:hidden"><article/g)).toHaveLength(SWIM_FOLD.done);
    expect(cells[1]).toContain('max-md:hidden');
    expect(cells[0]).not.toContain('max-md:hidden');
  });
});

const HELD = 'no actionable dev task in this ordered lane (policy stop: the lane waits for it): SM-1 is in_progress';

describe('swimlane header helpers (VM-1458)', () => {
  it('idleSentence: the idle reason in words, without policy or status names (VM-2750)', async () => {
    const { idleSentence } = await import('./Lanes.js');
    expect(idleSentence(HELD)).toBe('Waiting for SM-1, which is in progress.');
    expect(
      idleSentence('no actionable dev task in this ordered lane (policy skip): A-1 is blocked; A-2 is ready'),
    ).toBe('A-1 is blocked; A-2 is ready.');
    expect(idleSentence('no actionable dev task in this lane: A-1 waits for A-2 (in_progress)')).toBe(
      'A-1 waits for A-2 (in progress).',
    );
    expect(idleSentence('no ready dev task in this lane (open: 2 in_progress)')).toBe(
      'Nothing is ready in this lane (open: 2 in progress).',
    );
    expect(idleSentence('the project drains')).toBe('The project drains.');
  });

  it('orderTag and blockerKey', async () => {
    const { blockerKey, orderTag } = await import('./Lanes.js');
    // Only what differs from a plain ordered lane (VM-2750).
    expect(orderTag({ ordered: false, order_policy: 'stop', wait_for_merge: true })).toBe('unordered');
    expect(orderTag({ ordered: true, order_policy: 'stop', wait_for_merge: false })).toBeNull();
    expect(orderTag({ ordered: true, order_policy: 'stop', wait_for_merge: true })).toBe('waits for merge');
    expect(blockerKey('no actionable dev task: VM-1195 waits for VM-1219 (backlog)')).toBe('VM-1219');
    expect(blockerKey(HELD)).toBe('SM-1');
    expect(blockerKey('no ready dev task')).toBeNull();
    expect(blockerKey(undefined)).toBeNull();
  });

  it('idleShort: the phone lane card tail (VM-1641)', async () => {
    const { idleShort } = await import('./Lanes.js');
    expect(idleShort('no actionable dev task in this lane: VM-1195 waits for VM-1219 (cancelled)')).toBe(
      'waits: VM-1195 needs VM-1219 (cancelled)',
    );
    expect(idleShort('no actionable dev task: A-1 waits for A-2 (backlog); A-3 is held')).toBe(
      'waits: A-1 needs A-2 (backlog); A-3 is held',
    );
    expect(idleShort('no actionable dev task in this lane')).toBe('nothing ready');
    expect(idleShort('no ready dev task in this ordered lane: every task of its list is finished or in review')).toBe(
      'Every task of its list is finished or in review.',
    );
    expect(idleShort(HELD)).toBe('waits for SM-1 (in progress)');
  });
});

describe('live runs of tasks (VM-397)', () => {
  it('maps each task to its active run and node; ended runs do not count', async () => {
    const { liveRunIndex } = await import('./Lanes.js');
    const a = tasks[0]!.id;
    const b = tasks[1]!.id;
    const index = liveRunIndex(
      [
        run('01JRUN00000000000000000003', { status: 'running', task_ids: [a], node_id: 'N1' }),
        run('01JRUN00000000000000000002', { status: 'succeeded', task_ids: [b], node_id: 'N1' }),
        run('01JRUN00000000000000000001', { status: 'queued', task_ids: [a], node_id: null }),
      ],
      (id) => (id === 'N1' ? 'pi5-master' : '–'),
    );
    expect(index.get(a)?.run.id).toBe('01JRUN00000000000000000003');
    expect(index.get(a)?.node).toBe('pi5-master');
    expect(index.has(b)).toBe(false);
  });
});

describe('runs of a project (VM-2735)', () => {
  // A dev run at work, then 70 short test runs that ended.
  const at = (min: number) => new Date(Date.UTC(2026, 11, 20, 8, min)).toISOString();
  const long = run('01JRUNLONG0000000000000000', {
    status: 'running',
    mode: 'dev',
    task_ids: [tasks[0]!.id],
    created_at: at(0),
  });
  const ended = Array.from({ length: 70 }, (_, i) =>
    run(`01JRUNENDED00000000000${String(i).padStart(4, '0')}`, {
      status: 'succeeded',
      mode: 'test',
      created_at: at(70 - i),
    }),
  );
  const all = [...ended, long];

  it('has the active run though 60 newer ones ended, each run once', async () => {
    const { fetchProjectRuns, liveRunIndex } = await import('./Lanes.js');
    const list = async (q: Record<string, string | number>) => {
      expect(q.project).toBe(P);
      const wanted = q['filter[status]'] ? String(q['filter[status]']).split(',') : null;
      return { items: all.filter((r) => !wanted || wanted.includes(r.status)).slice(0, Number(q.limit)) };
    };
    const runs = await fetchProjectRuns(P, list);
    expect(runs).toHaveLength(61);
    expect(runs.at(-1)!.id).toBe(long.id);
    expect(liveRunIndex(runs, () => 'pi5').get(tasks[0]!.id)?.run.id).toBe(long.id);
    // Among the newest already: not twice.
    all.splice(0, 40);
    const fewer = await fetchProjectRuns(P, list);
    expect(fewer.filter((r) => r.id === long.id)).toHaveLength(1);
  });

  it('Runs by lane lists an active run before its cut', async () => {
    const { RunsByLane } = await import('./Lanes.js');
    const html = renderToString(
      <StaticRouter location="/">
        <RunsByLane project={project} lanes={[]} runs={[...ended, long]} tasks={tasks} />
      </StaticRouter>,
    );
    expect(html).toContain(long.id);
  });
});
