// Node page Logs tab (task VM-470): the note for a disconnected/cordoned or older node, the download format.
import type { NodeLogs } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { logText } from './LogCard.js';
import { nodeLogsNote } from './NodeLogsCard.js';

const logs = (over: Partial<NodeLogs>): NodeLogs => ({
  node_id: '01JQ0000000000000000000001',
  node_name: 'deck',
  lines: [],
  connected: true,
  live: true,
  live_reason: null,
  received_at: null,
  ...over,
});

describe('NodeLogsCard helpers (task VM-470)', () => {
  it('says why the lines are not live', () => {
    const n = { name: 'deck', status: 'ready' as const };
    expect(nodeLogsNote(n, undefined)).toBeNull();
    expect(nodeLogsNote(n, logs({}))).toBeNull();
    expect(nodeLogsNote({ ...n, status: 'cordoned' }, logs({ connected: false, live: false }))).toBe(
      'deck is not connected and cordoned: these are the last lines it sent.',
    );
    expect(nodeLogsNote(n, logs({ connected: false, live: false, received_at: new Date().toISOString() }))).toBe(
      'deck is not connected: these are the last lines it sent (received just now).',
    );
    expect(
      nodeLogsNote(n, logs({ live: false, live_reason: 'the node speaks protocol 35 without a live log; update it' })),
    ).toBe('Live follow is not available: the node speaks protocol 35 without a live log; update it.');
  });

  it('downloads the shown lines in the CLI format', () => {
    expect(
      logText([
        { seq: 1, at: '2026-12-02T10:00:00.000Z', level: 'info', text: 'state connected' },
        { seq: 2, at: '2026-12-02T10:00:01.000Z', level: 'error', text: 'pull failed' },
      ]),
    ).toBe('2026-12-02T10:00:00.000Z  INFO   state connected\n2026-12-02T10:00:01.000Z  ERROR  pull failed\n');
  });
});
