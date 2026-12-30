// Confirmation requests of one kind as one card (task VM-3125).
import type { ConfirmationCard as Card, InboxItem, NeedsMeItem } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { groupRows } from '../pages/inbox/QuestionGroup.js';
import { needsMeRows } from '../pages/needs-me/model.js';
import { callBody, ConfirmationBatch, setTicked, tickedCalls } from './ConfirmationBatch.js';
import { confirmationBlocks } from './ConfirmationCard.js';

const inMinutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();
const NAMES = ['radare2', 'ghidra', 'reva', 'jadx'];
const card = (n: number, over: Partial<Card> = {}): Card => ({
  id: `01M97Z0000000000000000000${n}`,
  actor: 'controller:global',
  operation: 'createMcp',
  method: 'POST',
  path: '/mcp',
  hash: `hash${n}`,
  state: 'pending',
  created_at: inMinutes(n - 10),
  expires_at: inMinutes(60 + n),
  finished_at: null,
  result: null,
  reason: null,
  run_id: '01M97Z0000000000000000000R',
  title: `Confirm: Add an owner-defined MCP server (${NAMES[n]})`,
  context: `- Call: \`POST /mcp\`\n\n\`\`\`json\n{\n  "name": "${NAMES[n]}",\n  "command": "run-${NAMES[n]}"\n}\n\`\`\`\n`,
  item_status: 'open',
  why: null,
  exec: null,
  answer: null,
  asked_again_at: null,
  group: 'confirm-1',
  ...over,
});

const html = (calls: Card[], ready = true) =>
  renderToString(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <ConfirmationBatch group="confirm-1" calls={calls} ready={ready} />
      </QueryClientProvider>
    </MemoryRouter>,
  ).replace(/<!-- -->/g, '');
const text = (h: string) =>
  h
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/&quot;/g, '"');

describe('a batch of confirmations (VM-3125)', () => {
  it('lists every call with its exact request; all are ticked', () => {
    const h = html([0, 1, 2, 3].map((n) => card(n)));
    const t = text(h);
    expect(t).toContain('Confirm: Add an owner-defined MCP server · 4 calls');
    for (const name of NAMES) expect(t).toContain(`{ "name": "${name}", "command": "run-${name}" }`);
    expect(t).toContain('Approve all 4');
    expect(t).toContain('Reject 4…');
    // The four and the one for all of them.
    expect(h.match(/type="checkbox"[^>]*checked=""/g)).toHaveLength(5);
    // The requests panel jumps to each call.
    for (const n of [0, 1, 2, 3]) expect(h).toContain(`id="chat-request-${card(n).id}"`);
  });

  it('answered calls show their own result and leave the rest to answer', () => {
    const at = inMinutes(0);
    const t = text(
      html([
        card(0, { state: 'done', answer: { option: 'approve', text: null, at }, result: { status: 201, body: null } }),
        card(1, { state: 'rejected', answer: { option: 'reject', text: 'not this one', at } }),
        card(2, {
          state: 'failed',
          answer: { option: 'approve', text: null, at },
          result: { status: 409, body: { error: { message: 'name taken' } } },
        }),
        card(3),
      ]),
    );
    expect(t).toContain('done Approved and executed.');
    expect(t).toContain('rejected not this one');
    expect(t).toContain('the call failed: name taken');
    expect(t).toContain('Approve 1');
  });

  it('nothing can be answered before the whole batch is loaded', () => {
    expect(html([card(0), card(1)], false)).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*Approve all 2/);
  });

  it('a call that joins later is not ticked until the owner ticks it', () => {
    const shown = { known: ['a', 'b'], off: [] };
    expect(tickedCalls(['a', 'b', 'c'], shown)).toEqual(['a', 'b']);
    expect(tickedCalls(['a', 'b', 'c'], setTicked(['a', 'b', 'c'], shown, ['c'], true))).toEqual(['a', 'b', 'c']);
    const without = setTicked(['a', 'b'], { known: [], off: [] }, ['b'], false);
    expect(tickedCalls(['a', 'b', 'c'], without)).toEqual(['a']);
    expect(tickedCalls(['a', 'b'], setTicked(['a', 'b'], without, ['b'], true))).toEqual(['a', 'b']);
  });

  it('a result with JSON is not taken for the request', () => {
    expect(callBody('- Call\n\n---\n**Result**: done\n\n```json\n{}\n```')).toBe('');
  });

  it('is one block of the chat, one row of the Inbox and one of Needs me; others stay apart', () => {
    const blocks = confirmationBlocks([card(0), card(1), card(3, { group: null })]);
    expect(blocks.map((b) => (b.type === 'confirmation' ? b.calls.length : 0))).toEqual([2, 1]);
    expect(blocks[0]!.key).toBe(`chat-request-${card(0).id}`);
    const items = [0, 1, 2].map((n) => ({
      id: `i${n}`,
      project_id: null,
      group_key: 'confirm-1',
      gate: n < 2 ? 'confirm' : null,
      created_at: inMinutes(n),
    }));
    expect(groupRows(items).map((r) => (r.kind === 'group' ? r.items.map((i) => i.id) : r.item.id))).toEqual([
      ['i0', 'i1'],
      ['i2'],
    ]);
    const queue = items.map((i) => ({ id: i.id, source: 'inbox', inbox: i as unknown as InboxItem }) as NeedsMeItem);
    expect(needsMeRows(queue).map((r) => r.map((i) => i.id))).toEqual([['i0', 'i1'], ['i2']]);
  });
});
