// An archived or done project (VM-2716): its pages say that nothing starts there, with the button that brings it back,
// and announce no work: no dev phase, no next time of a schedule, no chat to start.
import type { NextModeView, Project, Schedule } from '@vibem/shared';
import { Route, Routes } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { nextModeKey } from '../ui/phase.js';
import { renderBothModes } from '../ui/renderModes.js';
import { schedulesKey } from './automations/SchedulesSection.js';
import { projectKey, ProjectPage } from './ProjectPage.js';
import { preloadPages } from '../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const active = {
  id: '01M9QZVXZYKTH1W0RW0KRGNAP1',
  slug: 'shop',
  name: 'Shop',
  status: 'active',
  kind: 'product',
  priority: 0,
  version: 1,
} as Project;
const archived = { ...active, status: 'archived' } as Project;
const done = { ...active, status: 'done' } as Project;
const nightly = {
  id: '01M9QZVXZYKTH1W0RW0KRGNAS1',
  project_id: active.id,
  name: 'Nightly',
  cron: '0 3 * * *',
  enabled: true,
  action: { kind: 'start_run', mode: 'test' },
  next_run_at: '2026-12-30T03:00:00.000Z',
  version: 1,
} as unknown as Schedule;
const cycle = {
  reason: 'dev phase: more dev work',
  phase: { current: 'dev', dev_since: new Date(Date.now() - 3_600_000).toISOString(), max_hours: 4 },
} as unknown as NextModeView;

const pages = (project: Project, tab: string) =>
  renderBothModes(
    <Routes>
      <Route path="/projects/:slug/*" element={<ProjectPage />} />
    </Routes>,
    {
      location: `/projects/shop/${tab}`,
      seed: (c) => {
        c.setQueryData(projectKey('shop'), project);
        c.setQueryData(schedulesKey(project.id), [nightly]);
        c.setQueryData(nextModeKey(project.id), cycle);
      },
    },
  );
const text = (html: string) => html.replace(/<!-- -->/g, '');

describe('a project put away', () => {
  it('says that nothing starts and how to go on, once, on every tab', () => {
    for (const [project, verb, button] of [
      [archived, 'unarchive', 'Unarchive'],
      [done, 'reopen', 'Reopen'],
      [{ ...archived, kind: 'workshop' } as Project, 'unarchive', 'Unarchive'],
    ] as const) {
      for (const tab of ['board', 'controller', 'automation', 'runs']) {
        for (const html of Object.values(pages(project, tab)).map(text)) {
          expect(html).toContain(`starts here until you ${verb} it`);
          expect(html.split(`>${button}</`)).toHaveLength(2);
        }
      }
    }
    for (const html of Object.values(pages(active, 'board'))) expect(html).not.toContain('project-put-away');
  });

  it('shows no dev phase and no next time', () => {
    const on = text(pages(active, 'automation').expert);
    expect(on).toContain('dev phase');
    expect(on).toContain('next Wed');
    const off = text(pages(archived, 'automation').expert);
    expect(off).not.toContain('dev phase');
    expect(off).not.toContain('next Wed');
    expect(off).toContain('off while archived');
  });

  it('the chat box says so instead of inviting a message', () => {
    for (const html of Object.values(pages(archived, 'controller')).map(text)) {
      expect(html).toContain('The project is archived: unarchive it to write here.');
      expect(html).not.toContain('placeholder="Message the controller');
    }
  });
});
