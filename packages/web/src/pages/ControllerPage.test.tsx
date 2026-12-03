// Global controller page (task VM-613): with no current session it still offers the earlier sessions of its internal
// project, like the project controller (VM-96), and its hint claims no first message.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import { ControllerPage } from './Pages.js';

const INTERNAL = 'P-INTERNAL';
const ended = (id: string, started_at: string): Run =>
  ({ id, project_id: INTERNAL, mode: 'controller', status: 'lost', reason: 'node went away', started_at }) as Run;

function render(earlier: Run[]) {
  const c = new QueryClient();
  c.setQueryData(['config', 'effective'], { config: {} });
  c.setQueryData([...PROJECTS_KEY, 'with-internal'], [
    { id: 'P-SHOP', slug: 'shop', name: 'Shop', internal: false },
    { id: INTERNAL, slug: 'global-controller', name: 'Global controller', internal: true },
  ] as Project[]);
  // GET /controller answered 404: no current session.
  c.setQueryData(['controller', 'global'], null);
  c.setQueryData(['runs', 'controller-history', INTERNAL], earlier);
  return renderToString(
    <QueryClientProvider client={c}>
      <MemoryRouter>
        <ControllerPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('global controller page without a current session (VM-613)', () => {
  it('offers the earlier sessions of its internal project and says the next message starts a new one', () => {
    const html = render([ended('A', '2026-12-03T08:00:00Z'), ended('B', '2026-12-03T10:00:00Z')]);
    expect(html).toContain('Show earlier session (2 more)');
    expect(html).toContain('Your next message starts a new session.');
    expect(html).not.toContain('Your first message starts the session.');
  });

  it('keeps the first-message hint when there never was a session', () => {
    const html = render([]);
    expect(html).not.toContain('Show earlier session');
    expect(html).toContain('Your first message starts the session.');
  });
});
