import type { ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatRequestCard, chatRequestBlocks } from './ChatRequestCard.js';
import { mergeByTime } from './owner.js';
import type { Block } from './model.js';

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  id: '01M96Z0000000000000000000A',
  project_id: '01M96Z0000000000000000000P',
  run_id: '01M96Z0000000000000000000R',
  kind: 'text',
  spec: { title: 'Which region?', text: 'For the **deploy**.', options: ['eu-west', 'us-east'] },
  state: 'pending',
  answer: null,
  summary: null,
  resolved_by: null,
  delivered_to: null,
  created_by: 'controller:01M96Z0000000000000000000P',
  created_at: '2026-12-06T12:00:00.000Z',
  resolved_at: null,
  expires_at: '2026-12-13T12:00:00.000Z',
  ...over,
});

const render = (r: ChatRequest) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatRequestCard request={r} />
    </QueryClientProvider>,
  );

describe('chat request card (task VM-994)', () => {
  it('a pending request is a window: title, context, quick answers, a free answer, Dismiss', () => {
    const html = render(req());
    expect(html).toContain('data-state="pending"');
    expect(html).toContain('Request from the controller');
    expect(html).toContain('Which region?');
    expect(html).toContain('deploy');
    expect(html).toContain('aria-label="Quick answers"');
    expect(html).toContain('>eu-west<');
    expect(html).toContain('aria-label="Answer: Which region?"');
    expect(html).toContain('Or write your own answer…');
    expect(html).toContain('Send answer');
    expect(html).toContain('Dismiss');
  });

  it('afterwards one line: the answer, or why there is none', () => {
    const answered = render(req({ state: 'answered', answer: { text: 'eu-west' }, summary: 'eu-west' }));
    expect(answered).toContain('data-state="answered"');
    expect(answered).toContain('answered: eu-west');
    expect(answered).not.toContain('Send answer');
    expect(render(req({ state: 'expired', summary: 'expired unanswered' }))).toContain('expired: expired unanswered');
  });

  it('sits in the transcript at the time it was asked', () => {
    const msg = (at: string, text: string): Block => ({ type: 'message', key: at, seq: 1, at, text });
    const blocks = mergeByTime(
      [msg('2026-12-06T11:59:00.000Z', 'before'), msg('2026-12-06T12:01:00.000Z', 'after')],
      chatRequestBlocks([req()]),
    );
    expect(blocks.map((b) => b.type)).toEqual(['message', 'chat_request', 'message']);
  });
});
