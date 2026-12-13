// Before/after screenshots of UI work on the task page and review card (VM-1777): pairing, columns, rendering.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Artifact, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { taskAttachmentsKey } from './TaskAttachments.js';
import { taskRunsKey } from './TaskDrawer.js';
import { pairColumns, UiShots, uiShotsOf } from './UiShots.js';

const art = (id: string, name: string, over: Partial<Artifact> = {}): Artifact =>
  ({
    id,
    project_id: 'P',
    run_id: '01M8RUN0000000000000000000',
    task_ids: ['T1'],
    kind: 'screenshot',
    name,
    mime: 'image/png',
    size: 1200,
    sha256: 'x',
    created_at: '2026-12-13T10:00:00Z',
    created_by: 'run:x',
    expires_at: '2027-01-13T10:00:00Z',
    version: 1,
    ...over,
  }) as Artifact;

function render(taskId: string, items: Artifact[], runs: Partial<Run>[] = []) {
  const c = new QueryClient();
  c.setQueryData(taskAttachmentsKey(taskId), items);
  c.setQueryData(taskRunsKey(taskId), runs);
  return renderToString(
    <QueryClientProvider client={c}>
      <UiShots
        taskId={taskId}
        section={(title, body) => (
          <section>
            <h3>{title}</h3>
            {body}
          </section>
        )}
      />
    </QueryClientProvider>,
  );
}

describe('UI shots (VM-1777)', () => {
  it('pairs raster shots per screen and width and finds the newest preview link', () => {
    const { pairs, preview } = uiShotsOf([
      art('b1', 'ui-before-1280-board.png'),
      art('a1', 'ui-after-1280-board.png'),
      art('t1', 'ui-test-1280-board.png'),
      art('a2', 'ui-after-390-board.png'),
      art('svg', 'ui-after-390-inbox.png', { mime: 'image/svg+xml' }),
      art('p1', 'ui-preview.url', { kind: 'other', mime: 'text/uri-list', created_at: '2026-12-13T09:00:00Z' }),
      art('p2', 'ui-preview.url', { kind: 'other', mime: 'text/uri-list', created_at: '2026-12-13T11:00:00Z' }),
      art('o', 'layout.png'),
    ]);
    expect(pairs.map((p) => `${p.screen}@${p.width}`)).toEqual(['board@1280', 'board@390']);
    expect(pairColumns(pairs[0]!).map((c) => `${c.phase}:${c.shot?.id ?? '-'}`)).toEqual([
      'before:b1',
      'after:a1',
      'test:t1',
    ]);
    expect(pairColumns(pairs[1]!).map((c) => `${c.phase}:${c.shot?.id ?? '-'}`)).toEqual(['before:-', 'after:a2']);
    expect(preview?.id).toBe('p2');
  });

  it('renders before and after side by side, a placeholder for a missing shot, nothing without shots', () => {
    const html = render('T1', [
      art('b1', 'ui-before-1280-task-drawer.png'),
      art('a1', 'ui-after-1280-task-drawer.png'),
      art('a2', 'ui-after-390-task-drawer.png'),
    ]);
    expect(html).toContain('Before / after');
    expect(html.match(/data-testid="ui-shot-pair"/g)).toHaveLength(2);
    expect(html).toContain('src="/api/v1/artifacts/b1/content"');
    expect(html).toContain('aria-label="View after of task-drawer at 1280 px"');
    expect(html).toContain('grid-cols-[repeat(2,minmax(0,420px))]');
    // Phone shots stay thumbnails beside each other.
    expect(html).toContain('grid-cols-[repeat(2,minmax(0,180px))]');
    expect(html).toContain('No before shot');
    expect(html).toContain('aspect-[9/16]');
    expect(render('T2', [art('o', 'layout.png')])).toBe('');
  });
});
