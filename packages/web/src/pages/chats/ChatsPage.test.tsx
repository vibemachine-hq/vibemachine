// Manual chats (task 80): the list titles chats by the message that opened them, newest first.
import type { Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { chatListQuery, chatProbeQuery, chatRows, liveRunsQuery } from './ChatsPage.js';

const run = (id: string, created_at: string) => ({ id, created_at }) as Run;

describe('chat list (task 80)', () => {
  it('titles each chat by the title the master made from its first message, newest chat first', () => {
    const rows = chatRows([
      { ...run('01AAAAAAAAAAAAAAAAAAAAAAAA', '2026-11-27T10:00:00Z'), title: 'Why does checkout reload?' },
      { ...run('01BBBBBBBBBBBBBBBBBBBBBBBB', '2026-11-27T11:00:00Z'), title: null },
    ]);
    expect(rows.map((r) => r.title)).toEqual(['Chat BBBBBB', 'Why does checkout reload?']);
  });
});

describe('chat queries (task 433)', () => {
  it('filter GET /runs by `project` (the key the endpoint knows), not `project_id`', () => {
    expect(chatListQuery('P1')).toEqual({ project: 'P1', mode: 'chat', limit: 100 });
    expect(liveRunsQuery('P1')).toEqual({ project: 'P1', status: 'running', limit: 5 });
    // An unknown chat id is asked as a list (VM-616): an empty page, not a 404 console error.
    expect(chatProbeQuery('P1', '01C')).toEqual({ project: 'P1', mode: 'chat', limit: 1, filter: { id: '01C' } });
  });
});
