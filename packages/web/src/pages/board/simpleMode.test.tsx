// Simple mode on the board, the task drawer and the New task form (VM-2199, research VM-2180 task B): the pure deciders
// per mode, and the board and task page rendered in both modes (expert keeps every element and today's wording).
import type { QueryClient } from '@tanstack/react-query';
import type { MilestoneView, Project, Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { milestonesKey } from '../ProjectsPage.js';
import { BoardPage } from './BoardPage.js';
import {
  barActions,
  boardKey,
  cardMeta,
  DRAWER_FIELDS,
  drawerActions,
  drawerFields,
  drawerSections,
  formFields,
  FORM_FIELDS,
  priorityOption,
  taskKey,
} from './model.js';
import { taskInboxKey, taskRunsKey } from './TaskDrawer.js';
import { TaskPage } from './TaskPage.js';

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
  });

  it('drawerFields: expert has every field; simple hides the expert ones and the unset Type/Milestone/Labels/Owner review', () => {
    expect([...drawerFields(task(1), 'expert')]).toEqual([...DRAWER_FIELDS]);
    const plain = drawerFields(task(1), 'simple');
    for (const f of [
      'lane',
      'size',
      'source',
      'mode',
      'paths',
      'run_profile',
      'model_override',
      'attempts',
      'pre_gate',
      'type',
      'milestone',
      'labels',
      'owner_review',
    ] as const) {
      expect(plain.has(f), f).toBe(false);
    }
    for (const f of ['priority', 'cost', 'created', 'trust', 'waiting_on', 'run_wait', 'parent'] as const) {
      expect(plain.has(f), f).toBe(true);
    }
    const set = drawerFields(task(1, { type: 'bug', milestone_id: 'M', labels: ['ui'], owner_review: true }), 'simple');
    for (const f of ['type', 'milestone', 'labels', 'owner_review'] as const) expect(set.has(f), f).toBe(true);
  });

  it('drawerSections and drawerActions per mode; the phone bar leads with Mark done in simple mode', () => {
    expect(drawerSections('expert')).toEqual({
      handoffTitle: 'Handoff',
      ownerReviewLabel: 'Owner review',
      commits: true,
      foldRunsInbox: false,
      dependenciesWhenSet: false,
    });
    expect(drawerSections('simple')).toMatchObject({
      handoffTitle: "Agent's report",
      commits: false,
      foldRunsInbox: true,
    });
    const t = task(1, { status: 'in_progress' });
    expect(drawerActions(t, 'expert')).toEqual({ shown: ['review', 'done', 'reopen', 'block', 'cancel'], more: [] });
    expect(drawerActions(t, 'simple')).toEqual({ shown: ['done', 'cancel'], more: ['review', 'reopen', 'block'] });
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

  it('formFields: simple More fields leave out Mode, Verification, Paths, Max attempts and Run profile; priority words', () => {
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
    c.setQueryData(boardKey(P), [t1, t2]);
    c.setQueryData(milestonesKey(P), [] as MilestoneView[]);
    c.setQueryData(PROJECTS_KEY, [project]);
    c.setQueryData(taskKey('SH-2'), t2);
    c.setQueryData(taskRunsKey(t2.id), []);
    c.setQueryData(taskInboxKey(t2.id), []);
  };

  it('board: simple has no Milestones view, Board settings, empty backlog, owner tag, P2 pill or run profile badge', () => {
    const { simple, expert } = renderBothModes(<BoardPage project={project} />, {
      location: '/projects/shop/board',
      seed,
    });
    for (const s of ['>Milestones<', 'title="Board settings"', 'No backlog', '>owner<', '>P2<', 'run-profile-badge']) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    expect(expert).toContain('>P0<');
    expect(simple).toContain('>Urgent<');
    expect(expert).toContain('attempt 1/3');
    expect(simple).not.toContain('attempt 1/3');
  });

  it('task page: simple hides the expert fields and Commits, folds Runs/Inbox, says "Agent\'s report", Mark done + ⋯', () => {
    const { simple, expert } = renderBothModes(<TaskPage project={project} taskRef="SH-2" />, {
      location: '/projects/shop/tasks/SH-2',
      seed,
    });
    const hidden = ['>Size<', '>Source<', '>Mode<', '>Run profile<', '>Model override<', '>Attempts<', '>Paths<'];
    for (const s of [
      ...hidden,
      '>Type<',
      '>Milestone<',
      '>Labels<',
      '>Owner review<',
      '>Commits<',
      '>Handoff<',
      '>To review<',
    ]) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    expect(expert).not.toContain('More status actions');
    expect(simple).toContain('Agent&#x27;s report');
    expect(simple).toContain('aria-label="More status actions"');
    expect(simple).toContain('>Mark done<');
    expect(simple).toContain('>Cancel task<');
    expect(simple).toMatch(/<details[^>]*data-fold="Runs"/);
    expect(simple).toMatch(/<details[^>]*data-fold="Inbox"/);
    expect(expert).not.toContain('data-fold="Runs"');
    // No dependencies: no section in simple mode.
    expect(expert).toContain('Depends on nothing.');
    expect(simple).not.toContain('Depends on nothing.');
  });
});
