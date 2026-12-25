// A project in the trash (VM-2600): its pages say so with Restore, and offer no new task, run, chat or message.
import type { Project, Task } from '@vibem/shared';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { fullTime } from '../ui/format.js';
import { renderBothModes } from '../ui/renderModes.js';
import { boardKey } from './board/model.js';
import { projectKey, ProjectPage } from './ProjectPage.js';
import { TRASHED_COMPOSER } from './ProjectTrash.js';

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
          c.setQueryData(boardKey(project.id), tasks);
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
});
