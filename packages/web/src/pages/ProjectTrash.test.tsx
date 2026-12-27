// A project in the trash (VM-2600): its pages say so with Restore, and offer no new task, run, chat or message.
import { boardData, boardKey } from './board/boardData.js';
import type { Automation, Pipeline, Project, Runbook, Schedule, Task } from '@vibem/shared';
import { Route, Routes } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { fullTime } from '../ui/format.js';
import { renderBothModes } from '../ui/renderModes.js';
import { AUTOMATIONS_KEY, execKey } from './automations/AutomationsPanel.js';
import { schedulesKey } from './automations/SchedulesSection.js';
import { pipelinesKey } from './pipelines/PipelinesPage.js';
import { projectKey, ProjectPage } from './ProjectPage.js';
import { TRASHED_COMPOSER } from './ProjectTrash.js';
import { runbooksKey } from './workshop/RunbooksPage.js';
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
  deleted_at: null,
  purge_at: null,
} as Project;
const purge_at = '2026-12-31T18:00:00.000Z';
const trashed = { ...shop, status: 'deleted', deleted_at: '2026-12-24T18:00:00.000Z', purge_at } as Project;

/** An empty board has no toolbar (VM-2742): the board holds one task, so its New task button could be there. */
const task = {
  id: '01JTASK0000000000000000001',
  version: 1,
  key: 'SH-1',
  project_id: shop.id,
  title: 'Task 1',
  description: '',
  acceptance: [],
  type: 'feature',
  status: 'ready',
  source: 'owner',
  priority: 2,
  size: 'M',
  depends_on: [],
  labels: [],
  mode: 'any',
  requirements: {},
  model_override: {},
  attempts: 0,
  max_attempts: 3,
  assumptions: [],
  created_by: 'owner',
  created_at: '2026-12-20T18:00:00.000Z',
  updated_at: '2026-12-20T18:00:00.000Z',
} as unknown as Task;

const runbook = {
  id: '01JRBOK0000000000000000001',
  project_id: shop.id,
  name: 'Debloat',
  prompt: 'Remove the ads',
  inputs: [],
  requires: { tools: [], devices: [] },
  policy: 'ask',
  trigger: null,
  version: 1,
} as unknown as Runbook;
const schedule = {
  id: '01JSCHD0000000000000000001',
  project_id: shop.id,
  name: 'Monthly',
  cron: '0 9 1 * *',
  enabled: true,
  action: { kind: 'runbook', runbook_id: runbook.id },
} as unknown as Schedule;

const pipeline = {
  id: '01JPIPE0000000000000000001',
  project_id: shop.id,
  name: 'release',
  enabled: true,
  triggers: [],
  steps: [{}],
  version: 1,
} as unknown as Pipeline;
const rule = {
  id: '01JRULE0000000000000000001',
  project_id: shop.id,
  name: 'Test after dev',
  enabled: true,
  when: { events: ['run.ended'] },
  then: { kind: 'start_run', mode: 'test' },
  max_per_hour: 10,
  version: 1,
} as unknown as Automation;

const pages = (project: Project, tab: string, tasks: Task[] = [task]) =>
  Object.values(
    renderBothModes(
      <Routes>
        <Route path="/projects/:slug/*" element={<ProjectPage />} />
      </Routes>,
      {
        location: `/projects/shop/${tab}`,
        seed: (c) => {
          c.setQueryData(projectKey('shop'), project);
          c.setQueryData(boardKey(project.id), boardData(tasks));
          c.setQueryData(runbooksKey(project.id), [runbook]);
          c.setQueryData(schedulesKey(project.id), [schedule]);
          c.setQueryData(pipelinesKey(project.id), [pipeline]);
          c.setQueryData(AUTOMATIONS_KEY, [rule]);
          c.setQueryData(execKey(rule.id), []);
        },
      },
    ),
  );

