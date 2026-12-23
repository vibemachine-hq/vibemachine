// What the owner typed in a pending request window comes back after its row was unmounted or the page reloaded, and is
// gone once the request is resolved (VM-2653).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ChatRequest } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftTargets, type DraftAttachmentStore } from '../ui/drafts.js';
import { ChatRequestCard } from './ChatRequestCard.js';
import {
  dropRequestDraft,
  keepFiles,
  readFiles,
  readRequestDraft,
  requestDraftTarget,
  restored,
  writeRequestDraft,
} from './requestDraft.js';

const ID = '01M96Z00000000000000000REQ';
beforeEach(() => {
  const map = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const render = (kind: ChatRequest['kind'], spec: unknown) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatRequestCard
        request={
          {
            id: ID,
            run_id: '01M96Z0000000000000000000R',
            kind,
            spec,
            state: 'pending',
            answer: null,
            created_by: 'run:01M96Z0000000000000000000R',
            created_at: '2026-12-06T12:00:00.000Z',
          } as unknown as ChatRequest
        }
      />
    </QueryClientProvider>,
  );

describe('request window drafts', () => {
  it('a text answer and a form show what was typed before', () => {
    writeRequestDraft(ID, { text: '' }, { text: 'half an answer' });
    expect(render('text', { title: 'Why?' })).toContain('half an answer');
    writeRequestDraft(ID, {}, { values: { host: 'web-7' }, fileFields: [] });
    const spec = { title: 'Host', fields: [{ id: 'host', label: 'Host name', type: 'text' }] };
    expect(render('form', spec)).toContain('value="web-7"');
  });
  it('the reason of a rejection comes back with its field open', () => {
    writeRequestDraft(ID, {}, { rejecting: true, reason: 'too risky' });
    const spec = { title: 'Stop it', what: 'x', risk: 'high', method: 'POST', path: '/runs/1/stop' };
    expect(render('owner_action', spec)).toContain('value="too risky"');
  });
  it('the starting state is no draft; a resolved request drops its own', () => {
    const start = { a: { selected: ['x'], otherOn: false, other: '' } };
    writeRequestDraft(ID, start, { a: { selected: [], otherOn: true, other: 'mine' } });
    expect(readRequestDraft(ID, start).a).toEqual({ selected: [], otherOn: true, other: 'mine' });
    writeRequestDraft(ID, start, start);
    expect(draftTargets()).toEqual([]);
    writeRequestDraft(ID, start, { a: { selected: [], otherOn: true, other: 'mine' } });
    dropRequestDraft(ID);
    expect(draftTargets()).toEqual([]);
  });
  it('takes only what fits the window: unknown keys, wrong types and broken JSON keep the start', () => {
    expect(restored({ a: '', n: null, on: true, l: ['x'] }, { a: 5, n: 'v', on: 'yes', l: [1], z: 1 })).toEqual({
      a: '',
      n: 'v',
      on: true,
      l: ['x'],
    });
    localStorage.setItem(`vm-draft:${requestDraftTarget(ID)}`, JSON.stringify({ text: '{broken', at: 1 }));
    expect(readRequestDraft(ID, { text: 'start' })).toEqual({ text: 'start' });
  });
  it('chosen files are kept by field and removed with the last one', async () => {
    const map = new Map<string, unknown>();
    const store = {
      get: async (t: string) => map.get(t),
      put: async (t: string, d: unknown) => void map.set(t, d),
      delete: async (t: string) => void map.delete(t),
    } as unknown as DraftAttachmentStore;
    const file = { name: 'key.pem', mime: 'text/plain', data: 'YQ==', size: 1 };
    await keepFiles(ID, { key: file, other: undefined }, store);
    expect(await readFiles(ID, store)).toEqual({ key: file });
    await keepFiles(ID, { key: undefined }, store);
    expect(map.size).toBe(0);
  });
});
