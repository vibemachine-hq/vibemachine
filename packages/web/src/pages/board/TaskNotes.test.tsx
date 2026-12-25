// Task notes in the drawer (task VM-879): who wrote each note, newest first, the empty state and the owner's composer.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Task, TaskNote } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeDraft, type DraftKV } from '../../ui/drafts.js';
import { noteAuthor, TaskNotes, taskNotesKey } from './TaskNotes.js';

const note = (id: string, over: Partial<TaskNote>): TaskNote => ({
  id,
  task_id: 'T1',
  actor: 'owner',
  run_id: null,
  run_mode: null,
  text: 'text',
  created_at: '2026-12-06T21:40:00.000Z',
  ...over,
});

function render(notes: TaskNote[] | undefined, id = 'T1') {
  const c = new QueryClient();
  if (notes) c.setQueryData(taskNotesKey('T1'), notes);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={c}>
        <TaskNotes
          task={{ id, key: 'VM-1' } as Task}
          project={{ slug: 'shop' }}
          section={(title, right, body) => (
            <section>
              <h3>
                {title}
                {right}
              </h3>
              {body}
            </section>
          )}
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('task notes (VM-879)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('names the author: the run (short id), the owner or a controller', () => {
    expect(noteAuthor({ actor: 'run:01M96MZJW8WE08QHZ6N9KHSB10', run_id: '01M96MZJW8WE08QHZ6N9KHSB10' })).toBe(
      'run n9khsb10',
    );
    expect(noteAuthor({ actor: 'owner', run_id: null })).toBe('owner');
    expect(noteAuthor({ actor: 'controller:01M96MZJW8WE08QHZ6N9KHSB10', run_id: null })).toBe('project controller');
    expect(noteAuthor({ actor: 'controller:global', run_id: null })).toBe('Controller');
  });

  it('lists the notes as given (newest first) with mode, run link and text; the composer is there', () => {
    const html = render([
      note('N2', {
        actor: 'run:01M96MZJW8WE08QHZ6N9KHSB10',
        run_id: '01M96MZJW8WE08QHZ6N9KHSB10',
        run_mode: 'test',
        text: 'Flaky on arm64, see VM-12 <b>',
      }),
      note('N1', { text: 'Owner remark' }),
    ]);
    expect(html).toContain('Notes');
    expect(html.indexOf('Flaky on arm64')).toBeLessThan(html.indexOf('Owner remark'));
    expect(html).toContain('href="/projects/shop/runs/01M96MZJW8WE08QHZ6N9KHSB10"');
    expect(html).toMatch(/>test</);
    // Text is escaped, not HTML.
    expect(html).toContain('&lt;b&gt;');
    expect(html).not.toContain('No notes yet.');
    expect(html).toContain('Add a note');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });

  it('empty and loading states', () => {
    expect(render([])).toContain('No notes yet.');
    expect(render(undefined)).toContain('Loading…');
  });

  it('shows the unsent note of its own task only (VM-2622)', () => {
    const map = new Map<string, string>();
    const kv: DraftKV = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
      key: (i) => [...map.keys()][i] ?? null,
      get length() {
        return map.size;
      },
    };
    vi.stubGlobal('localStorage', kv);
    writeDraft('task-note:T1', 'Typed for T1', Date.now(), kv);
    expect(render([], 'T1')).toContain('Typed for T1');
    expect(render([], 'T2')).not.toContain('Typed for T1');
  });
});