describe('a project in the trash', () => {
  it('says until when it is there, with Restore, on every tab', () => {
    for (const tab of ['board', 'controller', 'runs', 'settings']) {
      for (const html of pages(trashed, tab)) {
        expect(html).toContain('data-testid="project-trash"');
        expect(html).toContain(`In the trash until ${fullTime(purge_at)}.`);
        expect(html).toContain('Restore</button>');
        expect(html).not.toContain('Run now');
        expect(html).not.toContain('aria-label="Rename project"');
      }
    }
  });

  it('offers no new task on the board; other projects keep + Task', () => {
    for (const html of pages(trashed, 'board')) {
      expect(html).toContain('SH-1');
      expect(html).not.toContain('title="New task"');
      expect(html).not.toContain('+ Task');
    }
    for (const html of pages(shop, 'board')) {
      expect(html).toContain('title="New task"');
      expect(html).not.toContain('data-testid="project-trash"');
    }
  });

  it('offers no new task on an empty board either; other projects have it in the message', () => {
    for (const html of pages(trashed, 'board', [])) {
      expect(html).not.toContain('title="New task"');
      expect(html).not.toContain('+ Task');
      expect(html).not.toContain('No tasks yet');
    }
    for (const html of pages(shop, 'board', [])) {
      // An empty board has the button in its message (VM-2742).
      expect(html).toContain('No tasks yet');
      expect(html).toMatch(/Task<\/button>/);
      expect(html).not.toContain('data-testid="project-trash"');
    }
  });

  it('takes no messages and starts no chats', () => {
    for (const html of pages(trashed, 'controller')) {
      expect(html).toMatch(/<textarea[^>]*disabled=""/);
      expect(html).toContain(TRASHED_COMPOSER);
      expect(html).not.toContain('aria-label="New chat"');
    }
    for (const html of pages(shop, 'controller')) {
      expect(html).not.toContain(TRASHED_COMPOSER);
      expect(html).toContain('aria-label="New chat"');
    }
    for (const html of pages({ ...trashed, kind: 'workshop' } as Project, 'chats')) {
      expect(html).toContain(TRASHED_COMPOSER);
      expect(html).not.toContain('aria-label="New chat"');
    }
  });

  it('shows the runbooks of a workshop without Run now, add, menu or a live ask-first switch (VM-2997)', () => {
    const at = (project: Project, tab: string) => pages({ ...project, kind: 'workshop' } as Project, tab);
    const policy = (html: string) => /<div[^>]*aria-label="Debloat: when scheduled".*?<\/div>/s.exec(html)?.[0];
    for (const tab of ['chats', 'runbooks']) {
      for (const html of at(trashed, tab)) {
        expect(html).toContain('aria-label="Runbook Debloat"');
        expect(html).not.toContain('aria-label="Run Debloat now"');
        expect(html).not.toContain('aria-label="Add runbook"');
        expect(html).not.toContain('aria-label="Debloat: edit, schedule, delete"');
        for (const button of policy(html)?.match(/<button[^>]*>/g) ?? []) expect(button).toContain('disabled=""');
      }
      for (const html of at(shop, tab)) expect(html).toContain('aria-label="Run Debloat now"');
    }
    // The switch is there to look at: on the Runbooks page in both modes.
    for (const html of at(trashed, 'runbooks')) expect(policy(html)).toContain('disabled=""');
    for (const html of at(shop, 'runbooks')) expect(policy(html)).not.toContain('disabled=""');
  });

  it('shows pipelines, rules and schedules without Run, add, edit or a live switch (VM-3034)', () => {
    const offered = [
      'Run release…',
      'release: edit, test, runs, delete',
      'New pipeline',
      'Test after dev: edit, delete',
      'Add rule',
      'Run Monthly now',
      'Monthly: edit, delete',
      'Add schedule',
    ];
    const toggle = (html: string, name: string) =>
      (html.match(/<button[^>]*>/g) ?? []).find((b) => b.includes(`aria-label="${name} enabled"`));
    for (const html of pages(trashed, 'automation')) {
      for (const row of ['Pipeline release', 'Rule Test after dev', 'Schedule Monthly'])
        expect(html).toContain(`aria-label="${row}"`);
      for (const label of offered) expect(html).not.toContain(`aria-label="${label}"`);
      expect(html).toContain('aria-label="release: runs"');
      expect(html).toContain('off in the trash');
      for (const name of ['Test after dev', 'Monthly']) expect(toggle(html, name)).toContain('disabled=""');
    }
    for (const html of pages(shop, 'automation')) {
      for (const label of offered) expect(html).toContain(`aria-label="${label}"`);
      for (const name of ['Test after dev', 'Monthly']) expect(toggle(html, name)).not.toContain('disabled=""');
    }
  });
});
