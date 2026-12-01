// Task-key links in rendered markdown (task VM-159): known keys link to the task drawer in text, emphasis and inline
// code; unknown keys and keys in fenced code, link labels and URLs stay plain.
import type { TaskPreview } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Markdown } from '../transcript/markdown.js';
import { taskRefs, TaskKeyText } from './TaskRef.js';

const preview = (key: string, slug = 'vibe-machine'): TaskPreview => ({
  id: '01M8NWQR55NH0YQWWQZ3GZ3GDB',
  key,
  project_id: '01M8NWQR55NH0YQWWQZ3GZ3GDC',
  project_slug: slug,
  title: `Task ${key}`,
  status: 'ready',
  priority: 2,
  type: 'feature',
  milestone: null,
  run_id: null,
  updated_at: '2026-12-01T08:00:00.000Z',
  excerpt: '',
});

taskRefs.prime([preview('VM-80'), preview('VM-81'), preview('AO3-12', 'ao3')]);
const links = (html: string) => [...html.matchAll(/data-task-ref="([^"]+)"/g)].map((m) => m[1]);

describe('task keys in markdown (task VM-159)', () => {
  it('links known keys in text, emphasis, headings and inline code; unknown keys stay text', () => {
    const html = renderToString(
      <MemoryRouter>
        <Markdown text={'# VM-80 done\n\nSee **VM-81**, `VM-80`, VM-999 and AO3-12.'} />
      </MemoryRouter>,
    );
    expect(links(html)).toEqual(['VM-80', 'VM-81', 'VM-80', 'AO3-12']);
    expect(html).toContain('href="/projects/vibe-machine/board?task=VM-80"');
    expect(html).toContain('href="/projects/ao3/board?task=AO3-12"');
    expect(html).toContain('VM-999');
  });

  it('keys in fenced code, link labels and URLs stay plain', () => {
    const html = renderToString(
      <MemoryRouter>
        <Markdown
          text={
            '```\nVM-80\n```\n\n[VM-81](https://example.com/VM-81) https://gitea.example.com/x/VM-80 example.com/VM-81'
          }
        />
      </MemoryRouter>,
    );
    expect(links(html)).toEqual([]);
  });

  it('plain-text renderers use TaskKeyText; works outside a router too', () => {
    expect(links(renderToString(<TaskKeyText text="VM-80 and VM-404" />))).toEqual(['VM-80']);
    expect(renderToString(<TaskKeyText text="no keys" />)).toBe('no keys');
  });
});
