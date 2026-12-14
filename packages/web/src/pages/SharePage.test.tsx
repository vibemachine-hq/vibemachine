// Share to VibeMachine (VM-1780): the sheet a share lands on — project, task draft or controller message, the files.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { SharedItem } from '../lib/share.js';
import { PROJECTS_KEY } from '../ui/projects.js';
import { initialShareProject, SharePage, shareProjects } from './SharePage.js';

const project = (id: string, name: string, over: Partial<Project> = {}) =>
  ({ id, slug: name.toLowerCase(), name, kind: 'product', internal: false, ...over }) as Project;
const PROJECTS = [
  project('P1', 'Shop'),
  project('P2', 'Tinker', { kind: 'workshop' }),
  project('P3', 'Магазин'),
  project('P4', 'Global controller', { internal: true }),
];

function render(url: string, share?: SharedItem | null) {
  const qc = new QueryClient();
  qc.setQueryData(PROJECTS_KEY, PROJECTS);
  const id = new URL(url, 'https://vm.example.com').searchParams.get('id');
  if (share !== undefined) qc.setQueryData(['share', id], share);
  return renderToString(
    <QueryClientProvider client={qc}>
      <StaticRouter location={url}>
        <SharePage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('Share page (VM-1780)', () => {
  it('a share: the project picker (no workshops), task draft first with the title from the text, the files named', () => {
    const html = render('/share?id=mx1abc23', {
      title: '',
      text: 'Checkout total is wrong\nSee the screenshot',
      url: 'https://shop.example.com/cart',
      files: [new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' })],
    });
    expect(html).toContain('Share to VibeMachine');
    expect(html).toContain('>Shop</option>');
    expect(html).toContain('>Магазин</option>');
    expect(html).not.toContain('Tinker');
    expect(html).not.toContain('Global controller');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>New task draft</);
    expect(html).toContain('Message to the controller');
    expect(html).toContain('value="Checkout total is wrong"');
    expect(html).toContain('See the screenshot\n\nhttps://shop.example.com/cart');
    expect(html).toContain('1 shared file attached.');
    expect(html).toContain('The task goes to the backlog');
    expect(html).toContain('Create task draft');
  });

  it('nothing stored (sent already, another browser), an unreadable share and a missed one say so', () => {
    expect(render('/share?id=mx1abc23', null)).toContain('Nothing to share');
    expect(render('/share')).toContain('Nothing to share');
    expect(render('/share?error=unreadable')).toContain('could not be read');
    expect(render('/share?missed=1')).toContain('Share it again');
  });

  it('the project offered first is the last used one when it still exists', () => {
    const list = shareProjects(PROJECTS);
    expect(list.map((p) => p.id)).toEqual(['P1', 'P3']);
    expect(initialShareProject(list, 'P3')).toBe('P3');
    expect(initialShareProject(list, 'P2')).toBe('P1');
    expect(initialShareProject([], null)).toBe('');
  });
});
