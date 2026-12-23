// Task attachments in the drawer (task VM-148): grouping, board counts, lightbox stepping, the rendered section.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Artifact } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { stepIndex } from '../../ui/Lightbox.js';
import {
  allPages,
  countTaskAttachments,
  groupTaskArtifacts,
  isViewableImage,
  TaskAttachments,
  taskAttachmentsKey,
} from './TaskAttachments.js';

const art = (id: string, over: Partial<Artifact>): Artifact =>
  ({
    id,
    project_id: 'P',
    run_id: null,
    task_ids: ['T1'],
    kind: 'attachment',
    name: `${id}.txt`,
    mime: 'text/plain',
    size: 1200,
    sha256: 'x',
    created_at: '2026-11-30T10:00:00Z',
    created_by: 'owner',
    expires_at: '2026-12-30T10:00:00Z',
    version: 1,
    ...over,
  }) as Artifact;

describe('task attachments (task VM-148)', () => {
  it('splits own attachments from run artifacts, newest run first', () => {
    const g = groupTaskArtifacts([
      art('r1a', { run_id: 'R1', created_at: '2026-11-30T09:00:00Z' }),
      art('own2', { created_at: '2026-11-30T11:00:00Z' }),
      art('own1', { created_at: '2026-11-30T08:00:00Z' }),
      art('r2a', { run_id: 'R2', created_at: '2026-11-30T12:00:00Z' }),
      art('r1b', { run_id: 'R1', created_at: '2026-11-30T09:30:00Z' }),
    ]);
    expect(g.own.map((a) => a.id)).toEqual(['own1', 'own2']);
    expect(g.runs.map((r) => [r.runId, r.items.map((a) => a.id)])).toEqual([
      ['R2', ['r2a']],
      ['R1', ['r1a', 'r1b']],
    ]);
  });

  it('reads every page: the oldest file, the one the owner attached, is there (VM-2720)', async () => {
    const files = Array.from({ length: 1201 }, (_, i) => i);
    const asked: (string | undefined)[] = [];
    const load = ({ limit, cursor }: { limit: number; cursor?: string }) => {
      asked.push(cursor);
      const from = Number(cursor ?? 0);
      const to = from + limit;
      return Promise.resolve({ items: files.slice(from, to), next_cursor: to < files.length ? String(to) : null });
    };
    expect(await allPages(load)).toEqual(files);
    expect(asked).toEqual([undefined, '500', '1000']);
    // A cursor that does not move ends the list instead of looping.
    expect(await allPages(() => Promise.resolve({ items: [1], next_cursor: 'x' }))).toEqual([1, 1]);
  });

  it('counts run-less attachments per task for the board; only raster images open in the lightbox', () => {
    const counts = countTaskAttachments([
      art('a', {}),
      art('b', { task_ids: ['T1', 'T2'] }),
      art('c', { run_id: 'R1' }),
    ]);
    expect([...counts]).toEqual([
      ['T1', 2],
      ['T2', 1],
    ]);
    expect(isViewableImage({ mime: 'image/png' })).toBe(true);
    expect(isViewableImage({ mime: 'image/webp' })).toBe(true);
    expect(isViewableImage({ mime: 'image/svg+xml' })).toBe(false);
    expect(isViewableImage({ mime: 'text/plain' })).toBe(false);
    expect([stepIndex(0, -1, 3), stepIndex(2, 1, 3), stepIndex(1, 1, 3), stepIndex(0, 1, 0)]).toEqual([2, 0, 2, 0]);
  });

  it('renders thumbnails, file chips with download and remove, run groups and the add box', () => {
    const c = new QueryClient();
    c.setQueryData(taskAttachmentsKey('T1'), [
      art('shot', { kind: 'screenshot', mime: 'image/png', name: '101500-layout.png' }),
      art('log', { name: '101500-server.log' }),
      art('rep', {
        run_id: '01M8RUN0000000000000000000',
        kind: 'test_report',
        name: 'junit.xml',
        mime: 'application/xml',
      }),
    ]);
    const html = renderToString(
      <QueryClientProvider client={c}>
        <TaskAttachments
          task={{ id: 'T1', key: 'VM-1' }}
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
      </QueryClientProvider>,
    );
    expect(html).toContain('Attachments');
    expect(html).toContain('aria-label="View 101500-layout.png"');
    expect(html).toContain('src="/api/v1/artifacts/shot/content"');
    expect(html).toMatch(/href="\/api\/v1\/artifacts\/log\/content" download="101500-server.log"/);
    expect(html).toContain('aria-label="Remove 101500-server.log"');
    // Run artifacts are shown, grouped, without a remove button.
    expect(html).toMatch(/from <span[^>]*>run [0-9a-z]{8}<\/span>/);
    // The run is named once (VM-549: 'from run run 2cacwkzm').
    expect(html).not.toMatch(/run\s*(<[^>]*>\s*)*run /);
    expect(html).toContain('junit.xml');
    expect(html).not.toContain('aria-label="Remove junit.xml"');
    // Adding: pickers and the paste/drop box.
    expect(html).toContain('aria-label="Attach files"');
    expect(html).toContain('Paste, drop or pick screenshots and files');
  });

  it('only run artifacts: no "No files attached" line above them (VM-549)', () => {
    const c = new QueryClient();
    c.setQueryData(taskAttachmentsKey('T1'), [
      art('rep', { run_id: '01M8RUN0000000000000000000', kind: 'screenshot', name: 'a.png', mime: 'image/png' }),
    ]);
    const render = (key: string) =>
      renderToString(
        <QueryClientProvider client={c}>
          <TaskAttachments
            task={{ id: key, key: 'VM-1' }}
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
        </QueryClientProvider>,
      );
    expect(render('T1')).not.toContain('No files attached');
    c.setQueryData(taskAttachmentsKey('T2'), []);
    expect(render('T2')).toContain('No files attached to this task yet.');
  });
});
