// Simple mode on the board, the task drawer and the New task form (VM-2199, research VM-2180 task B): the pure deciders
// per mode, and the board and task page rendered in both modes (expert keeps every element and today's wording).
import { boardData, boardKey } from './boardData.js';
import type { QueryClient } from '@tanstack/react-query';
import type { MilestoneView, Project, Run, Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { renderToString } from 'react-dom/server';
import { PauseAfterDialog, pausePointsKey } from '../pause-points/PausePoints.js';
import { BoardPage, FiltersPanel } from './BoardPage.js';
import { StartRunAction } from './StartRun.js';
import {
  activeFilters,
  assumptionLabel,
  barActions,
  boardFilterFields,
  cardMeta,
  heldByIndex,
  DRAWER_FIELDS,
  drawerActions,
  drawerExtras,
  drawerFields,
  drawerSections,
  formFields,
  FORM_FIELDS,
  isFiltered,
  matchesFilter,
  NO_FILTER,
  parseFilter,
  pauseAfterLabel,
  priorityOption,
  taskKey,
} from './model.js';
import { NotePrompt, taskInboxKey } from './TaskDrawer.js';
import { TaskPage } from './TaskPage.js';
import { taskRunsKey } from './taskRuns.js';
import { milestonesKey } from '../milestones/milestonesQuery.js';

const P = '01JPROJ0000000000000000001';
const now = new Date().toISOString();
const project = { id: P, slug: 'shop', name: 'Shop', key_prefix: 'SH', status: 'active', version: 1 } as Project;

function task(n: number, over: Partial<Task> = {}): Task {
  return {
    id: `01JTASK${String(n).padStart(19, '0')}`,
    version: 1,
    key: `SH-${n}`,
    project_id: P,
    title: `Task ${n}`,
    description: '',
    acceptance: [],
    type: 'feature',
    status: 'ready',
    source: 'owner',
    untrusted: false,
    external_url: null,
    trust_approved_by: null,
    priority: 2,
    size: 'M',
    milestone_id: null,
    parent_id: null,
    for_task_id: null,
    allow_tasks: false,
    depends_on: [],
    labels: [],
    mode: 'any',
    requirements: {},
    model_override: {},
    run_profile: null,
    owner_review: false,
    attempts: 0,
    max_attempts: 3,
    handoff: null,
    assumptions: [],
    waiting_on: null,
    created_by: 'owner',
    created_at: now,
    updated_at: now,
    started_at: null,
    done_at: null,
    ...over,
  };
}

describe('simple mode deciders (VM-2199)', () => {
  it('cardMeta: expert shows every part; simple drops source, P2, cost unless outlier, mode, attempts, lane, profile', () => {
    const t = task(1, { depends_on: ['a', 'b'] });
    expect(cardMeta(t, 'expert')).toEqual({
      priority: 'P2',
      source: true,
      cost: 'always',
      mode: true,
      attempts: true,
      lane: true,
      profile: true,
      modeNowhere: true,
      deps: 'deps 2',
    });
    expect(cardMeta(t, 'simple')).toEqual({
      priority: null,
      source: false,
      cost: 'outlier',
      mode: false,
      attempts: false,
      lane: false,
      profile: false,
      modeNowhere: false,
      deps: 'waits for 2',
    });
    expect([0, 1, 3].map((p) => cardMeta(task(1, { priority: p }), 'simple').priority)).toEqual([
      'Urgent',
      'High',
      'Low',
    ]);
    expect(cardMeta(task(1), 'simple').deps).toBeNull();
    expect(cardMeta(t, 'simple', 0).deps).toBeNull();
    expect(cardMeta(t, 'simple', 1).deps).toBe('waits for 1');
    expect(cardMeta(t, 'expert', 0).deps).toBe('deps 2');
  });

  it('heldByIndex: only dependencies that still hold the task count (VM-2606)', () => {
    const dep = (over: Partial<Task>) => task(1, { id: 'DEP', ...over });
    const held = (d: Partial<Task>, status: Task['status'] = 'ready') =>
      heldByIndex([dep(d), task(2, { id: 'T', status, depends_on: ['DEP'] })]).get('T');
    expect(held({ status: 'done' })).toBe(0);
    expect(held({ status: 'review' })).toBe(0);
    expect(held({ status: 'in_progress' })).toBe(1);
    expect(held({ status: 'review', type: 'design' })).toBe(1);
    expect(held({ status: 'cancelled' })).toBe(1);
    expect(held({ status: 'cancelled' }, 'review')).toBe(0);
    expect(held({ status: 'ready' }, 'done')).toBe(0);
    expect(heldByIndex([task(2, { id: 'T', depends_on: ['GONE'] })]).get('T')).toBe(1);
  });

  it('drawerFields: default values are left out (VM-2755); simple also hides the expert ones', () => {
    const DEFAULTS = [
      'type',
      'priority',
      'size',
      'source',
      'mode',
      'milestone',
      'labels',
      'owner_review',
      'attempts',
      'requirements',
    ];
    expect([...drawerFields(task(1), 'expert')]).toEqual(DRAWER_FIELDS.filter((f) => !DEFAULTS.includes(f)));
    const every = task(1, {
      type: 'bug',
      priority: 1,
      size: 'L',
      source: 'agent',
      mode: 'dev',
      milestone_id: 'M',
      labels: ['ui'],
      owner_review: true,
      attempts: 1,
      requirements: { labels: { arch: 'arm64' } },
    });
    expect([...drawerFields(every, 'expert')]).toEqual([...DRAWER_FIELDS]);
    const plain = drawerFields(task(1), 'simple');
    for (const f of [
      'lane',
      'size',
      'source',
      'mode',
      'paths',
      'test_run',
      'run_profile',
      'model_override',
      'attempts',
      'pre_gate',
      'type',
      'priority',
      'milestone',
      'labels',
      'owner_review',
    ] as const) {
      expect(plain.has(f), f).toBe(false);
    }
    for (const f of ['cost', 'created', 'trust', 'waiting_on', 'run_wait', 'parent'] as const) {
      expect(plain.has(f), f).toBe(true);
    }
    const set = drawerFields(task(1, { type: 'bug', milestone_id: 'M', labels: ['ui'], owner_review: true }), 'simple');
    for (const f of ['type', 'milestone', 'labels', 'owner_review'] as const) expect(set.has(f), f).toBe(true);
  });

  it('drawerSections per mode; drawerActions: Mark done, Reject in review, the rest under ⋯ (VM-2755); the phone bar leads with Mark done in simple mode', () => {
    expect(drawerSections('expert')).toEqual({
      handoffTitle: 'Handoff',
      ownerReviewLabel: 'Owner review',
      commits: true,
      dependenciesWhenSet: false,
    });
    expect(drawerSections('simple')).toMatchObject({
      handoffTitle: "Agent's report",
      commits: false,
    });
    const t = task(1, { status: 'in_progress' });
    expect(drawerActions(t)).toEqual({ shown: ['done'], more: ['review', 'reopen', 'block', 'cancel'] });
    expect(drawerActions(task(1, { status: 'review', owner_review: true }))).toEqual({
      shown: ['done', 'reject'],
      more: ['verify', 'reopen', 'block', 'cancel'],
    });
    // Neither can be marked done: the one move (Reopen) leads.
    for (const status of ['done', 'cancelled'] as const)
      expect(drawerActions(task(1, { status }))).toEqual({ shown: ['reopen'], more: [] });
    // Phone bar: expert unchanged (two primaries without a run button), simple one primary, Mark done.
    expect(barActions(t, null)).toMatchObject({ actions: ['review', 'done'] });
    expect(barActions(t, null, 'simple')).toEqual({
      run: null,
      actions: ['done'],
      rest: ['review', 'reopen', 'block', 'cancel'],
    });
    expect(barActions(t, 'held', 'simple').actions).toEqual(['done']);
    // A cancelled task cannot be marked done: its one move (Reopen) leads.
    expect(barActions(task(1, { status: 'cancelled' }), null, 'simple').actions).toEqual(['reopen']);
  });

  it('formFields: simple More fields leave out Mode, Verification, Test run, Paths, Max attempts and Run profile; priority words', () => {
    expect([...formFields('expert')]).toEqual([...FORM_FIELDS]);
    expect([...formFields('simple')]).toEqual([
      'type',
      'priority',
      'size',
      'milestone',
      'labels',
      'depends_on',
      'parent',
      'owner_review',
      'status',
    ]);
    expect([0, 1, 2, 3].map((p) => priorityOption(p, 'expert'))).toEqual(['P0 urgent', 'P1', 'P2', 'P3']);
    expect([0, 1, 2, 3].map((p) => priorityOption(p, 'simple'))).toEqual(['Urgent', 'High', 'Normal', 'Low']);
  });
});

describe('board and task page in both modes (VM-2199)', () => {
  const t1 = task(1, { title: 'Normal owner task' });
  const t2 = task(2, {
    title: 'Urgent agent task',
    status: 'in_progress',
    priority: 0,
    source: 'agent',
    mode: 'dev',
    attempts: 1,
    paths: ['src/**'],
    handoff: 'Did the first half.',
    run_profile: { account: 'provider:codex', effort: 'low', allow_fallback: true },
  });
  const seed = (c: QueryClient) => {
    c.setQueryData(boardKey(P), boardData([t1, t2]));
    c.setQueryData(milestonesKey(P), [] as MilestoneView[]);
    c.setQueryData(PROJECTS_KEY, [project]);
    c.setQueryData(taskKey('SH-2'), t2);
    c.setQueryData(taskRunsKey(t2.id), []);
    c.setQueryData(taskInboxKey(t2.id), []);
  };

  it('board: simple has no Milestones view, Board settings, empty backlog, P2 pill or run profile badge', () => {
    const { simple, expert } = renderBothModes(<BoardPage project={project} />, {
      location: '/projects/shop/board',
      seed,
    });
    for (const s of ['>Milestones<', 'title="Board settings"', 'No backlog', '>P2<', 'run-profile-badge']) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    expect(expert).toContain('>P0<');
    expect(simple).toContain('>Urgent<');
    expect(expert).toContain('attempt 1/3');
    expect(simple).not.toContain('attempt 1/3');
  });

  it('task page: simple hides the expert fields and Commits, says "Agent\'s report"', () => {
    const { simple, expert } = renderBothModes(<TaskPage project={project} taskRef="SH-2" />, {
      location: '/projects/shop/tasks/SH-2',
      seed,
    });
    const hidden = ['>Source<', '>Mode<', '>Run profile<', '>Model override<', '>Attempts<', '>Paths<'];
    for (const s of [...hidden, '>Commits<', '>Handoff<']) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    expect(simple).toContain('Agent&#x27;s report');
    // No dependencies: no section in simple mode.
    expect(expert).toContain('Depends on nothing.');
    expect(simple).not.toContain('Depends on nothing.');
  });

  it('task page: the phone drawer order in both modes (VM-2755): facts, one action row, description … folded rows', () => {
    const { simple, expert } = renderBothModes(<TaskPage project={project} taskRef="SH-2" />, {
      location: '/projects/shop/tasks/SH-2',
      seed,
    });
    for (const [html, report, done] of [
      [expert, '>Handoff<', '>Acceptance<'],
      [simple, 'Agent&#x27;s report<', '>Done when<'],
    ] as const) {
      const order = [
        'data-testid="task-facts"',
        '>Mark done<',
        'aria-label="More actions"',
        '>Description<',
        done,
        report,
        '>Notes<',
        'data-fold="All fields"',
        'data-fold="Runs"',
        'data-fold="Inbox"',
        'data-fold="Attachments"',
      ].map((s) => html.indexOf(s));
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // Behind ⋯, and the values that are only the default nowhere.
      for (const s of ['>To review<', '>Cancel task<', '>Milestone<', '>Labels<', '>Size<', '>none<'])
        expect(html, s).not.toContain(s);
    }
    expect(expert).toContain('1/3 attempts');
    expect(expert).toContain('data-fold="Commits"');
  });
});

describe('simple mode, rest of page B (VM-2214)', () => {
  it('drawerExtras, assumption pills and the pause label per mode', () => {
    expect(drawerExtras('expert')).toEqual({
      acceptanceTitle: 'Acceptance',
      noAcceptance: 'No acceptance criteria.',
      verificationTitle: 'Verification',
      assumptionsTitle: 'Assumptions',
      runDetail: true,
    });
    expect(drawerExtras('simple')).toEqual({
      acceptanceTitle: 'Done when',
      noAcceptance: 'Nothing set yet.',
      verificationTitle: 'Extra checks',
      assumptionsTitle: "Agent's decisions",
      runDetail: false,
    });
    const states = ['open', 'ok', 'changed', 'auto', 'dismissed'] as const;
    expect(states.map((s) => assumptionLabel(s, 'expert'))).toEqual(['open', 'OK', 'changed', 'auto', 'dismissed']);
    expect(states.map((s) => assumptionLabel(s, 'simple'))).toEqual([
      'to confirm',
      'OK',
      'changed',
      'accepted',
      'dismissed',
    ]);
    expect(pauseAfterLabel('expert')).toBe('Pause after this');
    expect(pauseAfterLabel('simple')).toBe('Stop after this task');
  });

  it('Filters: simple offers status, priority, label and milestone; the priority filter from the URL', () => {
    expect([...boardFilterFields('simple')]).toEqual(['milestone', 'priority', 'label', 'status']);
    expect([...boardFilterFields('expert')]).toEqual([
      'milestone',
      'cycle',
      'source',
      'mode',
      'type',
      'label',
      'status',
    ]);
    const props = {
      filter: { ...NO_FILTER, cycle: 3 },
      set: () => {},
      clear: () => {},
      ids: () => [],
      milestones: [{ id: 'M1ID', key: 'M1', title: 'Payments' }] as unknown as MilestoneView[],
      labels: ['payments'],
      cycles: [3],
      stuck: 1,
    };
    const expert = renderToString(<FiltersPanel {...props} />);
    const simple = renderToString(<FiltersPanel {...props} simple />);
    for (const s of ['All sources', 'All modes', 'All types', 'All cycles']) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    expect(expert).not.toContain('All priorities');
    for (const s of ['All milestones', 'All priorities', '>High<', 'All labels', 'Blocked / waiting', 'Cancelled'])
      expect(simple, s).toContain(s);

    const f = parseFilter(new URLSearchParams('priority=1'));
    expect(f.priority).toBe(1);
    expect(isFiltered(f)).toBe(true);
    expect(activeFilters(f, new Map()).map((a) => a.text)).toEqual(['Priority: High']);
    expect(matchesFilter(task(1, { priority: 1 }), f)).toBe(true);
    expect(matchesFilter(task(2, { priority: 2 }), f)).toBe(false);
    expect(parseFilter(new URLSearchParams('priority=9')).priority).toBeUndefined();
    expect(parseFilter(new URLSearchParams('priority=')).priority).toBeUndefined();
    expect(isFiltered(parseFilter(new URLSearchParams('')))).toBe(false);
  });

  it('Run on it: simple shows no mode pill and no model id; expert unchanged', () => {
    const t = task(1, { status: 'in_progress' });
    const run = {
      id: '01JRUN00000000000000000001',
      project_id: P,
      mode: 'dev',
      status: 'running',
      model: 'claude-opus-5-5',
      task_ids: [t.id],
      commits: [],
      created_at: now,
      started_at: now,
    } as unknown as Run;
    const { simple, expert } = renderBothModes(
      <StartRunAction task={t} project={project} runs={[run]} started={null} onStart={() => {}} />,
    );
    expect(expert).toMatch(/>Run<span[^>]*> on it</);
    expect(expert).toContain('claude-opus-5-5');
    expect(expert).toContain('>dev<');
    expect(simple).toContain('Working on it<');
    expect(simple).toContain('href="/projects/shop/runs/01JRUN00000000000000000001"');
    expect(simple).not.toContain('claude-opus-5-5');
    expect(simple).not.toContain('>dev<');
  });

  it('the dialogs of Put on hold and Stop after this task repeat their menu entry; expert as before (VM-2509)', () => {
    const close = () => {};
    const hold = renderBothModes(<NotePrompt task={task(3)} action="block" onCancel={close} onConfirm={close} />);
    expect(hold.simple).toContain('Put SH-3 on hold');
    expect(hold.simple).toContain('>Put on hold</button>');
    expect(hold.simple).not.toMatch(/>[^<]*block/i);
    expect(hold.expert).toContain('Block SH-3');
    expect(hold.expert).toContain('>Block</button>');

    const target = { kind: 'task', id: task(3).id, key: 'SH-3', status: 'ready' } as const;
    const stop = renderBothModes(<PauseAfterDialog projectId={P} target={target} onClose={close} />);
    expect(stop.simple).toContain('Stop after SH-3');
    expect(stop.simple).toContain('>Stop after this task</button>');
    // Simple mode has no Inbox entry (VM-2977).
    expect(stop.simple).toContain('Needs me');
    expect(stop.simple).not.toMatch(/inbox/i);
    expect(stop.expert).toContain('the inbox');
    expect(stop.expert).toContain('Pause after SH-3');
    expect(stop.expert).toContain('>Add pause point</button>');
    // A milestone's button says Pause after this in both modes, and so does its dialog.
    const milestone = { kind: 'milestone', id: 'M', key: 'M5', done: false } as const;
    expect(renderBothModes(<PauseAfterDialog projectId={P} target={milestone} onClose={close} />).simple).toContain(
      'Pause after milestone M5',
    );
  });

  it('task drawer: Pause after this is under ⋯, a set pause point shows with Remove (VM-2755); titles Done when / Extra checks', () => {
    const t = task(3, {
      status: 'in_progress',
      acceptance: ['Totals add up'],
      verification: 'Check the VAT rounding.',
      assumptions: ['VAT is 20 %'],
    });
    const seed = (c: QueryClient) => {
      c.setQueryData(PROJECTS_KEY, [project]);
      c.setQueryData(milestonesKey(P), [] as MilestoneView[]);
      c.setQueryData(taskKey('SH-3'), t);
      c.setQueryData(taskRunsKey(t.id), []);
      c.setQueryData(taskInboxKey(t.id), []);
      c.setQueryData(pausePointsKey(P), []);
    };
    const { simple, expert } = renderBothModes(<TaskPage project={project} taskRef="SH-3" />, {
      location: '/projects/shop/tasks/SH-3',
      seed,
    });
    for (const html of [expert, simple]) {
      expect(html).not.toContain('data-testid="pause-after"');
      expect(html).not.toContain('Pause after this');
      expect(html).toContain('aria-label="More actions"');
    }
    for (const [e, s] of [
      ['>Acceptance<', '>Done when<'],
      ['>Verification<', '>Extra checks<'],
      ['>Assumptions<', '>Agent&#x27;s decisions<'],
    ] as const) {
      expect(expert).toContain(e);
      expect(expert).not.toContain(s);
      expect(simple).toContain(s);
      expect(simple).not.toContain(e);
    }
  });
});
