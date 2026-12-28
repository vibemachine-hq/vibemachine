// The Controller tab's conversation list (VM-1444): the controller pinned first, then the manual chats with New.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { chatsKey, ControllerChats, switcherLabel } from './ChatsPage.js';
import { chatHref } from './chatHref.js';

const P = '01JPROJ0000000000000000001';
const project = { id: P, slug: 'shop', name: 'Shop', kind: 'product', status: 'active', version: 1 } as Project;
const chat = (id: string, created_at: string, status = 'stopped') =>
  ({
    id,
    project_id: P,
    mode: 'chat',
    status,
    provider: 'claude',
    model: 'sonnet-5-5',
    created_at,
    title: id === A ? 'Explain the lane order policy' : null,
  }) as Run;
const A = '01JCHAT0000000000000000001';
const B = '01JCHAT0000000000000000002';

function render(path: string, chats: Run[], open?: Run) {
  const c = new QueryClient();
  if (open) {
    c.setQueryData(['runs', open.id, 'exists', P], true);
    c.setQueryData(['runs', open.id], open);
  }
  c.setQueryData(chatsKey(P), chats);
  const chatId = new URL(path, 'http://x').searchParams.get('chat') ?? undefined;
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <ControllerChats project={project} chatId={chatId} controller={<p>CONTROLLER-PANE</p>} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('Controller tab chats (VM-1444)', () => {
  it('pins the controller first, then the chats with New; no chat open shows the controller', () => {
    const html = render('/projects/shop/controller', [
      chat(A, '2026-12-10T01:00:00Z'),
      chat(B, '2026-12-10T02:00:00Z', 'running'),
    ]);
    expect(html).toContain('CONTROLLER-PANE');
    expect(html).not.toContain('Pick a chat');
    const list = html.slice(html.indexOf('aria-label="Conversations"'));
    expect(list.indexOf('>Controller<')).toBeLessThan(list.indexOf('Explain the lane order policy'));
    // The controller is the open conversation; the chats link to `?chat=<id>`, newest first.
    expect(list).toMatch(/aria-current="page"[^>]*href="\/projects\/shop\/controller"/);
    expect(list).toContain(`href="/projects/shop/controller?chat=${A}"`);
    expect(list.indexOf(B)).toBeLessThan(list.indexOf(A));
    expect(html).toContain('aria-label="New chat"');
    // Phones: a switcher of the same list.
    expect(html).toContain('aria-label="Conversation"');
    expect(html).toContain('Controller · 2 chats');
  });

  it('opens a chat from ?chat=<id> and marks it in the list', () => {
    const html = render(`/projects/shop/controller?chat=${A}`, [chat(A, '2026-12-10T01:00:00Z')]);
    expect(html).not.toContain('CONTROLLER-PANE');
    expect(html).toMatch(
      new RegExp(
        `href="/projects/shop/controller\\?chat=${A}"[^>]*aria-current="page"|aria-current="page"[^>]*href="/projects/shop/controller\\?chat=${A}"`,
      ),
    );
    expect(html).toMatch(/<option value="01JCHAT0000000000000000001" selected="">/);
  });

  it('phones name the open chat once: no title row for a listed chat, one for an older chat (VM-2927)', () => {
    const open = chat(A, '2026-12-10T01:00:00Z');
    const titleRow = (html: string) => /data-testid="chat-title" class="([^"]*)"/.exec(html)?.[1];
    expect(titleRow(render(`/projects/shop/controller?chat=${A}`, [open], open))).toContain('max-md:hidden');
    const older = titleRow(render(`/projects/shop/controller?chat=${A}`, [], open));
    expect(older).toBeDefined();
    expect(older).not.toContain('max-md:hidden');
  });

  it('says what a chat is when there is none yet', () => {
    const html = render('/projects/shop/controller', []);
    expect(html).toContain('No chats yet');
    expect(html).toContain('CONTROLLER-PANE');
  });

  it('links a product chat to the Controller tab and a workshop chat to its Chat tab', () => {
    expect(chatHref(project)).toBe('/projects/shop/controller');
    expect(chatHref(project, A)).toBe(`/projects/shop/controller?chat=${A}`);
    expect(chatHref({ slug: 'lab', kind: 'workshop' }, A)).toBe(`/projects/lab/chats/${A}`);
    expect(switcherLabel('x'.repeat(80))).toHaveLength(60);
  });
});
