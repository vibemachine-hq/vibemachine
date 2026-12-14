// The task form says which run mode takes the chosen type (VM-1618, of VM-1596).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PREFERENCES_KEY } from '../../ui/pins.js';
import { TaskFormDialog, TaskRouteNote } from './TaskForm.js';

const modes = {
  research: { enabled: true, task_types: ['research'], write_paths: ['docs/proposals/**', 'docs/research/**'] },
  design: { enabled: true, task_types: ['design'], write_paths: ['docs/design/**'] },
};

describe('TaskRouteNote (VM-1618)', () => {
  it('names the mode for the type; a research task asking for code gets the hint, a dev task never', () => {
    const research = renderToString(<TaskRouteNote type="research" text="Audit and remove leftovers" modes={modes} />);
    expect(research).toContain('research → dev run (research rules): writes only docs/proposals/**, docs/research/**');
    expect(research).toContain('research work only files them as dev tasks');
    const question = renderToString(<TaskRouteNote type="research" text="Compare two caches" modes={modes} />);
    expect(question).not.toContain('role="note"');
    const chore = renderToString(<TaskRouteNote type="chore" text="remove the old flow" modes={modes} />);
    expect(chore).toContain('chore → dev run');
    expect(chore).not.toContain('role="note"');
    // Until the config is known: nothing.
    expect(renderToString(<TaskRouteNote type="research" text="x" modes={undefined} />)).toBe('');
  });
});

describe('new task paths placeholder (VM-1860)', () => {
  it('uses repository-neutral examples', () => {
    const client = new QueryClient();
    const html = renderToString(
      <QueryClientProvider client={client}>
        <TaskFormDialog
          project={{ id: 'P1', slug: 'shop' } as Project}
          task={null}
          all={[]}
          milestones={[]}
          onClose={() => undefined}
          onSaved={() => undefined}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain('placeholder="src/**, docs/*.md"');
    expect(html).not.toContain('packages/web/src/pages/**');
  });
});

describe('new task in simple mode (VM-1779)', () => {
  const html = (ui_mode: 'simple' | 'expert') => {
    const client = new QueryClient();
    client.setQueryData(PREFERENCES_KEY, { pinned_projects: [], ui_mode, version: 1, updated_at: null });
    return renderToString(
      <QueryClientProvider client={client}>
        <TaskFormDialog
          project={{ id: 'P1', slug: 'shop' } as Project}
          task={null}
          all={[]}
          milestones={[]}
          onClose={() => undefined}
          onSaved={() => undefined}
        />
      </QueryClientProvider>,
    );
  };

  it('asks for title, description, acceptance and priority; More fields opens the rest', () => {
    const simple = html('simple');
    for (const label of ['Title', 'Description', 'Acceptance', 'Priority', 'More fields'])
      expect(simple).toContain(label);
    for (const label of ['Paths', 'Depends on', 'Parent', 'Owner review before done', 'Run profile', 'Max attempts']) {
      expect(simple).not.toContain(label);
    }
    const expert = html('expert');
    expect(expert).toContain('Paths');
    expect(expert).toContain('Run profile');
    expect(expert).not.toContain('More fields');
  });
});
