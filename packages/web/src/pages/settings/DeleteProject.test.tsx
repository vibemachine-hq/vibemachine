// Delete project UI helpers (task 453).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  confirmsDeletion,
  dbSummary,
  DeleteProjectCard,
  planRefetchMs,
  refusalStands,
  TrashList,
} from './DeleteProject.js';
import { ApiError } from '../../lib/api.js';
import { trashKey } from '../../ui/projects.js';

const project = {
  id: 'P1',
  slug: 'shop',
  name: 'Shop',
  internal: false,
  status: 'deleted',
  deleted_at: '2026-11-27T12:00:00.000Z',
  purge_at: '2026-12-04T12:00:00.000Z',
} as Project;

describe('delete project UI (task 453)', () => {
  it('confirms only with the exact slug or name', () => {
    expect(confirmsDeletion(project, 'shop')).toBe(true);
    expect(confirmsDeletion(project, ' Shop ')).toBe(true);
    expect(confirmsDeletion(project, 'shopp')).toBe(false);
    expect(confirmsDeletion(project, '')).toBe(false);
  });

  it('asks for the plan again only while live runs block the deletion (VM-2710)', () => {
    expect(planRefetchMs({ live_runs: 1 })).toBe(3_000);
    expect(planRefetchMs({ live_runs: 0 })).toBe(false);
    expect(planRefetchMs(undefined)).toBe(false);
  });

  it('drops a refusal for live runs once the plan was read after it (VM-3001)', () => {
    const live = new ApiError(409, 'conflict', 'the project has 1 live run(s); stop them first', {
      reason: 'live_runs',
      live: 1,
    });
    expect(refusalStands(live, 1_000, 900)).toBe(true);
    expect(refusalStands(live, 1_000, 1_100)).toBe(false);
    // Another reason is not in the plan: it stays.
    expect(refusalStands(new ApiError(0, 'network_error', 'Failed to fetch'), 1_000, 1_100)).toBe(true);
    expect(refusalStands(null, 0, 1_100)).toBe(false);
  });

  it('summarises database rows without zero counts', () => {
    expect(dbSummary({ tasks: 12, milestones: 0, inbox_items: 2, automations: 1 })).toBe(
      '12 tasks, 2 inbox items, 1 automation',
    );
    expect(dbSummary({ tasks: 0 })).toBe('no rows besides the project');
    expect(dbSummary({ memory: 9 })).toBe('9 memory entries');
    expect(dbSummary({ memory: 1 })).toBe('1 memory entry');
  });

  it('renders the Danger zone card and the trash with Restore / Delete now', () => {
    const c = new QueryClient();
    c.setQueryData(trashKey, [project]);
    const html = renderToString(
      <MemoryRouter>
        <QueryClientProvider client={c}>
          <DeleteProjectCard project={{ ...project, status: 'active' }} />
          <TrashList />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(html).toContain('Delete project…');
    expect(html).toContain('Restore');
    expect(html).toContain('Delete now…');
    expect(html).toContain('Shop');
  });
});
