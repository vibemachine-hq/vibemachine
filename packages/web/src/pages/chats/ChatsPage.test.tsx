// Manual chats (task 80): the list titles chats by the message that opened them, newest first.
import type { Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { chatListQuery, chatProbeQuery, chatRows, liveRunsQuery } from './ChatsPage.js';

const run = (id: string, created_at: string) => ({ id, created_at }) as Run;

describe('chat list (task 80)', () => {
  it('titles each chat by its first message, newest chat first, whitespace collapsed', () => {
    const rows = chatRows(
      [
        run('01AAAAAAAAAAAAAAAAAAAAAAAA', '2026-11-27T10:00:00Z'),
        run('01BBBBBBBBBBBBBBBBBBBBBBBB', '2026-11-27T11:00:00Z'),
      ],
      [
        { run_id: '01AAAAAAAAAAAAAAAAAAAAAAAA', ts: '2026-11-27T10:05:00Z', data: { text: 'a follow-up' } },
        {
          run_id: '01AAAAAAAAAAAAAAAAAAAAAAAA',
          ts: '2026-11-27T10:00:00Z',
          data: { text: 'Why does\n  checkout reload?' },
        },
        { run_id: null, ts: '2026-11-27T09:00:00Z', data: { text: 'not a run' } },
      ],
    );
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
