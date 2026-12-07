import type { ChatLoginSession, ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ChatRequestCard } from './ChatRequestCard.js';

const session = (over: Partial<ChatLoginSession> = {}): ChatLoginSession => ({
  state: 'waiting',
  node_id: '01M97Z000000000000000000N1',
  node_name: 'node-a',
  account_id: '01M97Z000000000000000000A1',
  url: 'https://auth.example.com/device',
  code: 'ABCD-1234',
  login_id: null,
  started_at: '2026-12-07T01:00:00.000Z',
  expires_at: '2099-01-01T00:00:00.000Z',
  error: null,
  attempts: 1,
  ...over,
});

const req = (spec: Record<string, unknown>, over: Partial<ChatRequest> = {}): ChatRequest => ({
  id: '01M97Z0000000000000000000A',
  project_id: '01M97Z0000000000000000000P',
  run_id: '01M97Z0000000000000000000R',
  kind: 'login',
  spec,
  state: 'pending',
  answer: null,
  summary: null,
  resolved_by: null,
  delivered_to: null,
  created_by: 'controller:01M97Z0000000000000000000P',
  created_at: '2026-12-07T01:00:00.000Z',
  resolved_at: null,
  expires_at: '2099-01-01T00:00:00.000Z',
  ...over,
});

function render(node: ReactNode) {
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
    </MemoryRouter>,
  );
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('LoginRequestCard (VM-1005)', () => {
  it('not started: flow, account, why, a node picker when the card names none, Start and Dismiss', () => {
    const html = render(
      <ChatRequestCard request={req({ flow: 'device', account: 'cx', what: 'Codex for **reviews**' })} />,
    );
    const t = text(html);
    expect(t).toContain('Sign in cx (device login)');
    expect(t).toContain('not started');
    expect(t).toContain('device login · account cx');
    expect(t).toContain('Choose a node');
    expect(t).toContain('Start sign-in');
    expect(t).toContain('Dismiss');
    expect(html).toMatch(/<strong[^>]*>reviews<\/strong>/);
  });

  it('device login waiting: URL and code with Copy, the node, no code field', () => {
    const t = text(render(<ChatRequestCard request={req({ flow: 'device', account: 'cx', session: session() })} />));
    expect(t).toContain('waiting for sign-in');
    expect(t).toContain('on node-a');
    expect(t).toContain('Open the sign-in page');
    expect(t).toContain('Enter this code there');
    expect(render(<ChatRequestCard request={req({ flow: 'device', account: 'cx', session: session() })} />)).toContain(
      'value="ABCD-1234"',
    );
    expect(t).toContain('updates when the node reports');
    expect(t).not.toContain('Start sign-in');
  });

  it('setup-token waiting: a password field for the code and Finish', () => {
    const html = render(
      <ChatRequestCard
        request={req({
          flow: 'setup_token',
          create: { name: 'claude-2' },
          session: session({ code: null, account_id: null, login_id: 'l1', url: 'https://claude.example.com/x' }),
        })}
      />,
    );
    const t = text(html);
    expect(t).toContain('Claude sign-in for claude-2');
    expect(t).toContain('Claude setup-token · new account claude-2');
    expect(t).toContain('Paste the code shown after sign-in');
    expect(html).toContain('type="password"');
    expect(t).toContain('Finish');
    expect(t).not.toContain('Enter this code there');
  });

  it('failed and expired: why, and Start again', () => {
    const failed = text(
      render(
        <ChatRequestCard
          request={req({ flow: 'device', account: 'cx', session: session({ state: 'failed', error: 'code expired' }) })}
        />,
      ),
    );
    expect(failed).toContain('failed');
    expect(failed).toContain('code expired');
    expect(failed).toContain('Start again');
    expect(failed).toContain('as before (node-a)');
    const expired = text(
      render(
        <ChatRequestCard
          request={req({ flow: 'device', account: 'cx', session: session({ expires_at: '2020-01-01T00:00:00.000Z' }) })}
        />,
      ),
    );
    expect(expired).toContain('expired');
    expect(expired).toContain('Start again');
    expect(expired).not.toContain('Enter this code there');
  });

  it('confirmed: one line with the account and node', () => {
    const t = text(
      render(
        <ChatRequestCard
          request={req(
            { flow: 'device', account: 'cx' },
            { state: 'answered', summary: 'cx signed in on node-a', resolved_at: '2026-12-07T01:05:00.000Z' },
          )}
        />,
      ),
    );
    expect(t).toContain('cx signed in on node-a');
    expect(t).not.toContain('Dismiss');
  });
});
