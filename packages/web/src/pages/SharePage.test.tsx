// The share sheet (VM-1780): what it shows while the project list is loading, failed or stale.
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import { ShareForm, SharePage } from './SharePage.js';

const shop = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;

function render(fill?: (c: QueryClient) => void) {
  const c = new QueryClient();
  // An errored query stays errored on mount (Retry asks again).
  c.setQueryDefaults(PROJECTS_KEY, { retryOnMount: false });
  fill?.(c);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/share?title=Hello&text=World">
        <SharePage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}
const fail = (c: QueryClient) =>
  c
    .getQueryCache()
    .build(c, { queryKey: PROJECTS_KEY })
    .setState({ status: 'error', error: new Error('The master is restarting.'), fetchStatus: 'idle' });

describe('share sheet without a project list (VM-2627)', () => {
  it('says it is loading, then what failed with a Retry', () => {
    const loading = render();
    expect(loading).toContain('Loading projects…');
    expect(loading).not.toContain('data-testid="load-error"');
    const failed = render(fail);
    expect(failed).toContain('Could not load the projects: The master is restarting.');
    expect(failed).toMatch(/>Retry<\/button>/);
    expect(failed).not.toContain('Loading projects…');
    // What was shared is still there.
    expect(failed).toContain('World');
  });

  it('offline it says that it waits for the connection', () => {
    onlineManager.setOnline(false);
    const html = render();
    onlineManager.setOnline(true);
    expect(html).toContain('Offline: waiting for the connection');
  });

  it('a list that only failed to refresh stays usable', () => {
    const html = render((c) => {
      c.setQueryData(PROJECTS_KEY, [shop]);
      fail(c);
    });
    expect(html).toMatch(/<option value="P1"[^>]*>Shop<\/option>/);
    expect(html).not.toMatch(/<select[^>]* disabled=""/);
    expect(html).not.toContain('Loading projects…');
  });
});

describe('a draft whose files were not attached (VM-2643)', () => {
  const form = (unfinished: Parameters<typeof ShareForm>[0]['unfinished']) => {
    const c = new QueryClient();
    c.setQueryData(PROJECTS_KEY, [{ ...shop, id: 'P0', slug: 'other', name: 'Other' }, shop]);
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/share">
          <ShareForm
            shared={{ title: 'Hello', text: 'World', url: '', files: [] }}
            shareId={null}
            explained={false}
            unfinished={unfinished}
          />
        </StaticRouter>
      </QueryClientProvider>,
    );
  };

  it('locks what is saved, keeps its project and names the task instead of creating another', () => {
    const html = form({ project: shop, task: { id: 'T3', key: 'SHO-3' } });
    expect(html).toMatch(/<select[^>]* disabled=""/);
    expect(html).toMatch(/<option value="P1" selected="">/);
    expect(html).toMatch(/<input[^>]* readOnly=""[^>]*value="Hello"/);
    expect(html).toMatch(/<textarea[^>]* readOnly=""/);
    expect(html).toContain('saved in SHO-3');
    // No file is left in the tray: the button only opens the task.
    expect(html).toMatch(/>Open SHO-3<\/button>/);
    expect(html).not.toContain('Create task draft');
    expect(html).not.toContain('Discard');
  });

  it('a new share stays open for editing', () => {
    const html = form(null);
    expect(html).not.toContain('readOnly');
    expect(html).toContain('Create task draft');
  });
});
