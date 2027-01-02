// Global controller page (task VM-613): with no current session it still offers the earlier sessions of its internal
// project, like the project controller (VM-96), and its hint claims no first message. VM-2117: its chats beside the
// conversation, each with its own history; New chat disabled at the limit; a closed chat's link.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ControllerChat, ControllerChatList, Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import { ControllerPage } from './ControllerPage.js';
import { GlobalChats, globalChatsKey, isUnread, newChatBlocked, swapSeen } from './controller/GlobalChats.js';

const INTERNAL = 'P-INTERNAL';
const ended = (id: string, started_at: string, chat_id: string | null = null): Run =>
  ({
    id,
    project_id: INTERNAL,
    mode: 'controller',
    status: 'lost',
    reason: 'node went away',
    started_at,
    chat_id,
  }) as Run;

const chat = (id: string, title: string, over: Partial<ControllerChat> = {}): ControllerChat => ({
  id,
  title,
  main: id === 'main',
  created_at: null,
  created_by: null,
  run_id: null,
  status: null,
  last_run_id: null,
  working: false,
  last_activity_at: null,
  ...over,
});
const MAIN_ONLY: ControllerChatList = { items: [chat('main', 'Main chat')], limit: 5 };

function render(earlier: Run[], chats: ControllerChatList = MAIN_ONLY, url = '/controller') {
  const c = new QueryClient();
  c.setQueryData(['config', 'effective'], { config: {} });
  c.setQueryData([...PROJECTS_KEY, 'with-internal'], [
    { id: 'P-SHOP', slug: 'shop', name: 'Shop', internal: false },
    { id: INTERNAL, slug: 'global-controller', name: 'Global controller', internal: true },
  ] as Project[]);
  c.setQueryData(globalChatsKey, chats);
  // No current session in any chat.
  for (const ch of chats.items) c.setQueryData(['controller', 'global', 'chat', ch.id], null);
  c.setQueryData(['runs', 'controller-history', INTERNAL], {
    pages: [{ items: earlier, next_cursor: null }],
    pageParams: [undefined],
  });
  return renderToString(
    <QueryClientProvider client={c}>
      <MemoryRouter initialEntries={[url]}>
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

describe('global controller chats (VM-2117)', () => {
  const two: ControllerChatList = {
    limit: 5,
    items: [
      chat('main', 'Releases', {
        run_id: 'R-MAIN',
        status: 'running',
        working: true,
        last_activity_at: '2026-12-17T10:00:00Z',
      }),
      chat('C1', 'Node pi is slow', { run_id: 'R-C1', status: 'idle', last_activity_at: '2026-12-17T11:00:00Z' }),
    ],
  };

  it('lists the chats with state, the main chat marked, and the open chat in its bar', () => {
    const html = render([], two);
    expect(html).toContain('aria-label="Controller chats"');
    expect(html).toContain('Releases');
    expect(html).toContain('Node pi is slow');
    // One word per state, the one of the open chat's bar (VM-2766): a turn in progress is still "running".
    expect(html).toContain('>running<');
    expect(html).toContain('>sleeping<');
    expect(html).toContain('★ Releases · running');
    expect(html).not.toMatch(/>(working|active)</);
    // The star alone marks the main chat, in the list and in the title row.
    expect(html.match(/aria-label="Main chat"/g)).toHaveLength(2);
    expect(html).not.toContain('Main · inbox and notices');
    expect(html).toContain('2 of 5');
    // Long titles get two lines; phones have the select, so no title row.
    expect(html).toMatch(/class="line-clamp-2[^"]*"[^>]*>Releases</);
    expect(html).toMatch(/data-testid="chat-title" class="[^"]*max-md:hidden/);
  });

  it('another chat shows only its own earlier sessions', () => {
    const earlier = [ended('A', '2026-12-17T08:00:00Z'), ended('B', '2026-12-17T09:00:00Z', 'C1')];
    const html = render(earlier, two, '/controller?chat=C1');
    expect(html).toContain('Show earlier session (1 more)');
    // The main chat's history stays its own.
    expect(render(earlier, two)).toContain('Show earlier session (1 more)');
  });

  it('hands the open chat its menu actions: rename; make main and close unless it is the main chat (VM-2766)', () => {
    const labels = (chatId: string) => {
      const c = new QueryClient();
      c.setQueryData(globalChatsKey, two);
      let got: string[] = [];
      renderToString(
        <QueryClientProvider client={c}>
          <MemoryRouter>
            <GlobalChats chatId={chatId}>
              {(_chat, _title, actions) => {
                got = actions.map((a) => a.label);
                return null;
              }}
            </GlobalChats>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      return got;
    };
    expect(labels('main')).toEqual(['Rename chat']);
    expect(labels('C1')).toEqual(['Rename chat', 'Make main chat', 'Close chat']);
  });

  it('New chat is disabled with the reason at 5 open chats', () => {
    const five: ControllerChatList = {
      limit: 5,
      items: [chat('main', 'Main chat'), ...[1, 2, 3, 4].map((i) => chat(`C${i}`, `Topic ${i}`))],
    };
    const html = render([], five);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="New chat"|aria-label="New chat"[^>]*disabled=""/);
    expect(html).toContain('5 of 5 chats are open — close one to start another.');
    expect(html).toContain('href="/settings?setting=sessions.global_controller_chats"');
    expect(newChatBlocked(two)).toBeNull();
    // The limit was lowered below the open chats (VM-3181): they all stay listed.
    expect(newChatBlocked({ ...five, limit: 2 })).toMatch(/^5 of 2 chats are open/);
  });

  it('a chat whose message waits for room says so with the reason (VM-3181)', () => {
    const waiting = 'node pi has no room for another chat session';
    const html = render([], { limit: 10, items: [chat('main', 'Main chat'), chat('C1', 'Topic', { waiting })] });
    expect(html).toContain(`title="${waiting}"`);
    expect(html).toContain('Topic · waiting');
  });

  it('a closed or unknown chat says so with the way back', () => {
    const html = render([], two, '/controller?chat=GONE');
    expect(html).toContain('Chat not found');
    expect(html).toContain('Back to the main chat');
  });

  it('marks unread chats and swaps the seen marks with the main chat', () => {
    const c1 = two.items[1]!;
    expect(isUnread(c1, {}, 'main')).toBe(true);
    expect(isUnread(c1, { C1: '2026-12-17T11:00:00Z' }, 'main')).toBe(false);
    expect(isUnread(c1, { C1: '2026-12-17T10:59:00Z' }, 'main')).toBe(true);
    expect(isUnread(c1, {}, 'C1')).toBe(false);
    expect(isUnread(chat('C2', 'empty'), {}, 'main')).toBe(false);
    expect(swapSeen({ main: 'a', C1: 'b', C2: 'c' }, 'C1')).toEqual({ main: 'b', C1: 'a', C2: 'c' });
    expect(swapSeen({ C1: 'b' }, 'C1')).toEqual({ main: 'b' });
  });
});
